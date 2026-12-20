"use client";

import { ErrorPanel } from "@/components/ui/error-panel";

export default function LogDetailError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorPanel
      title="Failed to load log detail"
      message="Could not load the log entry."
      digest={error.digest}
      reset={reset}
    />
  );
}
