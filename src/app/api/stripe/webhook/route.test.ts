import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ profile: null as any, writes: [] as any[], event: null as any }));

vi.mock('@/utils/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: () => {
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        single: async () => ({ data: h.profile, error: null }),
        upsert: async (row: any) => {
          h.writes.push(row);
          h.profile = { ...h.profile, ...row };
          return { error: null };
        },
      };
      return chain;
    },
  },
}));
vi.mock('@/lib/subscription/stripeMapping', () => ({
  priceIdToTier: async () => ({ tier: 'core', billingInterval: 'monthly' }),
}));
vi.mock('@/lib/meta-capi.server', () => ({ sendMetaCAPIEvent: vi.fn() }));
vi.mock('@/lib/skool.server', () => ({ inviteMemberToSkool: vi.fn() }));
vi.mock('stripe', () => ({
  default: class {
    webhooks = { constructEvent: () => h.event };
  },
}));

import { POST } from './route';
import { getAccess } from '@/lib/subscription/access';

const DAY = 86_400;
const nowS = Math.floor(Date.now() / 1000);
const sub = (over: Record<string, unknown> = {}) => ({
  id: 'sub_1',
  status: 'past_due',
  customer: 'cus_1',
  metadata: { supabase_user_id: 'u1' },
  trial_end: nowS - 60,
  cancellation_details: { reason: null },
  items: {
    data: [{
      price: { id: 'price_1', recurring: { interval: 'month' } },
      current_period_start: nowS - 60,
      current_period_end: nowS + 30 * DAY,
    }],
  },
  ...over,
});

async function send(type: string, object: unknown) {
  h.event = { type, data: { object } };
  const res = await POST({
    text: async () => '{}',
    headers: new Headers({ 'stripe-signature': 'sig' }),
  } as any);
  expect(res.status).toBe(200);
}
const daysLeft = () => (new Date(h.profile.access_ends_at).getTime() / 1000 - nowS) / DAY;

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_x');
  h.writes = [];
  h.profile = { id: 'u1', tier: 'core', subscription_status: 'TRIALING', stripe_subscription_id: 'sub_1', access_ends_at: null };
});

describe('stripe webhook access dates', () => {
  it('failed payment → 7 days grace; retries and the final give-up do not extend it; paying clears it', async () => {
    await send('customer.subscription.updated', sub());
    expect(daysLeft()).toBeCloseTo(7, 1);
    expect(getAccess(h.profile)).toMatchObject({ state: 'ending', paymentFailed: true });
    const first = h.profile.access_ends_at;

    await send('customer.subscription.updated', sub());
    await send('customer.subscription.deleted', sub({ status: 'canceled', cancellation_details: { reason: 'payment_failed' } }));
    expect(h.profile.access_ends_at).toBe(first);

    await send('customer.subscription.updated', sub({ status: 'active' }));
    expect(h.profile.access_ends_at).toBeNull();
    expect(getAccess(h.profile).state).toBe('open');
  });

  it('paid member canceled mid-period keeps access to the period end', async () => {
    h.profile.subscription_status = 'ACTIVE';
    await send('customer.subscription.deleted', sub({ status: 'canceled', cancellation_details: { reason: 'cancellation_requested' } }));
    expect(daysLeft()).toBeCloseTo(30, 1);
  });

  it('an old subscription ending never touches a member on a newer one', async () => {
    h.profile = { ...h.profile, subscription_status: 'ACTIVE', stripe_subscription_id: 'sub_new' };
    await send('customer.subscription.deleted', sub({ status: 'canceled' }));
    await send('customer.subscription.updated', sub());
    expect(h.writes).toEqual([]);
  });
});
