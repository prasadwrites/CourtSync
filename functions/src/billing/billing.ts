/**
 * CourtSync's own billing: company admins buy court licences with a Stripe Checkout
 * subscription in INR (UPI AutoPay or card). Stripe's webhooks are the only thing that
 * changes licence counts, plan status and renewal date.
 *
 * Secrets: STRIPE_SECRET_KEY (shared with player payments), STRIPE_BILLING_WEBHOOK_SECRET.
 * Env: STRIPE_PRICE_RACKET, STRIPE_PRICE_TEAM (monthly INR Prices), APP_URL.
 */
import type { Request } from 'firebase-functions/v2/https';
import type { Response } from 'express';
import { logger } from 'firebase-functions/v2';
import {
  AUTO_CHARGE_CAP_INR,
  LICENCE_PRICE_INR,
  derivePlan,
  licenceCheckoutSchema,
  orderTotalInr,
  type BillingSubRecord,
  type Company,
} from '@courtsync/shared';
import { callable } from '../lib/callable';
import { db, Timestamp } from '../lib/firebase';
import { fail } from '../lib/errors';
import { audit } from '../lib/audit';
import { getSecret } from '../lib/secrets';
import { refs, requireStaff } from '../lib/authz';
import { verifyStripeSignature } from '../payments/providers/stripe';
import { subscriptionIdFromEvent, toBillingRecord, type PriceIds } from './stripeEvents';

const appUrl = () => process.env.APP_URL ?? 'http://localhost:5173';
const billingRef = (cid: string) => db.collection('platformBilling').doc(cid);

interface PlatformBilling {
  stripeCustomerId?: string;
  subscriptions?: Record<string, BillingSubRecord & { updatedAt?: unknown }>;
}

function priceIds(): PriceIds | null {
  const racket = process.env.STRIPE_PRICE_RACKET;
  const team = process.env.STRIPE_PRICE_TEAM;
  return racket && team ? { racket, team } : null;
}

type Params = Record<string, string>;

