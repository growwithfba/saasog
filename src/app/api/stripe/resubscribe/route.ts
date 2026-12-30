import { NextResponse } from 'next/server';
import { fail, hasEnded, memberRoute } from '@/lib/subscription/memberSubscription.server';
import { tierToPriceId } from '@/lib/subscription/stripeMapping';

/**
 * POST /api/stripe/resubscribe: new plan for a member whose subscription ended.
 *   Auth: bearer token (or cookie session).
 *   Body: { tier: 'core'|'pro', billingInterval: 'monthly'|'yearly' }
 *   Returns: { success, clientSecret } for Embedded Checkout.
 *
 * Unlike /api/stripe/embedded-checkout (new visitors), this reuses the member's
 * Stripe customer, gives no second free trial, and refuses while any
 * subscription on that customer could still bill.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = memberRoute('resubscribe', async (member, request) => {
  const { stripe, userId, customerId, subscription } = member;

  const body = await request.json().catch(() => null);
  const tier = body?.tier;
  const billingInterval = body?.billingInterval;
  if (tier !== 'core' && tier !== 'pro') return fail(400, 'tier must be "core" or "pro".');
  if (billingInterval !== 'monthly' && billingInterval !== 'yearly') {
    return fail(400, 'billingInterval must be "monthly" or "yearly".');
  }

  const all = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
  if (!hasEnded(subscription.status) || all.data.some((s) => !hasEnded(s.status))) {
    return fail(409, 'You already have a subscription. Refresh this page to see it.');
  }

  const price = await tierToPriceId(stripe, tier, billingInterval);
  if (!price) return fail(500, 'That plan is not available right now. Please contact support.');

  // Close checkouts left open in other tabs, so only one can be completed.
  const open = await stripe.checkout.sessions.list({ customer: customerId, status: 'open', limit: 100 });
  await Promise.all(open.data.map((s) => stripe.checkout.sessions.expire(s.id)));

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  const session = await stripe.checkout.sessions.create({
    ui_mode: 'embedded',
    mode: 'subscription',
    customer: customerId,
    line_items: [{ price, quantity: 1 }],
    subscription_data: {
      metadata: { supabase_user_id: userId, tier, billing_interval: billingInterval },
    },
    redirect_on_completion: 'if_required',
    return_url: `${appUrl}/subscription`,
    allow_promotion_codes: true,
  });
  if (!session.client_secret) return fail(500, 'Could not start checkout. Please try again.');

  return NextResponse.json({ success: true, clientSecret: session.client_secret });
});
