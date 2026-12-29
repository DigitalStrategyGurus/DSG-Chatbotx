/**
 * DSG forkpatch 7: the `forwardInbound` webhook-queue job. Loads the message,
 * builds the same `message_created` envelope the API-channel callback uses
 * (plus workspaceId/channel/inboxId), signs it with the API-channel scheme and
 * POSTs it to Unibox.
 *
 * Logs carry ids and status codes only: never message text, phone numbers or
 * the secret.
 */

import { createHash } from "node:crypto"
import { contactInboxService, messageService } from "@chatbotx.io/business"
import { signApiPayload } from "@chatbotx.io/integration-api/lib/signature"
import type {
  ForwardEarlyReaction,
  WebhookJobForwardInbound,
  WebhookJobForwardMessageEvent,
} from "@chatbotx.io/worker-config"
import { UnrecoverableError } from "bullmq"
import {
  getInboundForwardConfig,
  type InboundForwardConfig,
} from "../../events/message/handlers/forward-inbound-config"
import { logger } from "../../lib/logger"

const FORWARD_TIMEOUT_MS = 10_000

export type ForwardData =
  | WebhookJobForwardInbound["data"]
  | WebhookJobForwardMessageEvent["data"]

export const messageEventDeliveryId = (data: ForwardData): string => {
  if (!("event" in data)) {
    return data.messageId
  }
  if (data.event === "message_revoked") {
    return `${data.messageId}:revoked`
  }
  if (data.event === "message_status") {
    return `${data.messageId}:status:${data.status}`
  }
  if (data.event === "message_reaction") {
    const hash = createHash("sha256").update(data.eventId).digest("hex")
    // Forkpatch 12: no message id yet, the reaction's own wamid is unique.
    return data.messageId === null
      ? `reaction:${hash}`
      : `${data.messageId}:reaction:${hash}`
  }
  const prefix = `${data.messageId}:edited:`
  const raw = prefix + data.eventId
  return raw.length <= 100
    ? raw
    : prefix +
        createHash("sha256")
          .update(data.eventId)
          .digest("hex")
          .slice(0, 100 - prefix.length)
}

export type InboundForwardDeps = {
  loadMessage: typeof messageService.findByIdWithUrls
  loadContactInboxes: typeof contactInboxService.findManyByIds
  fetchImpl: typeof fetch
  now: () => Date
}

const defaultDeps: InboundForwardDeps = {
  loadMessage: (input) => messageService.findByIdWithUrls(input),
  loadContactInboxes: (input) => contactInboxService.findManyByIds(input),
  fetchImpl: (input, init) => fetch(input, init),
  now: () => new Date(),
}

/** Retrying cannot fix a 4xx, except a timeout or rate limit. */
const isRetryableStatus = (status: number): boolean =>
  status >= 500 || status === 408 || status === 429

const forwardLogContext = (data: ForwardData) => ({
  workspaceId: data.workspaceId,
  channel: data.channel,
  inboxId: data.inboxId,
  messageId: data.messageId,
  ...(data.messageId === null && { eventId: data.eventId }),
})

/**
 * DSG forkpatch 12: ChatbotX does not know the message (yet), so there is no
 * id, contact or conversation to send. Unibox holds the reaction until the
 * message with this sourceId arrives.
 */
const earlyReactionEnvelope = (
  data: ForwardEarlyReaction,
  deps: InboundForwardDeps,
): Record<string, unknown> => ({
  event: data.event,
  timestamp: deps.now().toISOString(),
  workspaceId: data.workspaceId,
  channel: data.channel,
  inboxId: data.inboxId,
  message: { sourceId: data.messageSourceId },
  reaction: { by: data.by, emoji: data.emoji, at: data.at },
})

