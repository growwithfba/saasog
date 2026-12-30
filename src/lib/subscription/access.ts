/**
 * When does a member with an ended or unpaid subscription lose access?
 *
 * One rule, shared by the web app, its API routes and BloomLens:
 *   - only subscription_status = 'CANCELED' can ever lock. Comped, active,
 *     trialing and legacy accounts are never affected.
 *   - a failed payment keeps access for PAYMENT_GRACE_DAYS.
 *   - a cancellation keeps access until the paid period ends.
 *
 * The Stripe webhook records the cutoff in `profiles.access_ends_at`.
 * No server-only imports here: SubscriptionCheck runs this in the browser.
 */

export const PAYMENT_GRACE_DAYS = 7;
const GRACE_MS = PAYMENT_GRACE_DAYS * 24 * 60 * 60 * 1000;

/** Columns every access check must select from `profiles`. */
export type AccessFields = {
  subscription_status: string | null;
  trial_ends_at: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  access_ends_at: string | null;
};

export interface Access {
  /** open = no cutoff; ending = has access until endsAt; locked = none. */
  state: 'open' | 'ending' | 'locked';
  endsAt: Date | null;
  /** The cutoff falls before the billed period ends, i.e. it went unpaid. */
  paymentFailed: boolean;
}

const ms = (value: string | null | undefined): number | null =>
  value ? new Date(value).getTime() : null;

/**
 * The recorded cutoff. Rows canceled before `access_ends_at` existed can't
 * say why they ended, so they get the earlier of the period end and the
 * grace window counted from the period start.
 */
function cutoff(p: AccessFields): number {
  const recorded = ms(p.access_ends_at);
  if (recorded !== null) return recorded;
  const start = ms(p.current_period_start);
  const end = ms(p.current_period_end);
  if (start === null) return end ?? 0;
  return Math.min(end ?? Infinity, start + GRACE_MS);
}

export function getAccess(profile: AccessFields, now: Date = new Date()): Access {
  if (profile.subscription_status !== 'CANCELED') {
    return { state: 'open', endsAt: null, paymentFailed: false };
  }
  // A trial that was canceled early still runs to its end date.
  const endsAt = Math.max(cutoff(profile), ms(profile.trial_ends_at) ?? 0);
  const periodEnd = ms(profile.current_period_end);
  return {
    state: endsAt > now.getTime() ? 'ending' : 'locked',
    endsAt: new Date(endsAt),
    paymentFailed: periodEnd !== null && endsAt < periodEnd,
  };
}

/** The `access_ends_at` value to store for a Stripe subscription event. */
export function nextAccessEnd(input: {
  stripeStatus: string;
  periodEnd: string | null;
  canceledForNonPayment: boolean;
  existing: AccessFields | null;
  now?: Date;
}): string | null {
  const { stripeStatus, periodEnd, canceledForNonPayment, existing } = input;
  const now = input.now ?? new Date();

  if (stripeStatus === 'active' || stripeStatus === 'trialing') return null;

  // Already counting down: retries and the final give-up never extend it.
  if (existing?.subscription_status === 'CANCELED') {
    return new Date(cutoff(existing)).toISOString();
  }
  if (stripeStatus === 'past_due') {
    return new Date(now.getTime() + GRACE_MS).toISOString();
  }
  if (stripeStatus === 'canceled' && !canceledForNonPayment && periodEnd) {
    return periodEnd;
  }
  return now.toISOString();
}

/**
 * True when an old subscription ends while the member is on a newer, healthy
 * one. Applying that event would lock out a paying member.
 */
export function isStaleSubscriptionEvent(
  profile: { subscription_status: string | null; stripe_subscription_id: string | null } | null,
  subscriptionId: string,
  stripeStatus: string,
): boolean {
  if (stripeStatus === 'active' || stripeStatus === 'trialing') return false;
  if (!profile?.stripe_subscription_id) return false;
  const healthy =
    profile.subscription_status === 'ACTIVE' || profile.subscription_status === 'TRIALING';
  return healthy && profile.stripe_subscription_id !== subscriptionId;
}
