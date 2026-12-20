import { afterEach, describe, expect, it, vi } from "vitest";

import { deleteAlertRule, getLogFacets, updateAlertRule } from "@/lib/api/client";
import { describeActionFailure } from "@/lib/utils/action-failure";

function failWith(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => body,
    }),
  );
}

function failWithoutBody(status: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => {
        throw new SyntaxError("Unexpected end of JSON input");
      },
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("request() error messages", () => {
  it("keeps a plain string error as the message", async () => {
    failWith(404, { error: "Alert rule not found" });
    await expect(deleteAlertRule("r1", "tok")).rejects.toThrow("Alert rule not found");
  });

  it("keeps the message of an answer whose body carries only `message`", async () => {
    failWith(502, { message: "Backend unreachable" });
    const error = await deleteAlertRule("r1", "tok").catch((e: Error) => e);
    expect((error as Error).message).toBe("Backend unreachable");
    expect((error as Error).name).toBe("Error");
  });

  it("turns a flattened validation error into a readable message", async () => {
    failWith(400, {
      error: {
        formErrors: ["At least one field is required"],
        fieldErrors: { name: ["Too small: expected at least 2"], windowMinutes: ["Too big", "Not an integer"] },
      },
    });
    const error = await updateAlertRule("r1", "tok", { name: "x" }).catch((e: Error) => e);
    expect((error as Error).message).toBe(
      "At least one field is required; name: Too small: expected at least 2; windowMinutes: Too big, Not an integer",
    );
    expect((error as Error).message).not.toContain("[object Object]");
  });

  it("falls back to the status line when the error object has no messages", async () => {
    failWith(400, { error: { formErrors: [], fieldErrors: {} } });
    const error = await deleteAlertRule("r1", "tok").catch((e: Error) => e);
    expect((error as Error).message).toBe("API request failed: 400");
    expect((error as Error).name).toBe("ApiStatusError");
  });

  it("shows the query job cap's 429 message when facets are refused", async () => {
    failWith(429, {
      error: "Too many query jobs in flight for this team, try again shortly",
      retryAfter: 5,
    });
    await expect(getLogFacets("t1", "tok")).rejects.toThrow(
      "Too many query jobs in flight for this team, try again shortly",
    );
  });
});

// The status line is meant for logs, not for the user: what request() throws
// for an answer without a usable message must reach describeActionFailure as
// "not written for users", so the action text falls back to the retry wording.
describe("request() answers without a usable message, through describeActionFailure", () => {
  async function actionTextFor(fetchStub: () => void): Promise<string> {
    fetchStub();
    const error = await updateAlertRule("r1", "tok", { name: "x" }).catch((e: unknown) => e);
    return describeActionFailure(error, "update the rule");
  }

  it("shows the generic retry text when the answer carries no body at all", async () => {
    expect(await actionTextFor(() => failWithoutBody(502))).toBe(
      "Could not update the rule. Please try again.",
    );
  });

  it("shows the generic retry text when the answer carries only the status", async () => {
    expect(await actionTextFor(() => failWith(403, { ok: false }))).toBe(
      "Could not update the rule. Please try again.",
    );
  });

  it("keeps the server's own message", async () => {
    expect(await actionTextFor(() => failWith(403, { error: "You do not have access to this rule" }))).toBe(
      "Could not update the rule: You do not have access to this rule",
    );
  });
});
