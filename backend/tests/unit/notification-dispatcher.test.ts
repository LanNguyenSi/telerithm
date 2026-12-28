import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelConfigError, ChannelHttpError } from "../../src/services/notification/channels/errors.js";
import type { SafeFetchInit } from "../../src/services/notification/safe-fetch.js";

// vi.hoisted lets these be referenced safely inside vi.mock() factory functions
// (vi.mock() calls are hoisted above imports; vi.hoisted() runs before them).
const {
  mockFindForIncident,
  mockSendWebhook,
  mockSendEmail,
  mockSendMsTeamsMessage,
  mockSafeFetch,
} = vi.hoisted(() => ({
  mockFindForIncident: vi.fn(),
  mockSendWebhook: vi.fn(),
  mockSendEmail: vi.fn(),
  mockSendMsTeamsMessage: vi.fn(),
  mockSafeFetch: vi.fn(),
}));

// Use a class-form mock so that vi.resetAllMocks() does not clear the SubscriptionService
// constructor mock implementation — resetAllMocks resets vi.fn() implementations but not
// class definitions. The instance property directly references the hoisted mock fn.
vi.mock("../../src/services/subscription/subscription-service.js", () => ({
  SubscriptionService: class {
    findForIncident = mockFindForIncident;
  },
}));

vi.mock("../../src/services/notification/channels/webhook.js", () => ({
  sendWebhook: mockSendWebhook,
}));

vi.mock("../../src/services/notification/channels/email.js", () => ({
  sendEmail: mockSendEmail,
}));

vi.mock("../../src/services/notification/channels/msteams.js", () => ({
  sendMsTeamsMessage: mockSendMsTeamsMessage,
}));

vi.mock("../../src/services/notification/safe-fetch.js", () => ({
  safeFetch: mockSafeFetch,
}));

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  createChildLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { NotificationDispatcher } from "../../src/services/notification/notification-dispatcher.js";

// ---------------------------------------------------------------------------
// Shared test fixtures
// ---------------------------------------------------------------------------

const INCIDENT = {
  id: "inc-001",
  ruleId: "rule-001",
  teamId: "team-001",
  severity: "CRITICAL",
  status: "OPEN",
  message: "Error rate exceeded threshold",
  createdAt: "2024-01-15T10:00:00.000Z",
};

function makeWebhookSubscriber(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-webhook",
    channel: "WEBHOOK",
    config: { url: "https://hooks.example.com/webhook", secret: "s3cr3t" },
    user: { id: "user-1", email: "user@example.com", name: "Test User" },
    ...overrides,
  };
}

function makeEmailSubscriber(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-email",
    channel: "EMAIL",
    config: { email: "alert@example.com" },
    user: { id: "user-2", email: "user2@example.com", name: "Email User" },
    ...overrides,
  };
}

function makeMsTeamsSubscriber(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-msteams",
    channel: "MSTEAMS",
    config: { webhook_url: "https://teams.webhook.office.com/webhookb2/abc" },
    user: { id: "user-3", email: "user3@example.com", name: "Teams User" },
    ...overrides,
  };
}

function makeSlackSubscriber(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-slack",
    channel: "SLACK",
    config: { webhook_url: "https://hooks.slack.com/services/abc/def" },
    user: { id: "user-4", email: "user4@example.com", name: "Slack User" },
    ...overrides,
  };
}

// The global fetch must never be used for a user URL: delivery goes through
// safeFetch, which pins the vetted address. Any call here is a regression.
const plainFetch = vi.fn();

// ---------------------------------------------------------------------------
// Channel routing
// ---------------------------------------------------------------------------

