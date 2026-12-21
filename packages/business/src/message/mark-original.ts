/** DSG forkpatch 8: one shared service operation for WhatsApp marks. */
import {
  createMessageRepository,
  type MessageMarkInput,
} from "@chatbotx.io/database/repositories"

export async function markOriginalMessage(input: MessageMarkInput) {
  const repo = await createMessageRepository()
  return repo.markOriginalMessage(input)
}
