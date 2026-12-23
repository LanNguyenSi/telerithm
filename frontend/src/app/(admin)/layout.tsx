import type { PropsWithChildren } from "react";
import { AuthedShell } from "@/components/dashboard/authed-shell";
import { requireAdmin } from "@/lib/auth/guard";

// The role check stands here, above every loading boundary of these pages:
// below one, Next.js has already started to send a 200 when the redirect is
// thrown. Do not add a loading boundary above this layout (such as
// app/loading.tsx). A layout does not run again on client navigation inside
// it, so each page checks the role too.
export default async function AdminLayout({ children }: PropsWithChildren) {
  await requireAdmin();
  return <AuthedShell>{children}</AuthedShell>;
}
