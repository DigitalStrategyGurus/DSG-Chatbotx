/**
 * DSG forkpatch 10: wipe the bytes of one attachment of one message.
 *
 * An Odaveth clinic can remove an attachment so that it is stored nowhere on
 * our side (S46). Unibox calls this through the public API; Odaveth keeps the
 * tombstone (who, when, why), so this side only has to make the bytes go away
 * and keep them away:
 *
 * - the stored objects (original and thumbnail) are deleted from storage;
 * - the row stays, with `originPath` set to the wiped marker and the file
 *   name and thumbnail cleared, so `attachments[n]` keeps naming the same
 *   file for the message's other attachments;
 * - the wipe runs under the same per-message lock as mirror and restore, and
 *   both re-read the row inside that lock and stop on a `failed:` marker, so
 *   neither can put the bytes back afterwards.
 *
 * Idempotent: a second call finds the marker and deletes nothing.
 */
import {
  isStoredObjectPath,
  isWipedOriginPath,
  updateAttachmentOrThrow,
  WIPED_ORIGIN_PATH,
} from "@chatbotx.io/business"
import { createMessageRepository } from "@chatbotx.io/database/repositories"
import { uploader } from "@chatbotx.io/filesystem"
import { getChildLogger } from "@chatbotx.io/logger"
import { distributedLock } from "@chatbotx.io/redis"
import { mediaHydrationLockKey } from "./media-lock"

const log = getChildLogger("attachment-wipe")

// Same budget as a mirror holding the lock: a wipe waits for one to finish.
const WIPE_LOCK_TTL_SECONDS = 5 * 60

export class AttachmentToWipeNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AttachmentToWipeNotFoundError"
  }
}

export type WipeMessageAttachmentInput = {
  workspaceId: string
  conversationId: string
  messageId: string
  // Partition key of the message: locates it in sharded storage.
  messageCreatedAt: Date
  // Position in the message's attachments, in id order (as the API lists them).
  index: number
  // The caller's wipe id, for the log line only; idempotency needs no table.
  wipeId: string
}

export type WipeMessageAttachmentResult = {
  attachmentId: string
  alreadyWiped: boolean
}

export async function wipeMessageAttachment(
  input: WipeMessageAttachmentInput,
): Promise<WipeMessageAttachmentResult> {
  return await distributedLock.runExclusive({
    key: mediaHydrationLockKey(input.workspaceId, input.messageId),
    timeoutInSeconds: WIPE_LOCK_TTL_SECONDS,
    fn: async () => {
      const repository = await createMessageRepository()
      const message = await repository.findById({
        id: input.messageId,
        createdAt: input.messageCreatedAt,
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
      })
      if (!message) {
        throw new AttachmentToWipeNotFoundError("Message not found")
      }
      const attachment = message.attachments[input.index]
      if (!attachment) {
        throw new AttachmentToWipeNotFoundError("Attachment not found")
      }
      if (isWipedOriginPath(attachment.originPath)) {
        return { attachmentId: attachment.id, alreadyWiped: true }
      }

      // Storage first, row second: if a delete fails the row still points at
      // the object and a retry deletes it; the other way round a failed
      // delete would leave bytes behind a row that claims they are gone.
      const paths = [attachment.originPath, attachment.thumbnailPath].filter(
        (path): path is string =>
          typeof path === "string" && path !== "" && isStoredObjectPath(path),
      )
      for (const path of paths) {
        await uploader.deleteObject(path)
      }

      await updateAttachmentOrThrow(repository, {
        id: attachment.id,
        workspaceId: input.workspaceId,
        createdAt: attachment.createdAt,
        fields: {
          originPath: WIPED_ORIGIN_PATH,
          thumbnailPath: null,
          name: null,
          // The kind of file stays visible (S46: the empty row names it).
          mimeType: attachment.mimeType,
          size: 0,
        },
      })
      log.info(
        {
          attachmentId: attachment.id,
          messageId: input.messageId,
          wipeId: input.wipeId,
          deletedObjects: paths.length,
        },
        "attachment-wipe: attachment wiped",
      )
      return { attachmentId: attachment.id, alreadyWiped: false }
    },
  })
}
