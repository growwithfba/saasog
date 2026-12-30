import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { supabaseAdmin } from '@/utils/supabaseAdmin';
import { priceIdToTier } from '@/lib/subscription/stripeMapping';
import { isStaleSubscriptionEvent, nextAccessEnd } from '@/lib/subscription/access';
import { sendMetaCAPIEvent } from '@/lib/meta-capi.server';
import { inviteMemberToSkool } from '@/lib/skool.server';
import { randomUUID } from 'crypto';

// Disable body parsing for Stripe webhooks (required for signature verification)
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/stripe/webhook
 * Handles Stripe webhook events to update user subscription status
 * 
 * Events handled:
 * - customer.subscription.created: New subscription (TRIALING or ACTIVE)
 * - customer.subscription.updated: Subscription changes (status, plan, etc.)
 * - customer.subscription.deleted: Subscription canceled (CANCELED)
 */
export async function POST(request: NextRequest) {
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripeSecretKey) {
    console.error('POST stripe/webhook: STRIPE_SECRET_KEY is not configured');
    return NextResponse.json(
      { error: 'Stripe is not configured' },
      { status: 500 }
    );
  }

  if (!webhookSecret) {
    console.error('POST stripe/webhook: STRIPE_WEBHOOK_SECRET is not configured');
    return NextResponse.json(
      { error: 'Webhook secret is not configured' },
      { status: 500 }
    );
  }

  const stripe = new Stripe(stripeSecretKey);

  const body = await request.text();
  const signature = request.headers.get('stripe-signature');

  if (!signature) {
    console.error('POST stripe/webhook: Missing stripe-signature header');
    return NextResponse.json(
      { error: 'Missing signature' },
      { status: 400 }
    );
  }

  let event: Stripe.Event;

  try {
    // Verify webhook signature
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err: any) {
    console.error('POST stripe/webhook: Webhook signature verification failed:', err.message);
    return NextResponse.json(
      { error: `Webhook Error: ${err.message}` },
      { status: 400 }
    );
  }

  // Handle the event
  try {
    switch (event.type) {
      case 'customer.subscription.created': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionUpdate(subscription, stripe);
        // Fire Meta Subscribe — new trial OR new paid subscription started.
        await fireSubscribeEvent(subscription, stripe);
        // Auto-invite BE Pro subscribers to the Skool community (incl. trials).
        await fireSkoolInvite(subscription, stripe);
        break;
      }
      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionUpdate(subscription, stripe);
        break;
      }
      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionDeleted(subscription, stripe);
        break;
      }
      case 'invoice.paid': {
        const invoice = event.data.object as Stripe.Invoice;
        // Fire Meta Purchase — real money received. Covers both:
        //   - immediate-paid plans (Day 0 invoice)
        //   - trial-converts-to-paid (Day 7+ invoice after trial ends)
        await firePurchaseEvent(invoice, stripe);
        break;
      }
      default:
        console.log(`POST stripe/webhook: Unhandled event type: ${event.type}`);
    }

    return NextResponse.json({ received: true });
  } catch (error: any) {
    console.error('POST stripe/webhook: Error processing webhook:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to process webhook' },
      { status: 500 }
    );
  }
}

/**
 * Handle subscription created/updated events
 */
