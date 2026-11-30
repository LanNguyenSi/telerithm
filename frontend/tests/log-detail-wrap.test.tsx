import { afterEach, describe, expect, it, vi } from "vitest";
import { Suspense } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  getLogById: vi.fn(),
  getLogContext: vi.fn(),
}));

vi.mock("@/lib/api/client", () => ({
  BROWSER_SESSION: { via: "proxy" },
  getLogById: mocks.getLogById,
  getLogContext: mocks.getLogContext,
}));
vi.mock("@/components/logs/log-auth-context", () => ({
  useLogAuth: () => ({ team: { id: "team-1" } }),
}));

import { LogDetailScreen } from "@/app/(dashboard)/logs/[id]/screen";
import { LogEventDrawer } from "@/components/logs/log-event-drawer";
import type { LogEntry } from "@/types";

const MESSAGE = "POST /api/v1/checkout 502 upstream timed out after 300000ms";
const FIELD_VALUE = "upstream gateway did not answer in time";
const CONTEXT_MESSAGE = "retrying the checkout call after a short pause";

const log: LogEntry = {
  id: "l1",
  teamId: "team-1",
  sourceId: "s1",
  timestamp: "2026-04-02T10:30:00.000Z",
  level: "error",
  service: "checkout",
  host: "api-1",
  message: MESSAGE,
  fields: { reason: FIELD_VALUE },
};

const contextEntry: LogEntry = {
  ...log,
  id: "l0",
  level: "info",
  message: CONTEXT_MESSAGE,
  fields: {},
};

function expectWordWrap(element: HTMLElement) {
  const classes = element.className.split(/\s+/);
  // The computed overflow-wrap is verified in the browser; jsdom only sees class names.
  expect(classes).toContain("wrap-anywhere");
  expect(classes).not.toContain("break-words");
  expect(classes).not.toContain("[overflow-wrap:anywhere]");
  expect(classes).not.toContain("break-all");
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("log detail page wraps text at word boundaries", () => {
  async function renderDetail() {
    mocks.getLogById.mockResolvedValue({ log });
    mocks.getLogContext.mockResolvedValue({ before: [contextEntry], after: [] });
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <LogDetailScreen paramsPromise={Promise.resolve({ id: "l1" })} />
        </Suspense>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await screen.findByText(CONTEXT_MESSAGE);
  }

  it("message paragraph", async () => {
    await renderDetail();
    expectWordWrap(screen.getByText(MESSAGE));
  });

  it("structured field value", async () => {
    await renderDetail();
    expectWordWrap(screen.getByText(FIELD_VALUE));
  });

  it("surrounding event message", async () => {
    await renderDetail();
    expectWordWrap(screen.getByText(CONTEXT_MESSAGE));
  });
});

describe("log event drawer wraps text at word boundaries", () => {
  function renderDrawer() {
    render(
      <LogEventDrawer
        log={log}
        contextBefore={[contextEntry]}
        contextAfter={[]}
        contextScope="source"
        onScopeChange={() => {}}
        onClose={() => {}}
        onFilter={() => {}}
        onExclude={() => {}}
      />,
    );
  }

  it("message paragraph", () => {
    renderDrawer();
    expectWordWrap(screen.getByText(MESSAGE));
  });

  it("structured field value", () => {
    renderDrawer();
    expectWordWrap(screen.getByText(FIELD_VALUE));
  });

  it("surrounding event message", () => {
    renderDrawer();
    expectWordWrap(screen.getByText(CONTEXT_MESSAGE));
  });
});
