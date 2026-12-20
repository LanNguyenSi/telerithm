import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  createSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  deleteSubscription: vi.fn(),
  testSubscription: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/lib/api/client", () => ({
  BROWSER_SESSION: { via: "proxy" },
  createSubscription: mocks.createSubscription,
  updateSubscription: mocks.updateSubscription,
  deleteSubscription: mocks.deleteSubscription,
  testSubscription: mocks.testSubscription,
}));

import { SubscriptionsView } from "@/app/(dashboard)/alerts/subscriptions/subscriptions-view";
import type { AlertRule, AlertSubscription } from "@/types";

const rules: AlertRule[] = [
  { id: "r1", name: "High error rate", query: "error", condition: "GREATER_THAN", threshold: 50, windowMinutes: 5, enabled: true },
  { id: "r2", name: "Checkout burst", query: "5xx", condition: "GREATER_THAN", threshold: 10, windowMinutes: 10, enabled: true },
];

const slackSub: AlertSubscription = {
  id: "sub-1",
  userId: "u1",
  teamId: "team-1",
  ruleId: "r1",
  channel: "SLACK",
  config: { webhook_url: "https://hooks.example.com/s" },
  severities: ["HIGH"],
  enabled: true,
  createdAt: "2026-01-05T08:00:00.000Z",
  rule: { id: "r1", name: "High error rate" },
};

const emailSub: AlertSubscription = {
  ...slackSub,
  id: "sub-2",
  ruleId: null,
  channel: "EMAIL",
  config: { email: "a@example.com" },
  severities: [],
  rule: null,
};

function renderView(subscriptions: AlertSubscription[] = [slackSub]) {
  return render(<SubscriptionsView subscriptions={subscriptions} rules={rules} teamId="team-1" />);
}