async function handleSubscriptionUpdate(subscription: Stripe.Subscription, stripe?: Stripe) {
  // Try to get supabase_user_id from subscription metadata first
  let supabaseUserId = subscription.metadata?.supabase_user_id;

  // If not found in subscription metadata, try to get it from customer metadata
  if (!supabaseUserId && stripe) {
    try {
      const customerId = typeof subscription.customer === 'string' 
        ? subscription.customer 
        : subscription.customer.id;
      
      const customer = await stripe.customers.retrieve(customerId);
      
      // Check if customer is not deleted and has metadata
      if (customer && !('deleted' in customer && customer.deleted) && 'metadata' in customer) {
        const customerMetadata = customer.metadata;
        if (customerMetadata?.supabase_user_id) {
          supabaseUserId = customerMetadata.supabase_user_id;
          
          // Also update subscription metadata with the user ID for future webhooks
          await stripe.subscriptions.update(subscription.id, {
            metadata: {
              ...subscription.metadata,
              supabase_user_id: supabaseUserId,
            },
          });
          
          console.log('POST stripe/webhook: Retrieved supabase_user_id from customer metadata and updated subscription', {
            userId: supabaseUserId,
            subscriptionId: subscription.id,
          });
        }
      }
    } catch (error: any) {
      console.error('POST stripe/webhook: Error retrieving customer:', error);
    }
  }

  if (!supabaseUserId) {
    // This is expected in the "pay first, register later" onboarding flow.
    // The profile will be updated by /api/stripe/link-account once the user creates their account.
    console.warn('POST stripe/webhook: No supabase_user_id found — skipping profile update (pay-first flow)', {
      subscriptionId: subscription.id,
      customerId: typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id,
    });
    return;
  }

  // Determine subscription status
  let subscriptionStatus: 'ACTIVE' | 'TRIALING' | 'CANCELED';
  
  if (subscription.status === 'active' && subscription.trial_end && subscription.trial_end > Math.floor(Date.now() / 1000)) {
    subscriptionStatus = 'TRIALING';
  } else if (subscription.status === 'active') {
    subscriptionStatus = 'ACTIVE';
  } else if (subscription.status === 'trialing') {
    subscriptionStatus = 'TRIALING';
  } else if (subscription.status === 'canceled' || subscription.status === 'unpaid' || subscription.status === 'past_due') {
    subscriptionStatus = 'CANCELED';
  } else {
    // For other statuses like 'incomplete', 'incomplete_expired', etc., set to CANCELED
    subscriptionStatus = 'CANCELED';
  }

  // Determine subscription type (MONTHLY or YEARLY) — legacy column.
  let subscriptionType: 'MONTHLY' | 'YEARLY' | null = null;

  if (subscription.items.data.length > 0) {
    const price = subscription.items.data[0].price;
    if (price.recurring) {
      const interval = price.recurring.interval;
      if (interval === 'month') {
        subscriptionType = 'MONTHLY';
      } else if (interval === 'year') {
        subscriptionType = 'YEARLY';
      }
    }
  }

  if (!subscriptionType) {
    console.warn('POST stripe/webhook: Could not determine subscription type', {
      subscriptionId: subscription.id,
      items: subscription.items.data,
    });
  }

  // Phase 5.4-M: derive new-schema fields from the subscription payload.
  //   tier              — from product name lookup (priceIdToTier).
  //   billing_interval  — lowercase mirror of subscription_type.
  //   trial_ends_at     — from subscription.trial_end.
  //   current_period_*  — from subscription period bounds.
  //   stripe_*_id       — for future webhook lookups + Customer Portal.
  //
  // If priceIdToTier returns null the price is a legacy product (e.g.,
  // grandfathered mentorship clients on the old "BloomEngine Monthly/
  // Annual" SKUs). In that case we deliberately leave `tier` untouched
  // so the migration's tier='pro' backfill is preserved — only the
  // timing + Stripe ID fields are refreshed.
  let newTier: 'core' | 'pro' | null = null;
  let newBillingInterval: 'monthly' | 'yearly' | null = null;

  if (stripe && subscription.items.data.length > 0) {
    const priceId = subscription.items.data[0].price.id;
    try {
      const mapping = await priceIdToTier(stripe, priceId);
      if (mapping) {
        newTier = mapping.tier;
        newBillingInterval = mapping.billingInterval;
      } else {
        console.log('POST stripe/webhook: legacy/unmapped price, preserving existing tier', {
          subscriptionId: subscription.id,
          priceId,
        });
      }
    } catch (err) {
      console.warn('POST stripe/webhook: priceIdToTier lookup failed, skipping tier update', err);
    }
  }

  const trialEndsAt = subscription.trial_end
    ? new Date(subscription.trial_end * 1000).toISOString()
    : null;
  // Stripe v20 moved current_period_start/end from the subscription to
  // each subscription item. Read from the first item; fall back to the
  // subscription-level field for older API versions just in case.
  const firstItem = subscription.items.data[0] as
    | (Stripe.SubscriptionItem & {
        current_period_start?: number;
        current_period_end?: number;
      })
    | undefined;
  const subAny = subscription as Stripe.Subscription & {
    current_period_start?: number;
    current_period_end?: number;
  };
  const periodStartTs = firstItem?.current_period_start ?? subAny.current_period_start;
  const periodEndTs = firstItem?.current_period_end ?? subAny.current_period_end;
  const currentPeriodStart = periodStartTs
    ? new Date(periodStartTs * 1000).toISOString()
    : null;
  const currentPeriodEnd = periodEndTs
    ? new Date(periodEndTs * 1000).toISOString()
    : null;
  const stripeCustomerId = typeof subscription.customer === 'string'
    ? subscription.customer
    : subscription.customer?.id ?? null;

  // Check if this is the user's first subscription
  const { data: existingProfile, error: profileError } = await supabaseAdmin
    .from('profiles')
    .select(
      'has_used_trial, first_subscription_date, stripe_subscription_id, subscription_status, trial_ends_at, current_period_start, current_period_end, access_ends_at',
    )
    .eq('id', supabaseUserId)
    .single();

  if (profileError && profileError.code !== 'PGRST116') {
    // Throw so Stripe redelivers: without the current row we can't tell a
    // first failed payment from a retry, or a stale subscription from a live one.
    console.error('POST stripe/webhook: Error fetching existing profile:', profileError);
    throw new Error(`Failed to read profile: ${profileError.message}`);
  }

  if (isStaleSubscriptionEvent(existingProfile, subscription.id, subscription.status)) {
    console.log('POST stripe/webhook: ignoring event for a replaced subscription', {
      userId: supabaseUserId,
      subscriptionId: subscription.id,
    });
    return;
  }

  console.log('POST stripe/webhook: Existing profile data', {
    userId: supabaseUserId,
    hasUsedTrial: existingProfile?.has_used_trial,
    firstSubscriptionDate: existingProfile?.first_subscription_date,
    currentStatus: subscriptionStatus,
  });

  const updateData: any = {
    id: supabaseUserId,
    subscription_status: subscriptionStatus,
    subscription_type: subscriptionType,
    updated_at: new Date().toISOString(),
    // Phase 5.4-M new-schema fields
    trial_ends_at: trialEndsAt,
    current_period_start: currentPeriodStart,
    current_period_end: currentPeriodEnd,
    access_ends_at: nextAccessEnd({
      stripeStatus: subscription.status,
      periodEnd: currentPeriodEnd,
      canceledForNonPayment: subscription.cancellation_details?.reason === 'payment_failed',
      existing: existingProfile,
    }),
    stripe_customer_id: stripeCustomerId,
    stripe_subscription_id: subscription.id,
  };

  // Only set tier/billing_interval when the subscription is on a known
  // BloomEngine Core/Pro product. Legacy mentorship clients keep their
  // backfilled tier='pro' untouched.
  if (newTier && newBillingInterval) {
    updateData.tier = newTier;
    updateData.billing_interval = newBillingInterval;
  }

  // Mark has_used_trial as true if this is an active/trialing subscription and hasn't been marked yet
  const shouldMarkTrialUsed = (subscriptionStatus === 'ACTIVE' || subscriptionStatus === 'TRIALING') 
    && (existingProfile?.has_used_trial === false || existingProfile?.has_used_trial === null || existingProfile?.has_used_trial === undefined);
  
  if (shouldMarkTrialUsed) {
    updateData.has_used_trial = true;
    console.log('POST stripe/webhook: Marking trial as used for user', { userId: supabaseUserId });
  } else {
    // Preserve existing value if already set
    if (existingProfile?.has_used_trial === true) {
      updateData.has_used_trial = true;
    }
  }

  // Set first_subscription_date if not already set
  const shouldSetFirstSubDate = (subscriptionStatus === 'ACTIVE' || subscriptionStatus === 'TRIALING') 
    && !existingProfile?.first_subscription_date;
  
  if (shouldSetFirstSubDate) {
    updateData.first_subscription_date = new Date().toISOString();
    console.log('POST stripe/webhook: Setting first subscription date for user', { userId: supabaseUserId });
  } else {
    // Preserve existing value if already set
    if (existingProfile?.first_subscription_date) {
      updateData.first_subscription_date = existingProfile.first_subscription_date;
    }
  }

  console.log('POST stripe/webhook: Preparing to update profile with data', {
    userId: supabaseUserId,
    updateData,
  });

  // Update profile (upsert in case profile doesn't exist yet)
  const { error } = await supabaseAdmin
    .from('profiles')
    .upsert(updateData, {
      onConflict: 'id'
    });

  if (error) {
    console.error('POST stripe/webhook: Failed to update profile:', error);
    throw new Error(`Failed to update profile: ${error.message}`);
  }

  console.log('POST stripe/webhook: Successfully updated profile subscription', {
    userId: supabaseUserId,
    subscriptionId: subscription.id,
    status: subscriptionStatus,
    type: subscriptionType,
    hasUsedTrial: updateData.has_used_trial,
    firstSubscriptionDate: updateData.first_subscription_date,
  });
}

