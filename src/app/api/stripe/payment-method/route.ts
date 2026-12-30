import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import {
  fail,
  findOpenInvoice,
  hasEnded,
  memberRoute,
} from '@/lib/subscription/memberSubscription.server';

/**
 * POST /api/stripe/payment-method: use the card just saved, and pay what's owed.
 *   Auth: bearer token (or cookie session).
 *   Body: { setupIntentId }, checked to belong to the caller's customer.
 *   Returns one of:
 *     { success, state: 'done', paid, active }
 *     { success, state: 'requires_action', clientSecret }: finish 3D Secure in
 *       the browser, then call this again. Repeat calls are safe.
 *     402 { error }: the card was saved but the charge was declined.
 *     409 { state: 'canceled' }: nothing was charged.
 *
 * Access is restored by the webhook when Stripe reports the new status, not here.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = memberRoute('payment-method', async (member, request) => {
  const { stripe, customerId, subscription } = member;

  const body = await request.json().catch(() => null);
  const setupIntentId = body?.setupIntentId;
  if (typeof setupIntentId !== 'string' || !setupIntentId.startsWith('seti_')) {
    return fail(400, 'setupIntentId is required.');
  }

  // Before any charge: paying a canceled subscription takes the money and
  // restores nothing.
  if (hasEnded(subscription.status)) {
    return fail(409, 'This subscription has already been canceled.', { state: 'canceled' });
  }

  const intent = await stripe.setupIntents.retrieve(setupIntentId).catch((err) => {
    if (err instanceof Stripe.errors.StripeInvalidRequestError) return null;
    throw err;
  });
  const intentCustomer =
    typeof intent?.customer === 'string' ? intent.customer : intent?.customer?.id;
  const card =
    typeof intent?.payment_method === 'string' ? intent.payment_method : intent?.payment_method?.id;
  if (!intent || intentCustomer !== customerId) return fail(404, 'Card setup not found.');
  if (intent.status !== 'succeeded' || !card) {
    return fail(400, 'Your card has not been confirmed yet. Please try again.');
  }

  await stripe.customers.update(customerId, {
    invoice_settings: { default_payment_method: card },
  });
  await stripe.subscriptions.update(subscription.id, { default_payment_method: card });

  const invoice = await findOpenInvoice(stripe, subscription.id);
  if (invoice) {
    try {
      // The member is here to approve the charge, so it is on-session.
      await stripe.invoices.pay(invoice.id!, { payment_method: card, off_session: false });
    } catch (err) {
      const latest = await stripe.invoices.retrieve(invoice.id!, {
        expand: ['confirmation_secret'],
      });
      // Stripe's own retry, or a double click, can pay it first.
      if (latest.status !== 'paid') {
        if (!(err instanceof Stripe.errors.StripeCardError)) throw err;
        const clientSecret = latest.confirmation_secret?.client_secret;
        if (err.code === 'invoice_payment_intent_requires_action' && clientSecret) {
          return NextResponse.json({ success: true, state: 'requires_action', clientSecret });
        }
        return fail(402, err.message);
      }
    }
  }

  const { status } = invoice
    ? await stripe.subscriptions.retrieve(subscription.id)
    : subscription;
  return NextResponse.json({
    success: true,
    state: 'done',
    paid: !!invoice,
    active: status === 'active' || status === 'trialing',
  });
});
