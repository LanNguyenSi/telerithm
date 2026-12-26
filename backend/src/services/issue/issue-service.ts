import { Prisma, type IssueStatus } from "@prisma/client";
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

// Issues with a lastSeen older than this are deleted by the expiry timer
// (server.ts), except issues that are assigned or IGNORED.
export const ISSUE_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

// Outcome of IssueService.trackError: "recorded" when the event was counted
// on an issue (created or updated), "capped" when the team already owns
// config.issuesMaxPerTeam issues and the event's new fingerprint created
// nothing, and "failed" when the write itself failed (already logged).
export type IssueTrackOutcome = "recorded" | "capped" | "failed";

export class IssueService {
  async trackError(
    teamId: string,
    level: string,
    service: string,
    message: string,
  ): Promise<IssueTrackOutcome> {
    const fingerprint = computeFingerprint(level, service, message);
    const title = cutShortText(normalizeMessage(message));
    const now = new Date();

    try {
      // Update first, so the cap below can only ever refuse a new
      // fingerprint: a known one is always counted and updated, whatever
      // the team's issue count.
      if (await this.countOccurrence(teamId, fingerprint, now)) return "recorded";

      const owned = await prisma.issue.count({ where: { teamId } });
      if (owned >= config.issuesMaxPerTeam) return "capped";

      try {
        await prisma.issue.create({
          data: {
            teamId,
            fingerprint,
            title,
            level,
            service,
            status: "NEW",
            firstSeen: now,
            lastSeen: now,
            eventCount: 1,
          },
        });
        return "recorded";
      } catch (err) {
        // Two chains can create the same fingerprint at once: the loser of
        // the unique constraint counts its event on the row the winner made.
        if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") throw err;
        if (await this.countOccurrence(teamId, fingerprint, now)) return "recorded";
        throw err;
      }
    } catch (err) {
      log.error({ err, teamId, fingerprint }, "Failed to track issue");
      return "failed";
    }
  }

  // Counts one occurrence on the row with this fingerprint, if it exists,
  // as one conditional statement per case so an assignment or a status
  // change made between the reads and here is respected by the update
  // itself: a non-IGNORED issue becomes ONGOING again (as before), an
  // IGNORED one keeps its status and only gets its count and last
  // occurrence updated. Returns whether a row was updated.
  private async countOccurrence(teamId: string, fingerprint: string, now: Date): Promise<boolean> {
    const active = await prisma.issue.updateMany({
      where: { teamId, fingerprint, status: { not: "IGNORED" } },
      data: { lastSeen: now, eventCount: { increment: 1 }, status: "ONGOING" },
    });
    if (active.count > 0) return true;
    const ignored = await prisma.issue.updateMany({
      where: { teamId, fingerprint, status: "IGNORED" },
      data: { lastSeen: now, eventCount: { increment: 1 } },
    });
    return ignored.count > 0;
  }

  // Deletes issues nobody has seen for ISSUE_STALE_AFTER_MS, except issues
  // that are assigned or set to IGNORED: both exceptions are conditions of
  // the where of the one delete, so an assignment or a status change made
  // after the timer fired is respected by the delete itself. A failing run
  // is logged and reported as zero deletions, so the expiry timer's later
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
