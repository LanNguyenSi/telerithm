import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LogAuthProvider, SHARED_VIEWS_REASON, canManageSharedViews } from "@/components/logs/log-auth-context";
import type { SavedLogView, TeamRole, TeamWithRole } from "@/types";

const mocks = vi.hoisted(() => ({
  createSavedLogView: vi.fn(),
  updateSavedLogView: vi.fn(),
  getSavedLogViews: vi.fn(),
  deleteSavedLogView: vi.fn(),
  duplicateSavedLogView: vi.fn(),
  getLogs: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>();
  return {
    BROWSER_SESSION: { via: "proxy" },
    createSavedLogView: mocks.createSavedLogView,
    updateSavedLogView: mocks.updateSavedLogView,
    getSavedLogViews: mocks.getSavedLogViews,
    deleteSavedLogView: mocks.deleteSavedLogView,
    duplicateSavedLogView: mocks.duplicateSavedLogView,
    getNaturalExplanation: vi.fn(async () => null),
    getLogs: mocks.getLogs,
    getLogFacets: vi.fn(async () => ({ facets: [] })),
    getLogHistogram: vi.fn(async () => ({ buckets: [] })),
    getLogPatterns: vi.fn(async () => ({ patterns: [] })),
    // The real error class, so the rows below can throw what request() throws
    // for an answer without a usable message.
    ApiStatusError: actual.ApiStatusError,
  };
});

vi.mock("@/hooks/use-log-search", async () => {
  const stable = {
    currentQuery: "",
    currentMode: "raw",
    currentPageToken: "",
    currentViewId: "v1",
    currentPage: 1,
    pageSize: 50,
    currentFilters: { level: "", service: "", host: "" },
    currentSourceId: "",
    currentExclusions: [],
    currentFacetSelections: [],
    currentColumns: [],
    currentTimeRange: { startTime: "2026-01-01T00:00:00Z", endTime: "2026-01-01T01:00:00Z" },
    currentTimeMode: "rel",
    currentRelativeDuration: "1h",
    currentRefresh: "off",
    currentShareAbsoluteTime: false,
    currentSort: { sortBy: "timestamp", sortDirection: "desc" },
    currentDefinition: { filters: [] },
    fallbackRange: { startTime: "2026-01-01T00:00:00Z", endTime: "2026-01-01T01:00:00Z" },
    updateSearch: vi.fn(),
  };
  return {
    DEFAULT_RELATIVE_DURATION: "1h",
    DEFAULT_PAGE_SIZE: 50,
    DEFAULT_SORT: { sortBy: "timestamp", sortDirection: "desc" },
    FACET_FIELDS: [],
    useLogSearch: () => stable,
  };
});

// Child panels that are irrelevant to the sharing controls are stubbed.
vi.mock("@/components/logs/facet-sidebar", () => ({ FacetSidebar: () => null }));
vi.mock("@/components/logs/field-explorer", () => ({ FieldExplorer: () => null }));
vi.mock("@/components/logs/histogram-strip", () => ({ HistogramStrip: () => null }));
vi.mock("@/components/logs/pattern-table", () => ({ PatternTable: () => null }));
vi.mock("@/components/logs/log-table", () => ({ LogTable: () => null }));
vi.mock("@/components/logs/search-panel", () => ({ SearchPanel: () => null }));

import { SearchScreen } from "@/app/(dashboard)/logs/search/screen";
import { ApiStatusError } from "@/lib/api/client";

const view = {
  id: "v1",
  name: "Errors",
  isShared: false,
  isDefault: false,
  definition: { filters: [] },
} as unknown as SavedLogView;

function renderScreen(role: TeamRole | undefined) {
  const team = { id: "team-1", name: "T", role } as unknown as TeamWithRole;
  render(
    <LogAuthProvider value={{ team }}>
      <SearchScreen />
    </LogAuthProvider>,
  );
}

beforeEach(() => {
  mocks.getSavedLogViews.mockResolvedValue({ views: [view] });
  mocks.createSavedLogView.mockResolvedValue({ view });
  mocks.updateSavedLogView.mockResolvedValue({ view });
  mocks.deleteSavedLogView.mockReset();
  mocks.duplicateSavedLogView.mockReset();
  mocks.getLogs.mockResolvedValue({
    logs: [],
    total: 0,
    executionTimeMs: 1,
    requestId: "r",
    partial: false,
    nextPageToken: undefined,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function openSaveDialog() {
  const save = await screen.findByRole("button", { name: "Save New" });
  fireEvent.click(save);
  await screen.findByLabelText("Share with team");
}

describe.each(["OWNER", "ADMIN"] as const)("SearchScreen sharing controls for %s", (role) => {
  it("keeps Set Default enabled and lets the save dialog request shared and default", async () => {
    renderScreen(role);
    const setDefault = await screen.findByRole("button", { name: "Set Default" });
    expect(setDefault).toBeEnabled();
    fireEvent.click(setDefault);
    await waitFor(() =>
      expect(mocks.updateSavedLogView).toHaveBeenCalledWith("v1", "team-1", { via: "proxy" }, { isDefault: true }),
    );

    await openSaveDialog();
    expect(screen.getByLabelText("Share with team")).toBeEnabled();
    fireEvent.click(screen.getByLabelText("Share with team"));
    fireEvent.click(screen.getByLabelText("Set as default view"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.createSavedLogView).toHaveBeenCalledTimes(1));
    expect(mocks.createSavedLogView.mock.calls[0][1]).toMatchObject({ isShared: true, isDefault: true });
  });
});

describe.each(["MEMBER", "VIEWER", undefined] as const)("SearchScreen sharing controls for role %s", (role) => {
  it("disables Set Default with a visible, described reason and never calls the backend", async () => {
    renderScreen(role);
    const setDefault = await screen.findByRole("button", { name: "Set Default" });
    expect(setDefault).toBeDisabled();
    const hint = screen.getByText(SHARED_VIEWS_REASON);
    expect(setDefault.getAttribute("aria-describedby")).toBe(hint.id);
    expect(hint).toHaveTextContent("Only team owners and admins can share views or set them as the default.");
    fireEvent.click(setDefault);
    expect(mocks.updateSavedLogView).not.toHaveBeenCalled();
  });

  it("disables the dialog share and default options and saves a private view", async () => {
    renderScreen(role);
    await openSaveDialog();
    expect(screen.getByLabelText("Share with team")).toBeDisabled();
    expect(screen.getByLabelText("Set as default view")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.createSavedLogView).toHaveBeenCalledTimes(1));
    expect(mocks.createSavedLogView.mock.calls[0][1]).toMatchObject({ isShared: false, isDefault: false });
  });
});

const sharedView = {
  id: "v1",
  name: "Shared errors",
  isShared: true,
  isDefault: false,
  definition: { filters: [] },
} as unknown as SavedLogView;

describe.each(["OWNER", "ADMIN", "MEMBER", "VIEWER"] as const)("SearchScreen manage controls for %s", (role) => {
  it("gates Overwrite/Rename/Delete with the reason on a shared selected view", async () => {
    mocks.getSavedLogViews.mockResolvedValue({ views: [sharedView] });
    renderScreen(role);
    const buttons = await Promise.all(
      (["Overwrite", "Rename", "Delete"] as const).map((name) => screen.findByRole("button", { name })),
    );
    const locked = !canManageSharedViews(role);
    for (const button of buttons) {
      if (locked) {
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute("title", SHARED_VIEWS_REASON);
      } else {
        expect(button).toBeEnabled();
      }
    }
    expect(mocks.updateSavedLogView).not.toHaveBeenCalled();
  });
});

describe("SearchScreen saved-view dialogs", () => {
  // Every flow of the toolbar opens a dialog; none of them may speak German.
  it.each([
    { button: "Save New", title: "Save view", description: "Set the name and options for the view.", confirm: "Save" },
    { button: "Overwrite", title: 'Overwrite "Errors"?', description: "The current definition of this view will be replaced.", confirm: "Confirm" },
    { button: "Duplicate", title: "Name for the copy", description: undefined, confirm: "Save" },
    { button: "Rename", title: "New name", description: undefined, confirm: "Save" },
    { button: "Delete", title: 'Delete "Errors"?', description: "This view will be deleted permanently.", confirm: "Confirm" },
  ])("shows the $button dialog in English", async ({ button, title, description, confirm }) => {
    renderScreen("OWNER");
    fireEvent.click(await screen.findByRole("button", { name: button }));
    const dialog = await screen.findByRole("dialog", { name: title });
    if (description) expect(dialog).toHaveAccessibleDescription(description);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: confirm })).toBeInTheDocument();
  });

  it("offers an English-formatted default name in Save New", async () => {
    renderScreen("OWNER");
    await openSaveDialog();
    const input = within(screen.getByRole("dialog")).getByPlaceholderText("View name") as HTMLInputElement;
    expect(input.value).toMatch(/^View \d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2}:\d{2}\s(AM|PM)$/);
  });
});

