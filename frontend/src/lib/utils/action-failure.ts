/**
 * Text for a failed action, always naming the action. `request()` throws a
 * plain `Error` carrying the server's message, which is appended. Anything
 * else (a `TypeError` from an unexpected response shape, a `SyntaxError` from a
 * non-JSON answer, a network failure, an empty message) is not written for
 * users, so its message is left out and a generic retry text is shown instead.
 */
export function describeActionFailure(error: unknown, action: string): string {
  if (error instanceof Error && error.name === "Error" && error.message) {
    return `Could not ${action}: ${error.message}`;
  }
  return `Could not ${action}. Please try again.`;
}
