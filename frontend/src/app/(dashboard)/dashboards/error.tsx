"use client";

import { ErrorPanel } from "@/components/ui/error-panel";

export default function DashboardsError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorPanel
      title="Failed to load dashboard"
      message="Could not fetch dashboard data. Please try again."
      digest={error.digest}
      reset={reset}
    />
  );
}