function openForm() {
  fireEvent.click(screen.getByRole("button", { name: "New subscription" }));
  return screen.getByRole("dialog", { name: "New subscription" });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("create form", () => {
  it("submits the exact payload and adds the row without a reload", async () => {
    mocks.createSubscription.mockResolvedValue({
      subscription: { ...slackSub, id: "sub-new", ruleId: "r2", channel: "WEBHOOK", config: {}, severities: ["CRITICAL", "LOW"], rule: undefined },
    });
    renderView([]);
    openForm();
    fireEvent.change(screen.getByLabelText("Rule"), { target: { value: "r2" } });
    fireEvent.change(screen.getByLabelText("Webhook URL"), { target: { value: "https://hooks.example.com/pager" } });
    fireEvent.change(screen.getByLabelText("Signing secret (optional)"), { target: { value: "s3cret" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "LOW" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "CRITICAL" }));
    fireEvent.click(screen.getByRole("button", { name: "Create subscription" }));

    await waitFor(() => expect(mocks.createSubscription).toHaveBeenCalledTimes(1));
    expect(mocks.createSubscription).toHaveBeenCalledWith({ via: "proxy" }, {
      teamId: "team-1",
      ruleId: "r2",
      channel: "WEBHOOK",
      config: { url: "https://hooks.example.com/pager", secret: "s3cret" },
      severities: ["CRITICAL", "LOW"],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("Rule: Checkout burst")).toBeInTheDocument();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("sends a SLACK subscription with webhook_url and no secret", async () => {
    mocks.createSubscription.mockResolvedValue({ subscription: { ...slackSub, id: "sub-new" } });
    renderView([]);
    openForm();
    fireEvent.change(screen.getByLabelText("Signing secret (optional)"), { target: { value: "left-over" } });
    fireEvent.change(screen.getByLabelText("Channel"), { target: { value: "SLACK" } });
    expect(screen.queryByLabelText("Signing secret (optional)")).toBeNull();
    fireEvent.change(screen.getByLabelText("Slack webhook URL"), { target: { value: "https://hooks.example.com/s" } });
    fireEvent.click(screen.getByRole("button", { name: "Create subscription" }));

    await waitFor(() => expect(mocks.createSubscription).toHaveBeenCalledTimes(1));
    expect(mocks.createSubscription).toHaveBeenCalledWith({ via: "proxy" }, {
      teamId: "team-1",
      channel: "SLACK",
      config: { webhook_url: "https://hooks.example.com/s" },
      severities: [],
    });
  });

  it("blocks an empty URL before any request and marks the field invalid", () => {
    renderView([]);
    openForm();
    fireEvent.click(screen.getByRole("button", { name: "Create subscription" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Webhook URL is required.");
    expect(screen.getByLabelText("Webhook URL")).toHaveAttribute("aria-invalid", "true");
    expect(mocks.createSubscription).not.toHaveBeenCalled();
  });

  it("blocks a URL with a scheme other than http(s) before any request", () => {
    renderView([]);
    openForm();
    fireEvent.change(screen.getByLabelText("Webhook URL"), { target: { value: "ftp://hooks.example.com/x" } });
    fireEvent.click(screen.getByRole("button", { name: "Create subscription" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/must start with https:\/\/ or http:\/\//);
    expect(mocks.createSubscription).not.toHaveBeenCalled();
  });

  it("shows the API's own message when it rejects the subscription and keeps the form open", async () => {
    mocks.createSubscription.mockRejectedValue(new Error("Webhook host resolves to a blocked address range"));
    renderView([]);
    openForm();
    fireEvent.change(screen.getByLabelText("Webhook URL"), { target: { value: "http://10.0.0.5/hook" } });
    fireEvent.click(screen.getByRole("button", { name: "Create subscription" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not create the subscription: Webhook host resolves to a blocked address range",
    );
    expect(screen.getByRole("dialog", { name: "New subscription" })).toBeInTheDocument();
    expect(screen.queryByText("DISABLED")).toBeNull();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("sends once when the form is submitted again while the first request is pending", async () => {
    mocks.createSubscription.mockReturnValue(new Promise(() => {}));
    renderView([]);
    const dialog = openForm();
    fireEvent.change(screen.getByLabelText("Webhook URL"), { target: { value: "https://hooks.example.com/pager" } });
    fireEvent.click(screen.getByRole("button", { name: "Create subscription" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Creating..." })).toBeDisabled());
    // Enter in a text field submits the form even though the button is disabled.
    fireEvent.submit(dialog.querySelector("form") as HTMLFormElement);
    expect(mocks.createSubscription).toHaveBeenCalledTimes(1);
  });

  it("opens with the rule preselected from the Subscribe button on a rule card", () => {
    renderView([]);
    fireEvent.click(screen.getByRole("button", { name: "Subscribe to Checkout burst" }));
    expect((screen.getByLabelText("Rule") as HTMLSelectElement).value).toBe("r2");
  });

  it("starts from all rules in the team when opened from New subscription", () => {
    renderView([]);
    openForm();
    expect((screen.getByLabelText("Rule") as HTMLSelectElement).value).toBe("");
  });

  it("closes on Escape and on Cancel without sending anything", () => {
    renderView([]);
    openForm();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    openForm();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.createSubscription).not.toHaveBeenCalled();
  });

  it("moves focus into the dialog, keeps Tab inside it, and gives focus back on close", () => {
    renderView([]);
    const opener = screen.getByRole("button", { name: "New subscription" });
    opener.focus();
    const dialog = openForm();
    expect(dialog.contains(document.activeElement)).toBe(true);

    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    const submit = within(dialog).getByRole("button", { name: "Create subscription" });
    submit.focus();
    fireEvent.keyDown(submit, { key: "Tab" });
    expect(document.activeElement).toBe(within(dialog).getByLabelText("Rule"));
    within(dialog).getByLabelText("Rule").focus();
    fireEvent.keyDown(within(dialog).getByLabelText("Rule"), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(submit);

    fireEvent.click(cancel);
    expect(document.activeElement).toBe(opener);
  });
});

describe("delete", () => {
  it("asks first, naming the channel and the rule, and does nothing on cancel", async () => {
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /^Delete SLACK subscription/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText('Delete the SLACK subscription for rule "High error rate"?')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.deleteSubscription).not.toHaveBeenCalled();
    expect(screen.getByText("Rule: High error rate")).toBeInTheDocument();
  });

  it("deletes once after confirming and removes the row", async () => {
    mocks.deleteSubscription.mockResolvedValue(undefined);
    renderView([slackSub, emailSub]);
    fireEvent.click(screen.getByRole("button", { name: /^Delete SLACK subscription/ }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.queryByText("Rule: High error rate")).toBeNull());
    expect(mocks.deleteSubscription).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSubscription).toHaveBeenCalledWith("sub-1", { via: "proxy" });
    expect(screen.getByText("All rules in team")).toBeInTheDocument();
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("names a team-wide subscription as all rules in the team", async () => {
    renderView([emailSub]);
    fireEvent.click(screen.getByRole("button", { name: /^Delete EMAIL subscription/ }));
    expect(await screen.findByText("Delete the EMAIL subscription for all rules in the team?")).toBeInTheDocument();
  });

  it("keeps the row and shows the API message when the delete is refused", async () => {
    mocks.deleteSubscription.mockRejectedValue(new Error("Forbidden"));
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /^Delete SLACK subscription/ }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not delete the subscription: Forbidden");
    expect(screen.getByText("Rule: High error rate")).toBeInTheDocument();
  });
});

describe("enable, disable and test", () => {
  it("switches a subscription off through the API and shows it as disabled", async () => {
    mocks.updateSubscription.mockResolvedValue({ subscription: { ...slackSub, enabled: false } });
    renderView();
    fireEvent.click(screen.getByRole("checkbox", { name: /^Enabled: SLACK subscription/ }));
    await waitFor(() => expect(screen.getByText("DISABLED")).toBeInTheDocument());
    expect(mocks.updateSubscription).toHaveBeenCalledWith("sub-1", { via: "proxy" }, { enabled: false });
  });

  it("switches a disabled subscription back on", async () => {
    mocks.updateSubscription.mockResolvedValue({ subscription: { ...slackSub, enabled: true } });
    renderView([{ ...slackSub, enabled: false }]);
    fireEvent.click(screen.getByRole("checkbox", { name: /^Enabled: SLACK subscription/ }));
    await waitFor(() => expect(screen.queryByText("DISABLED")).toBeNull());
    expect(mocks.updateSubscription).toHaveBeenCalledWith("sub-1", { via: "proxy" }, { enabled: true });
  });

  it("shows the API message and keeps the old state when the update fails", async () => {
    mocks.updateSubscription.mockRejectedValue(new Error("Subscription not found"));
    renderView();
    fireEvent.click(screen.getByRole("checkbox", { name: /^Enabled: SLACK subscription/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not update the subscription: Subscription not found");
    expect(screen.queryByText("DISABLED")).toBeNull();
  });

  it.each([
    { name: "update", run: () => fireEvent.click(screen.getByRole("checkbox", { name: /^Enabled: SLACK subscription/ })), expected: "Could not update the subscription. Please try again." },
    {
      name: "delete",
      run: async () => {
        fireEvent.click(screen.getByRole("button", { name: /^Delete SLACK subscription/ }));
        fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
      },
      expected: "Could not delete the subscription. Please try again.",
    },
    { name: "test", run: () => fireEvent.click(screen.getByRole("button", { name: /^Send test notification: SLACK/ })), expected: "Could not test the subscription. Please try again." },
  ] as const)("names the action and falls back to the retry text for a failed fetch on $name", async ({ run, expected }) => {
    const fetchFail = () => new TypeError("Failed to fetch");
    mocks.updateSubscription.mockRejectedValue(fetchFail());
    mocks.deleteSubscription.mockRejectedValue(fetchFail());
    mocks.testSubscription.mockRejectedValue(fetchFail());
    renderView();
    await run();
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });

  it("shows the retry text and keeps the list when the update answer carries no subscription", async () => {
    mocks.updateSubscription.mockResolvedValue({});
    renderView();
    fireEvent.click(screen.getByRole("checkbox", { name: /^Enabled: SLACK subscription/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not update the subscription. Please try again.");
    expect(screen.getByRole("checkbox", { name: /^Enabled: SLACK subscription/ })).toBeInTheDocument();
    expect(screen.queryByText("DISABLED")).toBeNull();
  });

  it("sends a test and shows the result on that row", async () => {
    mocks.testSubscription.mockResolvedValue({ ok: true, message: "Test notification sent" });
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /^Send test notification: SLACK/ }));
    expect(await screen.findByRole("status")).toHaveTextContent("Test notification sent");
    expect(mocks.testSubscription).toHaveBeenCalledWith("sub-1", { via: "proxy" });
  });

  it("shows the rate-limit or channel error from the API for a test", async () => {
    mocks.testSubscription.mockRejectedValue(new Error("The channel could not be reached"));
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /^Send test notification: SLACK/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not test the subscription: The channel could not be reached");
  });

  it.each([
    { name: "a failed fetch", setup: () => mocks.createSubscription.mockRejectedValue(new TypeError("Failed to fetch")) },
    { name: "an answer without the subscription", setup: () => mocks.createSubscription.mockResolvedValue({}) },
  ] as const)("keeps the create form's retry text for $name and leaves the field checks untouched", async ({ setup }) => {
    setup();
    renderView([]);
    openForm();
    fireEvent.change(screen.getByLabelText("Webhook URL"), { target: { value: "https://hooks.example.com/pager" } });
    fireEvent.click(screen.getByRole("button", { name: "Create subscription" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not create the subscription. Please try again.");
    expect(screen.getByRole("dialog", { name: "New subscription" })).toBeInTheDocument();
  });

  it("says a subscription whose rule is gone never fires, disables Send test and keeps Delete usable", () => {
    renderView([{ ...slackSub, rule: null }]);
    const note = screen.getByText("This rule is not available to this team, so this subscription never fires.");
    const sendTest = screen.getByRole("button", { name: /^Send test notification: SLACK/ });
    expect(sendTest).toBeDisabled();
    expect(sendTest).toHaveAccessibleDescription(note.textContent ?? "");
    expect(screen.getByRole("button", { name: /^Delete SLACK subscription/ })).toBeEnabled();
  });

  it.each([
    ["with a rule", slackSub],
    ["team-wide", { ...slackSub, ruleId: null, rule: null }],
  ])("leaves a subscription %s without the gone note and with Send test enabled", (_name, sub) => {
    renderView([sub]);
    expect(screen.queryByText(/not available to this team/)).toBeNull();
    expect(screen.getByRole("button", { name: /^Send test notification: SLACK/ })).toBeEnabled();
  });

  it("lists each available rule with its readable condition", () => {
    renderView([]);
    expect(screen.getByText("more than 50 in 5 min")).toBeInTheDocument();
    expect(screen.getByText("more than 10 in 10 min")).toBeInTheDocument();
  });

  it("offers no test for an EMAIL subscription, which sends nothing", () => {
    renderView([emailSub]);
    expect(screen.queryByRole("button", { name: /Send test/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Delete EMAIL subscription/ })).toBeInTheDocument();
  });

  it("meets the 24 px target on the Enabled label and its checkbox", () => {
    renderView();
    const checkbox = screen.getByRole("checkbox", { name: /^Enabled: SLACK subscription/ });
    expect(checkbox.className).toContain("size-4");
    const label = checkbox.closest("label");
    expect(label).not.toBeNull();
    expect((label as HTMLElement).className).toContain("min-h-6");
  });
});
