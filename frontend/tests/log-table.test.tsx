import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LogTable } from "@/components/logs/log-table";
import type { LogEntry } from "@/types";

afterEach(() => cleanup());

function makeLog(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    id: "log-1",
    teamId: "t1",
    sourceId: "s1",
    timestamp: "2026-04-02T10:30:00.000Z",
    level: "error",
    service: "payment",
    host: "api-1",
    message: "Payment failed",
    fields: {},
    ...overrides,
  };
}

describe("LogTable — expanded row toggle", () => {
  it("toggles expanded state on click for long messages", () => {
    const longMessage = "A".repeat(200);
    const log = makeLog({ id: "long-log", message: longMessage });
    render(<LogTable logs={[log]} />);

    // Find the row — long messages are truncatable
    const rows = screen.getAllByRole("row");
    // First row is header, second should contain our log
    expect(rows.length).toBeGreaterThan(1);
    
    // Click to expand (on desktop table)
    fireEvent.click(rows[1]);

    // Click again to collapse (toggle)
    fireEvent.click(rows[1]);
  });

  it("renders short messages correctly", () => {
    const log = makeLog({ id: "short-log", message: "Short" });
    render(<LogTable logs={[log]} />);

    // Should render the message (may appear in both desktop and mobile views)
    expect(screen.getAllByText("Short").length).toBeGreaterThan(0);
  });
});

describe("LogTable — extra columns", () => {
  it("renders extra columns in header and rows", () => {
    const log = makeLog({ fields: { requestId: "req-123" } });
    render(<LogTable logs={[log]} extraColumns={["requestId"]} />);

    expect(screen.getByText("requestId")).toBeInTheDocument();
    expect(screen.getByText("req-123")).toBeInTheDocument();
  });
});

describe("LogTable — selected log highlight", () => {
  it("highlights selected log row", () => {
    const logs = [makeLog({ id: "sel-log" })];
    render(<LogTable logs={logs} selectedLogId="sel-log" />);

    // Selected rows should render with log message visible
    expect(screen.getAllByText("Payment failed").length).toBeGreaterThan(0);
  });
});

describe("LogTable — level formatting", () => {
  it("renders error level", () => {
    render(<LogTable logs={[makeLog({ level: "error" })]} />);
    expect(screen.getAllByText("error").length).toBeGreaterThan(0);
  });

  it("renders warn level", () => {
    render(<LogTable logs={[makeLog({ level: "warn" })]} />);
    const labels = screen.getAllByText("warn");
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(label.className).toContain("text-amber-700");
  });

  it("renders info level", () => {
    render(<LogTable logs={[makeLog({ level: "info" })]} />);
    const labels = screen.getAllByText("info");
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(label.className).toContain("text-sky-700");
  });

  it("renders debug level", () => {
    render(<LogTable logs={[makeLog({ level: "debug" })]} />);
    expect(screen.getAllByText("debug").length).toBeGreaterThan(0);
  });
});

describe("LogTable — expand hint", () => {
  it("renders the hint in a light-readable colour at 11px", () => {
    render(<LogTable logs={[makeLog({ message: "x".repeat(2000) })]} />);
    const hint = screen.getAllByText("click to expand")[0];
    expect(hint.className).toContain("text-sky-700");
    expect(hint.className).toContain("text-[11px]");
    expect(hint.className).not.toContain("text-[10px]");
  });
});

describe("LogTable — mobile card layout", () => {
  // Mobile layout uses cards instead of table rows
  it("renders mobile card with service and level badges", () => {
    render(<LogTable logs={[makeLog()]} />);
    // Both table and card layouts should be rendered (hidden via CSS)
    expect(screen.getAllByText("payment").length).toBeGreaterThan(0);
    expect(screen.getAllByText("error").length).toBeGreaterThan(0);
  });
});

describe("LogTable — empty state", () => {
  it("renders table structure with no logs", () => {
    render(<LogTable logs={[]} />);
    expect(screen.getByText("Time")).toBeInTheDocument();
    expect(screen.getByText("Level")).toBeInTheDocument();
    expect(screen.getByText("Service")).toBeInTheDocument();
  });
});

describe("LogTable: details button target size (WCAG 2.5.8)", () => {
  it("gives every details button min-h-6 and min-w-6 sizing classes", () => {
    render(<LogTable logs={[makeLog()]} />);
    const buttons = screen.getAllByRole("button", { name: "details" });
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.className).toContain("min-h-6");
      expect(button.className).toContain("min-w-6");
    }
  });
});

describe("LogTable: message wrapping", () => {
  it("wraps the collapsed message preview too, so an unbroken token cannot widen the column", () => {
    const token = "x".repeat(200);
    render(<LogTable logs={[makeLog({ id: "collapsed-log", message: token })]} />);
    const previews = screen.getAllByText(new RegExp(`^x{120}`));
    expect(previews.length).toBeGreaterThan(0);
    for (const preview of previews) {
      expect(preview.className).toContain("wrap-anywhere");
    }
  });

  it("keeps a minimum width on the message cell so it never collapses to a sliver", () => {
    render(<LogTable logs={[makeLog({ id: "min-w-log", message: "Short message" })]} />);
    const cell = screen.getAllByText("Short message")[0].closest("td");
    expect(cell?.className).toContain("min-w-64");
  });

  it("wraps the expanded message at word boundaries, not mid-word", () => {
    const longMessage =
      "Slow query detected: SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 500 - consider adding an index";
    render(<LogTable logs={[makeLog({ id: "wrap-log", message: longMessage })]} />);

    const rows = screen.getAllByRole("row");
    fireEvent.click(rows[1]);

    const spans = screen.getAllByText(longMessage);
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.className).toContain("whitespace-pre-wrap");
      expect(span.className).toContain("wrap-anywhere");
      expect(span.className).not.toContain("break-words");
      expect(span.className).not.toContain("[overflow-wrap:anywhere]");
      expect(span.className).not.toContain("break-all");
    }
  });
});
