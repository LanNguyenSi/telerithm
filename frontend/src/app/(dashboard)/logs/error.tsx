"use client";

import { ErrorPanel } from "@/components/ui/error-panel";

export default function LogsError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorPanel
      title="Failed to load logs"
      message="Could not connect to the log backend. Please check the service status."
      digest={error.digest}
      reset={reset}
    />
  );
}