describe("SearchScreen failed saved-view actions", () => {
  async function confirmDialog() {
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  }
  const actions = {
    save: async () => {
      await openSaveDialog();
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    },
    overwrite: async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Overwrite" }));
      await confirmDialog();
    },
    duplicate: async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Duplicate" }));
      fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    },
    rename: async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    },
    delete: async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
      await confirmDialog();
    },
    setDefault: async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Set Default" }));
    },
    // The load failure surfaces on its own; nothing to click.
    load: async () => {},
    // A failed results load surfaces on its own in its own alert.
    results: async () => {},
  };

  const sav = (m: ReturnType<typeof vi.fn>, err: unknown) => () => m.mockRejectedValue(err);
  const TYPE = new TypeError("x is undefined");
  const generic = (action: string) => `Could not ${action}. Please try again.`;

  // An API failure arrives as a plain Error carrying the server's message and
  // is shown after the action. Anything else (a TypeError from a malformed
  // response, a SyntaxError from a non-JSON answer, a failed fetch, an empty
  // message) must not leak its JS message and falls back to the generic text;
  // so does the ApiStatusError request() throws for an answer that carries no
  // message beyond the status line.
  it.each([
    { name: "save, API error", action: "save", setup: sav(mocks.createSavedLogView, new Error("A view with this name already exists")), expected: "Could not save the view: A view with this name already exists" },
    { name: "save, answer without view", action: "save", setup: () => mocks.createSavedLogView.mockResolvedValue({ ok: true }), expected: generic("save the view") },
    { name: "save, failed fetch", action: "save", setup: sav(mocks.createSavedLogView, new TypeError("Failed to fetch")), expected: generic("save the view") },
    { name: "save, non-JSON answer", action: "save", setup: sav(mocks.createSavedLogView, new SyntaxError("Unexpected token < in JSON")), expected: generic("save the view") },
    { name: "save, empty message", action: "save", setup: sav(mocks.createSavedLogView, new Error("")), expected: generic("save the view") },
    { name: "save, whitespace-only message", action: "save", setup: sav(mocks.createSavedLogView, new Error("  \n ")), expected: generic("save the view") },
    { name: "overwrite, status-only answer", action: "overwrite", setup: sav(mocks.updateSavedLogView, new ApiStatusError(403)), expected: generic("overwrite the view") },
    { name: "overwrite, TypeError", action: "overwrite", setup: sav(mocks.updateSavedLogView, TYPE), expected: generic("overwrite the view") },
    { name: "duplicate, TypeError", action: "duplicate", setup: sav(mocks.duplicateSavedLogView, TYPE), expected: generic("duplicate the view") },
    { name: "rename, TypeError", action: "rename", setup: sav(mocks.updateSavedLogView, TYPE), expected: generic("rename the view") },
    { name: "set default, status-only answer", action: "setDefault", setup: sav(mocks.updateSavedLogView, new ApiStatusError(500)), expected: generic("set the default view") },
    { name: "set default, TypeError", action: "setDefault", setup: sav(mocks.updateSavedLogView, TYPE), expected: generic("set the default view") },
    { name: "delete, API error", action: "delete", setup: sav(mocks.deleteSavedLogView, new Error("View not found")), expected: "Could not delete the view: View not found" },
    { name: "delete, TypeError", action: "delete", setup: sav(mocks.deleteSavedLogView, TYPE), expected: generic("delete the view") },
    { name: "load, status-only answer", action: "load", setup: sav(mocks.getSavedLogViews, new ApiStatusError(500)), expected: generic("load saved views") },
    { name: "load, TypeError", action: "load", setup: sav(mocks.getSavedLogViews, TYPE), expected: generic("load saved views") },
    { name: "results, API error", action: "results", setup: sav(mocks.getLogs, new Error("Search backend unavailable")), expected: "Could not load logs: Search backend unavailable" },
    { name: "results, TypeError", action: "results", setup: sav(mocks.getLogs, TYPE), expected: generic("load logs") },
    { name: "results, empty message", action: "results", setup: sav(mocks.getLogs, new Error("")), expected: generic("load logs") },
  ] as const)("announces a readable message: $name", async ({ action, setup, expected }) => {
    setup();
    renderScreen("OWNER");
    await actions[action]();
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });

  it("keeps the results error as an alert and recovers on Retry", async () => {
    mocks.getLogs.mockRejectedValueOnce(new Error("boom"));
    renderScreen("OWNER");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load logs: boom");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mocks.getLogs).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});
