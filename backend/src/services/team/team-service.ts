import type {
  AuthResult,
  LogSource,
  RegistrationResult,
  Team,
  TeamInvite,
  CreatedTeamInvite,
  TeamWithRole,
  User,
} from "../../types/domain.js";
import { config } from "../../config/index.js";
import { AuthenticationError, InviteRejectedError, NotFoundError, RejectedError } from "../../errors.js";
import { prisma } from "../../repositories/prisma.js";
import { generateId, hashValue } from "../../utils/id.js";
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from "../../utils/password.js";
import { sourceKeyHint } from "../../utils/source-key-hint.js";
import { createChildLogger } from "../../logger.js";
import { findActiveSession } from "./active-session.js";

const log = createChildLogger("team-service");

function sanitizeUser(user: {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  createdAt: Date;
}): Omit<User, "passwordHash"> {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role as User["role"],
    status: user.status as User["status"],
    createdAt: user.createdAt.toISOString(),
  };
}

// What a list or rename response carries of the ingest key: nothing (MEMBER,
// VIEWER) or the stored masked hint (OWNER and ADMIN). The field is omitted
// rather than masked when nothing is shown, so a response for a read-only or
// ordinary member has neither `apiKey` nor `keyHint`. The create and rotate
// answers instead pass the freshly generated key as `issuedKey`: it is the
// only moment the clear key exists, because the database holds its SHA-256 and
// its hint and nothing else.
export type SourceKeyView = "none" | "hint";

// Maps a logSource row to the API shape. The row's hash is never part of it.
function toLogSource(
  s: {
    id: string;
    teamId: string;
    name: string;
    type: string;
    config: unknown;
    retentionDays: number;
    createdAt: Date;
    keyHint: string;
  },
  keyView: SourceKeyView | { issuedKey: string },
): LogSource {
  return {
    id: s.id,
    teamId: s.teamId,
    name: s.name,
    type: s.type as LogSource["type"],
    config: s.config as Record<string, unknown>,
    retentionDays: s.retentionDays,
    createdAt: s.createdAt.toISOString(),
    ...(typeof keyView === "object" ? { apiKey: keyView.issuedKey } : {}),
    ...(keyView === "hint" ? { keyHint: s.keyHint } : {}),
  };
}

function generateSourceApiKey(): string {
  return `lf_${generateId().replace(/-/g, "").slice(0, 24)}`;
}

// The one home of the rule "may manage invites" for a team role: the invite
// routes gate on it, and acceptInvite applies it to the invite's creator, so
// an invite lives only while its creator still holds the right to issue one.
// A creator who loses it (removed, demoted below ADMIN, or no longer ACTIVE)
// can no longer land an invite through the token they handed out.
export function canManageInvites(role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER"): boolean {
  return role === "OWNER" || role === "ADMIN";
}

// The single answer for every way an invite can die with its creator: it names
// no creator, no role and no status, so it reveals nothing about them.
const INVITE_NO_LONGER_VALID = "Invite is no longer valid";

const INVITE_ONLY = "Registration is currently invite-only";

// The one answer to a failed login in approval mode.
const INVALID_OR_UNAPPROVED = "Invalid credentials, or the account is not approved yet";

function pendingRegistration(user: Parameters<typeof sanitizeUser>[0]): RegistrationResult {
  return {
    status: "pending_approval",
    message: "Your account has been created and is waiting for admin approval.",
    user: sanitizeUser(user),
  };
}

export class TeamService {
  // Sign-up is public. Invite-only mode refuses before the address is looked up,
  // and approval mode answers a taken address like a free one (login names no
  // pending account there, so signing in afterwards does not tell them apart).
  // Open mode does tell: a free address gets a session, a taken one a 400.
  async register(email: string, password: string, name: string): Promise<RegistrationResult> {
    const normalizedEmail = email.trim().toLowerCase();
    const isBootstrapAdmin =
      config.adminEmail !== undefined && normalizedEmail === config.adminEmail.trim().toLowerCase();

    if (config.registrationMode === "invite-only" && !isBootstrapAdmin) {
      throw new RejectedError(INVITE_ONLY);
    }

    // Hashed before the lookup, so a taken address costs the same bcrypt run as
    // a free one.
    const passwordHash = await hashPassword(password);
    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existing) {
      return this.answerTakenAddress(normalizedEmail, name);
    }

    const status: User["status"] =
      config.registrationMode === "approval" && !isBootstrapAdmin ? "PENDING" : "ACTIVE";
    const role: User["role"] = isBootstrapAdmin ? "ADMIN" : "USER";

