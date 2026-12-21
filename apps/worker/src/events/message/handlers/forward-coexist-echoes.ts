/** DSG forkpatch 8: committed echoes only; never emits message:received. */
import { WebhookJobAction, webhookQueue } from "@chatbotx.io/worker-config"
import {
  INBOUND_FORWARD_JOB_OPTIONS,
  inboundForwardJobId,
} from "./forward-inbound"
import {
  getInboundForwardConfig,
  type InboundForwardConfig,
} from "./forward-inbound-config"

export async function enqueueCoexistEchoes(
  input: {
    workspaceId: string
    inboxId: string
    echoes: { id: string; createdAt: Date }[]
  },
  config: InboundForwardConfig = getInboundForwardConfig(),
) {
  if (
    !(config.enabled && config.channels.has("whatsapp")) ||
    input.echoes.length === 0
  ) {
    return
  }
  await webhookQueue.addBulk(
    input.echoes.map((echo) => ({
      name: WebhookJobAction.forwardInbound,
      data: {
        type: WebhookJobAction.forwardInbound,
        data: {
          workspaceId: input.workspaceId,
          inboxId: input.inboxId,
          channel: "whatsapp",
          messageId: echo.id,
          messageCreatedAt: new Date(echo.createdAt).toISOString(),
        },
      },
      opts: {
        ...INBOUND_FORWARD_JOB_OPTIONS,
        jobId: inboundForwardJobId(echo.id),
      },
    })),
  )
}
