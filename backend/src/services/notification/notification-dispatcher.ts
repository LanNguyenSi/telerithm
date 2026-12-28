import { SubscriptionService } from "../subscription/subscription-service.js";
import { sendWebhook } from "./channels/webhook.js";
import { sendEmail } from "./channels/email.js";
import { sendMsTeamsMessage } from "./channels/msteams.js";
import { safeFetch } from "./safe-fetch.js";
import { withTeamSendSlot } from "./team-send-limiter.js";
import { ChannelConfigError, ChannelHttpError } from "./channels/errors.js";
import { createChildLogger } from "../../logger.js";

const log = createChildLogger("notification-dispatcher");
const MAX_RETRIES = 3;
// Slack takes at most 3000 characters in the text object of a section block.
const SLACK_SECTION_TEXT_MAX_CHARS = 3000;
const SLACK_CUT_MARK = "… [truncated]";

interface SubscriberInfo {
  id: string;
  channel: string;
  config: unknown;
  user: { id: string; email: string; name: string };
}

interface IncidentInfo {
  id: string;
  ruleId: string;
  teamId: string;
  severity: string;
  status: string;
  message: string;
  createdAt: string;
}

export class NotificationDispatcher {
  private readonly subscriptionService = new SubscriptionService();

  async dispatch(incident: IncidentInfo): Promise<void> {
    const subscribers = await this.subscriptionService.findForIncident(
      incident.ruleId,
      incident.teamId,
      incident.severity,
    );

    if (subscribers.length === 0) {
      log.debug({ incidentId: incident.id }, "No subscribers for incident");
      return;
    }

    log.info({ incidentId: incident.id, subscriberCount: subscribers.length }, "Dispatching notifications");

    // One slot of the team's in-flight budget per attempt: 11 subscribers of a
    // team are all delivered, but only 10 requests go out at a time, and a team
    // whose targets are slow never delays another team's incident. The
    // subscriber's user is passed so a freed slot goes to the user of this team
    // with the fewest sends in flight, not to whoever queued first.
    const runAttempt = (userId: string, send: () => Promise<void>) =>
      withTeamSendSlot(incident.teamId, userId, send);

    const tasks = subscribers.map(
      (sub: {
        id: string;
        channel: string;
        config: unknown;
        user: { id: string; email: string; name: string };
      }) =>
        this.sendWithRetry(sub, incident, runAttempt).catch((err) => {
          log.error(
            { err, subscriptionId: sub.id, channel: sub.channel },
            "Notification failed after retries",
          );
        }),
    );

    await Promise.allSettled(tasks);
  }

  /**
   * Sends to exactly one already-loaded subscription, bypassing subscriber
   * lookup and the enabled/severity filters (used for the caller-initiated
   * channel test). Retries like dispatch, but a failure after the last retry
   * is rethrown instead of swallowed so the caller can report it. The same
   * per-channel safety checks (URL guard, signing) apply as for dispatch. Not
   * through the team's in-flight budget: the test route has its own per-user
   * rate limiter, and a caller waiting for their own test send must not queue
   * behind the deliveries of an incident.
   */
  async dispatchToSubscription(subscription: SubscriberInfo, incident: IncidentInfo): Promise<void> {
    await this.sendWithRetry(subscription, incident);
  }

