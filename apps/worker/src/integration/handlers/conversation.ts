import { contactInboxService, conversationService } from "@chatbotx.io/business"
import type { IntegrationType } from "@chatbotx.io/database/partials"
import { emit } from "@chatbotx.io/event-bus"
import { messageEventTypeSchema } from "@chatbotx.io/flow-config"
import type {
  IntegrationJobAgentMarkAsRead,
  IntegrationJobContactMarkAsRead,
} from "@chatbotx.io/worker-config"
import { logger } from "../../lib/logger"
import { integrationService } from "../../services/integrations"
import { normalizeEpochTimestamp } from "../utils/message"

export const contactMarkAsRead = async (
  props: IntegrationJobContactMarkAsRead["data"],
) => {
  const { sourceConversationId, integrationType, integrationIdentifier } = props

  const dbIntegration =
    await integrationService.identifyInboxAndIntegrationAuthFromIdentifier(
      integrationType as IntegrationType,
      integrationIdentifier,
    )
  const { inbox } = dbIntegration

  const contactInbox = await contactInboxService.findByUncached({
    where: {
      sourceId: sourceConversationId,
      channel: integrationType,
      inboxId: inbox.id,
    },
  })
  if (!contactInbox) {
    logger.warn(
      { integrationType, integrationIdentifier, sourceConversationId },
      "contactMarkAsRead: no contact inbox for this source id, skipping",
    )
    return
  }

  const conversation = await conversationService.findDMByContact({
    workspaceId: inbox.workspaceId,
    contactId: contactInbox.contactId,
  })
  if (!conversation) {
    logger.warn(
      {
        integrationType,
        integrationIdentifier,
        sourceConversationId,
        contactInboxId: contactInbox.id,
        contactId: contactInbox.contactId,
      },
      "contactMarkAsRead: no DM conversation for contact inbox, skipping",
    )
    return
  }

  const seenAt = parseReadTimestamp(props.payload) ?? new Date()

  await conversationService.markReadByContact({
    workspaceId: conversation.workspaceId,
    conversationId: conversation.id,
    contactInboxId: contactInbox.id,
    contactId: contactInbox.contactId,
    seenAt,
  })

  await emit(messageEventTypeSchema.enum["message:seen"], {
    context: {
      workspaceId: conversation.workspaceId,
      contactId: contactInbox.contactId,
      conversationId: conversation.id,
      contactInboxId: contactInbox.id,
      channel: integrationType,
    },
    action: {},
    occurredAt: seenAt,
  })
}

/**
 * Forkpatch 9: the business read a conversation through the public API
 * (`POST /v1/conversations/{id}/read`), so send the channel "Seen" receipt.
 * For WhatsApp that is `status: read` on the latest incoming message, which
 * Meta applies to every earlier message in the chat; under Coexistence it
 * also clears the unread badge in the WhatsApp Business app. Reuses the Mark
 * Read flow step's receipt, so it is best-effort and never throws.
 */
export const agentMarkAsRead = async (
  props: IntegrationJobAgentMarkAsRead["data"],
) => {
  const conversation =
    typeof props.conversationId === "string"
      ? await conversationService.findByIdWithContactUnscoped({
          id: props.conversationId,
        })
      : props.conversationId

  if (!conversation) {
    logger.debug(
      { conversationId: props.conversationId },
      "agentMarkAsRead: conversation not found",
    )
    return
  }

  // Comment threads (`sourceId` = post id) are not a DM the contact opened.
  if (conversation.sourceId !== null) {
    return
  }

  // Loaded lazily: step-handlers pulls in the flow config and the channel
  // registry, which this module (and its consumers' tests) must not load at
  // import time.
  const { sendReadReceipt } = await import("./step-handlers")
  await sendReadReceipt({ conversation, contactInbox: null })
}

const parseReadTimestamp = (payload: unknown): Date | null => {
  if (!(payload && typeof payload === "object")) {
    return null
  }

  const record = payload as Record<string, unknown>
  const entry = record.entry
  const firstEntry =
    Array.isArray(entry) && entry[0] && typeof entry[0] === "object"
      ? (entry[0] as Record<string, unknown>)
      : undefined
  const messaging = firstEntry?.messaging
  const messengerTimestamp =
    Array.isArray(messaging) && messaging[0] && typeof messaging[0] === "object"
      ? (messaging[0] as Record<string, unknown>).timestamp
      : undefined

  return normalizeEpochTimestamp(messengerTimestamp ?? record.timestamp)
}
