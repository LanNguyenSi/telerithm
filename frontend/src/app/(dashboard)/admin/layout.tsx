import type { PropsWithChildren } from "react";
import { requireAdmin } from "@/lib/auth/guard";

// The role check stands here, above every loading boundary of this route: below
// one, Next.js has already started to send a 200 when the redirect is thrown.
// Do not add a loading.tsx above this layout ((dashboard)/loading.tsx or
// app/loading.tsx); the start page keeps its own in the (home) group. A layout
// does not run again on client navigation inside it, so the page checks the
// role too.
export default async function AdminLayout({ children }: PropsWithChildren) {
  await requireAdmin();
  return children;
}