export async function forwardInboundMessage(
  data: ForwardData,
  config: InboundForwardConfig = getInboundForwardConfig(),
  deps: InboundForwardDeps = defaultDeps,
): Promise<"sent" | "skipped"> {
  const logContext = forwardLogContext(data)

  // Re-checked at run time: the env may have changed since the job was queued.
  if (!(config.enabled && config.channels.has(data.channel))) {
    return "skipped"
  }

  if (data.messageId === null) {
    return await postEnvelope(earlyReactionEnvelope(data, deps), data, {
      config,
      deps,
    })
  }

  let message: Awaited<ReturnType<typeof messageService.findByIdWithUrls>>
  try {
    message = await deps.loadMessage({
      workspaceId: data.workspaceId,
      id: data.messageId,
      createdAt: new Date(data.messageCreatedAt),
    })
  } catch {
    logger.warn(
      logContext,
      "[inbound-forward] message not loadable; not forwarded",
    )
    return "skipped"
  }

  // Comments on posts belong to Amplify, not Unibox; only direct messages.
  if (
    message.type !== "message" ||
    (!("event" in data) &&
      message.messageType !== "incoming" &&
      !(
        message.messageType === "outgoing" &&
        message.contentAttributes?.coexistEcho === true
      ))
  ) {
    return "skipped"
  }

  const [contactInbox] = await deps.loadContactInboxes({
    workspaceId: data.workspaceId,
    ids: [message.contactInboxId],
  })
  if (!contactInbox) {
    logger.warn(logContext, "[inbound-forward] contact inbox not found")
    return "skipped"
  }

  const envelope: Record<string, unknown> = {
    event: "message_created",
    timestamp: deps.now().toISOString(),
    workspaceId: data.workspaceId,
    channel: data.channel,
    inboxId: data.inboxId,
    contact: { id: contactInbox.contactId, sourceId: contactInbox.sourceId },
    conversation: { id: message.conversationId },
    message: {
      id: message.id,
      sourceId: message.sourceId,
      text: message.text,
      messageType: message.messageType,
      contentType: message.contentType,
      attachments: message.attachments,
      contentAttributes: message.contentAttributes,
      createdAt: new Date(message.createdAt).toISOString(),
    },
  }

  if ("event" in data) {
    envelope.event = data.event
    envelope.message = { id: message.id, sourceId: message.sourceId }
    if (data.event === "message_revoked") {
      envelope.revoke = { by: data.by, at: data.at }
    }
    if (data.event === "message_edited") {
      envelope.message = {
        id: message.id,
        sourceId: message.sourceId,
        text: data.text,
        contentAttributes: data.contentAttributes,
      }
      envelope.edit = { by: data.by, at: data.at }
    }
    if (data.event === "message_reaction") {
      envelope.reaction = { by: data.by, emoji: data.emoji, at: data.at }
    }
    if (data.event === "message_status") {
      envelope.status = data.status
      envelope.statusAt = data.statusAt
      if (data.status === "failed" && data.error) {
        envelope.error = { code: data.error.code }
      }
    }
  }
  return await postEnvelope(envelope, data, { config, deps })
}

async function postEnvelope(
  envelope: Record<string, unknown>,
  data: ForwardData,
  {
    config,
    deps,
  }: {
    config: Extract<InboundForwardConfig, { enabled: true }>
    deps: InboundForwardDeps
  },
): Promise<"sent"> {
  const logContext = forwardLogContext(data)
  const rawBody = JSON.stringify(envelope)
  const timestamp = Math.floor(deps.now().getTime() / 1000).toString()
  const signature = await signApiPayload(config.secret, timestamp, rawBody)

  let response: Response
  try {
    response = await deps.fetchImpl(config.url, {
      method: "POST",
      body: rawBody,
      headers: {
        "Content-Type": "application/json",
        "X-ChatbotX-Signature": `sha256=${signature}`,
        "X-ChatbotX-Timestamp": timestamp,
        // Stable per message so Unibox can drop a redelivery.
        "X-ChatbotX-Delivery": messageEventDeliveryId(data),
      },
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    })
  } catch (err) {
    logger.warn(logContext, "[inbound-forward] request failed; will retry")
    throw err
  }

  if (response.ok) {
    logger.info(
      { ...logContext, status: response.status },
      "[inbound-forward] delivered",
    )
    return "sent"
  }

  logger.warn(
    { ...logContext, status: response.status },
    "[inbound-forward] rejected by receiver",
  )
  if (isRetryableStatus(response.status)) {
    throw new Error(`inbound forward got HTTP ${response.status}`)
  }
  throw new UnrecoverableError(`inbound forward got HTTP ${response.status}`)
}