/**
 * Handle subscription deleted event
 */
async function handleSubscriptionDeleted(subscription: Stripe.Subscription, stripe?: Stripe) {
  // Try to get supabase_user_id from subscription metadata first
  let supabaseUserId = subscription.metadata?.supabase_user_id;

  // If not found in subscription metadata, try to get it from customer metadata
  if (!supabaseUserId && stripe) {
    try {
      const customerId = typeof subscription.customer === 'string' 
        ? subscription.customer 
        : subscription.customer.id;
      
      const customer = await stripe.customers.retrieve(customerId);
      
      // Check if customer is not deleted and has metadata
      if (customer && !('deleted' in customer && customer.deleted) && 'metadata' in customer) {
        const customerMetadata = customer.metadata;
        if (customerMetadata?.supabase_user_id) {
          supabaseUserId = customerMetadata.supabase_user_id;
          console.log('POST stripe/webhook: Retrieved supabase_user_id from customer metadata for deleted subscription', {
            userId: supabaseUserId,
            subscriptionId: subscription.id,
          });
        }
      }
    } catch (error: any) {
      console.error('POST stripe/webhook: Error retrieving customer for deleted subscription:', error);
    }
  }

  if (!supabaseUserId) {
    console.warn('POST stripe/webhook: No supabase_user_id found for deleted subscription — skipping profile update', {
      subscriptionId: subscription.id,
      customerId: typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id,
    });
    return;
  }

  // Update profile to CANCELED status
  // Keep subscription_type if it exists (don't update it)
  const { data: existingProfile, error: profileError } = await supabaseAdmin
    .from('profiles')
    .select(
      'subscription_type, stripe_subscription_id, subscription_status, trial_ends_at, current_period_start, current_period_end, access_ends_at',
    )
    .eq('id', supabaseUserId)
    .single();

  if (profileError && profileError.code !== 'PGRST116') {
    throw new Error(`Failed to read profile on deletion: ${profileError.message}`);
  }

  if (isStaleSubscriptionEvent(existingProfile, subscription.id, 'canceled')) {
    console.log('POST stripe/webhook: ignoring deletion of a replaced subscription', {
      userId: supabaseUserId,
      subscriptionId: subscription.id,
    });
    return;
  }

  // Stripe v20 keeps the period on the item; fall back for older payloads.
  const periodEndTs =
    (subscription.items?.data[0] as { current_period_end?: number } | undefined)?.current_period_end ??
    (subscription as Stripe.Subscription & { current_period_end?: number }).current_period_end;

  const { error } = await supabaseAdmin
    .from('profiles')
    .upsert({
      id: supabaseUserId,
      subscription_status: 'CANCELED',
      subscription_type: existingProfile?.subscription_type || null,
      access_ends_at: nextAccessEnd({
        stripeStatus: 'canceled',
        periodEnd: periodEndTs ? new Date(periodEndTs * 1000).toISOString() : null,
        canceledForNonPayment: subscription.cancellation_details?.reason === 'payment_failed',
        existing: existingProfile,
      }),
      updated_at: new Date().toISOString(),
    }, {
      onConflict: 'id'
    });

  if (error) {
    console.error('POST stripe/webhook: Failed to update profile on deletion:', error);
    throw new Error(`Failed to update profile: ${error.message}`);
  }

  console.log('POST stripe/webhook: Successfully marked subscription as CANCELED', {
    userId: supabaseUserId,
    subscriptionId: subscription.id,
  });
}

