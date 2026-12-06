import { prisma } from "../../repositories/prisma.js";
import { createChildLogger } from "../../logger.js";

const log = createChildLogger("subscription-service");

type AlertSubscriptionRow = NonNullable<Awaited<ReturnType<typeof prisma.alertSubscription.findFirst>>>;

export type SubscriptionUpdateResult =
  | { status: "updated"; subscription: AlertSubscriptionRow }
  | { status: "conflict" }
  | { status: "not_found" };

export class SubscriptionService {
  async listByUser(userId: string, teamId: string) {
    const rows = await prisma.alertSubscription.findMany({
      where: { userId, teamId },
      include: { rule: { select: { id: true, name: true, teamId: true } } },
      orderBy: { createdAt: "desc" },
    });
    // A subscription made before POST /subscriptions checked the rule's team can
    // point at another team's rule. Keep the row (the owner can still see and
    // delete it) but return it with rule null, so that rule's name is never
    // shown; ruleId stays the id the subscriber supplied.
    return rows.map(({ rule, ...row }) => ({
      ...row,
      rule: rule && rule.teamId === teamId ? { id: rule.id, name: rule.name } : null,
    }));
  }

  async create(data: {
    userId: string;
    teamId: string;
    ruleId?: string;
    channel: "EMAIL" | "WEBHOOK" | "SLACK" | "MSTEAMS";
    config: Record<string, unknown>;
    severities?: string[];
  }) {
    const subscription = await prisma.alertSubscription.create({
      data: {
        userId: data.userId,
        teamId: data.teamId,
        ruleId: data.ruleId ?? null,
        channel: data.channel,
        config: data.config as Parameters<typeof prisma.alertSubscription.create>[0]["data"]["config"],
        severities: data.severities ?? [],
        enabled: true,
      },
    });
    log.info({ subscriptionId: subscription.id, userId: data.userId }, "Subscription created");
    return subscription;
  }

  // Writes only when the row still carries the updatedAt the caller read (and
  // validated against), and moves updatedAt on with every write so the next
  // conditional write sees a different version. count 0 means the row changed
  // or is gone: a second look tells the two apart. updatedAt is set explicitly,
  // strictly later than the one read, so two writes within one millisecond
  // still differ and no engine behaviour of updateMany is relied on.
  async update(
    id: string,
    userId: string,
    data: {
      channel?: "EMAIL" | "WEBHOOK" | "SLACK" | "MSTEAMS";
      config?: Record<string, unknown>;
      severities?: string[];
      enabled?: boolean;
    },
    readUpdatedAt: Date,
  ): Promise<SubscriptionUpdateResult> {
    const { config, ...rest } = data;
    const { count } = await prisma.alertSubscription.updateMany({
      where: { id, userId, updatedAt: readUpdatedAt },
      data: {
        ...rest,
        ...(config !== undefined
          ? { config: config as Parameters<typeof prisma.alertSubscription.update>[0]["data"]["config"] }
          : {}),
        updatedAt: new Date(Math.max(Date.now(), readUpdatedAt.getTime() + 1)),
      },
    });
    const row = await prisma.alertSubscription.findFirst({ where: { id, userId } });
    if (!row) return { status: "not_found" };
    if (count === 0) return { status: "conflict" };
    return { status: "updated", subscription: row };
  }

  async delete(id: string, userId: string) {
    return prisma.alertSubscription.delete({
      where: { id, userId },
    });
  }

  async findForIncident(ruleId: string, teamId: string, severity: string) {
    return prisma.alertSubscription.findMany({
      where: {
        teamId,
        enabled: true,
        // Only active, current members: a row left behind by a removed member or
        // kept by a disabled user is skipped.
        user: { status: "ACTIVE", teams: { some: { teamId } } },
        OR: [{ ruleId }, { ruleId: null }],
        AND: [
          {
            OR: [{ severities: { isEmpty: true } }, { severities: { has: severity } }],
          },
        ],
      },
      include: { user: { select: { id: true, email: true, name: true } } },
    });
  }
}
