import { describe, expect, it, vi } from 'vitest';
import { getAccess, nextAccessEnd, isStaleSubscriptionEvent } from './access';
import { deriveEffectiveLensTier, deriveLensTier } from '../extensionAuth';

vi.mock('@/utils/supabaseAdmin', () => ({ supabaseAdmin: {} }));

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-30T12:00:00Z');
const at = (days: number) => new Date(now.getTime() + days * DAY).toISOString();

const canceled = (over: Record<string, unknown> = {}) => ({
  tier: 'core' as const,
  subscription_status: 'CANCELED',
  trial_ends_at: at(-3),
  current_period_start: at(-3),
  current_period_end: at(27),
  access_ends_at: null as string | null,
  ...over,
});

describe('getAccess', () => {
  it.each(['ACTIVE', 'TRIALING', 'FREE', null])('never locks a %s account, comped or paying', (s) => {
    const p = canceled({ subscription_status: s, current_period_end: at(-90), access_ends_at: at(-1) });
    expect(getAccess(p, now).state).toBe('open');
  });

  it('keeps access until access_ends_at, then locks', () => {
    expect(getAccess(canceled({ access_ends_at: at(1) }), now)).toMatchObject({ state: 'ending', paymentFailed: true });
    expect(getAccess(canceled({ access_ends_at: at(0) }), now)).toMatchObject({ state: 'locked', paymentFailed: true });
  });

  it('is not a payment failure when access runs to the end of the paid period', () => {
    const p = canceled({ access_ends_at: at(27) });
    expect(getAccess(p, now)).toMatchObject({ state: 'ending', paymentFailed: false });
  });

  it('rows without access_ends_at get 7 days from the start of the unpaid period', () => {
    const access = getAccess(canceled(), now);
    expect(access.state).toBe('ending');
    expect(access.endsAt?.toISOString()).toBe(at(4));
    expect(getAccess(canceled({ current_period_start: at(-8) }), now).state).toBe('locked');
  });

  it('rows without access_ends_at whose period is over are locked', () => {
    expect(getAccess(canceled({ current_period_start: at(-2), current_period_end: at(-1) }), now).state).toBe('locked');
  });

  it('a canceled account still inside its trial keeps the trial', () => {
    expect(getAccess(canceled({ trial_ends_at: at(2), access_ends_at: at(-1) }), now).state).toBe('ending');
  });
});

describe('nextAccessEnd', () => {
  const base = { stripeStatus: 'past_due', periodEnd: at(30), canceledForNonPayment: false, existing: null, now };
  const active = canceled({ subscription_status: 'ACTIVE' });

  it('clears the date once the subscription is healthy', () => {
    for (const stripeStatus of ['active', 'trialing']) {
      expect(nextAccessEnd({ ...base, stripeStatus, existing: canceled({ access_ends_at: at(1) }) })).toBeNull();
    }
  });
  it('starts 7 days of grace at the first failed payment', () => {
    expect(nextAccessEnd({ ...base, existing: active })).toBe(at(7));
  });
  it('does not restart grace when a retry fails', () => {
    expect(nextAccessEnd({ ...base, existing: canceled({ access_ends_at: at(2) }) })).toBe(at(2));
    expect(nextAccessEnd({ ...base, existing: canceled() })).toBe(at(4));
  });
  it('gives a fresh grace period to a later, separate failure', () => {
    expect(nextAccessEnd({ ...base, existing: { ...active, access_ends_at: at(-60) } })).toBe(at(7));
  });
  it('a paid cancellation runs to the end of the period', () => {
    expect(nextAccessEnd({ ...base, stripeStatus: 'canceled', existing: active })).toBe(at(30));
  });
  it('giving up on a failed payment does not extend access', () => {
    const canceledEvent = { ...base, stripeStatus: 'canceled' };
    expect(nextAccessEnd({ ...canceledEvent, existing: canceled({ access_ends_at: at(-5) }) })).toBe(at(-5));
    expect(nextAccessEnd({ ...canceledEvent, existing: active, canceledForNonPayment: true })).toBe(at(0));
  });
  it('never-paid subscriptions get no grace', () => {
    expect(nextAccessEnd({ ...base, stripeStatus: 'incomplete_expired', existing: active })).toBe(at(0));
  });
});

describe('isStaleSubscriptionEvent', () => {
  it('ignores an old subscription ending while a newer one is healthy', () => {
    const p = { subscription_status: 'ACTIVE', stripe_subscription_id: 'sub_new' };
    expect(isStaleSubscriptionEvent(p, 'sub_old', 'canceled')).toBe(true);
    expect(isStaleSubscriptionEvent(p, 'sub_new', 'canceled')).toBe(false);
    expect(isStaleSubscriptionEvent(p, 'sub_old', 'active')).toBe(false);
    expect(isStaleSubscriptionEvent({ ...p, stripe_subscription_id: null }, 'sub_old', 'canceled')).toBe(false);
    expect(isStaleSubscriptionEvent({ ...p, subscription_status: 'CANCELED' }, 'sub_old', 'canceled')).toBe(false);
  });
});

describe('BloomLens follows the same rule', () => {
  const real = (ms: number) => new Date(Date.now() + ms).toISOString();
  it('keeps the paid tier during grace and drops to free after', () => {
    const grace = canceled({ trial_ends_at: null, access_ends_at: real(DAY) });
    expect(deriveLensTier(grace)).toBe('core');
    expect(deriveEffectiveLensTier(grace)).toBe('core');
    const over = canceled({ trial_ends_at: null, access_ends_at: real(-DAY) });
    expect(deriveLensTier(over)).toBe('free');
    expect(deriveEffectiveLensTier(over)).toBe('free');
  });
});