// ============================================================================
// Meta Conversions API — Subscribe + Purchase event fires
// ============================================================================
// Both events are best-effort and wrapped in try/catch — paid-ad attribution
// must NEVER break the webhook flow or block subscription state updates.
//
// `action_source: 'website'` reflects that the user originated on the
// website (completing Stripe checkout) — even though the event itself fires
// server-side from the Stripe webhook. Meta's convention: action_source
// describes where the USER came from, not where the event was emitted.
// `system_generated` would only be correct for non-user-initiated events
// like cron renewals or batch migrations.
// ============================================================================

/** Resolve email + name + supabase_user_id from a Stripe customer ID. */
async function resolveUserDataForCAPI(
  customerId: string,
  stripe: Stripe,
  supabaseUserIdHint?: string
): Promise<{
  email?: string;
  first_name?: string;
  last_name?: string;
  external_id?: string;
}> {
  try {
    const customer = await stripe.customers.retrieve(customerId);
    if (!customer || 'deleted' in customer) return {};
    const fullName = customer.name?.trim() ?? '';
    const [firstName, ...rest] = fullName.split(/\s+/);
    return {
      email: customer.email ?? undefined,
      first_name: firstName || undefined,
      last_name: rest.join(' ') || undefined,
      external_id:
        supabaseUserIdHint ?? customer.metadata?.supabase_user_id ?? undefined,
    };
  } catch (err) {
    console.warn('[meta-capi] failed to resolve customer for CAPI', err);
    return {};
  }
}

