import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class StripeCardError extends Error {
    constructor(message: string, public code: string) { super(message); }
  }
  class StripeInvalidRequestError extends Error {}
  return {
    errors: { StripeCardError, StripeInvalidRequestError },
    user: null as any,
    profile: null as any,
    sub: null as any,
    subs: [] as any[],
    openSessions: [] as any[],
    intent: null as any,
    invoice: null as any,
    payError: null as any,
    /** What the invoice looks like when re-read after a failed pay. */
    afterPay: null as any,
    calls: [] as [string, ...any[]][],
  };
});

vi.mock('server-only', () => ({}));
vi.mock('@/utils/supabaseServer', () => ({ createClient: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => {
    const chain: any = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => ({ data: h.profile, error: null }),
    };
    return {
      auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
      from: () => chain,
    };
  },
}));
vi.mock('@/lib/subscription/stripeMapping', () => ({
  tierToPriceId: async (_s: unknown, tier: string, interval: string) => `price_${tier}_${interval}`,
}));
vi.mock('stripe', () => {
  const rec = (name: string, result: (...a: any[]) => any) => async (...a: any[]) => {
    h.calls.push([name, ...a]);
    return result(...a);
  };
  return {
    default: class {
      static errors = h.errors;
      customers = { update: rec('customers.update', () => ({})) };
      subscriptions = {
        retrieve: rec('subscriptions.retrieve', () => h.sub),
        update: rec('subscriptions.update', () => h.sub),
        list: rec('subscriptions.list', () => ({ data: h.subs })),
      };
      setupIntents = {
        create: rec('setupIntents.create', () => ({ client_secret: 'seti_1_secret' })),
        retrieve: rec('setupIntents.retrieve', () => {
          if (!h.intent) throw new h.errors.StripeInvalidRequestError('No such setupintent');
          return h.intent;
        }),
      };
      invoices = {
        list: rec('invoices.list', () => ({ data: h.invoice ? [h.invoice] : [] })),
        pay: rec('invoices.pay', () => {
          if (h.payError) throw h.payError;
          h.sub = { ...h.sub, status: 'active' };
        }),
        retrieve: rec('invoices.retrieve', () => h.afterPay ?? h.invoice),
      };
      checkout = {
        sessions: {
          list: rec('sessions.list', () => ({ data: h.openSessions })),
          expire: rec('sessions.expire', () => ({})),
          create: rec('sessions.create', () => ({ client_secret: 'cs_secret' })),
        },
      };
    },
  };
});

import { POST as apply } from './route';
import { POST as setup } from './setup/route';
import { POST as resubscribe } from '../resubscribe/route';

async function call(route: (r: any) => Promise<Response>, body?: unknown) {
  const res = await route({
    headers: new Headers({ authorization: 'Bearer t' }),
    json: async () => body,
  });
  return { status: res.status, body: await res.json() };
}
const calls = (name: string) => h.calls.filter(([n]) => n === name).map(([, ...args]) => args);
const wrote = () =>
  h.calls.map(([n]) => n).filter((n) => /update|pay|create|expire/.test(n));

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.user = { id: 'u1' };
  h.profile = { stripe_subscription_id: 'sub_1' };
  h.sub = { id: 'sub_1', customer: 'cus_1', status: 'past_due' };
  h.subs = [{ status: 'canceled' }];
  h.openSessions = [];
  h.intent = { status: 'succeeded', customer: 'cus_1', payment_method: 'pm_new' };
  h.invoice = { id: 'in_1', status: 'open', amount_remaining: 3900, currency: 'usd' };
  h.payError = null;
  h.afterPay = null;
  h.calls = [];
});

describe('all card routes', () => {
  it.each([['setup', setup], ['apply', apply], ['resubscribe', resubscribe]])(
    '%s refuses signed-out callers and members with no subscription',
    async (_name, route) => {
      h.user = null;
      expect((await call(route)).status).toBe(401);
      h.user = { id: 'u1' };
      h.profile = { stripe_subscription_id: null };
      expect((await call(route)).status).toBe(404);
      expect(h.calls).toEqual([]);
    },
  );
});

describe('setup', () => {
  it("saves to the member's own customer and reports what is owed", async () => {
    const res = await call(setup, { customer: 'cus_other', subscription: 'sub_other' });
    expect(res.body).toMatchObject({
      state: 'ready', clientSecret: 'seti_1_secret', amountDue: 3900, currency: 'usd',
    });
    expect(calls('setupIntents.create')[0][0].customer).toBe('cus_1');
    expect(calls('subscriptions.retrieve')[0][0]).toBe('sub_1');
  });

  it('owes nothing when no invoice is open', async () => {
    h.invoice = null;
    expect((await call(setup)).body.amountDue).toBe(0);
  });

  it.each(['canceled', 'incomplete_expired'])('does not take a card for a %s subscription', async (status) => {
    h.sub.status = status;
    expect((await call(setup)).body.state).toBe('canceled');
    expect(wrote()).toEqual([]);
  });
});