describe("NotificationDispatcher.dispatch — channel routing", () => {
  let dispatcher: NotificationDispatcher;

  beforeEach(() => {
    vi.resetAllMocks();
    dispatcher = new NotificationDispatcher();
    globalThis.fetch = plainFetch as unknown as typeof fetch;
  });

  it("routes WEBHOOK channel to sendWebhook", async () => {
    mockFindForIncident.mockResolvedValue([makeWebhookSubscriber()]);
    mockSendWebhook.mockResolvedValue(undefined);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSendWebhook).toHaveBeenCalledOnce();
    expect(mockSendWebhook).toHaveBeenCalledWith(
      "https://hooks.example.com/webhook",
      expect.objectContaining({ incidentId: INCIDENT.id }),
      expect.objectContaining({ secret: "s3cr3t" }),
    );
  });

  it("routes EMAIL channel to sendEmail", async () => {
    mockFindForIncident.mockResolvedValue([makeEmailSubscriber()]);
    mockSendEmail.mockResolvedValue(undefined);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSendEmail).toHaveBeenCalledOnce();
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "alert@example.com" }),
    );
  });

  it("falls back to user email when EMAIL config has no dedicated email field", async () => {
    mockFindForIncident.mockResolvedValue([
      makeEmailSubscriber({ config: {} }),
    ]);
    mockSendEmail.mockResolvedValue(undefined);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "user2@example.com" }),
    );
  });

  it("routes MSTEAMS channel to sendMsTeamsMessage", async () => {
    mockFindForIncident.mockResolvedValue([makeMsTeamsSubscriber()]);
    mockSendMsTeamsMessage.mockResolvedValue(undefined);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSendMsTeamsMessage).toHaveBeenCalledOnce();
    expect(mockSendMsTeamsMessage).toHaveBeenCalledWith(
      "https://teams.webhook.office.com/webhookb2/abc",
      expect.objectContaining({ incidentId: INCIDENT.id }),
    );
  });

  it("routes SLACK channel to the internal sendSlackMessage (which calls safeFetch)", async () => {
    mockSafeFetch.mockResolvedValue({ ok: true, status: 200 });
    mockFindForIncident.mockResolvedValue([makeSlackSubscriber()]);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSafeFetch).toHaveBeenCalledOnce();
    expect(mockSafeFetch).toHaveBeenCalledWith(
      "https://hooks.slack.com/services/abc/def",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("does NOT call sendWebhook for non-WEBHOOK channels", async () => {
    mockFindForIncident.mockResolvedValue([makeEmailSubscriber()]);
    mockSendEmail.mockResolvedValue(undefined);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSendWebhook).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SLACK delivery goes through safeFetch (SSRF guard)
// ---------------------------------------------------------------------------

describe("NotificationDispatcher.dispatch — SLACK SSRF guard", () => {
  let dispatcher: NotificationDispatcher;

  beforeEach(() => {
    vi.resetAllMocks();
    // Fake timers so the SSRF-reject path's retry backoff does not sleep on the
    // real clock; the success-path tests resolve on the first attempt (no timer).
    vi.useFakeTimers();
    dispatcher = new NotificationDispatcher();

    mockSafeFetch.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    globalThis.fetch = plainFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends through safeFetch with the Slack webhook URL, once", async () => {
    mockFindForIncident.mockResolvedValue([makeSlackSubscriber()]);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSafeFetch).toHaveBeenCalledOnce();
    expect(mockSafeFetch.mock.calls[0][0]).toBe("https://hooks.slack.com/services/abc/def");
  });

  it("never calls the global fetch for the Slack URL", async () => {
    mockFindForIncident.mockResolvedValue([makeSlackSubscriber()]);

    await dispatcher.dispatch(INCIDENT);

    expect(plainFetch).not.toHaveBeenCalled();
  });

  it("does not deliver when safeFetch refuses the target (SSRF block)", async () => {
    mockSafeFetch.mockRejectedValue(new ChannelConfigError("Webhook host resolves to a blocked address range"));
    mockFindForIncident.mockResolvedValue([makeSlackSubscriber()]);

    // dispatch() swallows per-channel errors; it resolves even though the channel failed
    const dispatchPromise = dispatcher.dispatch(INCIDENT);
    await vi.runAllTimersAsync();
    await dispatchPromise;

    // Every attempt went through the guarded helper; none reached a plain fetch
    expect(mockSafeFetch).toHaveBeenCalledTimes(3);
    expect(plainFetch).not.toHaveBeenCalled();
  });

  it("SLACK request uses POST method", async () => {
    mockFindForIncident.mockResolvedValue([makeSlackSubscriber()]);

    await dispatcher.dispatch(INCIDENT);

    const [, init] = mockSafeFetch.mock.calls[0] as [string, SafeFetchInit];
    expect(init.method).toBe("POST");
  });

  it("SLACK request sends the Block Kit payload as JSON", async () => {
    mockFindForIncident.mockResolvedValue([makeSlackSubscriber()]);

    await dispatcher.dispatch(INCIDENT);

    const [, init] = mockSafeFetch.mock.calls[0] as [string, SafeFetchInit];
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.stringify(JSON.parse(init.body as string))).toContain(INCIDENT.message);
  });
});

// ---------------------------------------------------------------------------
// The text of a rule is shown literally in Slack
// ---------------------------------------------------------------------------

describe("NotificationDispatcher.dispatch: SLACK message text", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockSafeFetch.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
  });

  // What Slack would be sent for an incident with this message.
  async function sentBlocks(message: string) {
    mockFindForIncident.mockResolvedValue([makeSlackSubscriber()]);
    await new NotificationDispatcher().dispatch({ ...INCIDENT, message });
    const [, init] = mockSafeFetch.mock.calls[0] as [string, SafeFetchInit];
    return (JSON.parse(init.body as string) as { blocks: { text?: { text: string } }[] }).blocks;
  }

  it("carries the message only in a plain_text object, beside the unchanged header and context", async () => {
    const message = 'Alert "<!channel> <https://evil.example|log in> *bold* :red_circle:" triggered';

    expect(await sentBlocks(message)).toEqual([
      { type: "section", text: { type: "mrkdwn", text: ":red_circle: *CRITICAL Alert*" } },
      { type: "section", text: { type: "plain_text", text: message, emoji: false } },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: "Incident `inc-001` | Status: *OPEN* | 2024-01-15T10:00:00.000Z" }],
      },
    ]);
  });

  const MARK = "… [truncated]";
  // U+1F600 is two UTF-16 code units; "straddling" puts its first one in the
  // last place the cut would keep.
  const beforeCut = "a".repeat(3000 - MARK.length - 1);
  it.each([
    ["at the limit, left whole", "a".repeat(3000), "a".repeat(3000)],
    ["one over the limit, cut and marked", "a".repeat(3001), "a".repeat(3000 - MARK.length) + MARK],
    [
      "cut right after a surrogate pair, which stays whole",
      `${"a".repeat(3000 - MARK.length - 2)}\u{1F600}${"b".repeat(100)}`,
      `${"a".repeat(3000 - MARK.length - 2)}\u{1F600}${MARK}`,
    ],
    [
      "cut before a surrogate pair rather than inside it",
      `${beforeCut}\u{1F600}${"b".repeat(100)}`,
      beforeCut + MARK,
    ],
  ])("keeps the message within a section's 3000 characters: %s", async (_row, message, shown) => {
    const blocks = await sentBlocks(message);

    expect(blocks[1].text?.text).toBe(shown);
  });
});

