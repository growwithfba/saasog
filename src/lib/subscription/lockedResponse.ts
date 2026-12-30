import { NextResponse } from 'next/server';

export const SUBSCRIPTION_LOCKED_MESSAGE =
  'Your subscription is no longer active. Contact support@bloomengine.ai to restore access.';

/** The 402 every plan-gated route returns once a member's access has ended. */
export function subscriptionLockedResponse() {
  return NextResponse.json(
    { success: false, error: SUBSCRIPTION_LOCKED_MESSAGE, code: 'SUBSCRIPTION_LOCKED' },
    { status: 402, headers: { 'Cache-Control': 'no-store' } },
  );
}
