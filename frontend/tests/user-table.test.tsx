import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  addAdminUserToTeam: vi.fn(),
  approveAdminUser: vi.fn(),
  removeAdminUserFromTeam: vi.fn(),
}));

vi.mock("@/lib/api/client", () => ({
  BROWSER_SESSION: { via: "proxy" },
  addAdminUserToTeam: mocks.addAdminUserToTeam,
  approveAdminUser: mocks.approveAdminUser,
  removeAdminUserFromTeam: mocks.removeAdminUserFromTeam,
}));
vi.mock("@/components/admin/add-to-team-modal", () => ({
  AddToTeamModal: ({
    open,
    onSubmit,
  }: {
    open: boolean;
    onSubmit: (payload: { teamId: string; role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER" }) => void;
  }) =>
    open ? (
      <button type="button" onClick={() => onSubmit({ teamId: "t1", role: "MEMBER" })}>
        Modal submit
      </button>
    ) : null,
}));

import { UserTable } from "@/components/admin/user-table";
import type { AdminUser, Team } from "@/types";

const team = { id: "t1", name: "Platform Operations", slug: "platform-ops", createdAt: "2026-01-01T00:00:00.000Z" };
const user: AdminUser = {
  id: "u1",
  email: "ada@example.test",
  name: "Ada Lovelace",
  role: "USER",
  status: "ACTIVE",
  createdAt: "2026-01-05T00:00:00.000Z",
  teams: [{ id: "t1", name: "Platform Operations", slug: "platform-ops", role: "MEMBER", joinedAt: "2026-01-06T00:00:00.000Z" }],
};

function renderTable() {
  return render(<UserTable initialUsers={[user]} teams={[{ ...team, memberCount: 1 }] as Array<Team & { memberCount: number }>} />);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("UserTable: Approve button contrast", () => {
  it("uses the slate primary pattern with a dark flip, not white on the signal colour", () => {
    render(
      <UserTable
        initialUsers={[{ ...user, status: "PENDING" }]}
        teams={[{ ...team, memberCount: 1 }] as Array<Team & { memberCount: number }>}
       
      />,
    );
    const button = screen.getByRole("button", { name: "Approve" });
    expect(button.className).toContain("bg-slate-950");
    expect(button.className).toContain("dark:bg-white");
    expect(button.className).not.toContain("bg-signal");
  });
});

describe("UserTable: Remove is a 24x24 target (WCAG 2.5.8)", () => {
  it("gives the Remove button min-h-6 and min-w-6 sizing classes", () => {
    renderTable();
    const button = screen.getByRole("button", { name: "Remove" });
    expect(button.className).toContain("min-h-6");
    expect(button.className).toContain("min-w-6");
  });
});

describe("UserTable: removing a team member asks for confirmation first", () => {
  it("opens a confirm dialog naming the user and the team instead of removing directly", async () => {
    renderTable();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Remove Ada Lovelace from Platform Operations\?/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Ada Lovelace will lose member access to the Platform Operations team/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Remove" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(mocks.removeAdminUserFromTeam).not.toHaveBeenCalled();
  });

  it("does not call the API on cancel and keeps the member listed", async () => {
    renderTable();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.removeAdminUserFromTeam).not.toHaveBeenCalled();
    expect(screen.getByText("Platform Operations")).toBeInTheDocument();
  });

  it("calls the API once on confirm", async () => {
    mocks.removeAdminUserFromTeam.mockResolvedValue(undefined);
    renderTable();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(mocks.removeAdminUserFromTeam).toHaveBeenCalledTimes(1));
    expect(mocks.removeAdminUserFromTeam).toHaveBeenCalledWith("u1", "t1", { via: "proxy" });
  });
});

describe("UserTable: failed actions name the action", () => {
  const flows: Record<string, (rejection: unknown) => void> = {
    approve: (rejection) => {
      mocks.approveAdminUser.mockRejectedValue(rejection);
      render(
        <UserTable
          initialUsers={[{ ...user, status: "PENDING" }]}
          teams={[{ ...team, memberCount: 1 }] as Array<Team & { memberCount: number }>}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    },
    addToTeam: (rejection) => {
      mocks.addAdminUserToTeam.mockRejectedValue(rejection);
      renderTable();
      fireEvent.click(screen.getByRole("button", { name: "Add to team" }));
      fireEvent.click(screen.getByRole("button", { name: "Modal submit" }));
    },
    removeFromTeam: (rejection) => {
      mocks.removeAdminUserFromTeam.mockRejectedValue(rejection);
      renderTable();
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
      const dialog = screen.getByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    },
  };

  it.each([
    { name: "approve, server message", action: "approve", rejection: new Error("Only pending users can be approved"), expected: "Could not approve the user: Only pending users can be approved" },
    { name: "approve, failed fetch", action: "approve", rejection: new TypeError("Failed to fetch"), expected: "Could not approve the user. Please try again." },
    { name: "add to team, server message", action: "addToTeam", rejection: new Error("Team not found"), expected: "Could not add the user to the team: Team not found" },
    { name: "add to team, failed fetch", action: "addToTeam", rejection: new TypeError("Failed to fetch"), expected: "Could not add the user to the team. Please try again." },
    { name: "remove from team, server message", action: "removeFromTeam", rejection: new Error("Membership not found"), expected: "Could not remove the user from the team: Membership not found" },
    { name: "remove from team, failed fetch", action: "removeFromTeam", rejection: new TypeError("Failed to fetch"), expected: "Could not remove the user from the team. Please try again." },
  ] as const)("shows $name", async ({ action, rejection, expected }) => {
    flows[action](rejection);
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });

  it("shows the retry text and keeps the table when the approve answer carries no user", async () => {
    mocks.approveAdminUser.mockResolvedValue({});
    render(
      <UserTable
        initialUsers={[{ ...user, status: "PENDING" }]}
        teams={[{ ...team, memberCount: 1 }] as Array<Team & { memberCount: number }>}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not approve the user. Please try again.");
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
  });
});