// ---------------------------------------------------------------------------
// Early return on empty subscribers
// ---------------------------------------------------------------------------

describe("NotificationDispatcher.dispatch — empty subscribers", () => {
  let dispatcher: NotificationDispatcher;

  beforeEach(() => {
    vi.resetAllMocks();
    dispatcher = new NotificationDispatcher();
    globalThis.fetch = plainFetch as unknown as typeof fetch;
  });

  it("returns early without calling any channel when subscriber list is empty", async () => {
    mockFindForIncident.mockResolvedValue([]);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSendWebhook).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockSendMsTeamsMessage).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
    expect(plainFetch).not.toHaveBeenCalled();
  });

  it("resolves without throwing when subscribers list is empty", async () => {
    mockFindForIncident.mockResolvedValue([]);

    await expect(dispatcher.dispatch(INCIDENT)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Per-channel error swallowing
// ---------------------------------------------------------------------------

describe("NotificationDispatcher.dispatch — per-channel error swallowing", () => {
  let dispatcher: NotificationDispatcher;

  beforeEach(() => {
    vi.resetAllMocks();
    // Fake timers so the exponential backoff between retries does not sleep
    // on the real clock (the failing-webhook paths exhaust all 3 attempts).
    vi.useFakeTimers();
    dispatcher = new NotificationDispatcher();
    globalThis.fetch = plainFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("swallows errors from a failing channel so dispatch always resolves", async () => {
    mockFindForIncident.mockResolvedValue([makeWebhookSubscriber()]);
    // Fail on every attempt so all 3 retries exhaust
    mockSendWebhook.mockRejectedValue(new Error("delivery failure"));

    const dispatchPromise = dispatcher.dispatch(INCIDENT);
    await vi.runAllTimersAsync();
    await expect(dispatchPromise).resolves.toBeUndefined();
  });

  it("still delivers to healthy channels when one channel throws", async () => {
    mockFindForIncident.mockResolvedValue([
      makeWebhookSubscriber(),
      makeEmailSubscriber(),
    ]);
    mockSendWebhook.mockRejectedValue(new Error("webhook down"));
    mockSendEmail.mockResolvedValue(undefined);

    const dispatchPromise = dispatcher.dispatch(INCIDENT);
    await vi.runAllTimersAsync();
    await dispatchPromise;

    // Email should still have been delivered
    expect(mockSendEmail).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Retry logic
// ---------------------------------------------------------------------------

describe("NotificationDispatcher.dispatch — retry logic", () => {
  let dispatcher: NotificationDispatcher;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    dispatcher = new NotificationDispatcher();
    globalThis.fetch = plainFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries up to MAX_RETRIES (3) times when channel keeps failing", async () => {
    mockFindForIncident.mockResolvedValue([makeWebhookSubscriber()]);
    mockSendWebhook.mockRejectedValue(new Error("transient error"));

    const dispatchPromise = dispatcher.dispatch(INCIDENT);
    await vi.runAllTimersAsync();
    await dispatchPromise;

    // 3 attempts total (initial + 2 retries)
    expect(mockSendWebhook).toHaveBeenCalledTimes(3);
  });

  it("succeeds without further retries on the second attempt", async () => {
    mockFindForIncident.mockResolvedValue([makeWebhookSubscriber()]);
    mockSendWebhook
      .mockRejectedValueOnce(new Error("first attempt fails"))
      .mockResolvedValueOnce(undefined);

    const dispatchPromise = dispatcher.dispatch(INCIDENT);
    await vi.runAllTimersAsync();
    await dispatchPromise;

    expect(mockSendWebhook).toHaveBeenCalledTimes(2);
  });

  it("uses exponential backoff: first delay is 2^1 * 500 = 1000 ms", async () => {
    mockFindForIncident.mockResolvedValue([makeWebhookSubscriber()]);
    // Fail first attempt, succeed on second
    mockSendWebhook
      .mockRejectedValueOnce(new Error("fail"))
      .mockResolvedValueOnce(undefined);

    const dispatchPromise = dispatcher.dispatch(INCIDENT);

    // Advance by less than the backoff → not yet retried
    await vi.advanceTimersByTimeAsync(999);
    expect(mockSendWebhook).toHaveBeenCalledTimes(1);

    // Advance past the 1000 ms backoff → retry fires
    await vi.advanceTimersByTimeAsync(2);
    await dispatchPromise;
    expect(mockSendWebhook).toHaveBeenCalledTimes(2);
  });

  it("applies a longer delay for the second retry: 2^2 * 500 = 2000 ms", async () => {
    mockFindForIncident.mockResolvedValue([makeWebhookSubscriber()]);
    // Fail first two, succeed on third
    mockSendWebhook
      .mockRejectedValueOnce(new Error("fail 1"))
      .mockRejectedValueOnce(new Error("fail 2"))
      .mockResolvedValueOnce(undefined);

    const dispatchPromise = dispatcher.dispatch(INCIDENT);

    // Past first backoff (1000 ms) — second attempt fires
    await vi.advanceTimersByTimeAsync(1001);
    expect(mockSendWebhook).toHaveBeenCalledTimes(2);

    // Only 500 ms into the second backoff — third attempt has NOT fired yet
    await vi.advanceTimersByTimeAsync(500);
    expect(mockSendWebhook).toHaveBeenCalledTimes(2);

    // Past the second backoff (2000 ms total) — third attempt fires
    await vi.advanceTimersByTimeAsync(1500);
    await dispatchPromise;
    expect(mockSendWebhook).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// Single-subscription send (channel test)
// ---------------------------------------------------------------------------
describe("NotificationDispatcher.dispatchToSubscription", () => {
  let dispatcher: NotificationDispatcher;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    dispatcher = new NotificationDispatcher();
    globalThis.fetch = plainFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends to the given subscription without looking up other subscribers", async () => {
    mockFindForIncident.mockResolvedValue([makeEmailSubscriber()]);
    mockSendWebhook.mockResolvedValue(undefined);

    await dispatcher.dispatchToSubscription(makeWebhookSubscriber(), INCIDENT);

    expect(mockFindForIncident).not.toHaveBeenCalled();
    expect(mockSendWebhook).toHaveBeenCalledOnce();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("sends even when the subscription is disabled and its severities exclude the incident's", async () => {
    mockSendWebhook.mockResolvedValue(undefined);

    await dispatcher.dispatchToSubscription(
      makeWebhookSubscriber({ enabled: false, severities: ["CRITICAL"] }),
      { ...INCIDENT, severity: "LOW" },
    );

    expect(mockSendWebhook).toHaveBeenCalledOnce();
  });

  it("rethrows the channel error after the last retry instead of swallowing it", async () => {
    mockSendWebhook.mockRejectedValue(new Error("channel down"));

    const sent = dispatcher.dispatchToSubscription(makeWebhookSubscriber(), INCIDENT);
    const assertion = expect(sent).rejects.toThrow("channel down");
    await vi.runAllTimersAsync();
    await assertion;

    expect(mockSendWebhook).toHaveBeenCalledTimes(3);
  });

  it("throws a ChannelHttpError for a non-ok Slack response after the last retry", async () => {
    mockSafeFetch.mockResolvedValue({ ok: false, status: 404, statusText: "Not Found" });

    const sent = dispatcher.dispatchToSubscription(makeSlackSubscriber(), INCIDENT);
    const caught = sent.catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await caught;

    expect(err).toBeInstanceOf(ChannelHttpError);
    expect(err).toMatchObject({ status: 404, statusText: "Not Found" });
  });

  it("throws a ChannelConfigError when the subscription has no URL configured", async () => {
    const sent = dispatcher.dispatchToSubscription(makeWebhookSubscriber({ config: {} }), INCIDENT);
    const caught = sent.catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await caught;

    expect(err).toBeInstanceOf(ChannelConfigError);
    expect(err).toMatchObject({ message: "Webhook URL not configured" });
  });

  it.each([
    ["SLACK", makeSlackSubscriber({ config: {} }), "Slack webhook URL not configured"],
    ["MSTEAMS", makeMsTeamsSubscriber({ config: {} }), "MS Teams webhook URL not configured"],
  ])("throws a ChannelConfigError for a %s subscription with no webhook URL", async (_channel, sub, message) => {
    const sent = dispatcher.dispatchToSubscription(sub, INCIDENT);
    const caught = sent.catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await caught;

    expect(err).toBeInstanceOf(ChannelConfigError);
    expect(err).toMatchObject({ message });
  });

  it("keeps the SSRF guard on the single-subscription path", async () => {
    mockSafeFetch.mockRejectedValue(new ChannelConfigError("Host resolves to blocked range"));

    const sent = dispatcher.dispatchToSubscription(makeSlackSubscriber(), INCIDENT);
    const assertion = expect(sent).rejects.toThrow("Host resolves to blocked range");
    await vi.runAllTimersAsync();
    await assertion;

    expect(mockSafeFetch).toHaveBeenCalledTimes(3);
    expect(plainFetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// One team's in-flight budget (10 requests at a time, per backend process)
// ---------------------------------------------------------------------------

describe("NotificationDispatcher.dispatch — one team's in-flight budget", () => {
  let dispatcher: NotificationDispatcher;

  // Every send stays open until the test opens it, so the number of requests
  // the dispatcher lets through at once, and which subscriber a freed slot
  // went to, are observable without sleeping. Sends are identified by their
  // target URL, which the subscriber helpers derive from their index.
  function controllableWebhook() {
    const opened: Array<() => void> = [];
    const openByTarget = new Map<string, Array<() => void>>();
    const started: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    mockSendWebhook.mockImplementation((url: string) => {
      started.push(url);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<void>((resolve) => {
        const settle = () => {
          inFlight -= 1;
          resolve();
        };
        opened.push(settle);
        const list = openByTarget.get(url) ?? [];
        list.push(settle);
        openByTarget.set(url, list);
      });
    });
    return {
      // Every send that started, in start order, labelled by its target URL.
      started,
      get count() {
        return started.length;
      },
      // Ends the oldest open send to this target; false when none is open.
      settle(url: string): boolean {
        const list = openByTarget.get(url);
        if (!list || list.length === 0) return false;
        const next = list.shift();
        if (!next) return false;
        next();
        return true;
      },
      get maxInFlight() {
        return maxInFlight;
      },
      // Opens every send, then every send a freed slot lets start, until no new
      // one appears. A single synchronous pass would miss the send that only
      // starts after a release settles.
      async drain() {
        let openedCount = 0;
        for (let round = 0; round < 40; round++) {
          while (openedCount < opened.length) opened[openedCount++]();
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (openedCount === opened.length) return;
        }
        throw new Error("the dispatcher kept starting sends");
      },
    };
  }

  const target = (n: number, suffix = "") => `https://hooks.example.com/${suffix}${n}`;

  const subscriber = (n: number, teamSuffix = "", userId = "user-1") =>
    makeWebhookSubscriber({
      id: `sub-${teamSuffix}${n}`,
      config: { url: target(n, teamSuffix) },
      user: { id: userId, email: `${userId}@example.com`, name: userId },
    });

  const subscribers = (count: number, teamSuffix = "", userId = "user-1") =>
    Array.from({ length: count }, (_, i) => subscriber(i, teamSuffix, userId));

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    vi.resetAllMocks();
    dispatcher = new NotificationDispatcher();
    globalThis.fetch = plainFetch as unknown as typeof fetch;
  });

  it("starts at most 10 of a team's 11 sends, serves the 11th when one ends and resolves", async () => {
    mockFindForIncident.mockResolvedValue(subscribers(11));
    const hook = controllableWebhook();

    const dispatching = dispatcher.dispatch(INCIDENT);
    await flush();

    expect(hook.count).toBe(10);
    expect(hook.maxInFlight).toBe(10);

    expect(hook.settle(target(0))).toBe(true);
    await flush();
    expect(hook.count).toBe(11);
    expect(hook.maxInFlight).toBe(10);
    // The freed slot went to the subscriber that queued first.
    expect(hook.started[10]).toBe(target(10));

    await hook.drain();
    await dispatching;
    expect(hook.maxInFlight).toBe(10);
  });

  it("gives the first freed slot to another user's waiting send, not to the queue of the user whose targets hang", async () => {
    // Eleven sends of user-1 (so one of them queues) next to one send of
    // user-2, and no target answers until the test ends it.
    mockFindForIncident.mockResolvedValueOnce([...subscribers(11), subscriber(0, "b", "user-2")]);
    const hook = controllableWebhook();

    const dispatching = dispatcher.dispatch(INCIDENT);
    await flush();
    expect(hook.count).toBe(10);

    // user-1's eleventh send queued first and user-2's send second, but a
    // freed slot goes to the user who holds the fewest of this team's slots:
    // user-2 holds none, so it goes ahead of the earlier arrival of the user
    // who already holds nine. That is what keeps a teammate of a user with ten
    // hanging targets from waiting behind that user's whole queue.
    expect(hook.settle(target(0))).toBe(true);
    await flush();
    expect(hook.started[10]).toBe(target(0, "b"));
    expect(hook.count).toBe(11);
    expect(hook.maxInFlight).toBe(10);

    // Nothing is lost: user-1's queued send is served by the next free slot.
    expect(hook.settle(target(1))).toBe(true);
    await flush();
    expect(hook.started[11]).toBe(target(10));

    await hook.drain();
    await dispatching;
    expect(hook.count).toBe(12);
    expect(hook.maxInFlight).toBe(10);
  });

  it("among the users with the fewest sends in flight, the one that queued first goes first", async () => {
    // Ten sends hold the slots: three of user-1, two of user-2, five of user-3.
    // Then user-1 queues one more send and user-2 queues one more.
    mockFindForIncident.mockResolvedValueOnce([
      ...subscribers(3),
      ...subscribers(2, "b", "user-2"),
      subscriber(0, "c", "user-3"),
      subscriber(1, "c", "user-3"),
      subscriber(2, "c", "user-3"),
      subscriber(3, "c", "user-3"),
      subscriber(4, "c", "user-3"),
      subscriber(3),
      subscriber(2, "b", "user-2"),
    ]);
    const hook = controllableWebhook();

    const dispatching = dispatcher.dispatch(INCIDENT);
    await flush();
    expect(hook.count).toBe(10);

    // One of user-1's three sends ends, so both queued users hold two slots
    // each: equal counts, so the send that has waited longer wins (user-1's,
    // which queued first). A user count that stayed too high would see user-1
    // at three and pick user-2's later arrival instead.
    expect(hook.settle(target(0))).toBe(true);
    await flush();
    expect(hook.started[10]).toBe(target(3));
    expect(hook.count).toBe(11);

    await hook.drain();
    await dispatching;
    expect(hook.count).toBe(12);
    expect(hook.maxInFlight).toBe(10);
  });

  it("counts a slot that was handed over: a teammate's later send still goes ahead of a long queue", async () => {
    mockFindForIncident.mockResolvedValueOnce(subscribers(30));
    const hook = controllableWebhook();

    const first = dispatcher.dispatch(INCIDENT);
    await flush();
    // Every slot is handed over once, so all ten sends now in flight came from
    // the queue. A hand-over that did not count for user-1 would leave that
    // user at none, on a par with the teammate, and the longer wait would win.
    for (let n = 0; n < 10; n++) expect(hook.settle(target(n))).toBe(true);
    await flush();
    expect(hook.count).toBe(20);

    mockFindForIncident.mockResolvedValueOnce([subscriber(0, "b", "user-2")]);
    const second = new NotificationDispatcher().dispatch({ ...INCIDENT, id: "inc-002" });
    await flush();
    expect(hook.settle(target(10))).toBe(true);
    await flush();
    expect(hook.started[20]).toBe(target(0, "b"));

    await hook.drain();
    await Promise.all([first, second]);
    expect(hook.count).toBe(31);
    expect(hook.maxInFlight).toBe(10);
  });

  it("keeps a team's queue while its sends are still running", async () => {
    // The queue entry may only go away when the team is really idle: dropped
    // with sends still running, the next arrival would find an empty queue and
    // start at once, lifting the team past its ten.
    mockFindForIncident.mockResolvedValueOnce(subscribers(12));
    const hook = controllableWebhook();

    const first = dispatcher.dispatch(INCIDENT);
    await flush();
    expect(hook.count).toBe(10);

    // The two queued sends get their slots; ending one of them leaves nobody
    // waiting while nine sends are still open.
    expect(hook.settle(target(0))).toBe(true);
    expect(hook.settle(target(1))).toBe(true);
    await flush();
    expect(hook.count).toBe(12);
    expect(hook.settle(target(10))).toBe(true);
    await flush();
    expect(hook.count).toBe(12);

    // A later incident of the same team sees the nine sends that are open: one
    // starts at once, the other two wait for a slot.
    mockFindForIncident.mockResolvedValueOnce(subscribers(3, "b"));
    const second = dispatcher.dispatch({ ...INCIDENT, id: "inc-002" });
    await flush();
    expect(hook.count).toBe(13);
    expect(hook.maxInFlight).toBe(10);

    await hook.drain();
    await Promise.all([first, second]);
    expect(hook.count).toBe(15);
    expect(hook.maxInFlight).toBe(10);
  });

  it("bounds one team's sends across three staggered incidents of one user, in arrival order", async () => {
    // One dispatcher per incident, as the alert worker builds them.
    mockFindForIncident.mockResolvedValueOnce(subscribers(12));
    const hook = controllableWebhook();

    const first = dispatcher.dispatch(INCIDENT);
    await flush();
    expect(hook.count).toBe(10);

    // Two slots free: the two queued sends of the same user start, in the order
    // they arrived, and ten stay the most that are in flight at once.
    expect(hook.settle(target(0))).toBe(true);
    expect(hook.settle(target(1))).toBe(true);
    await flush();
    expect(hook.started.slice(10)).toEqual([target(10), target(11)]);
    expect(hook.count).toBe(12);

    // A second incident of the same team arrives while all ten slots are held,
    // so all three of its sends wait.
    mockFindForIncident.mockResolvedValueOnce(subscribers(3, "b"));
    const second = new NotificationDispatcher().dispatch({ ...INCIDENT, id: "inc-002" });
    await flush();
    expect(hook.count).toBe(12);

    // Three sends end, each handing its slot to the send that has waited
    // longest: the second incident's, in its arrival order.
    expect(hook.settle(target(2))).toBe(true);
    expect(hook.settle(target(3))).toBe(true);
    expect(hook.settle(target(4))).toBe(true);
    await flush();
    expect(hook.started.slice(12)).toEqual([target(0, "b"), target(1, "b"), target(2, "b")]);
    expect(hook.count).toBe(15);
    expect(hook.maxInFlight).toBe(10);

    // A third incident arrives with the ten slots held again, so nothing starts.
    mockFindForIncident.mockResolvedValueOnce(subscribers(2, "c"));
    const third = new NotificationDispatcher().dispatch({ ...INCIDENT, id: "inc-003" });
    await flush();
    expect(hook.count).toBe(15);

    await hook.drain();
    await Promise.all([first, second, third]);
    expect(hook.count).toBe(17);
    expect(hook.maxInFlight).toBe(10);
  });

  it("runs a retry only with a slot, so retries cannot lift a team above 10 in flight", async () => {
    vi.useFakeTimers();
    try {
      // The first subscriber's target answers at once with a failure, the other
      // ten never answer on their own, so the retry of the first one arrives
      // while the team's ten slots are held by sends that are still open.
      mockFindForIncident.mockResolvedValue(subscribers(11));
      const pending: Array<() => void> = [];
      let inFlight = 0;
      let maxInFlight = 0;
      mockSendWebhook.mockImplementation((url: string) => {
        if (url === target(0)) return Promise.reject(new Error("target down"));
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<void>((resolve) => {
          pending.push(() => {
            inFlight -= 1;
            resolve();
          });
        });
      });

      const dispatching = dispatcher.dispatch(INCIDENT);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSendWebhook).toHaveBeenCalledTimes(11);
      expect(maxInFlight).toBe(10);

      // Past the 1 s backoff: the retry waits, it does not run outside the
      // budget next to the ten sends that are still open.
      await vi.advanceTimersByTimeAsync(1001);
      expect(mockSendWebhook).toHaveBeenCalledTimes(11);
      expect(maxInFlight).toBe(10);

      // One of the ten ends and its slot goes to the waiting retry.
      pending[0]();
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSendWebhook).toHaveBeenCalledTimes(12);
      expect(maxInFlight).toBe(10);

      for (const settle of pending.slice(1)) settle();
      await vi.runAllTimersAsync();
      await dispatching;
      expect(mockSendWebhook).toHaveBeenCalledTimes(13);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs a send of another team immediately while the first team's 10 slots are held", async () => {
    mockFindForIncident.mockResolvedValueOnce(subscribers(11));
    const hook = controllableWebhook();

    const slowTeam = dispatcher.dispatch(INCIDENT);
    await flush();
    expect(hook.count).toBe(10);

    const other = { ...INCIDENT, id: "inc-002", teamId: "team-002" };
    mockFindForIncident.mockResolvedValueOnce([subscriber(0, "other")]);
    const otherTeam = dispatcher.dispatch(other);
    await flush();

    // The second team's one send went out next to the first team's ten.
    expect(hook.count).toBe(11);
    expect(hook.maxInFlight).toBe(11);

    await hook.drain();
    await Promise.all([slowTeam, otherTeam]);
  });

  it("holds no slot during the wait before a retry, so the queued subscriber runs at once", async () => {
    vi.useFakeTimers();
    try {
      mockFindForIncident.mockResolvedValue(subscribers(11));
      // The first ten subscribers (the ones that get a slot) fail their first
      // attempt; the eleventh succeeds. A slot kept across the backoff wait
      // would keep the eleventh subscriber waiting for a retry timer instead of
      // starting it as soon as a slot is free.
      const attempts = new Map<string, number>();
      mockSendWebhook.mockImplementation((url: string) => {
        const index = Number(url.slice(url.lastIndexOf("/") + 1));
        const tries = (attempts.get(url) ?? 0) + 1;
        attempts.set(url, tries);
        if (index < 10 && tries === 1) return Promise.reject(new Error("target down"));
        return Promise.resolve();
      });

      const dispatching = dispatcher.dispatch(INCIDENT);
      await vi.advanceTimersByTimeAsync(0);

      // No retry timer has been waited for, yet all eleven were sent.
      expect(mockSendWebhook).toHaveBeenCalledTimes(11);

      await vi.runAllTimersAsync();
      await dispatching;
      // The ten failing subscribers retried once each, the eleventh did not.
      expect(mockSendWebhook).toHaveBeenCalledTimes(21);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the slot back when a send throws, so a later incident of that team is delivered", async () => {
    vi.useFakeTimers();
    try {
      mockFindForIncident.mockResolvedValueOnce(subscribers(10));
      mockSendWebhook.mockRejectedValue(new Error("target down"));

      const failing = dispatcher.dispatch(INCIDENT);
      await vi.runAllTimersAsync();
      await failing;
      // All ten exhausted their three attempts and none kept a slot.
      expect(mockSendWebhook).toHaveBeenCalledTimes(30);

      mockFindForIncident.mockResolvedValueOnce([subscriber(99)]);
      mockSendWebhook.mockResolvedValue(undefined);
      const healthy = dispatcher.dispatch(INCIDENT);
      await vi.runAllTimersAsync();
      await healthy;
      expect(mockSendWebhook).toHaveBeenCalledTimes(31);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is not used by dispatchToSubscription, so a test send is not queued behind deliveries", async () => {
    mockFindForIncident.mockResolvedValue(subscribers(10));
    const hook = controllableWebhook();

    const dispatching = dispatcher.dispatch(INCIDENT);
    await flush();
    expect(hook.count).toBe(10);

    // The test route builds its own dispatcher and sends one loaded
    // subscription; it has its own per-user rate limiter, not this budget. The
    // send starts while all ten delivery slots of the same team are held.
    const testSend = dispatcher.dispatchToSubscription(subscriber(0), INCIDENT);
    await flush();
    expect(hook.count).toBe(11);

    await hook.drain();
    await Promise.all([dispatching, testSend]);
  });

  it("delivers a stored row whose config carries a key its channel does not read", async () => {
    mockFindForIncident.mockResolvedValue([
      makeWebhookSubscriber({ config: { url: "https://hooks.example.com/x", secret: "s", note: "kept" } }),
    ]);
    mockSendWebhook.mockResolvedValue(undefined);

    await dispatcher.dispatch(INCIDENT);

    expect(mockSendWebhook).toHaveBeenCalledOnce();
    expect(mockSendWebhook).toHaveBeenCalledWith(
      "https://hooks.example.com/x",
      expect.objectContaining({ incidentId: INCIDENT.id }),
      expect.objectContaining({ secret: "s" }),
    );
  });
});
