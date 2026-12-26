import type { IssueStatus } from "@prisma/client";
import { setImmediate as nextTurn } from "node:timers/promises";
import { prisma } from "../../repositories/prisma.js";
import { computeFingerprint, normalizeMessage } from "../ingestion/fingerprint.js";
import { createChildLogger } from "../../logger.js";
import { config } from "../../config/index.js";

const log = createChildLogger("issue-service");

// The shared length bound for the issue title and for the `service` and
// `host` of an ingested entry: values are cut to this many UTF-16 code
// units before they are stored, emitted or fingerprinted.
export const SHORT_TEXT_MAX_CHARS = 200;

// Cuts a string to at most maxChars code units without splitting a surrogate
// pair: when the cut would fall right after a high surrogate, that surrogate
// is dropped too, so the result never ends in half of a pair (a lone
// surrogate in stored text is what makes ClickHouse refuse a row).
export function cutShortText(text: string, maxChars: number = SHORT_TEXT_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const last = text.charCodeAt(maxChars - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, maxChars - 1) : text.slice(0, maxChars);
}

// Issues with a lastSeen older than this are deleted by the expiry worker
// (issue-expiry-worker.ts), except issues that are assigned or IGNORED.
export const ISSUE_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

// How much message text is fingerprinted before the event loop gets a turn.
const MAX_CHARS_PER_TURN = 256 * 1024;

// One error or fatal entry of a batch as trackErrors needs it.
export interface IssueErrorInput {
  level: string;
  service: string;
  message: string;
}

// Outcome of IssueService.trackErrors: notRecorded is the number of error
// events the team's issue limit refused (each of them a new fingerprint,
// already logged by the caller as one warning per batch). It never counts a
// known fingerprint and never counts a failed write, both of which are the
// service's own problem, not the limit's.
export interface IssueTrackErrorsResult {
  notRecorded: number;
}

export class IssueService {
  // Records the error and fatal entries of one batch as issues, in a bounded
  // amount of database work per batch rather than per entry. It computes the
  // fingerprint of every entry and groups the entries by it, so N copies of
  // one message cost one row and one write, not N. It reads the fingerprints
  // this batch already knows in one findMany, then:
  //   - a known fingerprint is counted with at most one conditional update
  //     (a second, status-free one only if the first matched nothing), whatever
  //     the team's issue count, so the limit can never refuse a known issue;
  //   - before each create the team's issues are counted, and a row is created
  //     only while the team is under config.issuesMaxPerTeam. Once a count
  //     reaches the limit
  //     the rest of the batch's new fingerprints are refused without a
  //     statement, so a full team runs one read and one bounded count for a
  //     batch of refused errors and nothing else.
  // The count and the create are two steps, so batches at the same time can
  // exceed the limit only by the batches in flight. The method never rejects:
  // a failed read or write is logged and that fingerprint is skipped, so one
  // bad row cannot cost the rest of the batch.
  async trackErrors(teamId: string, errors: IssueErrorInput[]): Promise<IssueTrackErrorsResult> {
    const now = new Date();

    // Group the batch by fingerprint: the occurrence count and the level,
    // service and title of the first entry that carried it.
    const groups = new Map<string, { occurrences: number; level: string; service: string; title: string }>();
    let unyielded = 0;
    for (const entry of errors) {
      // Fingerprints of long messages take time; let other requests run.
      unyielded += entry.message.length;
      if (unyielded > MAX_CHARS_PER_TURN) {
        unyielded = 0;
        await nextTurn();
      }
      const fingerprint = computeFingerprint(entry.level, entry.service, entry.message);
      const seen = groups.get(fingerprint);
      if (seen) {
        seen.occurrences += 1;
      } else {
        groups.set(fingerprint, {
          occurrences: 1,
          level: entry.level,
          service: entry.service,
          title: cutShortText(normalizeMessage(entry.message)),
        });
      }
    }

    // One read says which of these fingerprints the team already owns. If it
    // fails there is nothing safe to write (every entry would look new), so
    // the batch is skipped with one log line and no events are refused.
    let known: Set<string>;
    try {
      const rows = await prisma.issue.findMany({
        where: { teamId, fingerprint: { in: [...groups.keys()] } },
        select: { fingerprint: true },
      });
      known = new Set(rows.map((row) => row.fingerprint));
    } catch (err) {
      log.error({ err, teamId, fingerprints: groups.size }, "Failed to look up known issue fingerprints");
      return { notRecorded: 0 };
    }

    let notRecorded = 0;
    let teamFull = false;
    for (const [fingerprint, group] of groups) {
      // Known: always counted, never refused. A fingerprint the read above
      // saw but whose row is gone by now (both updates match nothing) is
      // treated as new below, like one the read never saw.
      if (known.has(fingerprint)) {
        let counted: boolean;
        try {
          counted = await this.countOccurrence(teamId, fingerprint, now, group.occurrences);
        } catch (err) {
          log.error({ err, teamId, fingerprint }, "Failed to count issue occurrence");
          continue;
        }
        if (counted) continue;
      }

      // New (or deleted since the read): ask the limit before every create.
      // Once one count reaches it, the team is full for the rest of this batch
      // and no further statement runs.
      if (!teamFull) {
        try {
          // take bounds the count for a team far over the limit. Prisma orders
          // a count with take, by id unless told otherwise, which would sort
          // all rows of the team; by fingerprint it walks the unique index.
          const owned = await prisma.issue.count({
            where: { teamId },
            orderBy: { fingerprint: "asc" },
            take: config.issuesMaxPerTeam,
          });
          if (owned >= config.issuesMaxPerTeam) teamFull = true;
        } catch (err) {
          log.error({ err, teamId, fingerprint }, "Failed to count team issues");
          continue;
        }
      }
      if (teamFull) {
        notRecorded += group.occurrences;
        continue;
      }

      try {
        // Two batches can create the same new fingerprint at once: the one
        // whose insert was skipped counts its occurrences on the other's row.
        const { count: created } = await prisma.issue.createMany({
          data: [
            {
              teamId,
              fingerprint,
              title: group.title,
              level: group.level,
              service: group.service,
              status: "NEW",
              firstSeen: now,
              lastSeen: now,
              eventCount: group.occurrences,
            },
          ],
          skipDuplicates: true,
        });
        if (created === 0 && !(await this.countOccurrence(teamId, fingerprint, now, group.occurrences))) {
          log.error({ teamId, fingerprint }, "Failed to count occurrence on existing issue");
        }
      } catch (err) {
        log.error({ err, teamId, fingerprint }, "Failed to create issue");
      }
    }

    return { notRecorded };
  }

