"use client";

import { ErrorPanel } from "@/components/ui/error-panel";

export default function IssuesError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorPanel
      title="Failed to load issues"
      message="Could not fetch grouped issues right now. Please try again."
      digest={error.digest}
      reset={reset}
    />
  );
}
