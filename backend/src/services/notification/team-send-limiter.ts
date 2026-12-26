// One team's notification requests share this many in-flight slots at a time,
// whatever the number of incidents, subscribers and NotificationDispatcher
// instances of that team. The count is module-level on purpose: the test route
// builds a dispatcher per request and the alert worker builds one per incident,
// so a per-instance counter would bound nothing. It is per backend process:
// with several replicas each process holds up to this many per team.
const MAX_IN_FLIGHT_PER_TEAM = 10;

interface WaitingSend {
  userId: string;
  resolve: () => void;
}

interface TeamQueue {
  inFlight: number;
  // Slots held right now, per user of this team. No limit per user: it is only
  // the yardstick the next freed slot is handed out by.
  inFlightByUser: Map<string, number>;
  // In arrival order; the entry list is never reordered.
  waiting: WaitingSend[];
}

const queues = new Map<string, TeamQueue>();

// Runs `send` while it holds one slot of `teamId`, waiting for a free slot
// first. The slot covers the call itself: a caller that waits for a slot is not
// counted, and the wait between two retries of the same subscriber holds no
// slot either. The slot is given back when the call settles, also when it
// rejects, so a target that fails gives it up at once. A target that never
// answers holds its slot until the request's own timeout (10 s, see safeFetch)
// ends it, so a hanging target costs its team one slot for up to that long.
//
// A freed slot goes to the waiting send whose user holds the fewest slots of
// this team right now; among equals the one that has waited longest wins. There
// is no limit per user, only this ordering: a teammate of a user whose 10
// targets hang is served by the first slot that frees, not after that user's
// whole queue. The team limit of 10 stays, and a free slot is never left idle
// while a send waits. One team's full queue never holds up another team.
export async function withTeamSendSlot<T>(
  teamId: string,
  userId: string,
  send: () => Promise<T>,
): Promise<T> {
  let queue = queues.get(teamId);
  if (!queue) {
    queue = { inFlight: 0, inFlightByUser: new Map(), waiting: [] };
    queues.set(teamId, queue);
  }
  const held = queue;

  // The check and the increment below run in one tick, so no other call can
  // take the last slot between them. A caller that has to wait is resumed only
  // by a release that hands its slot over (that release leaves the team count
  // as it is), so the team count never goes above the limit. Which waiter a
  // release picks is the ordering described above: a later arrival whose user
  // holds fewer slots is served before an earlier waiter whose user holds many.
  if (held.inFlight >= MAX_IN_FLIGHT_PER_TEAM) {
    await new Promise<void>((resolve) => held.waiting.push({ userId, resolve }));
  } else {
    held.inFlight += 1;
    addUser(held, userId);
  }
  try {
    return await send();
  } finally {
    settle(held, teamId, userId);
  }
}

function addUser(queue: TeamQueue, userId: string): void {
  queue.inFlightByUser.set(userId, (queue.inFlightByUser.get(userId) ?? 0) + 1);
}

function removeUser(queue: TeamQueue, userId: string): void {
  const left = (queue.inFlightByUser.get(userId) ?? 0) - 1;
  if (left > 0) queue.inFlightByUser.set(userId, left);
  else queue.inFlightByUser.delete(userId);
}

// The waiting send whose user holds the fewest slots, earliest arrival among
// equals. The scan walks the queue in arrival order and only a strictly
// smaller count wins, so the first (earliest) of the equally fewest is taken.
function takeNext(queue: TeamQueue): WaitingSend | null {
  let best = -1;
  let bestCount = 0;
  for (let i = 0; i < queue.waiting.length; i++) {
    const count = queue.inFlightByUser.get(queue.waiting[i].userId) ?? 0;
    if (best === -1 || count < bestCount) {
      best = i;
      bestCount = count;
    }
  }
  if (best === -1) return null;
  return queue.waiting.splice(best, 1)[0];
}

function settle(queue: TeamQueue, teamId: string, userId: string): void {
  removeUser(queue, userId);
  const next = takeNext(queue);
  if (next) {
    // The slot is handed over, not freed: the team count stays as it is and
    // only changes hands, so the waiting send starts with it held and no later
    // arrival can take it away first.
    addUser(queue, next.userId);
    next.resolve();
    return;
  }
  queue.inFlight -= 1;
  if (queue.inFlight === 0 && queue.waiting.length === 0 && queues.get(teamId) === queue) {
    // Idle with nobody waiting: drop the entry so the map does not grow
    // with the number of teams this process ever delivered for.
    queues.delete(teamId);
  }
}
