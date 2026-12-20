/**
 * Text for a failed action, always naming the action. `request()` throws a
 * plain `Error` carrying the server's message, which is appended. Anything
 * else is not written for users, so its message is left out and a generic
 * retry text is shown instead: a `TypeError` from an unexpected response
 * shape, a `SyntaxError` from a non-JSON answer, a network failure, an empty
 * message, or the `ApiStatusError` `request()` throws when the answer carries
 * no message at all (its name is not "Error").
 */
export function describeActionFailure(error: unknown, action: string): string {
  const message = error instanceof Error && error.name === "Error" ? error.message.trim() : "";
  if (message) {
    return `Could not ${action}: ${message}`;
  }
  return `Could not ${action}. Please try again.`;
}
