import { describe, expect, it } from 'vitest';
import { AUTO_CHARGE_CAP_INR, derivePlan, orderTotalInr, splitLicenceOrder } from '../src/billing';

describe('splitLicenceOrder', () => {
  it('keeps a small order in one checkout', () => {
    expect(splitLicenceOrder({ racket: 4, team: 2 })).toEqual([{ racket: 4, team: 2 }]);
  });

  it('keeps every checkout within the UPI cap and loses no licences', () => {
    const order = { racket: 37, team: 22 };
    const parts = splitLicenceOrder(order);
    for (const p of parts) expect(orderTotalInr(p)).toBeLessThanOrEqual(AUTO_CHARGE_CAP_INR);
    expect(parts.reduce((a, p) => a + p.racket, 0)).toBe(37);
    expect(parts.reduce((a, p) => a + p.team, 0)).toBe(22);
    expect(parts.length).toBe(Math.ceil(orderTotalInr(order) / AUTO_CHARGE_CAP_INR));
  });

  it('allows exactly the cap', () => {
    expect(splitLicenceOrder({ racket: 0, team: 15 })).toEqual([{ racket: 0, team: 15 }]);
    expect(splitLicenceOrder({ racket: 30, team: 0 })).toEqual([{ racket: 30, team: 0 }]);
  });

  it('returns nothing for an empty order', () => {
    expect(splitLicenceOrder({ racket: 0, team: 0 })).toEqual([]);
  });
});

describe('derivePlan', () => {
  it('sums licences across live subscriptions', () => {
    const d = derivePlan([
      { status: 'active', racket: 4, team: 0, currentPeriodEnd: 2000 },
      { status: 'past_due', racket: 0, team: 2, currentPeriodEnd: 1000 },
      { status: 'canceled', racket: 9, team: 9, currentPeriodEnd: 500 },
    ]);
    expect(d).toEqual({ licences: { racket: 4, team: 2 }, status: 'active', renewsAt: 1000 });
  });

  it('reports overdue when only past_due subscriptions remain', () => {
    expect(derivePlan([{ status: 'past_due', racket: 1, team: 0, currentPeriodEnd: 10 }]).status).toBe('pastDue');
  });

  it('reports cancelled with no licences when every subscription ended', () => {
    expect(derivePlan([{ status: 'canceled', racket: 3, team: 1, currentPeriodEnd: 10 }])).toEqual({ licences: { racket: 0, team: 0 }, status: 'cancelled', renewsAt: null });
  });

  it('leaves the status alone while a first checkout is still incomplete', () => {
    expect(derivePlan([{ status: 'incomplete', racket: 1, team: 0, currentPeriodEnd: null }]).status).toBeNull();
  });
});
