import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PatternTable } from "@/components/logs/pattern-table";
import type { LogPattern } from "@/types";

const pattern: LogPattern = {
  key: "p1",
  signature: "sig &lt;id&gt; &amp; more",
  sampleMessage: "Token refresh for user &quot;demo@example.test&quot; &amp; &lt;ok&gt;",
  count: 3,
  latestTimestamp: "2026-04-02T10:30:00.000Z",
  service: "auth &amp; co",
  level: "info",
};

afterEach(() => cleanup());

describe("PatternTable", () => {
  it("renders the message, signature and service decoded", () => {
    render(<PatternTable patterns={[pattern]} onOpenPattern={vi.fn()} onConvertToFilter={vi.fn()} />);
    expect(screen.getByText('Token refresh for user "demo@example.test" & <ok>')).toBeInTheDocument();
    expect(screen.getByText("signature: sig <id> & more")).toBeInTheDocument();
    expect(screen.getByText("auth & co")).toBeInTheDocument();
    expect(screen.queryByText(/&quot;|&amp;|&lt;/)).toBeNull();
  });

  it("hands the raw pattern to the callbacks", () => {
    const onOpen = vi.fn();
    const onFilter = vi.fn();
    render(<PatternTable patterns={[pattern]} onOpenPattern={onOpen} onConvertToFilter={onFilter} />);
    fireEvent.click(screen.getByRole("button", { name: "Add as filter" }));
    fireEvent.click(screen.getByRole("button", { name: "Open events" }));
    expect(onFilter).toHaveBeenCalledWith(pattern);
    expect(onFilter.mock.calls[0][0].sampleMessage).toContain("&quot;");
    expect(onOpen).toHaveBeenCalledWith(pattern);
    expect(onOpen.mock.calls[0][0].service).toBe("auth &amp; co");
  });

  it("wraps at word boundaries and keeps a minimum width for the pattern cell", () => {
    render(<PatternTable patterns={[pattern]} onOpenPattern={vi.fn()} onConvertToFilter={vi.fn()} />);
    const message = screen.getByText(/Token refresh for user/);
    expect(message.className).toContain("wrap-anywhere");
    expect(message.className).not.toContain("break-words");
    expect(message.className).not.toContain("[overflow-wrap:anywhere]");
    expect(message.className).not.toContain("break-all");
    expect(message.closest("td")?.className).toContain("min-w-64");
  });

  it("shows a dash for a missing service", () => {
    render(
      <PatternTable
        patterns={[{ ...pattern, service: undefined }]}
        onOpenPattern={vi.fn()}
        onConvertToFilter={vi.fn()}
      />,
    );
    expect(screen.getAllByText("-").length).toBeGreaterThan(0);
  });
});