  private async sendWithRetry(
    subscription: {
      id: string;
      channel: string;
      config: unknown;
      user: { id: string; email: string; name: string };
    },
    incident: IncidentInfo,
    // Wraps one attempt (used for the team's in-flight slot, keyed by the
    // subscriber's user); the default runs the attempt directly. The backoff
    // wait below stays outside it, so a slot is free while a retry is waiting.
    runAttempt: (userId: string, send: () => Promise<void>) => Promise<void> = (_userId, send) => send(),
  ): Promise<void> {
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        await runAttempt(subscription.user.id, () => this.sendOnce(subscription, incident));
        // Success
        return;
      } catch (err) {
        if (attempt === MAX_RETRIES) throw err;
        const delay = Math.pow(2, attempt) * 500;
        log.warn(
          { attempt, delay, subscriptionId: subscription.id },
          "Notification attempt failed, retrying",
        );
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  // One channel send, no retry and no slot: sendWithRetry wraps it in the
  // caller's attempt wrapper and retries it.
  private async sendOnce(
    subscription: {
      id: string;
      channel: string;
      config: unknown;
      user: { id: string; email: string; name: string };
    },
    incident: IncidentInfo,
  ): Promise<void> {
    const config = subscription.config as Record<string, string>;

    switch (subscription.channel) {
      case "WEBHOOK": {
        const url = config.url;
        if (!url) throw new ChannelConfigError("Webhook URL not configured");
        await sendWebhook(
          url,
          {
            incidentId: incident.id,
            ruleId: incident.ruleId,
            severity: incident.severity,
            status: incident.status,
            message: incident.message,
            createdAt: incident.createdAt,
          },
          { secret: config.secret },
        );
        break;
      }
      case "EMAIL": {
        await sendEmail({
          to: config.email ?? subscription.user.email,
          subject: `[Telerithm] ${incident.severity} Alert: ${incident.message.slice(0, 80)}`,
          body: [
            `Incident: ${incident.id}`,
            `Severity: ${incident.severity}`,
            `Status: ${incident.status}`,
            `Message: ${incident.message}`,
            `Time: ${incident.createdAt}`,
          ].join("\n"),
        });
        break;
      }
      case "SLACK": {
        const webhookUrl = config.webhook_url;
        if (!webhookUrl) throw new ChannelConfigError("Slack webhook URL not configured");
        await sendSlackMessage(webhookUrl, incident);
        break;
      }
      case "MSTEAMS": {
        const teamsUrl = config.webhook_url;
        if (!teamsUrl) throw new ChannelConfigError("MS Teams webhook URL not configured");
        await sendMsTeamsMessage(teamsUrl, {
          incidentId: incident.id,
          ruleId: incident.ruleId,
          severity: incident.severity,
          status: incident.status,
          message: incident.message,
          createdAt: incident.createdAt,
        });
        break;
      }
      default:
        log.warn({ channel: subscription.channel }, "Unsupported notification channel");
        return;
    }
  }
}

function cutToSlackSection(text: string): string {
  if (text.length <= SLACK_SECTION_TEXT_MAX_CHARS) return text;
  // A high surrogate left at the end is half of a pair the cut split: drop it.
  const kept = text
    .slice(0, SLACK_SECTION_TEXT_MAX_CHARS - SLACK_CUT_MARK.length)
    .replace(/[\uD800-\uDBFF]$/, "");
  return kept + SLACK_CUT_MARK;
}

async function sendSlackMessage(webhookUrl: string, incident: IncidentInfo): Promise<void> {
  const severityEmoji: Record<string, string> = {
    CRITICAL: ":red_circle:",
    HIGH: ":large_orange_circle:",
    MEDIUM: ":large_yellow_circle:",
    LOW: ":large_blue_circle:",
  };

  const payload = {
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${severityEmoji[incident.severity] ?? ":warning:"} *${incident.severity} Alert*`,
        },
      },
      // The message holds text a user typed into the rule, so it is never
      // mrkdwn: a plain_text object is shown as written (no links, mentions or
      // formatting), and emoji: false keeps a `:code:` as typed too.
      {
        type: "section",
        text: { type: "plain_text", text: cutToSlackSection(incident.message), emoji: false },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `Incident \`${incident.id}\` | Status: *${incident.status}* | ${incident.createdAt}`,
          },
        ],
      },
    ],
  };

  // SSRF guard: safeFetch re-validates at delivery time, connects to the
  // address it vetted and never follows a redirect.
  const res = await safeFetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new ChannelHttpError(`Slack webhook failed: ${res.status}`, res.status, res.statusText);
  }
}
