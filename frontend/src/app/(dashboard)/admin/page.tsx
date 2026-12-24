import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { UserTable } from "@/components/admin/user-table";
import { Card } from "@/components/ui/card";
import { apiErrorStatus, getAdminTeams, getAdminUsers } from "@/lib/api/client";
import { requireAdmin } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Admin" };

export default async function AdminPage() {
  const { token } = await requireAdmin();

  // Wait for both list requests: a 401 or 403 from either one sends the
  // person away, even when the other request fails first with a 5xx answer
  // or no connection. Every other failure is rethrown so the app error
  // page shows its retry button.
  const [userResult, teamResult] = await Promise.allSettled([getAdminUsers(token), getAdminTeams(token)]);
  if (userResult.status === "fulfilled" && teamResult.status === "fulfilled") {
    const users = userResult.value.users;
    const teams = teamResult.value.teams;
    return (
      <div className="space-y-4 lg:space-y-6">
        <Card>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <h1 className="text-xs uppercase tracking-[0.2em] text-muted">Admin</h1>
              <h2 className="mt-1 text-lg font-semibold text-ink">User management</h2>
            </div>
            <p className="text-sm text-muted">
              {users.length} users across {teams.length} teams
            </p>
          </div>
        </Card>

        <UserTable initialUsers={users} teams={teams} />
      </div>
    );
  }
  const failures = [userResult, teamResult].filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (
    failures.some(
      (failure) => apiErrorStatus(failure.reason) === 401 || apiErrorStatus(failure.reason) === 403,
    )
  ) {
    redirect("/");
  }
  throw failures[0].reason;
}
