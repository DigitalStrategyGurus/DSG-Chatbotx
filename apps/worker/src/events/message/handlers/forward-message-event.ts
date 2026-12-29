/** DSG forkpatch 8: explicit forwards, without message:received side effects. */
import { createHash } from "node:crypto"
import {
  WebhookJobAction,
  type WebhookJobForwardMessageEvent,
  webhookQueue,
} from "@chatbotx.io/worker-config"
import { INBOUND_FORWARD_JOB_OPTIONS } from "./forward-inbound"
import {
  getInboundForwardConfig,
  type InboundForwardConfig,
} from "./forward-inbound-config"

export async function enqueueMessageEvent(
  data: WebhookJobForwardMessageEvent["data"],
  config: InboundForwardConfig = getInboundForwardConfig(),
): Promise<void> {
  if (!(config.enabled && config.channels.has(data.channel))) {
    return
  }
  let suffix: string
  if (data.event === "message_status") {
    suffix = data.status
  } else if (data.event === "message_revoked") {
    suffix = "revoked"
  } else {
    const kind = data.event === "message_reaction" ? "reaction" : "edited"
    suffix = `${kind}-${createHash("sha256").update(data.eventId).digest("hex")}`
  }
  await webhookQueue.addBulk([
    {
      name: WebhookJobAction.forwardMessageEvent,
      data: { type: WebhookJobAction.forwardMessageEvent, data },
      opts: {
        ...INBOUND_FORWARD_JOB_OPTIONS,
        // Forkpatch 12: an early reaction has no message id; the hash of the
        // reaction's own wamid in the suffix keeps the key unique.
        jobId: `chatbotx-event-${data.messageId ?? "early"}-${suffix}`,
      },
    },
  ])
}
