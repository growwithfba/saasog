import { NextResponse } from 'next/server';
import type Stripe from 'stripe';
import { findOpenInvoice, hasEnded, memberRoute } from '@/lib/subscription/memberSubscription.server';

/**
 * POST /api/stripe/payment-method/setup: start replacing the caller's card.
 *   Auth: bearer token (or cookie session). Body: none.
 *   Returns one of:
 *     { success, state: 'ready', clientSecret, amountDue, currency }
 *       amountDue is in cents, and is charged when the card is saved.
 *     { success, state: 'canceled' }: a new card can't bring it back.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = memberRoute('payment-method/setup', async (member) => {
  const { stripe, customerId, subscription } = member;
  if (hasEnded(subscription.status)) {
    return NextResponse.json({ success: true, state: 'canceled' });
  }

  const [intent, invoice] = await Promise.all([
    stripe.setupIntents.create({
      customer: customerId,
      usage: 'off_session',
      // Accepted by our API version but missing from the SDK's types.
      allowed_payment_method_types: ['card'],
    } as Stripe.SetupIntentCreateParams),
    findOpenInvoice(stripe, subscription.id),
  ]);

  return NextResponse.json({
    success: true,
    state: 'ready',
    clientSecret: intent.client_secret,
    amountDue: invoice?.amount_remaining ?? 0,
    currency: invoice?.currency ?? 'usd',
  });
});
