'use client';

import { useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, X } from 'lucide-react';
import { UPDATE_PAYMENT_HREF } from '@/lib/subscription/paths';

/** Warns a member whose payment failed, while they still have access. */
const PaymentGraceBanner = ({ endsAt }: { endsAt: Date }) => {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;

  const date = endsAt.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });

  return (
    <div
      role="status"
      className="fixed bottom-4 left-4 right-4 sm:left-1/2 sm:right-auto sm:w-full sm:max-w-xl sm:-translate-x-1/2 z-[9000] flex items-start gap-3 rounded-xl border border-amber-500/50 bg-white dark:bg-slate-800 p-4 shadow-2xl"
    >
      <AlertTriangle className="w-5 h-5 mt-0.5 shrink-0 text-amber-500" />
      <p className="flex-1 text-sm text-gray-700 dark:text-slate-200">
        Your last payment didn&apos;t go through. You have full access until {date}.{' '}
        <Link
          href={UPDATE_PAYMENT_HREF}
          className="font-medium text-blue-600 dark:text-blue-400 hover:underline"
        >
          Update your card
        </Link>
      </p>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss"
        className="shrink-0 text-gray-400 hover:text-gray-600 dark:hover:text-white"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
};

export default PaymentGraceBanner;
