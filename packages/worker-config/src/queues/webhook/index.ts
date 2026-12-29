import type { TriggerEventType } from "@chatbotx.io/database/partials"
import { Queue } from "bullmq"
import {
  defaultJobOptions,
  fakeQueue,
  getQueueConnection,
  isNoRedisEnv,
} from "../../lib/connection"
import { queueNames } from "../../lib/types"

export const WebhookJobAction = {
  evaluateWebhooks: "evaluateWebhooks",
  // DSG forkpatch 7: forward an inbound channel message to Unibox.
  forwardInbound: "forwardInbound",
  forwardMessageEvent: "forwardMessageEvent",
} as const

export type WebhookJobEvaluate = {
  type: "evaluateWebhooks"
  data: {
    workspaceId: string
    contactId: string
    eventType: TriggerEventType
    eventData: Record<string, unknown>
    timestamp: Date
  }
}

/**
 * DSG forkpatch 7. Carries only ids: the job loads the message itself so the
 * queue never holds message content.
 */
export type WebhookJobForwardInbound = {
  type: "forwardInbound"
  data: {
    workspaceId: string
    channel: string
    inboxId: string
    messageId: string
    messageCreatedAt: string
  }
}

export type ForwardMessageEvent =
  | { event: "message_revoked"; by: "contact" | "business"; at: string }
  | {
      event: "message_edited"
      by: "contact" | "business"
      at: string
      eventId: string
      text: string | null
      contentAttributes: Record<string, unknown> | null
    }
  | {
      event: "message_status"
      status: "sent" | "delivered" | "read" | "failed"
      statusAt: string
      error?: { code: string | number }
    }
  // DSG forkpatch 11: `emoji` null means the reaction was removed.
  | {
      event: "message_reaction"
      by: "contact" | "business"
      at: string
      eventId: string
      emoji: string | null
    }

/**
 * DSG forkpatch 12: a reaction whose original is not stored yet. The receiver
 * matches it on `messageSourceId`, the wamid of the message reacted to.
 */
export type ForwardEarlyReaction = Omit<
  WebhookJobForwardInbound["data"],
  "messageId" | "messageCreatedAt"
> &
  Extract<ForwardMessageEvent, { event: "message_reaction" }> & {
    messageId: null
    messageSourceId: string
  }

export type WebhookJobForwardMessageEvent = {
  type: "forwardMessageEvent"
  data:
    | (WebhookJobForwardInbound["data"] & ForwardMessageEvent)
    | ForwardEarlyReaction
}

export type WebhookJobData =
  | WebhookJobEvaluate
  | WebhookJobForwardInbound
  | WebhookJobForwardMessageEvent

export const webhookQueue = isNoRedisEnv()
  ? fakeQueue
  : new Queue<WebhookJobData>(queueNames.enum.webhook, {
      connection: getQueueConnection(queueNames.enum.webhook),
      defaultJobOptions,
    })