describe('apply', () => {
  const body = { setupIntentId: 'seti_1' };

  it('sets the default on customer and subscription, then pays the invoice', async () => {
    const res = await call(apply, body);
    expect(res.body).toEqual({ success: true, state: 'done', paid: true, active: true });
    expect(calls('customers.update')).toEqual([
      ['cus_1', { invoice_settings: { default_payment_method: 'pm_new' } }],
    ]);
    expect(calls('subscriptions.update')).toEqual([['sub_1', { default_payment_method: 'pm_new' }]]);
    expect(calls('invoices.pay')).toEqual([['in_1', { payment_method: 'pm_new', off_session: false }]]);
  });

  it('only swaps the card when nothing is owed', async () => {
    h.invoice = null;
    h.sub.status = 'active';
    expect((await call(apply, body)).body).toMatchObject({ state: 'done', paid: false, active: true });
    expect(calls('invoices.pay')).toEqual([]);
  });

  it('never charges a canceled subscription', async () => {
    h.sub.status = 'canceled';
    const res = await call(apply, body);
    expect(res).toMatchObject({ status: 409, body: { state: 'canceled' } });
    expect(wrote()).toEqual([]);
  });

  it("rejects missing, unknown, unfinished and other customers' setup intents", async () => {
    expect((await call(apply, {})).status).toBe(400);
    h.intent = { ...h.intent, customer: 'cus_other' };
    expect((await call(apply, body)).status).toBe(404);
    h.intent = { ...h.intent, customer: 'cus_1', status: 'requires_action' };
    expect((await call(apply, body)).status).toBe(400);
    h.intent = null;
    expect((await call(apply, body)).status).toBe(404);
    expect(wrote()).toEqual([]);
  });

  it('passes on a decline', async () => {
    h.payError = new h.errors.StripeCardError('Your card has insufficient funds.', 'card_declined');
    expect(await call(apply, body)).toMatchObject({
      status: 402, body: { error: 'Your card has insufficient funds.' },
    });
  });

  it('hands 3D Secure to the browser', async () => {
    h.payError = new h.errors.StripeCardError('needs action', 'invoice_payment_intent_requires_action');
    h.afterPay = { ...h.invoice, confirmation_secret: { client_secret: 'pi_secret' } };
    expect((await call(apply, body)).body).toEqual({
      success: true, state: 'requires_action', clientSecret: 'pi_secret',
    });
  });

  it('succeeds when something else paid the invoice first', async () => {
    h.payError = new h.errors.StripeInvalidRequestError('Invoice is already paid');
    h.afterPay = { ...h.invoice, status: 'paid' };
    expect((await call(apply, body)).body).toMatchObject({ state: 'done', paid: true });
  });

  it('hides unexpected Stripe errors', async () => {
    h.payError = new Error('sk_test_x internal detail');
    const res = await call(apply, body);
    expect(res.status).toBe(500);
    expect(res.body.error).not.toContain('internal');
  });
});

describe('resubscribe', () => {
  const body = { tier: 'core', billingInterval: 'monthly' };

  it('reuses the customer, gives no second trial, and closes older checkouts', async () => {
    h.sub.status = 'canceled';
    h.openSessions = [{ id: 'cs_old' }];
    expect((await call(resubscribe, body)).body.clientSecret).toBe('cs_secret');
    const params = calls('sessions.create')[0][0];
    expect(params).toMatchObject({ customer: 'cus_1', line_items: [{ price: 'price_core_monthly', quantity: 1 }] });
    expect(params.subscription_data).toEqual({
      metadata: { supabase_user_id: 'u1', tier: 'core', billing_interval: 'monthly' },
    });
    expect(calls('sessions.expire')).toEqual([['cs_old']]);
  });

  it('refuses while any subscription could still bill', async () => {
    expect((await call(resubscribe, body)).status).toBe(409);
    h.sub.status = 'canceled';
    h.subs = [{ status: 'canceled' }, { status: 'active' }];
    expect((await call(resubscribe, body)).status).toBe(409);
    expect(wrote()).toEqual([]);
  });

  it('rejects unknown plans', async () => {
    h.sub.status = 'canceled';
    expect((await call(resubscribe, { tier: 'gold', billingInterval: 'monthly' })).status).toBe(400);
  });
});
