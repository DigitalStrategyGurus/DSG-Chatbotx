/**
 * DSG forkpatch 11: tell Unibox about an emoji reaction on a message.
 *
 * ChatbotX does not store the reaction on the original; Unibox keeps the
 * current one per message and party. Logs carry ids only: an emoji is content.
 *
 * Forkpatch 12: a reaction can overtake its message (Coexistence echoes wait for
 * a flush). It is then sent with the original's wamid only; Unibox holds it.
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
  /** Null when the contact is not known (yet). */
  contactInboxId: string | null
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
  const known = reactions.filter((r) => r.contactInboxId !== null)
  const repository = await createMessageRepository()
  const rows =
    known.length === 0
      ? []
      : await repository.findManyBySourceIds({
          workspaceId,
          contactInboxIds: [
            ...new Set(known.flatMap((r) => r.contactInboxId ?? [])),
          ],
          sourceIds: [...new Set(known.map((r) => r.sourceId))],
          sinceTime: new Date(0),
        })
  const originals = new Map(
    rows.map((row) => [`${row.contactInboxId}:${row.sourceId}`, row]),
  )
  for (const reaction of reactions) {
    const original = originals.get(
      `${reaction.contactInboxId}:${reaction.sourceId}`,
    )
    const event = {
      event: "message_reaction" as const,
      workspaceId,
      channel: "whatsapp",
      inboxId,
      by,
      at: reaction.at ?? new Date().toISOString(),
      eventId: reaction.eventId,
      emoji: reaction.emoji,
    }
    if (original) {
      await enqueueMessageEvent({
        ...event,
        messageId: original.id,
        messageCreatedAt: new Date(original.createdAt).toISOString(),
      })
      continue
    }
    logger.info(
      { inboxId, eventId: reaction.eventId, sourceId: reaction.sourceId },
      "[whatsapp-reaction] original not found; forwarded by source id",
    )
    await enqueueMessageEvent({
      ...event,
      messageId: null,
      messageSourceId: reaction.sourceId,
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
    resolved.push({ ...reaction, contactInboxId: match?.row.id ?? null })
  }
  await forwardWhatsappReactions({
    workspaceId,
    inboxId,
    by: "business",
    reactions: resolved,
  })
}
