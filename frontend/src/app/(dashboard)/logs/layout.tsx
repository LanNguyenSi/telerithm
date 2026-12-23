import { Suspense, type PropsWithChildren } from "react";
import HomeLoading from "@/app/(dashboard)/(home)/loading";
import { requireAuth } from "@/lib/auth/guard";
import { LogAuthShell } from "./log-auth-shell";

export const dynamic = "force-dynamic";

async function LogsFrame({ children }: PropsWithChildren) {
  const { team } = await requireAuth();

  return <LogAuthShell team={team}>{children}</LogAuthShell>;
}

// What shows while the team lookup waits. The boundary stands here because no
// loading.tsx may stand above /admin (see admin/layout.tsx).
export default function LogsLayout({ children }: PropsWithChildren) {
  return (
    <Suspense fallback={<HomeLoading />}>
      <LogsFrame>{children}</LogsFrame>
    </Suspense>
  );
}
