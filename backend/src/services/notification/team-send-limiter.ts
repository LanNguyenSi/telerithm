// One team's notification requests share this many in-flight slots at a time,
// whatever the number of incidents, subscribers and NotificationDispatcher
// instances of that team. The count is module-level on purpose: the test route
// builds a dispatcher per request and the alert worker builds one per incident,
// so a per-instance counter would bound nothing. It is per backend process:
// with several replicas each process holds up to this many per team.
const MAX_IN_FLIGHT_PER_TEAM = 10;

interface TeamQueue {
  inFlight: number;
  waiting: Array<() => void>;
}

const queues = new Map<string, TeamQueue>();

// Runs `send` while it holds one slot of `teamId`, waiting in arrival order for
// a free slot first. The slot covers the call itself: a caller that waits for a
// slot is not counted, and the wait between two retries of the same subscriber
// holds no slot either. The slot is given back when the call settles, also when
// it rejects, so a target that fails or hangs cannot take the team's quota.
// One team's full queue never holds up another team.
export async function withTeamSendSlot<T>(teamId: string, send: () => Promise<T>): Promise<T> {
  let queue = queues.get(teamId);
  if (!queue) {
    queue = { inFlight: 0, waiting: [] };
    queues.set(teamId, queue);
  }
  const held = queue;

  // The check and the increment below run in one tick, so no other call can
  // take the last slot between them. A caller that has to wait is resumed only
  // by a release that hands its slot over (that release leaves the count as
  // it is), so the count never goes above the limit and a waiter is never
  // overtaken by a later arrival.
  if (held.inFlight >= MAX_IN_FLIGHT_PER_TEAM) {
    await new Promise<void>((resolve) => held.waiting.push(resolve));
  } else {
    held.inFlight += 1;
  }
  try {
    return await send();
  } finally {
    const next = held.waiting.shift();
    if (next) {
      next();
    } else {
      held.inFlight -= 1;
      if (held.inFlight === 0 && queues.get(teamId) === held) {
        // Idle with nobody waiting: drop the entry so the map does not grow
        // with the number of teams this process ever delivered for.
        queues.delete(teamId);
      }
    }
  }
}
