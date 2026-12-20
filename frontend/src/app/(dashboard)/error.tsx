"use client";

import { ErrorPanel } from "@/components/ui/error-panel";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorPanel
      title="Something went wrong"
      message="An unexpected error occurred. Please try again."
      digest={error.digest}
      reset={reset}
      buttonLabel="Try again"
    />
  );
}