async function stripe(method: 'GET' | 'POST', path: string, params: Params = {}, idempotencyKey?: string) {
  const key = await getSecret('STRIPE_SECRET_KEY');
  if (!key) throw fail.unavailable('Online payment for CourtSync plans is not set up yet.');
  const qs = method === 'GET' && Object.keys(params).length ? `?${new URLSearchParams(params)}` : '';
  const res = await fetch(`https://api.stripe.com/v1/${path}${qs}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: method === 'POST' ? new URLSearchParams(params) : undefined,
  });
  const json = (await res.json()) as Record<string, any>;
  if (!res.ok) throw new Error(`Stripe ${res.status}: ${JSON.stringify(json.error ?? json)}`);
  return json;
}

let checkedPrices: { ids: PriceIds; at: number } | null = null;

/** Confirms the configured Prices are monthly INR at the amounts the app shows. */
async function assertPrices(ids: PriceIds) {
  if (checkedPrices && checkedPrices.ids.racket === ids.racket && checkedPrices.ids.team === ids.team && Date.now() - checkedPrices.at < 10 * 60_000) return;
  for (const plan of ['racket', 'team'] as const) {
    const p = await stripe('GET', `prices/${ids[plan]}`);
    const ok = p.active && p.currency === 'inr' && p.recurring?.interval === 'month' && p.unit_amount === LICENCE_PRICE_INR[plan] * 100;
    if (!ok) {
      logger.error('Stripe price does not match CourtSync licence price', { plan, price: ids[plan] });
      throw fail.unavailable('CourtSync plan prices are being updated. Please try again later.');
    }
  }
  checkedPrices = { ids, at: Date.now() };
}

/** Company owner or admin starts a Stripe Checkout for court licences. Returns the hosted page URL. */
export const createLicenceCheckout = callable(
  'createLicenceCheckout',
  licenceCheckoutSchema,
  async ({ companyId, racket, team }, caller) => {
    const { company } = await requireStaff(caller, companyId, 'company.settings.edit', { allowWhileSuspended: true });
    const ids = priceIds();
    if (!ids) throw fail.unavailable('Online payment for CourtSync plans is not set up yet.');
    const total = orderTotalInr({ racket, team });
    if (total > AUTO_CHARGE_CAP_INR) {
      throw fail.invalid(`One checkout can be at most ₹${AUTO_CHARGE_CAP_INR.toLocaleString('en-IN')} a month. Split the order into smaller checkouts.`);
    }
    await assertPrices(ids);

    const bRef = billingRef(companyId);
    let customerId = ((await bRef.get()).data() as PlatformBilling | undefined)?.stripeCustomerId;
    if (!customerId) {
      const c = await stripe(
        'POST',
        'customers',
        {
          name: company.name.slice(0, 250),
          ...(caller.email ? { email: caller.email } : {}),
          'metadata[companyId]': companyId,
        },
        `courtsync-billing-customer-${companyId}`,
      );
      customerId = c.id as string;
      await bRef.set({ stripeCustomerId: customerId }, { merge: true });
    }

    const base = `${appUrl()}/manage/${companyId}/subscriptions`;
    const params: Params = {
      mode: 'subscription',
      customer: customerId,
      client_reference_id: companyId,
      'metadata[companyId]': companyId,
      'subscription_data[metadata][companyId]': companyId,
      success_url: `${base}?checkout=success`,
      cancel_url: `${base}?checkout=cancelled`,
    };
    let i = 0;
    for (const [plan, qty] of [['racket', racket], ['team', team]] as const) {
      if (qty < 1) continue;
      params[`line_items[${i}][price]`] = ids[plan];
      params[`line_items[${i}][quantity]`] = String(qty);
      i += 1;
    }
    // Payment methods (UPI, cards) come from the Stripe dashboard settings, so no
    // payment_method_types here and no dependency on a particular API version.
    const session = await stripe('POST', 'checkout/sessions', params);
    await audit({
      actorUid: caller.uid,
      actorEmail: caller.email,
      action: 'billing.checkoutStarted',
      targetType: 'company',
      targetId: companyId,
      companyId,
      after: { racket, team, totalInr: total, session: session.id },
    });
    return { url: session.url as string };
  },
  { rateLimit: 10 },
);

/** Re-reads one subscription from Stripe and recomputes the company's plan. */
async function syncSubscription(subId: string, ids: PriceIds) {
  const sub = await stripe('GET', `subscriptions/${subId}`);
  const cid = sub.metadata?.companyId as string | undefined;
  if (!cid) {
    logger.warn('billing subscription without companyId', { subId });
    return;
  }
  const record = toBillingRecord(sub, ids);
  await db.runTransaction(async (tx) => {
    const cRef = refs.company(cid);
    const bRef = billingRef(cid);
    const [cSnap, bSnap] = await Promise.all([tx.get(cRef), tx.get(bRef)]);
    const company = cSnap.data() as Company | undefined;
    if (!company) {
      logger.warn('billing subscription for unknown company', { cid, subId });
      return;
    }
    const billing = (bSnap.data() as PlatformBilling | undefined) ?? {};
    if (billing.stripeCustomerId && sub.customer !== billing.stripeCustomerId) {
      logger.error('billing subscription customer mismatch', { cid, subId });
      return;
    }
    const subs = { ...(billing.subscriptions ?? {}), [subId]: record };
    const derived = derivePlan(Object.values(subs));
    tx.set(bRef, { subscriptions: { [subId]: { ...record, updatedAt: Timestamp.now() } } }, { merge: true });
    if (!derived.status) return;
    const next = {
      ...company.subscription,
      status: derived.status,
      licences: derived.licences,
      renewsAt: derived.renewsAt ? Timestamp.fromMillis(derived.renewsAt * 1000) : null,
    };
    tx.update(cRef, { subscription: next, updatedAt: Timestamp.now() });
  });
  logger.info('billing subscription synced', { cid, subId, status: record.status });
}

/**
 * Stripe billing webhook, reached at POST /api/webhooks/stripe-billing through the
 * paymentWebhook function. Separate signing secret from player payments.
 */
export async function handleBillingWebhook(req: Request, res: Response) {
  const secret = await getSecret('STRIPE_BILLING_WEBHOOK_SECRET');
  const ids = priceIds();
  const sig = req.headers['stripe-signature'];
  if (!secret || !ids) {
    res.status(503).send('Billing not configured');
    return;
  }
  if (typeof sig !== 'string' || !verifyStripeSignature(req.rawBody, sig, secret)) {
    logger.warn('billing webhook rejected');
    res.status(400).send('Invalid signature');
    return;
  }
  const event = JSON.parse(req.rawBody.toString('utf8')) as { id: string; type: string; data: { object: Record<string, any> } };
  const subId = subscriptionIdFromEvent(event);
  if (subId) {
    try {
      await syncSubscription(subId, ids);
    } catch (err) {
      logger.error('billing webhook sync failed', { event: event.id, type: event.type, error: (err as Error).message });
      // A non-2xx makes Stripe retry the event later.
      res.status(500).send('Sync failed');
      return;
    }
  }
  res.status(200).json({ received: true });
}
