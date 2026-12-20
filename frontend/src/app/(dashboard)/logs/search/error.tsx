"use client";

import { ErrorPanel } from "@/components/ui/error-panel";

export default function SearchError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorPanel
      title="Failed to load search"
      message="Could not connect to the log backend. Check that the API is running."
      digest={error.digest}
      reset={reset}
    />
  );
}