    let user: Awaited<ReturnType<typeof prisma.user.create>>;
    try {
      user = await prisma.user.create({
        data: {
          email: normalizedEmail,
          passwordHash,
          name,
          role,
          status,
        },
      });
    } catch (error) {
      // A concurrent sign-up took the address after the lookup.
      if ((error as { code?: unknown }).code === "P2002") {
        return this.answerTakenAddress(normalizedEmail, name);
      }
      throw error;
    }

    if (!config.multiTenant && status === "ACTIVE") {
      await this.addUserToDefaultTeam(user.id, role === "ADMIN" ? "OWNER" : "MEMBER");
    }

    log.info({ userId: user.id, email: normalizedEmail, status, role }, "User registered");

    if (status === "PENDING") {
      return pendingRegistration(user);
    }

    return this.createSession(user);
  }

  // Approval mode answers a taken address like a new registration (a made-up
  // PENDING user built from what was sent, nothing written). The other modes
  // reject it with a text that does not name the account.
  private answerTakenAddress(email: string, name: string): RegistrationResult {
    if (config.registrationMode === "approval") {
      return pendingRegistration({
        id: generateId(),
        email,
        name,
        role: "USER",
        status: "PENDING",
        createdAt: new Date(),
      });
    }
    throw new RejectedError(config.registrationMode === "invite-only" ? INVITE_ONLY : "Registration failed");
  }

  // The account's status is named only to a caller who knows its password.
  // Approval mode does not name a pending one at all: a sign-up for a taken
  // address writes nothing, so "pending" for the chosen password would tell a
  // free address from a taken one.
  async login(email: string, password: string): Promise<AuthResult> {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    const valid = await verifyPassword(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    const approval = config.registrationMode === "approval";
    const failed = approval ? INVALID_OR_UNAPPROVED : "Invalid credentials";
    if (!user || !valid) {
      throw new AuthenticationError(failed);
    }

    if (user.status === "PENDING") {
      throw new AuthenticationError(approval ? failed : "Your account is pending admin approval");
    }
    if (user.status === "DISABLED") {
      throw new AuthenticationError("Your account has been disabled");
    }

    log.info({ userId: user.id }, "User logged in");
    return this.createSession(user);
  }

  async listTeamsForUser(userId: string): Promise<TeamWithRole[]> {
    const memberships = await prisma.teamMember.findMany({
      where: { userId },
      include: { team: true },
    });
    return memberships.map((m) => ({
      id: m.team.id,
      name: m.team.name,
      slug: m.team.slug,
      createdAt: m.team.createdAt.toISOString(),
      role: m.role,
    }));
  }

  async createTeam(token: string, name: string, slug: string): Promise<Team> {
    if (!config.multiTenant) {
      throw new RejectedError("Team creation is disabled in single-tenant mode");
    }
    const session = await this.validateToken(token);
    const team = await prisma.team.create({
      data: {
        name,
        slug,
        members: {
          create: { userId: session.userId, role: "OWNER" },
        },
      },
    });
    log.info({ teamId: team.id, slug }, "Team created");
    return {
      id: team.id,
      name: team.name,
      slug: team.slug,
      createdAt: team.createdAt.toISOString(),
    };
  }

  async listSources(teamId: string, options: { keyView: SourceKeyView }): Promise<LogSource[]> {
    const sources = await prisma.logSource.findMany({ where: { teamId } });
    return sources.map((s) => toLogSource(s, options.keyView));
  }

  // Renames a source. The update is scoped by id AND team so a caller can never
  // reach another team's source through a guessed id; a missing row surfaces as
  // Prisma's P2025 for the route to map to 404.
  async renameSource(
    teamId: string,
    sourceId: string,
    name: string,
    options: { keyView: SourceKeyView },
  ): Promise<LogSource> {
    const source = await prisma.logSource.update({
      where: { id: sourceId, teamId },
      data: { name },
    });
    log.info({ sourceId, teamId }, "Source renamed");
    return toLogSource(source, options.keyView);
  }

  // The create response is the one place any role sees the new source's key,
  // once, so it can start sending logs. Only the key's SHA-256 and its masked
  // hint are stored.
  async createSource(teamId: string, name: string, type: LogSource["type"]): Promise<LogSource> {
    const apiKey = generateSourceApiKey();
    const source = await prisma.logSource.create({
      data: {
        teamId,
        name,
        type,
        config: {},
        retentionDays: 7,
        apiKeyHash: hashValue(apiKey),
        keyHint: sourceKeyHint(apiKey),
      },
    });
    log.info({ sourceId: source.id, teamId }, "Source created");
    return toLogSource(source, { issuedKey: apiKey });
  }

  // Deletes the source row and nothing else. Ingest authenticates by looking
  // the key's hash up on this table, so the key stops working at once. Logs already
  // stored in ClickHouse are not touched; they age out with the table TTL. The
  // delete is scoped by id AND team (a missing row surfaces as Prisma's P2025
  // for the route to map to 404).
  async deleteSource(teamId: string, sourceId: string): Promise<void> {
    await prisma.logSource.delete({ where: { id: sourceId, teamId } });
    log.info({ sourceId, teamId }, "Source deleted");
  }

  // Replaces the source's ingest key in place (hard cutover: the old key is
  // rejected by the next ingest request, no grace window). Hash and hint are
  // written in one statement. The returned source carries the new clear key;
  // the route sends it once and nothing can read it again, a lost key is
  // replaced by another rotation.
  async rotateSourceKey(teamId: string, sourceId: string): Promise<LogSource> {
    const apiKey = generateSourceApiKey();
    const source = await prisma.logSource.update({
      where: { id: sourceId, teamId },
      data: { apiKeyHash: hashValue(apiKey), keyHint: sourceKeyHint(apiKey) },
    });
    log.info({ sourceId, teamId }, "Source key rotated");
    return toLogSource(source, { issuedKey: apiKey });
  }

  async findSourceById(sourceId: string) {
    return prisma.logSource.findUnique({ where: { id: sourceId } });
  }

  // --- Single-Tenant Support ---

  async ensureDefaultTeam(): Promise<{ id: string; name: string; slug: string }> {
    const existing = await prisma.team.findUnique({ where: { slug: "default" } });
    if (existing) return existing;
    const team = await prisma.team.create({
      data: { name: "Default", slug: "default" },
    });
    log.info({ teamId: team.id }, "Default team created (single-tenant mode)");
    return team;
  }

  async getMemberCount(teamId: string): Promise<number> {
    return prisma.teamMember.count({ where: { teamId } });
  }

  async approveUser(userId: string) {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { status: "ACTIVE" },
      select: { id: true, email: true, name: true, role: true, status: true, createdAt: true },
    });

    if (!config.multiTenant) {
      const membership = await prisma.teamMember.findFirst({ where: { userId } });
      if (!membership) {
        await this.addUserToDefaultTeam(userId, user.role === "ADMIN" ? "OWNER" : "MEMBER");
      }
    }

    log.info({ userId }, "User approved");
    return sanitizeUser(user);
  }

  async addUserToTeam(userId: string, teamId: string, role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER") {
    const membership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });

    if (membership) {
      // Setting an existing member to a role that cannot manage invites takes
      // their unused invites of this team with it, in the same transaction as
      // the role change. The rows are deleted, not just refused, so a later
      // promotion cannot make them work again.
      if (!canManageInvites(role)) {
        const [updated] = await prisma.$transaction([
          prisma.teamMember.update({
            where: { teamId_userId: { teamId, userId } },
            data: { role },
          }),
          prisma.teamInvite.deleteMany({ where: { teamId, createdBy: userId, usedAt: null } }),
        ]);
        return updated;
      }
      return prisma.teamMember.update({
        where: { teamId_userId: { teamId, userId } },
        data: { role },
      });
    }

    return prisma.teamMember.create({
      data: { userId, teamId, role },
    });
  }

  async removeUserFromTeam(userId: string, teamId: string): Promise<void> {
    // One transaction: the subscriptions and the user's own unused invites of
    // the team go with the membership, so a removed member's webhooks stop
    // receiving the team's incidents and their invites stop working at once.
    // The invite delete is scoped to this team and this creator, and skips
    // used invites; when the user is not a member the delete throws and every
    // delete in the transaction rolls back.
    await prisma.$transaction([
      prisma.alertSubscription.deleteMany({ where: { teamId, userId } }),
      prisma.teamInvite.deleteMany({ where: { teamId, createdBy: userId, usedAt: null } }),
      prisma.teamMember.delete({
        where: { teamId_userId: { teamId, userId } },
      }),
    ]);
  }

  // --- Invite System (Multi-Tenant) ---

  async createInvite(
    teamId: string,
    createdByUserId: string,
    role: "ADMIN" | "MEMBER" | "VIEWER" = "MEMBER",
    email?: string,
  ): Promise<CreatedTeamInvite> {
    if (!config.multiTenant) {
      throw new RejectedError("Invites are disabled in single-tenant mode");
    }
    const token = `inv_${generateId().replace(/-/g, "").slice(0, 24)}`;
    const invite = await prisma.teamInvite.create({
      data: {
        teamId,
        email: email ?? null,
        tokenHash: hashValue(token),
        role,
        createdBy: createdByUserId,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
      },
    });
    log.info({ teamId, inviteId: invite.id }, "Invite created");
    // The one place the clear token leaves the service: the row holds its hash.
    return { ...this.mapInvite(invite), token };
  }

  async acceptInvite(inviteToken: string, userId: string): Promise<Team> {
    const invite = await prisma.teamInvite.findUnique({
      where: { tokenHash: hashValue(inviteToken) },
    });
    if (!invite) throw new InviteRejectedError("Invalid invite token");
    if (invite.usedAt) throw new InviteRejectedError("Invite already used");
    if (invite.expiresAt < new Date()) throw new InviteRejectedError("Invite expired");
    if (invite.email) {
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (user?.email !== invite.email) throw new InviteRejectedError("Invite is for a different email");
    }

    // Check if user is already a member
    const existing = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId: invite.teamId, userId } },
    });
    if (existing) throw new InviteRejectedError("Already a member of this team");

    // Consume the invite atomically: only the request whose updateMany flips
    // usedAt from null to now (count 1) may create the membership, so two
    // concurrent accepts of the same token cannot both join the team. The
    // usedAt/expiresAt guards in the where clause make the second acceptor
    // match zero rows.
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      // The creator must still hold the right they used to issue this invite,
      // so a removal, demotion or deactivation that committed before this read
      // refuses the accept. One that commits after it deleted the invite in the
      // same transaction (removeUserFromTeam, addUserToTeam and
      // PUT /admin/users/:id), so the consume below matches no row. That
      // deletion, not this check, also keeps a later promotion or re-enable
      // from making the same token work again.
      const creatorMembership = await tx.teamMember.findUnique({
        where: { teamId_userId: { teamId: invite.teamId, userId: invite.createdBy } },
      });
      if (!creatorMembership || !canManageInvites(creatorMembership.role)) {
        throw new InviteRejectedError(INVITE_NO_LONGER_VALID);
      }
      const creator = await tx.user.findUnique({ where: { id: invite.createdBy } });
      if (!creator || creator.status !== "ACTIVE") {
        throw new InviteRejectedError(INVITE_NO_LONGER_VALID);
      }
      const consumed = await tx.teamInvite.updateMany({
        where: { id: invite.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (consumed.count !== 1) {
        throw new InviteRejectedError(invite.expiresAt > now ? "Invite already used" : "Invite expired");
      }
      await tx.teamMember.create({
        data: { teamId: invite.teamId, userId, role: invite.role },
      });
    });

    const team = await prisma.team.findUniqueOrThrow({ where: { id: invite.teamId } });
    log.info({ teamId: invite.teamId, userId }, "Invite accepted");
    return {
      id: team.id,
      name: team.name,
      slug: team.slug,
      createdAt: team.createdAt.toISOString(),
    };
  }

  async listInvites(teamId: string): Promise<TeamInvite[]> {
    const invites = await prisma.teamInvite.findMany({
      where: { teamId, usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    return invites.map((i) => this.mapInvite(i));
  }

  // teamId is a required scope, not a hint: the delete must never match an
  // invite outside the caller's already-authorized team (defence in depth
  // under the router's role check).
  async revokeInvite(inviteId: string, teamId: string): Promise<void> {
    const result = await prisma.teamInvite.deleteMany({ where: { id: inviteId, teamId } });
    if (result.count === 0) {
      throw new NotFoundError("Invite not found");
    }
    log.info({ inviteId, teamId }, "Invite revoked");
  }

  private mapInvite(invite: {
    id: string;
    teamId: string;
    email: string | null;
    role: string;
    createdBy: string;
    expiresAt: Date;
    usedAt: Date | null;
    createdAt: Date;
  }): TeamInvite {
    return {
      id: invite.id,
      teamId: invite.teamId,
      email: invite.email,
      role: invite.role as TeamInvite["role"],
      createdBy: invite.createdBy,
      expiresAt: invite.expiresAt.toISOString(),
      usedAt: invite.usedAt?.toISOString() ?? null,
      createdAt: invite.createdAt.toISOString(),
    };
  }

  private async validateToken(token: string) {
    const session = await findActiveSession(token);
    if (!session) {
      throw new AuthenticationError();
    }
    return session;
  }

  private async createSession(user: {
    id: string;
    email: string;
    name: string;
    role: string;
    status: string;
    createdAt: Date;
  }): Promise<AuthResult> {
    const token = `sess_${generateId().replace(/-/g, "").slice(0, 24)}`;
    await prisma.session.create({
      data: {
        userId: user.id,
        tokenHash: hashValue(token),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });
    return { token, user: sanitizeUser(user) };
  }

  private async addUserToDefaultTeam(userId: string, role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER") {
    const defaultTeam = await this.ensureDefaultTeam();
    await prisma.teamMember.upsert({
      where: { teamId_userId: { teamId: defaultTeam.id, userId } },
      create: { teamId: defaultTeam.id, userId, role },
      update: { role },
    });
    log.info({ userId, teamId: defaultTeam.id }, "User assigned to default team");
  }
}
