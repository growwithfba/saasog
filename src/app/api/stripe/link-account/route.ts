import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { supabaseAdmin } from '@/utils/supabaseAdmin';
import { normalizePhone } from '@/lib/signup/phone';
import { buildSignupEvent, resolvePromotionCode, sendSignupEvent } from '@/lib/signup/notify';

const normalizeEmail = (email?: string | null) => email?.trim().toLowerCase() ?? '';

/**
 * POST /api/stripe/link-account
 * Links an anonymous Stripe checkout session to a newly created Supabase user.
 *
 * This runs right after signUp, before the email is confirmed, so there may be
 * no login session to check and `userId` cannot be trusted on its own. The
 * checkout itself is the proof: it must be complete, not linked to anyone else,
 * and paid for with the same email as the account.
 *
 * Steps:
 * 1. Retrieves the Stripe session (customer + subscription)
 * 2. Checks the session may be linked to this user (see above). A repeat call
 *    for the user it is already linked to succeeds without changing anything.
 * 3. Upserts the Supabase profile with subscription status, type, trial info,
 *    name and phone (server-side, so it works before email confirmation)
 * 4. Tags the Stripe customer, then the subscription, with supabase_user_id.
 *    The subscription tag goes last: it marks the link as finished, so a call
 *    that failed part-way can be retried.
 * 5. Sends the new-signup event to Zapier (best-effort, see lib/signup/notify)
 *
 * Body: { sessionId: string, userId: string, fullName?: string, phone?: string }
 */
export async function POST(request: NextRequest) {
  try {
    const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

    if (!stripeSecretKey) {
      return NextResponse.json(
        { success: false, error: 'Stripe is not configured' },
        { status: 500 }
      );
    }

    const stripe = new Stripe(stripeSecretKey);
    const body = await request.json();
    const { sessionId, userId } = body;
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim().slice(0, 200) : '';
    const phone = normalizePhone(body.phone);

    if (!sessionId || !userId || typeof sessionId !== 'string' || typeof userId !== 'string') {
      return NextResponse.json(
        { success: false, error: 'sessionId and userId are required' },
        { status: 400 }
      );
    }

    // Retrieve the session with full expansion
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['subscription', 'customer'],
    });

    const customer = session.customer as Stripe.Customer | null;
    const subscription = session.subscription as Stripe.Subscription | null;

    if (!customer) {
      return NextResponse.json(
        { success: false, error: 'No customer found in this session' },
        { status: 400 }
      );
    }

    if (!subscription) {
      return NextResponse.json(
        { success: false, error: 'No subscription found in this session' },
        { status: 400 }
      );
    }

    if (session.status !== 'complete') {
      return NextResponse.json(
        { success: false, error: 'This checkout has not been completed' },
        { status: 400 }
      );
    }

    // Never move a checkout from one user to another.
    const linkedUserIds = [
      session.metadata?.supabase_user_id,
      customer.metadata?.supabase_user_id,
      subscription.metadata?.supabase_user_id,
    ].filter(Boolean);
    if (linkedUserIds.some((linkedUserId) => linkedUserId !== userId)) {
      console.warn('POST stripe/link-account: Refused, session is linked to another user', { sessionId, userId });
      return NextResponse.json(
        { success: false, error: 'This checkout is already linked to another account' },
        { status: 409 }
      );
    }

    if (subscription.metadata?.supabase_user_id === userId) {
      return NextResponse.json({ success: true }, { status: 200 });
    }

    // The account must use the checkout email. /register signs up with the email
    // from /api/stripe/get-session, so customer.email has to come first here too.
    const { data: userData, error: userError } = await supabaseAdmin.auth.admin.getUserById(userId);
    if (userError && userError.status !== 404) {
      console.error('POST stripe/link-account: Error looking up user:', userError);
      return NextResponse.json(
        { success: false, error: 'Failed to verify account' },
        { status: 500 }
      );
    }
    const checkoutEmail = normalizeEmail(
      customer.email || session.customer_email || session.customer_details?.email
    );
    const user = userData?.user;
    if (!user || user.id !== userId || !checkoutEmail || normalizeEmail(user.email) !== checkoutEmail) {
      console.warn('POST stripe/link-account: Refused, account does not match checkout', { sessionId, userId });
      return NextResponse.json(
        { success: false, error: 'This checkout does not match this account' },
        { status: 403 }
      );
    }

    // Never replace a different subscription the account already has.
    const { data: existingProfile, error: existingProfileError } = await supabaseAdmin
      .from('profiles')
      .select('stripe_subscription_id')
      .eq('id', userId)
      .maybeSingle();
    if (existingProfileError) {
      console.error('POST stripe/link-account: Error reading profile:', existingProfileError);
      return NextResponse.json(
        { success: false, error: 'Failed to verify account' },
        { status: 500 }
      );
    }
    if (existingProfile?.stripe_subscription_id && existingProfile.stripe_subscription_id !== subscription.id) {
      console.warn('POST stripe/link-account: Refused, account has another subscription', { sessionId, userId });
      return NextResponse.json(
        { success: false, error: 'This account already has a subscription' },
        { status: 409 }
      );
    }

    // Determine subscription type
    const interval = subscription.items.data[0]?.price?.recurring?.interval;
    const subscriptionType: 'MONTHLY' | 'YEARLY' = interval === 'year' ? 'YEARLY' : 'MONTHLY';

    // Determine subscription status
    let subscriptionStatus: 'TRIALING' | 'ACTIVE' | 'CANCELED';
    if (subscription.status === 'trialing') {
      subscriptionStatus = 'TRIALING';
    } else if (subscription.status === 'active') {
      subscriptionStatus = 'ACTIVE';
    } else {
      subscriptionStatus = 'CANCELED';
    }

    // Upsert the profile with subscription details
    const { error: profileError } = await supabaseAdmin
      .from('profiles')
      .upsert(
        {
          id: userId,
          subscription_status: subscriptionStatus,
          subscription_type: subscriptionType,
          has_used_trial: true,
          ...(fullName ? { full_name: fullName } : {}),
          ...(phone ? { phone } : {}),
          first_subscription_date: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );

    if (profileError) {
      console.error('POST stripe/link-account: Error updating profile:', profileError);
      return NextResponse.json(
        { success: false, error: 'Failed to update profile' },
        { status: 500 }
      );
    }

    // Tag the Stripe customer with the Supabase user ID for future webhook lookups
    await stripe.customers.update(customer.id, {
      metadata: { supabase_user_id: userId },
    });

    // Also tag the subscription so the webhook can find it immediately
    await stripe.subscriptions.update(subscription.id, {
      metadata: {
        ...subscription.metadata,
        supabase_user_id: userId,
      },
    });

    console.log('POST stripe/link-account: Successfully linked account', {
      userId,
      customerId: customer.id,
      subscriptionId: subscription.id,
      subscriptionStatus,
      subscriptionType,
    });

    const promotionCode = await resolvePromotionCode(stripe, session);
    await sendSignupEvent(
      buildSignupEvent({
        userId,
        fullName,
        phone: phone ?? '',
        customer,
        subscription,
        sessionEmail: session.customer_details?.email ?? null,
        promotionCode,
      }),
    );

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    console.error('POST stripe/link-account: Unexpected error:', error);

    if (error instanceof Stripe.errors.StripeError) {
      return NextResponse.json(
        { success: false, error: `Stripe error: ${error.message}` },
        { status: error.statusCode || 500 }
      );
    }

    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to link account',
      },
      { status: 500 }
    );
  }
}
