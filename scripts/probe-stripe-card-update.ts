/**
 * Probe: how Stripe behaves when a member replaces a failed card.
 * Findings: docs/stripe-card-update-probe-2026-12-30.md
 *
 *   npx tsx scripts/probe-stripe-card-update.ts [path/to/.env.local]
 *
 * TEST MODE ONLY. Creates throwaway customers with no name or email (test
 * mode forwards invoice.payment_failed to a CRM) and deletes them at the end.
 */
import * as fs from 'fs';
import Stripe from 'stripe';

const envFile = process.argv[2] ?? '.env.local';
const key = fs.readFileSync(envFile, 'utf8').match(/^STRIPE_SECRET_KEY=["']?(sk_test_[^"'\s]+)/m)?.[1];
if (!key) throw new Error(`No sk_test_ key in ${envFile}`);
const stripe = new Stripe(key, { timeout: 20_000 });
const made: string[] = [];

const errInfo = (e: any) => ({
  type: e.type, code: e.code, decline_code: e.decline_code, http: e.statusCode, message: e.message,
});
const attempt = async (fn: () => Promise<any>) => fn().then((ok) => ({ ok }), (e) => ({ error: errInfo(e) })) as any;

/** A member whose trial just ended on a card that declines. */
async function pastDue(price: string) {
  const customer = await stripe.customers.create({ metadata: { probe: 'card-update' } });
  made.push(customer.id);
  const bad = await stripe.paymentMethods.attach('pm_card_chargeCustomerFail', { customer: customer.id });
  const sub = await stripe.subscriptions.create({
    customer: customer.id, items: [{ price }], default_payment_method: bad.id, trial_period_days: 7,
  });
  const failed = await stripe.subscriptions.update(sub.id, { trial_end: 'now', payment_behavior: 'allow_incomplete' });
  const invoice = failed.latest_invoice as string;
  const { status } = await stripe.invoices.retrieve(invoice);
  if (failed.status !== 'past_due' || status !== 'open') throw new Error(`setup: sub ${failed.status}, invoice ${status}`);
  return { customer: customer.id, sub: sub.id, status: failed.status, invoice };
}

/** What Stripe.js confirmSetup does, for a test card. */
async function saveCard(customer: string, pm: string) {
  const si = await stripe.setupIntents.create({
    customer, usage: 'off_session', allowed_payment_method_types: ['card'],
  } as Stripe.SetupIntentCreateParams);
  const done = await stripe.setupIntents.confirm(si.id, { payment_method: pm });
  return { types: si.payment_method_types, status: done.status, pm: done.payment_method as string };
}
const useCard = async (m: { customer: string; sub: string }, pm: string) => {
  await stripe.customers.update(m.customer, { invoice_settings: { default_payment_method: pm } });
  await stripe.subscriptions.update(m.sub, { default_payment_method: pm });
};

async function main() {
  const prices = await stripe.prices.list({ active: true, limit: 100, expand: ['data.product'] });
  const price = prices.data.find((p) => (p.product as Stripe.Product).name === 'BloomEngine Core' && p.recurring?.interval === 'month')!.id;

  const scenarios: Record<string, () => Promise<any>> = {
    'good card pays the open invoice': async () => {
      const m = await pastDue(price);
      const inv = await stripe.invoices.retrieve(m.invoice);
      const card = await saveCard(m.customer, 'pm_card_visa');
      await useCard(m, card.pm);
      const afterDefault = await stripe.subscriptions.retrieve(m.sub);
      const paid = await stripe.invoices.pay(m.invoice, { payment_method: card.pm, off_session: false });
      const after = await stripe.subscriptions.retrieve(m.sub);
      return {
        start: m.status, invoice: { status: inv.status, amount_remaining: inv.amount_remaining },
        card, statusAfterDefaultOnly: afterDefault.status, paid: paid.status, end: after.status,
        payAgain: await attempt(() => stripe.invoices.pay(m.invoice, { payment_method: card.pm })),
      };
    },
    'new card declines': async () => {
      const m = await pastDue(price);
      const card = await saveCard(m.customer, 'pm_card_chargeCustomerFail');
      await useCard(m, card.pm);
      return {
        setup: card.status,
        pay: await attempt(() => stripe.invoices.pay(m.invoice, { payment_method: card.pm, off_session: false })),
        invoice: (await stripe.invoices.retrieve(m.invoice)).status,
        sub: (await stripe.subscriptions.retrieve(m.sub)).status,
      };
    },
    'new card needs 3DS on the charge': async () => {
      const m = await pastDue(price);
      const pm = await stripe.paymentMethods.attach('pm_card_authenticationRequired', { customer: m.customer });
      await useCard(m, pm.id);
      const pay = await attempt(() => stripe.invoices.pay(m.invoice, { payment_method: pm.id, off_session: false }));
      const inv = await stripe.invoices.retrieve(m.invoice, { expand: ['confirmation_secret', 'payments.data.payment.payment_intent'] });
      const pi = inv.payments?.data[0]?.payment.payment_intent as Stripe.PaymentIntent;
      return {
        pay, invoice: inv.status, payment_intent: { status: pi.status, pm_is_new_card: pi.payment_method === pm.id },
        confirmation_secret: { type: inv.confirmation_secret?.type, matches_pi: inv.confirmation_secret?.client_secret === pi.client_secret },
      };
    },
    'canceled subscription': async () => {
      const m = await pastDue(price);
      const gone = await stripe.subscriptions.cancel(m.sub);
      const inv = await stripe.invoices.retrieve(m.invoice);
      const card = await saveCard(m.customer, 'pm_card_visa');
      return {
        status: gone.status, invoice: { status: inv.status, auto_advance: inv.auto_advance },
        setDefault: await attempt(() => stripe.subscriptions.update(m.sub, { default_payment_method: card.pm })),
        payThenStatus: await attempt(async () => {
          const p = await stripe.invoices.pay(m.invoice, { payment_method: card.pm });
          return { invoice: p.status, sub: (await stripe.subscriptions.retrieve(m.sub)).status };
        }),
      };
    },
    'other people\'s ids': async () => attempt(() => stripe.setupIntents.retrieve('seti_does_not_exist')),
  };
  try {
    await Promise.all(Object.entries(scenarios).map(async ([name, run]) => {
      const out = await attempt(run);
      console.log(`\n## ${name}\n${JSON.stringify(out.ok ?? out, null, 1)}`);
    }));
  } finally {
    await Promise.all(made.map((id) => stripe.customers.del(id)));
    console.log(`\ndeleted ${made.length} probe customers`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
