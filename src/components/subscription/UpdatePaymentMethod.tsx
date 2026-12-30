'use client';

import { useCallback, useEffect, useState } from 'react';
import { Elements, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
import { AlertCircle, ArrowRight, CreditCard, Loader2, X } from 'lucide-react';
import { supabase } from '@/utils/supabaseClient';
import { getStripePromise, StripeEmbeddedCheckout } from '@/components/checkout/StripeEmbeddedCheckout';
import { useIsDarkTheme } from '@/hooks/useIsDarkTheme';
import type { BillingInterval, Tier } from '@/lib/subscription/tiers';

interface Props {
  initiallyOpen: boolean;
  /** Called once billing is settled and the member's access is up to date. */
  onDone: (message: string) => void;
}

type Setup =
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'ready'; clientSecret: string; amountDue: number; currency: string }
  | { state: 'canceled' };

const GENERIC_ERROR = 'Something went wrong. Please try again.';
const PRIMARY_BUTTON =
  'inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-gradient-to-r from-blue-500 to-emerald-500 hover:from-blue-600 hover:to-emerald-600 disabled:opacity-60 disabled:cursor-not-allowed text-white text-sm font-semibold rounded-xl transition-all shadow-lg shadow-blue-500/20 whitespace-nowrap';
const SECONDARY_BUTTON =
  'inline-flex items-center justify-center gap-2 px-4 py-2 border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700/50 text-sm font-medium rounded-xl transition-colors whitespace-nowrap';

async function post(path: string, body?: unknown) {
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(session?.access_token && { Authorization: `Bearer ${session.access_token}` }),
    },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && data.success === true, data };
}

/**
 * Stripe's webhook is what unlocks the account, moments after the payment.
 * Wait for it, so the member isn't sent back to a locked app.
 */
async function waitForAccess(): Promise<boolean> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return false;
  for (let i = 0; i < 15; i++) {
    const { data } = await supabase
      .from('profiles')
      .select('subscription_status')
      .eq('id', session.user.id)
      .maybeSingle();
    if (data?.subscription_status === 'ACTIVE' || data?.subscription_status === 'TRIALING') return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

const withAccessNote = (message: string, unlocked: boolean) =>
  unlocked ? message : `${message} Your access will be back within a few minutes.`;

const formatMoney = (cents: number, currency: string) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);

export function UpdatePaymentMethod({ initiallyOpen, onDone }: Props) {
  const [open, setOpen] = useState(initiallyOpen);
  const [setup, setSetup] = useState<Setup>({ state: 'loading' });
  const [error, setError] = useState<string | null>(null);
  const isDark = useIsDarkTheme();

  const load = useCallback(async () => {
    setSetup({ state: 'loading' });
    try {
      const { ok, data } = await post('/api/stripe/payment-method/setup');
      if (ok) {
        setSetup(data);
      } else {
        setError(data.error ?? GENERIC_ERROR);
        setSetup({ state: 'error' });
      }
    } catch {
      setError(GENERIC_ERROR);
      setSetup({ state: 'error' });
    }
  }, []);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  const close = () => {
    setOpen(false);
    setError(null);
  };

  /** A card setup works once, so every failed try starts a fresh one. */
  const retry = (message: string) => {
    setError(message);
    load();
  };

  return (
    <section
      aria-label="Payment method"
      className="bg-white/90 dark:bg-slate-800/50 backdrop-blur-xl rounded-2xl border border-gray-200 dark:border-slate-700/50 p-6 shadow-lg mb-6"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-start gap-3 flex-1">
          <CreditCard className="w-5 h-5 mt-0.5 text-blue-500 dark:text-blue-400 flex-shrink-0" />
          <div>
            <h3 className="text-base font-semibold text-gray-900 dark:text-white">Payment method</h3>
            <p className="text-sm text-gray-600 dark:text-slate-400">
              Replace the card we charge for your plan.
            </p>
          </div>
        </div>
        {open ? (
          <button type="button" onClick={close} aria-label="Close" className="self-end sm:self-auto p-2 rounded-lg text-gray-500 hover:text-gray-700 dark:text-slate-400 dark:hover:text-white">
            <X className="w-5 h-5" />
          </button>
        ) : (
          <button type="button" onClick={() => setOpen(true)} className={SECONDARY_BUTTON}>
            Update payment method
          </button>
        )}
      </div>

      {open && (
        <div className="mt-6">
          {error && (
            <div role="alert" className="mb-4 rounded-xl p-4 flex items-start gap-3 bg-red-50 dark:bg-red-900/20 border border-red-400 dark:border-red-500/50">
              <AlertCircle className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
              <p className="text-sm text-red-700 dark:text-red-300">{error}</p>
            </div>
          )}

          {setup.state === 'loading' && (
            <div className="py-10 flex justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
            </div>
          )}

          {setup.state === 'error' && (
            <button type="button" onClick={() => { setError(null); load(); }} className={SECONDARY_BUTTON}>
              Try again
            </button>
          )}

          {setup.state === 'ready' && (
            <Elements
              key={setup.clientSecret}
              stripe={getStripePromise()}
              options={{ clientSecret: setup.clientSecret, appearance: { theme: isDark ? 'night' : 'stripe' } }}
            >
              <CardForm
                amountDue={setup.amountDue}
                currency={setup.currency}
                onRetry={retry}
                onCanceled={() => { setError(null); setSetup({ state: 'canceled' }); }}
                onDone={onDone}
              />
            </Elements>
          )}

          {setup.state === 'canceled' && <ChooseNewPlan onDone={onDone} />}
        </div>
      )}
    </section>
  );
}

