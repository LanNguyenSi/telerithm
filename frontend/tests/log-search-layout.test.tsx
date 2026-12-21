import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { LogAuthProvider } from "@/components/logs/log-auth-context";
import type { TeamWithRole } from "@/types";

const mocks = vi.hoisted(() => ({
  createSavedLogView: vi.fn(),
  updateSavedLogView: vi.fn(),
  getSavedLogViews: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

vi.mock("@/lib/api/client", () => ({
  BROWSER_SESSION: { via: "proxy" },
  createSavedLogView: mocks.createSavedLogView,
  updateSavedLogView: mocks.updateSavedLogView,
  getSavedLogViews: mocks.getSavedLogViews,
  deleteSavedLogView: vi.fn(),
  duplicateSavedLogView: vi.fn(),
  getNaturalExplanation: vi.fn(async () => null),
  getLogs: vi.fn(async () => ({
    logs: [],
    total: 0,
    executionTimeMs: 1,
    requestId: "r",
    partial: false,
    nextPageToken: undefined,
  })),
  getLogFacets: vi.fn(async () => ({ facets: [] })),
  getLogHistogram: vi.fn(async () => ({ buckets: [] })),
  getLogPatterns: vi.fn(async () => ({ patterns: [] })),
}));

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

// Child panels are stubbed; only the layout wrappers of the screen are under test.
vi.mock("@/components/logs/facet-sidebar", () => ({ FacetSidebar: () => <aside data-testid="facets" /> }));
vi.mock("@/components/logs/field-explorer", () => ({ FieldExplorer: () => <aside data-testid="fields" /> }));
vi.mock("@/components/logs/histogram-strip", () => ({ HistogramStrip: () => null }));
vi.mock("@/components/logs/pattern-table", () => ({ PatternTable: () => null }));
vi.mock("@/components/logs/log-table", () => ({ LogTable: () => null }));
vi.mock("@/components/logs/search-panel", () => ({ SearchPanel: () => null }));

import { SearchScreen } from "@/app/(dashboard)/logs/search/screen";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

beforeEach(() => {
  mocks.getSavedLogViews.mockResolvedValue({ views: [] });
});

function renderScreen() {
  const team = { id: "team-1", name: "T", role: "OWNER" } as unknown as TeamWithRole;
  render(
    <LogAuthProvider value={{ team }}>
      <SearchScreen />
    </LogAuthProvider>,
  );
}

// The computed layout is verified in a real browser; jsdom only sees the class names.
describe("SearchScreen results layout", () => {
  it("uses two columns from lg and three columns only from 1680px", async () => {
    renderScreen();
    const grid = (await screen.findByTestId("facets")).parentElement as HTMLElement;
    const classes = grid.className.split(/\s+/);
    expect(classes).toContain("lg:grid-cols-[260px_minmax(0,1fr)]");
    expect(classes).toContain("min-[105rem]:grid-cols-[260px_minmax(0,1fr)_280px]");
    expect(classes).not.toContain("2xl:grid-cols-[260px_minmax(0,1fr)_280px]");
    expect(classes).not.toContain("lg:grid-cols-[260px_minmax(0,1fr)_280px]");
  });

  it("asks the app shell for a wider main, which the shell grants only from 1680px", async () => {
    renderScreen();
    const root = (await screen.findByTestId("facets")).parentElement?.parentElement as HTMLElement;
    expect(root.hasAttribute("data-wide-content")).toBe(true);
    const shell = readFileSync(join(process.cwd(), "src/components/dashboard/app-shell.tsx"), "utf8");
    expect(shell).toContain("min-[105rem]:has-[[data-wide-content]]:max-w-[100rem]");
  });

  it("lets the field explorer span the full width below the results until 1680px", async () => {
    renderScreen();
    await waitFor(() => expect(screen.getByTestId("fields")).toBeTruthy());
    const classes = (screen.getByTestId("fields").parentElement as HTMLElement).className.split(/\s+/);
    expect(classes).toContain("lg:col-span-2");
    expect(classes).toContain("min-[105rem]:col-span-1");
    expect(classes).not.toContain("2xl:col-span-1");
  });
});
