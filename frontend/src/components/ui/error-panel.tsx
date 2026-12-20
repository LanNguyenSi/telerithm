"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@/components/ui/card";

/**
 * Shared body of the route error boundaries. It never renders the error's own
 * message: a server component's message is replaced by a Next.js notice about
 * omitted details in production, and a browser error carries a raw
 * JavaScript message, so neither is readable to a user. Every page shows its
 * own fixed explanation instead. When the error carries a `digest` (set for
 * errors thrown on the server), it is shown as a short reference so an
 * operator can find the matching line in the server log.
 *
 * Retry does not only call the boundary's `reset`: that clears the boundary
 * state but re-renders the segment from the cache, so a failed server render
 * comes back unchanged even once the server is healthy again. The retry
 * therefore calls `reset` and `router.refresh()` inside one transition, which
 * requests the route from the server again; a browser-rendered error is
 * recovered by the same `reset`. While the retry is in flight the button is
 * disabled and says so; a segment with a `loading.tsx` shows its skeleton
 * instead. React mounts a fresh panel whenever the boundary catches an error
 * again, so after a failed retry the button is enabled and can be clicked once
 * more.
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
  const router = useRouter();
  const [, startRetry] = useTransition();
  const [retryRequested, setRetryRequested] = useState(false);

  const retry = () => {
    setRetryRequested(true);
    startRetry(() => {
      reset();
      router.refresh();
    });
  };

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
          onClick={retry}
          disabled={retryRequested}
          aria-busy={retryRequested || undefined}
          className="mt-2 rounded-2xl bg-slate-950 px-5 py-2 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200"
        >
          {retryRequested ? "Loading..." : buttonLabel}
        </button>
      </div>
    </Card>
  );
}
