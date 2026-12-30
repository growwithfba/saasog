import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// In-memory stand-ins for Stripe and Supabase. Nothing here touches the network.
const db = vi.hoisted(() => ({
  session: null as any,
  users: {} as Record<string, any>,
  profiles: {} as Record<string, any>,
  authError: null as any,
  profileReadError: null as any,
  profileWriteError: null as any,
  failSubscriptionTag: false,
  signupEvents: [] as any[],
}));

vi.mock('server-only', () => ({}));
vi.mock('stripe', () => {
  class StripeError extends Error {}
  class Stripe {
    static errors = { StripeError };
    checkout = { sessions: { retrieve: async () => structuredClone(db.session) } };
    customers = {
      update: async (_id: string, { metadata }: any) => {
        Object.assign(db.session.customer.metadata, metadata);
      },
    };
    subscriptions = {
      update: async (_id: string, { metadata }: any) => {
        if (db.failSubscriptionTag) throw new Error('Stripe unavailable');
        Object.assign(db.session.subscription.metadata, metadata);
      },
    };
  }
  return { default: Stripe };
});
vi.mock('@/utils/supabaseAdmin', () => ({
  supabaseAdmin: {
    auth: {
      admin: {
        getUserById: async (id: string) => {
          if (db.authError) return { data: { user: null }, error: db.authError };
          const user = db.users[id];
          return user
            ? { data: { user }, error: null }
            : { data: { user: null }, error: { status: 404, message: 'User not found' } };
        },
      },
    },
    from: () => ({
      select: () => ({
        eq: (_column: string, id: string) => ({
          maybeSingle: async () => ({
            data: db.profileReadError ? null : db.profiles[id] ?? null,
            error: db.profileReadError,
          }),
        }),
      }),
      upsert: async (row: any) => {
        if (db.profileWriteError) return { error: db.profileWriteError };
        db.profiles[row.id] = { ...db.profiles[row.id], ...row };
        return { error: null };
      },
    }),
  },
}));
vi.mock('@/lib/signup/notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/signup/notify')>()),
  sendSignupEvent: async (event: any) => {
    db.signupEvents.push(event);
    return true;
  },
}));

import { POST } from './route';

const ALICE = '11111111-1111-4111-8111-111111111111';
const MALLORY = '22222222-2222-4222-8222-222222222222';

function link(body: Record<string, unknown> = {}) {
  return POST(
    new NextRequest('https://example.com/api/stripe/link-account', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: 'cs_alice',
        userId: ALICE,
        fullName: 'Alice Example',
        phone: '+15551234567',
        ...body,
      }),
    }),
  );
}

const stripeTags = () => ({
  customer: db.session.customer.metadata.supabase_user_id,
  subscription: db.session.subscription.metadata.supabase_user_id,
});

/** Nothing was written anywhere: Stripe tags, profiles and signup events are as they were. */
async function expectRefusedWithoutChanges(body: Record<string, unknown>, status: number) {
  const before = structuredClone({ session: db.session, profiles: db.profiles });
  const response = await link(body);
  expect(response.status).toBe(status);
  expect((await response.json()).success).toBe(false);
  expect({ session: db.session, profiles: db.profiles }).toEqual(before);
  expect(db.signupEvents).toEqual([]);
}

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'test-only');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(db, {
    session: {
      id: 'cs_alice',
      status: 'complete',
      metadata: {},
      customer_email: null,
      customer_details: { email: 'alice@example.com' },
      discounts: [],
      customer: { id: 'cus_alice', email: 'alice@example.com', metadata: {} },
      subscription: {
        id: 'sub_alice',
        status: 'trialing',
        trial_end: 1800000000,
        metadata: { tier: 'pro', billing_interval: 'monthly' },
        items: { data: [{ price: { unit_amount: 9900, recurring: { interval: 'month' } } }] },
      },
    },
    users: {
      [ALICE]: { id: ALICE, email: 'alice@example.com', email_confirmed_at: '2026-12-30T00:00:00Z' },
      [MALLORY]: { id: MALLORY, email: 'mallory@example.com', email_confirmed_at: '2026-12-30T00:00:00Z' },
    },
    profiles: {},
    authError: null,
    profileReadError: null,
    profileWriteError: null,
    failSubscriptionTag: false,
    signupEvents: [],
  });
});