/** Fire Meta Subscribe on subscription.created (trial OR immediate paid). */
async function fireSubscribeEvent(
  subscription: Stripe.Subscription,
  stripe: Stripe
): Promise<void> {
  try {
    const customerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer.id;

    const userData = await resolveUserDataForCAPI(
      customerId,
      stripe,
      subscription.metadata?.supabase_user_id
    );

    // Plan price → custom_data.value so Meta optimizes against $/conversion.
    const firstItem = subscription.items.data[0];
    const unitAmount = firstItem?.price?.unit_amount ?? 0;
    const currency = firstItem?.price?.currency?.toUpperCase() ?? 'USD';
    const interval = firstItem?.price?.recurring?.interval ?? 'month';

    await sendMetaCAPIEvent({
      event_name: 'Subscribe',
      event_id: `sub_${subscription.id}_${randomUUID()}`,
      action_source: 'website',
      user_data: {
        ...userData,
        subscription_id: subscription.id,
      },
      custom_data: {
        value: unitAmount / 100,
        currency,
        content_name: `subscription_${interval}`,
        content_category: 'saas',
        subscription_id: subscription.id,
      },
    });
  } catch (err) {
    // Never throw — Meta downtime can't be allowed to break Stripe webhook.
    console.error('[meta-capi] Subscribe fire failed', err);
  }
}

