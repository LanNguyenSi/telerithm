"use client";

import { Card } from "@/components/ui/card";

/**
 * Shared body of the route error boundaries. It never renders the error's own
 * message: a server component's message is replaced by a Next.js notice about
 * omitted details in production, and a browser error carries a raw
 * JavaScript message, so neither is readable to a user. Every page shows its
 * own fixed explanation instead. When the error carries a `digest` (set for
 * errors thrown on the server), it is shown as a short reference so an
 * operator can find the matching line in the server log.
 */
export function ErrorPanel({
  title,
  message,
  digest,
  reset,
  buttonLabel = "Retry",
}: {
  title: string;
  message: string;
  digest?: string;
  reset: () => void;
  buttonLabel?: string;
}) {
  return (
    <Card>
      <div role="alert" className="flex flex-col items-center gap-4 py-12 text-center">
        <div className="rounded-full bg-danger/10 p-4">
          <svg
            aria-hidden="true"
            className="h-8 w-8 text-danger"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4.5c-.77-.833-2.694-.833-3.464 0L3.34 16.5c-.77.833.192 2.5 1.732 2.5z"
            />
          </svg>
        </div>
        <h2 className="text-lg font-semibold text-ink">{title}</h2>
        <p className="max-w-md text-sm text-muted">{message}</p>
        {digest ? (
          <p className="break-all font-mono text-xs text-muted">Reference: {digest.split("@")[0]}</p>
        ) : null}
        <button
          type="button"
          onClick={reset}
          className="mt-2 rounded-2xl bg-slate-950 px-5 py-2 text-sm font-medium text-white transition hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200"
        >
          {buttonLabel}
        </button>
      </div>
    </Card>
  );
}
