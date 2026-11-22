/**
 * CourtSync platform billing: venues pay for court licences through Stripe subscriptions
 * in Indian rupees (UPI AutoPay or card). These helpers are pure so the web page and the
 * Cloud Functions agree on prices, the UPI cap and how licence counts are derived.
 */

export const LICENCE_PLANS = ['racket', 'team'] as const;
export type LicencePlan = (typeof LICENCE_PLANS)[number];

/** Monthly price per court licence in INR. Must match the Stripe Prices. */
export const LICENCE_PRICE_INR: Record<LicencePlan, number> = { racket: 500, team: 1000 };

/**
 * UPI AutoPay limits each automatic charge to 15,000 INR, and RBI rules make Indian cards
 * re-authenticate above it. One checkout (one subscription) therefore stays at or under this.
 */
export const AUTO_CHARGE_CAP_INR = 15_000;

/** Most licences of one plan a single order may ask for. */
export const MAX_LICENCES_PER_ORDER = 300;

export interface LicenceOrder {
  racket: number;
  team: number;
}

export function orderTotalInr(order: LicenceOrder, prices: Record<LicencePlan, number> = LICENCE_PRICE_INR): number {
  return order.racket * prices.racket + order.team * prices.team;
}

/**
 * Splits an order into checkouts that each stay within the auto-charge cap.
 * Team licences are packed first, then racket licences fill the remaining room.
 */
export function splitLicenceOrder(
  order: LicenceOrder,
  prices: Record<LicencePlan, number> = LICENCE_PRICE_INR,
  cap = AUTO_CHARGE_CAP_INR,
): LicenceOrder[] {
  if (prices.racket > cap || prices.team > cap) throw new Error('A single licence costs more than the cap');
  let team = Math.max(0, Math.floor(order.team));
  let racket = Math.max(0, Math.floor(order.racket));
  const parts: LicenceOrder[] = [];
  while (team > 0 || racket > 0) {
    let room = cap;
    const t = Math.min(team, Math.floor(room / prices.team));
    room -= t * prices.team;
    const r = Math.min(racket, Math.floor(room / prices.racket));
    team -= t;
    racket -= r;
    parts.push({ racket: r, team: t });
  }
  return parts;
}

/** Stripe subscription statuses, as stored on our side. */
export type BillingSubStatus =
  | 'incomplete'
  | 'incomplete_expired'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'paused';

/** One Stripe subscription as mirrored in companies/{cid}/private/billing. */
export interface BillingSubRecord {
  status: BillingSubStatus;
  racket: number;
  team: number;
  /** Unix seconds when the current paid period ends. */
  currentPeriodEnd: number | null;
}

/** Statuses whose licences still count. past_due keeps courts running while Stripe retries. */
const COUNTED: BillingSubStatus[] = ['active', 'trialing', 'past_due'];

export interface DerivedPlan {
  licences: LicenceOrder;
  status: 'active' | 'pastDue' | 'cancelled' | null;
  /** Unix seconds of the earliest renewal among counted subscriptions. */
  renewsAt: number | null;
}

/**
 * Derives the company's plan from all its Stripe subscriptions.
 * status is null when there is nothing to say yet (no subscription has ever been paid),
 * so the caller keeps whatever the Super Admin set (for example a trial).
 */
export function derivePlan(subs: BillingSubRecord[]): DerivedPlan {
  const counted = subs.filter((s) => COUNTED.includes(s.status));
  const licences = counted.reduce((acc, s) => ({ racket: acc.racket + s.racket, team: acc.team + s.team }), { racket: 0, team: 0 });
  const renewals = counted.map((s) => s.currentPeriodEnd).filter((t): t is number => typeof t === 'number');
  let status: DerivedPlan['status'] = null;
  if (counted.some((s) => s.status === 'active' || s.status === 'trialing')) status = 'active';
  else if (counted.some((s) => s.status === 'past_due')) status = 'pastDue';
  else if (subs.some((s) => ['canceled', 'unpaid', 'paused'].includes(s.status))) status = 'cancelled';
  return { licences, status, renewsAt: renewals.length ? Math.min(...renewals) : null };
}