describe('link-account: signups that must keep working', () => {
  it('links a normal signup', async () => {
    const response = await link();
    expect(response.status).toBe(200);
    expect(stripeTags()).toEqual({ customer: ALICE, subscription: ALICE });
    expect(db.session.subscription.metadata.tier).toBe('pro');
    expect(db.profiles[ALICE]).toMatchObject({
      subscription_status: 'TRIALING',
      subscription_type: 'MONTHLY',
      has_used_trial: true,
      full_name: 'Alice Example',
      phone: '+15551234567',
    });
    expect(db.signupEvents).toHaveLength(1);
  });

  it('links before the email is confirmed, with no login session', async () => {
    db.users[ALICE].email_confirmed_at = null;
    expect((await link()).status).toBe(200);
    expect(db.profiles[ALICE].subscription_status).toBe('TRIALING');
  });

  it('ignores letter case when comparing emails', async () => {
    db.session.customer.email = 'Alice@Example.com';
    expect((await link()).status).toBe(200);
  });

  it('succeeds on a repeat call without redoing the signup', async () => {
    await link();
    const profile = structuredClone(db.profiles[ALICE]);
    const response = await link({ fullName: 'Changed Name', phone: '+15559999999' });
    expect(response.status).toBe(200);
    expect((await response.json()).success).toBe(true);
    expect(db.profiles[ALICE]).toEqual(profile);
    expect(db.signupEvents).toHaveLength(1);
  });

  it('can be retried after the profile write fails', async () => {
    db.profileWriteError = { message: 'database unavailable' };
    expect((await link()).status).toBe(500);
    db.profileWriteError = null;
    expect((await link()).status).toBe(200);
    expect(db.profiles[ALICE]).toMatchObject({ subscription_status: 'TRIALING', full_name: 'Alice Example' });
    expect(db.signupEvents).toHaveLength(1);
  });

  it('can be retried after tagging the subscription fails', async () => {
    db.failSubscriptionTag = true;
    expect((await link()).status).toBe(500);
    db.failSubscriptionTag = false;
    expect((await link()).status).toBe(200);
    expect(stripeTags()).toEqual({ customer: ALICE, subscription: ALICE });
    expect(db.signupEvents).toHaveLength(1);
  });
});

describe('link-account: requests that must be refused', () => {
  it.each(['subscription', 'customer'] as const)(
    'refuses when the %s already belongs to another user, even if the email matches',
    async (owner) => {
      db.session[owner].metadata.supabase_user_id = MALLORY;
      await expectRefusedWithoutChanges({}, 409);
    },
  );

  it('refuses when the checkout was started by another logged-in user', async () => {
    db.session.metadata = { supabase_user_id: MALLORY };
    await expectRefusedWithoutChanges({}, 409);
  });

  it('refuses an account whose email differs from the checkout email', async () => {
    await expectRefusedWithoutChanges({ userId: MALLORY }, 403);
  });

  it('refuses when the checkout has no email to compare', async () => {
    db.session.customer.email = null;
    db.session.customer_details = null;
    await expectRefusedWithoutChanges({}, 403);
  });

  it('refuses a user id that does not exist', async () => {
    await expectRefusedWithoutChanges({ userId: '33333333-3333-4333-8333-333333333333' }, 403);
  });

  it('refuses when the lookup returns a different user than the id sent', async () => {
    db.users['x/../alias'] = db.users[ALICE];
    await expectRefusedWithoutChanges({ userId: 'x/../alias' }, 403);
  });

  it('refuses a checkout that was not completed', async () => {
    db.session.status = 'open';
    await expectRefusedWithoutChanges({}, 400);
  });

  it('refuses to replace a different subscription already on the account', async () => {
    db.profiles[ALICE] = { id: ALICE, subscription_status: 'ACTIVE', stripe_subscription_id: 'sub_existing' };
    await expectRefusedWithoutChanges({}, 409);
  });

  it('changes nothing when the account lookup is down', async () => {
    db.authError = { status: 503, message: 'unavailable' };
    await expectRefusedWithoutChanges({}, 500);
  });

  it('changes nothing when the profile lookup is down', async () => {
    db.profileReadError = { message: 'unavailable' };
    await expectRefusedWithoutChanges({}, 500);
  });

  it('refuses non-text ids', async () => {
    await expectRefusedWithoutChanges({ userId: { id: ALICE } }, 400);
  });
});
