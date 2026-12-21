import type { PropsWithChildren } from "react";
import { Sidebar } from "./sidebar";
import type { SessionUser } from "@/types";

interface AppShellProps extends PropsWithChildren {
  user?: SessionUser | null;
}

export function AppShell({ children, user }: AppShellProps) {
  return (
    <div className="min-h-screen bg-paper text-ink">
      {/* First focusable element of every page: lets keyboard users skip the bars. */}
      <a
        href="#main-content"
        data-skip-link
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-md focus:bg-slate-100 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-[#0f1419]"
      >
        Skip to content
      </a>
      <Sidebar user={user} />

      {/* Main content area — offset by sidebar on desktop, by top bar on mobile */}
      <div data-app-content className="lg:pl-52">
        <main id="main-content" tabIndex={-1} className="mx-auto max-w-6xl min-[105rem]:has-[[data-wide-content]]:max-w-[100rem] px-4 py-6 pt-20 sm:px-6 lg:px-8 lg:py-8 lg:pt-8">
          {children}
        </main>
      </div>
    </div>
  );
}