/**
 * Auto-invite BE Pro subscribers to the Skool community on subscription.created.
 *
 * Fires for trialing AND immediately-paid Pro subs (Dave's call, 2026-05-26):
 * the "BE Pro includes Skool" promise means instant access from day one, and
 * the community helps convert trials → paid. Core-tier subs are skipped.
 *
 * Legacy mentorship prices map to tier=null in priceIdToTier (they predate the
 * Core/Pro products) — those clients already have Skool access, so skipping
 * them here is correct.
 *
 * Best-effort: never throws. Skool downtime must not break the webhook.
 */
async function fireSkoolInvite(
  subscription: Stripe.Subscription,
  stripe: Stripe
): Promise<void> {
  try {
    const priceId = subscription.items.data[0]?.price?.id;
    if (!priceId) {
      console.warn('[skool] subscription has no price — skipping invite', {
        subscriptionId: subscription.id,
      });
      return;
    }

    const mapping = await priceIdToTier(stripe, priceId);
    if (mapping?.tier !== 'pro') {
      console.log('[skool] non-Pro subscription — skipping Skool invite', {
        subscriptionId: subscription.id,
        tier: mapping?.tier ?? 'unmapped/legacy',
      });
      return;
    }

    const customerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer.id;
    const { email } = await resolveUserDataForCAPI(customerId, stripe);

    if (!email) {
      console.warn('[skool] no customer email — skipping invite', {
        subscriptionId: subscription.id,
      });
      return;
    }

    await inviteMemberToSkool(email);
  } catch (err) {
    // Never throw — Skool downtime can't be allowed to break Stripe webhook.
    console.error('[skool] invite fire failed', err);
  }
}

/** Fire Meta Purchase on invoice.paid (real money received). */
async function firePurchaseEvent(
  invoice: Stripe.Invoice,
  stripe: Stripe
): Promise<void> {
  try {
    // Skip $0 trial-conversion invoices and zero-charge proration invoices —
    // Meta's Purchase event semantically requires money to have changed hands.
    const amountPaid = invoice.amount_paid ?? 0;
    if (amountPaid <= 0) {
      console.log('[meta-capi] skipping Purchase for $0 invoice', {
        invoiceId: invoice.id,
      });
      return;
    }

    const customerId =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : invoice.customer?.id;
    if (!customerId) {
      console.warn('[meta-capi] invoice missing customer id, skipping Purchase');
      return;
    }

    // Invoice → subscription link (Stripe v20 moved this field around).
    const subAny = invoice as Stripe.Invoice & {
      subscription?: string | Stripe.Subscription | null;
    };
    const subscriptionId =
      typeof subAny.subscription === 'string'
        ? subAny.subscription
        : subAny.subscription?.id;

    let supabaseUserIdHint: string | undefined;
    if (subscriptionId) {
      try {
        const sub = await stripe.subscriptions.retrieve(subscriptionId);
        supabaseUserIdHint = sub.metadata?.supabase_user_id ?? undefined;
      } catch {
        // Non-fatal — we'll fall back to customer metadata.
      }
    }

    const userData = await resolveUserDataForCAPI(
      customerId,
      stripe,
      supabaseUserIdHint
    );

    await sendMetaCAPIEvent({
      event_name: 'Purchase',
      event_id: `inv_${invoice.id}_${randomUUID()}`,
      action_source: 'website',
      user_data: {
        ...userData,
        ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
      },
      custom_data: {
        value: amountPaid / 100,
        currency: (invoice.currency ?? 'usd').toUpperCase(),
        content_name: 'subscription_invoice_paid',
        content_category: 'saas',
        ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
      },
    });
  } catch (err) {
    console.error('[meta-capi] Purchase fire failed', err);
  }
}
