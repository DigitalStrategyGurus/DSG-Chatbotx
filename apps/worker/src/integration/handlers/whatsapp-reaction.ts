/**
 * DSG forkpatch 11: tell Unibox about an emoji reaction on a message.
 *
 * ChatbotX does not store the reaction on the original; Unibox keeps the
 * current one per message and party. Logs carry ids only: an emoji is content.
 */
import {
  contactInboxRepository,
  createMessageRepository,
} from "@chatbotx.io/database/repositories"
import { resolveSourceScopedIdentityMatch } from "@chatbotx.io/sdk"
import { getInboundForwardConfig } from "../../events/message/handlers/forward-inbound-config"
import { enqueueMessageEvent } from "../../events/message/handlers/forward-message-event"
import { logger } from "../../lib/logger"

/** Checked before any lookup, so an install without a receiver does no work. */
const isForwardingOn = (): boolean => {
  const config = getInboundForwardConfig()
  return config.enabled && config.channels.has("whatsapp")
}

/** A reaction the business placed from the WhatsApp Business app. */
export type BusinessReaction = {
  /** wamid of the message reacted to. */
  sourceId: string
  contactWaId: string
  /** Business-scoped user id, when Meta sent one. */
  contactUserId?: string
  /** wamid of the reaction itself: unique per reaction, stable on redelivery. */
  eventId: string
  /** Null when the reaction was removed. */
  emoji: string | null
  at?: string
}

type ResolvedReaction = Omit<
  BusinessReaction,
  "contactWaId" | "contactUserId"
> & {
  contactInboxId: string
}

export async function forwardWhatsappReactions(input: {
  workspaceId: string
  inboxId: string
  by: "contact" | "business"
  reactions: ResolvedReaction[]
}): Promise<void> {
  const { workspaceId, inboxId, by, reactions } = input
  if (reactions.length === 0 || !isForwardingOn()) {
    return
  }
  const repository = await createMessageRepository()
  const rows = await repository.findManyBySourceIds({
    workspaceId,
    contactInboxIds: [...new Set(reactions.map((r) => r.contactInboxId))],
    sourceIds: [...new Set(reactions.map((r) => r.sourceId))],
    sinceTime: new Date(0),
  })
  const originals = new Map(
    rows.map((row) => [`${row.contactInboxId}:${row.sourceId}`, row]),
  )
  for (const reaction of reactions) {
    const original = originals.get(
      `${reaction.contactInboxId}:${reaction.sourceId}`,
    )
    if (!original) {
      logger.info(
        { inboxId, eventId: reaction.eventId, sourceId: reaction.sourceId },
        "[whatsapp-reaction] original not found",
      )
      continue
    }
    await enqueueMessageEvent({
      event: "message_reaction",
      workspaceId,
      channel: "whatsapp",
      inboxId,
      messageId: original.id,
      messageCreatedAt: new Date(original.createdAt).toISOString(),
      by,
      at: reaction.at ?? new Date().toISOString(),
      eventId: reaction.eventId,
      emoji: reaction.emoji,
    })
  }
}

/** Reactions from Coexistence echoes, keyed on the customer's wa_id. */
export async function forwardBusinessReactions(input: {
  workspaceId: string
  inboxId: string
  reactions: BusinessReaction[]
}): Promise<void> {
  const { workspaceId, inboxId, reactions } = input
  if (reactions.length === 0 || !isForwardingOn()) {
    return
  }
  const resolved: ResolvedReaction[] = []
  for (const { contactWaId, contactUserId, ...reaction } of reactions) {
    // Same identity order as the import: a row may be keyed on the phone while
    // the echo carries only the scoped user id, or the other way round.
    const match = await resolveSourceScopedIdentityMatch(
      { sourceId: contactWaId, sourceUserId: contactUserId },
      (where) =>
        contactInboxRepository.findWithContact({
          where: { inboxId, ...where },
        }),
    )
    if (match) {
      resolved.push({ ...reaction, contactInboxId: match.row.id })
    } else {
      logger.info(
        { inboxId, eventId: reaction.eventId, sourceId: reaction.sourceId },
        "[whatsapp-reaction] contact inbox not found",
      )
    }
  }
  await forwardWhatsappReactions({
    workspaceId,
    inboxId,
    by: "business",
    reactions: resolved,
  })
}
