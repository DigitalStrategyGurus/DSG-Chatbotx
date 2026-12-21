import { markOriginalMessage } from "@chatbotx.io/business/message/mark-original"
import { enqueueMessageEvent } from "../../events/message/handlers/forward-message-event"

export async function applyWhatsappMessageMark(input: {
  workspaceId: string
  inboxId: string
  contactInboxId: string
  message: { id: string; createdAt: Date }
  kind: "edit" | "revoke"
  by: "contact" | "business"
  at: string
  eventId: string
  text?: string | null
  forward: boolean
}) {
  const updated = await markOriginalMessage({
    workspaceId: input.workspaceId,
    contactInboxId: input.contactInboxId,
    messageId: input.message.id,
    createdAt: input.message.createdAt,
    kind: input.kind,
    by: input.by,
    at: input.at,
    eventId: input.eventId,
    ...(input.kind === "edit" ? { text: input.text ?? undefined } : {}),
  })
  if (!(updated && input.forward)) {
    return
  }
  const common = {
    workspaceId: input.workspaceId,
    channel: "whatsapp",
    inboxId: input.inboxId,
    messageId: input.message.id,
    messageCreatedAt: new Date(input.message.createdAt).toISOString(),
    by: input.by,
    at: input.at,
  }
  await enqueueMessageEvent(
    input.kind === "revoke"
      ? {
          ...common,
          event: "message_revoked",
        }
      : {
          ...common,
          event: "message_edited",
          eventId: input.eventId,
          text: updated.text,
          contentAttributes: updated.contentAttributes,
        },
  )
}
