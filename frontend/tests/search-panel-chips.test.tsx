import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { SearchPanel } from "@/components/logs/search-panel";

// New file: every other log-search test stubs SearchPanel out, so none renders the chips.
afterEach(cleanup);

function renderPanel() {
  const onRemoveChip = vi.fn();
  const onRemoveExclusion = vi.fn();
  render(
    <SearchPanel
      onSearch={vi.fn(async () => {})}
      currentQuery="payment errors"
      currentFilters={{ level: "error", service: "checkout", host: "api-1" }}
      currentTimeRange={{ startTime: "2026-01-01T00:00:00Z", endTime: "2026-01-01T01:00:00Z" }}
      currentTimeMode="rel"
      currentRelativeDuration="1h"
      currentRefresh="off"
      currentShareAbsoluteTime={false}
      currentSourceId="src-1"
      currentExclusions={[
        { field: "host", value: "web-1" },
        { field: "service", value: "cron" },
      ]}
      currentSort={{ sortBy: "timestamp", sortDirection: "desc" }}
      pageSize={50}
      onRemoveChip={onRemoveChip}
      onRemoveExclusion={onRemoveExclusion}
    />,
  );
  return { onRemoveChip, onRemoveExclusion };
}

describe("SearchPanel filter chips", () => {
  it.each([
    { label: "query: payment errors", remove: "Remove query filter payment errors", chip: "query" },
    { label: "level: error", remove: "Remove level filter error", chip: "level" },
    { label: "service: checkout", remove: "Remove service filter checkout", chip: "service" },
    { label: "host: api-1", remove: "Remove host filter api-1", chip: "host" },
    { label: "source: src-1", remove: "Remove source filter src-1", chip: "source" },
  ] as const)("shows $label with an accessible remove control that removes only that filter", ({ label, remove, chip }) => {
    const { onRemoveChip, onRemoveExclusion } = renderPanel();
    const button = screen.getByRole("button", { name: remove });
    // The visible text is the readable label; the icon adds no text and is hidden from the name.
    expect(button.textContent).toBe(label);
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(button);
    expect(onRemoveChip).toHaveBeenCalledTimes(1);
    expect(onRemoveChip).toHaveBeenCalledWith(chip);
    expect(onRemoveExclusion).not.toHaveBeenCalled();
  });

  it.each([
    { label: "exclude host: web-1", remove: "Remove exclusion host web-1", index: 0 },
    { label: "exclude service: cron", remove: "Remove exclusion service cron", index: 1 },
  ])("removes the exclusion $label by its index", ({ label, remove, index }) => {
    const { onRemoveChip, onRemoveExclusion } = renderPanel();
    const button = screen.getByRole("button", { name: remove });
    expect(button.textContent).toBe(label);
    fireEvent.click(button);
    expect(onRemoveExclusion).toHaveBeenCalledTimes(1);
    expect(onRemoveExclusion).toHaveBeenCalledWith(index);
    expect(onRemoveChip).not.toHaveBeenCalled();
  });
});
