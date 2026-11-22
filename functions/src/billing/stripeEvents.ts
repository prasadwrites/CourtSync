/**
 * Pure helpers for CourtSync's own Stripe billing (venues paying for court licences).
 * Kept free of Firebase imports so they can be unit tested.
 */
import type { BillingSubRecord, BillingSubStatus, LicencePlan } from '@courtsync/shared';

/** Events the billing webhook endpoint should be subscribed to in the Stripe dashboard. */
export const BILLING_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
] as const;

export interface PriceIds {
  racket: string;
  team: string;
}

/**
 * Returns the subscription id an event is about, or null for events we ignore.
 * The handler then re-reads the subscription from Stripe, so event order never matters.
 */
export function subscriptionIdFromEvent(event: { type: string; data: { object: Record<string, any> } }): string | null {
  if (!(BILLING_EVENTS as readonly string[]).includes(event.type)) return null;
  const obj = event.data.object;
  if (event.type.startsWith('customer.subscription.')) return typeof obj.id === 'string' ? obj.id : null;
  if (event.type === 'checkout.session.completed') {
    if (obj.mode !== 'subscription') return null;
    return idOf(obj.subscription);
  }
  // Invoices: the subscription moved under parent.subscription_details in newer API versions.
  return idOf(obj.subscription) ?? idOf(obj.parent?.subscription_details?.subscription);
}

function idOf(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') return (v as { id: string }).id;
  return null;
}

/** Maps a Stripe Subscription object to our record. Items with unknown prices are ignored. */
export function toBillingRecord(sub: Record<string, any>, prices: PriceIds): BillingSubRecord {
  const counts: Record<LicencePlan, number> = { racket: 0, team: 0 };
  const items: Record<string, any>[] = sub.items?.data ?? [];
  let itemPeriodEnd: number | null = null;
  for (const item of items) {
    const priceId = typeof item.price === 'string' ? item.price : item.price?.id;
    const plan: LicencePlan | null = priceId === prices.racket ? 'racket' : priceId === prices.team ? 'team' : null;
    if (plan) counts[plan] += Number(item.quantity ?? 0);
    // Since API 2025-03-31 the billing period lives on each item rather than the subscription.
    if (typeof item.current_period_end === 'number') itemPeriodEnd = Math.min(itemPeriodEnd ?? Infinity, item.current_period_end);
  }
  const periodEnd = typeof sub.current_period_end === 'number' ? sub.current_period_end : itemPeriodEnd;
  return { status: sub.status as BillingSubStatus, racket: counts.racket, team: counts.team, currentPeriodEnd: periodEnd };
}
