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

  let users: Awaited<ReturnType<typeof getAdminUsers>>["users"];
  let teams: Awaited<ReturnType<typeof getAdminTeams>>["teams"];
  try {
    const [userList, teamList] = await Promise.all([getAdminUsers(token), getAdminTeams(token)]);
    users = userList.users;
    teams = teamList.teams;
  } catch (error) {
    // A missing permission is the only list failure that sends the person
    // away: 401 and 403 go to /. Every other failure (a 5xx answer or no
    // connection) is rethrown so the app error page shows its retry button.
    const status = apiErrorStatus(error);
    if (status === 401 || status === 403) redirect("/");
    throw error;
  }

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
