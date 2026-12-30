import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabaseServer';

/** Stripe statuses that can never become active again, even if paid. */
export const hasEnded = (status: Stripe.Subscription.Status) =>
  status === 'canceled' || status === 'incomplete_expired';

export const fail = (status: number, error: string, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ success: false, error, ...extra }, { status });

interface Member {
  stripe: Stripe;
  userId: string;
  customerId: string;
  subscription: Stripe.Subscription;
}

/**
 * Signs the caller in and loads their live Stripe subscription. The ids come
 * from the caller's own profile and never from the request, so one member
 * can't act on another's billing.
 */
async function loadMember(request: NextRequest): Promise<Member | NextResponse> {
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeSecretKey) return fail(500, 'Stripe is not configured.');

  const token = request.headers.get('authorization')?.replace('Bearer ', '');
  const supabase = token
    ? createSupabaseClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        { global: { headers: { Authorization: `Bearer ${token}` } } },
      )
    : createClient();

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return fail(401, 'Unauthorized');

  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('stripe_subscription_id')
    .eq('id', user.id)
    .maybeSingle();
  if (profileErr) {
    console.error('memberSubscription: profile lookup failed', profileErr);
    return fail(500, 'Could not load your subscription.');
  }
  if (!profile?.stripe_subscription_id) {
    return fail(404, 'No subscription found on your account.');
  }

  const stripe = new Stripe(stripeSecretKey);
  const subscription = await stripe.subscriptions.retrieve(profile.stripe_subscription_id);
  const customerId =
    typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id;
  return { stripe, userId: user.id, customerId, subscription };
}

/** Wraps a route that acts on the caller's own subscription. */
export function memberRoute(
  name: string,
  handler: (member: Member, request: NextRequest) => Promise<NextResponse>,
) {
  return async (request: NextRequest) => {
    try {
      const member = await loadMember(request);
      return member instanceof NextResponse ? member : await handler(member, request);
    } catch (err) {
      console.error(`${name}: unexpected error:`, err);
      return fail(500, 'Something went wrong with billing. Please try again.');
    }
  };
}

/** The newest unpaid invoice: paying it is what makes a subscription current. */
export async function findOpenInvoice(
  stripe: Stripe,
  subscriptionId: string,
): Promise<Stripe.Invoice | null> {
  const { data } = await stripe.invoices.list({
    subscription: subscriptionId,
    status: 'open',
    limit: 1,
  });
  return data[0] && data[0].amount_remaining > 0 ? data[0] : null;
}
