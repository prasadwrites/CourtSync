import { describe, expect, it } from 'vitest';
import { subscriptionIdFromEvent, toBillingRecord } from '../../src/billing/stripeEvents';

const prices = { racket: 'price_racket', team: 'price_team' };

describe('subscriptionIdFromEvent', () => {
  it('reads subscription events', () => {
    expect(subscriptionIdFromEvent({ type: 'customer.subscription.updated', data: { object: { id: 'sub_1' } } })).toBe('sub_1');
  });
  it('reads completed subscription checkouts only', () => {
    expect(subscriptionIdFromEvent({ type: 'checkout.session.completed', data: { object: { mode: 'subscription', subscription: 'sub_2' } } })).toBe('sub_2');
    expect(subscriptionIdFromEvent({ type: 'checkout.session.completed', data: { object: { mode: 'payment' } } })).toBeNull();
  });
  it('reads invoices from old and new API shapes', () => {
    expect(subscriptionIdFromEvent({ type: 'invoice.paid', data: { object: { subscription: 'sub_3' } } })).toBe('sub_3');
    expect(subscriptionIdFromEvent({ type: 'invoice.payment_failed', data: { object: { parent: { subscription_details: { subscription: 'sub_4' } } } } })).toBe('sub_4');
  });
  it('ignores other events', () => {
    expect(subscriptionIdFromEvent({ type: 'payment_intent.succeeded', data: { object: { id: 'pi_1' } } })).toBeNull();
  });
});

describe('toBillingRecord', () => {
  it('counts licences per plan and takes the item period end on new API versions', () => {
    const sub = {
      status: 'active',
      items: { data: [
        { price: { id: 'price_racket' }, quantity: 6, current_period_end: 1800 },
        { price: { id: 'price_team' }, quantity: 2, current_period_end: 1700 },
        { price: { id: 'price_other' }, quantity: 50 },
      ] },
    };
    expect(toBillingRecord(sub, prices)).toEqual({ status: 'active', racket: 6, team: 2, currentPeriodEnd: 1700 });
  });
  it('prefers the subscription period end on older API versions', () => {
    expect(toBillingRecord({ status: 'past_due', current_period_end: 99, items: { data: [{ price: 'price_team', quantity: 1 }] } }, prices))
      .toEqual({ status: 'past_due', racket: 0, team: 1, currentPeriodEnd: 99 });
  });
});
