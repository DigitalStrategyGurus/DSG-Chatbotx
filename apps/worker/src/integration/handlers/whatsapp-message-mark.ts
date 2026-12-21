/** DSG forkpatch 8: apply a mark through the shared business operation. */
import {
  contactInboxRepository,
  createMessageRepository,
} from "@chatbotx.io/database/repositories"
import { resolveSourceScopedIdentityMatch } from "@chatbotx.io/sdk"
import type { IntegrationJobWhatsappMessageMark } from "@chatbotx.io/worker-config"
import { logger } from "../../lib/logger"
import { integrationService } from "../../services/integrations"
import { normalizeEpochTimestamp } from "../utils/message"
import { applyWhatsappMessageMark } from "./whatsapp-apply-mark"

export async function handleWhatsappMessageMark(
  data: IntegrationJobWhatsappMessageMark["data"],
) {
  const { inbox } =
    await integrationService.identifyInboxAndIntegrationAuthFromIdentifier(
      "whatsapp",
      data.integrationIdentifier,
    )
  const match = await resolveSourceScopedIdentityMatch(
    { sourceId: data.contactSourceId, sourceUserId: data.contactSourceId },
    (where) =>
      contactInboxRepository.findWithConversationAndContact({
        where: { inboxId: inbox.id, ...where },
      }),
  )
  const contactInbox = match?.row
  const repo = await createMessageRepository()
  const [message] = contactInbox
    ? await repo.findManyBySourceIds({
        workspaceId: inbox.workspaceId,
        contactInboxIds: [contactInbox.id],
        sourceIds: [data.sourceId],
        sinceTime: new Date(0),
      })
    : []
  if (!(contactInbox && message)) {
    logger.info(
      { inboxId: inbox.id, eventId: data.eventId, sourceId: data.sourceId },
      "[whatsapp-mark] original not found",
    )
    return
  }
  await applyWhatsappMessageMark({
    workspaceId: inbox.workspaceId,
    inboxId: inbox.id,
    contactInboxId: contactInbox.id,
    message,
    kind: data.kind,
    by: "contact",
    eventId: data.eventId,
    at: (normalizeEpochTimestamp(data.timestamp) ?? new Date()).toISOString(),
    text: data.text,
    forward: true,
  })
}