  // Counts the given number of occurrences on the row with this fingerprint,
  // if it exists. The first statement carries its condition, so a
  // status change made between the read above and here is respected by the
  // update itself: a non-IGNORED issue becomes ONGOING again (as before), and
  // only if that statement matched nothing (an issue that was IGNORED at the
  // read and may have been un-IGNORED since) does a second statement run, one
  // that carries no status condition at all so it matches whatever the status
  // is now and updates only lastSeen and eventCount, leaving an IGNORED issue
  // IGNORED. Returns whether a row was updated; false means the row is gone.
  private async countOccurrence(
    teamId: string,
    fingerprint: string,
    now: Date,
    occurrences: number,
  ): Promise<boolean> {
    const active = await prisma.issue.updateMany({
      where: { teamId, fingerprint, status: { not: "IGNORED" } },
      data: { lastSeen: now, eventCount: { increment: occurrences }, status: "ONGOING" },
    });
    if (active.count > 0) return true;
    const any = await prisma.issue.updateMany({
      where: { teamId, fingerprint },
      data: { lastSeen: now, eventCount: { increment: occurrences } },
    });
    return any.count > 0;
  }

  // Deletes issues nobody has seen for ISSUE_STALE_AFTER_MS, except issues
  // that are assigned or set to IGNORED: both exceptions are conditions of
  // the where of the one delete, so an assignment or a status change made
  // after the worker fired is respected by the delete itself. A failing run
  // is logged and reported as zero deletions, so the expiry worker's later
  // runs are unaffected.
  async deleteStale(): Promise<number> {
    try {
      const cutoff = new Date(Date.now() - ISSUE_STALE_AFTER_MS);
      const { count } = await prisma.issue.deleteMany({
        where: { lastSeen: { lt: cutoff }, assigneeId: null, status: { not: "IGNORED" } },
      });
      if (count > 0) log.info({ deleted: count }, "Deleted expired issues");
      return count;
    } catch (err) {
      log.error({ err }, "Failed to delete expired issues");
      return 0;
    }
  }

  async list(
    teamId: string,
    filters?: { query?: string; status?: IssueStatus; service?: string; level?: string },
    sort?: {
      sortBy?: "lastSeen" | "firstSeen" | "eventCount" | "service" | "level" | "status";
      sortDirection?: "asc" | "desc";
    },
    limit = 50,
    offset = 0,
  ) {
    const where: Record<string, unknown> = { teamId };
    if (filters?.query) {
      where.title = { contains: filters.query, mode: "insensitive" };
    }
    if (filters?.status) where.status = filters.status;
    if (filters?.service) {
      where.service = { contains: filters.service, mode: "insensitive" };
    }
    if (filters?.level) where.level = filters.level;
    const sortBy = sort?.sortBy ?? "lastSeen";
    const sortDirection = sort?.sortDirection ?? "desc";

    const [issues, total] = await Promise.all([
      prisma.issue.findMany({
        where,
        orderBy: { [sortBy]: sortDirection },
        take: limit,
        skip: offset,
        include: { assignee: { select: { id: true, name: true, email: true } } },
      }),
      prisma.issue.count({ where }),
    ]);

    return { issues, total };
  }

  async getById(id: string) {
    return prisma.issue.findUnique({
      where: { id },
      include: { assignee: { select: { id: true, name: true, email: true } } },
    });
  }

  async updateStatus(id: string, status: IssueStatus) {
    return prisma.issue.update({
      where: { id },
      data: { status },
    });
  }

  async assign(id: string, assigneeId: string | null) {
    return prisma.issue.update({
      where: { id },
      data: { assigneeId },
    });
  }
}