function CardForm({ amountDue, currency, onRetry, onCanceled, onDone }: {
  amountDue: number;
  currency: string;
  onRetry: (message: string) => void;
  onCanceled: () => void;
  onDone: (message: string) => void;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [saving, setSaving] = useState(false);
  const [ready, setReady] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!stripe || !elements) return;
    setSaving(true);
    setCardError(null);

    try {
      const saved = await stripe.confirmSetup({
        elements,
        redirect: 'if_required',
        confirmParams: { return_url: `${window.location.origin}/subscription` },
      });
      if (saved.error) {
        // Nothing was saved, so the same form can be corrected and resent.
        setCardError(saved.error.message ?? GENERIC_ERROR);
        setSaving(false);
        return;
      }

      const body = { setupIntentId: saved.setupIntent.id };
      let result = await post('/api/stripe/payment-method', body);
      let approvedCharge = false;

      if (result.ok && result.data.state === 'requires_action') {
        const approval = await stripe.handleNextAction({ clientSecret: result.data.clientSecret });
        if (approval.error) {
          onRetry(approval.error.message ?? GENERIC_ERROR);
          return;
        }
        // The charge completes on approval, so the next call finds nothing owed.
        approvedCharge = true;
        result = await post('/api/stripe/payment-method', body);
      }

      if (result.data.state === 'canceled') {
        onCanceled();
        return;
      }
      if (!result.ok || result.data.state !== 'done') {
        onRetry(result.data.error ?? GENERIC_ERROR);
        return;
      }

      const message = result.data.paid || approvedCharge
        ? 'Your card is updated and your payment went through.'
        : 'Your card is updated.';
      if (!result.data.active) {
        onDone(`${message} Your plan isn't active yet. Please contact support@bloomengine.ai.`);
        return;
      }
      onDone(withAccessNote(message, await waitForAccess()));
    } catch {
      onRetry(GENERIC_ERROR);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {amountDue > 0 && (
        <p className="text-sm text-gray-700 dark:text-slate-300">
          You have an unpaid balance of <strong>{formatMoney(amountDue, currency)}</strong>. We&apos;ll
          charge it to your new card when you save.
        </p>
      )}
      {/* Link would add a "Bank" option to a card-only form. */}
      <PaymentElement options={{ layout: 'tabs', wallets: { link: 'never' } }} onReady={() => setReady(true)} />
      {cardError && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">{cardError}</p>
      )}
      <button type="submit" disabled={!ready || saving} className={PRIMARY_BUTTON}>
        {saving && <Loader2 className="w-4 h-4 animate-spin" />}
        {saving
          ? 'Saving…'
          : amountDue > 0
            ? `Save card and pay ${formatMoney(amountDue, currency)}`
            : 'Save card'}
      </button>
    </form>
  );
}

// Same prices as the cards on /plans. Checkout shows the amount Stripe will charge.
const PLANS: { tier: Tier; billingInterval: BillingInterval; name: string; price: string }[] = [
  { tier: 'core', billingInterval: 'monthly', name: 'Core', price: '$39 / month' },
  { tier: 'core', billingInterval: 'yearly', name: 'Core', price: '$384 / year' },
  { tier: 'pro', billingInterval: 'monthly', name: 'Pro', price: '$99 / month' },
  { tier: 'pro', billingInterval: 'yearly', name: 'Pro', price: '$948 / year' },
];

function ChooseNewPlan({ onDone }: { onDone: (message: string) => void }) {
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (tier: Tier, billingInterval: BillingInterval) => {
    setStarting(true);
    setError(null);
    try {
      const { ok, data } = await post('/api/stripe/resubscribe', { tier, billingInterval });
      if (ok) setClientSecret(data.clientSecret);
      else setError(data.error ?? GENERIC_ERROR);
    } catch {
      setError(GENERIC_ERROR);
    }
    setStarting(false);
  };

  const fetchClientSecret = useCallback(async () => clientSecret!, [clientSecret]);
  const finish = useCallback(async () => {
    setFinishing(true);
    onDone(withAccessNote('Welcome back! Your new plan is active.', await waitForAccess()));
  }, [onDone]);

  if (finishing) {
    return (
      <div className="py-10 flex justify-center items-center gap-3 text-sm text-gray-600 dark:text-slate-400">
        <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
        Setting up your plan…
      </div>
    );
  }
  if (clientSecret) {
    return <StripeEmbeddedCheckout fetchClientSecret={fetchClientSecret} onComplete={finish} />;
  }

  return (
    <div>
      <h4 className="font-semibold text-gray-900 dark:text-white">Your subscription has ended</h4>
      <p className="mt-1 mb-4 text-sm text-gray-600 dark:text-slate-400">
        It was canceled, so a new card can&apos;t restart it. Choose a plan to pick up where you left
        off. Your work is saved, and billing starts today.
      </p>
      {error && <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        {PLANS.map((plan) => (
          <button
            key={`${plan.tier}-${plan.billingInterval}`}
            type="button"
            disabled={starting}
            onClick={() => start(plan.tier, plan.billingInterval)}
            className="flex items-center justify-between gap-3 p-4 text-left rounded-xl border border-gray-200 dark:border-slate-600 hover:border-blue-500 dark:hover:border-blue-400 disabled:opacity-60 transition-colors"
          >
            <span>
              <span className="block font-semibold text-gray-900 dark:text-white">{plan.name}</span>
              <span className="text-sm text-gray-600 dark:text-slate-400">{plan.price}</span>
            </span>
            <ArrowRight className="w-4 h-4 text-gray-400" />
          </button>
        ))}
      </div>
    </div>
  );
}
