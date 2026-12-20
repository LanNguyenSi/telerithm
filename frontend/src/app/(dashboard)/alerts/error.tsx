"use client";

import { ErrorPanel } from "@/components/ui/error-panel";

export default function AlertsError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorPanel
      title="Failed to load alerts"
      message="Could not fetch alert data. Please try again."
      digest={error.digest}
      reset={reset}
    />
  );
}
