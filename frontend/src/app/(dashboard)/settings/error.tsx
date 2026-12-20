"use client";

import { ErrorPanel } from "@/components/ui/error-panel";

export default function SettingsError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorPanel
      title="Failed to load settings"
      message="Could not fetch workspace data. Please try again."
      digest={error.digest}
      reset={reset}
    />
  );
}
