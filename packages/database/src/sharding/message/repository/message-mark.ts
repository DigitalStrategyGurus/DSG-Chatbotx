/** DSG forkpatch 8: one atomic UPDATE preserves edit history under concurrency. */
import { sql } from "drizzle-orm"
import type { MessageMarkInput } from "../../../repositories/message/message-repository"
import { messageModel } from "../shard-schema"

export function messageMarkValues(input: MessageMarkInput) {
  const attrs = sql`COALESCE(${messageModel.contentAttributes}, '{}'::jsonb)`
  if (input.kind === "revoke") {
    return {
      contentAttributes: sql`CASE WHEN ${attrs}->>'revoked' = 'true' AND ${attrs}->>'revokedBy' IS NOT NULL AND ${attrs}->>'revokedAt' IS NOT NULL THEN ${attrs} ELSE ${attrs} || ${JSON.stringify({ revoked: true, revokedBy: input.by, revokedAt: input.at })}::jsonb END`,
    }
  }
  // Event ids are retained with the mark so a retry cannot append history twice.
  const seen = sql`COALESCE(${attrs}->'coexistEditIds', '[]'::jsonb) @> ${JSON.stringify([input.eventId])}::jsonb`
  const history = sql`COALESCE(${attrs}->'editHistory', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('text', ${messageModel.text}, 'editedAt', ${input.at}::text))`
  return {
    text: sql`CASE WHEN ${seen} THEN ${messageModel.text} ELSE ${input.text === undefined ? sql`${messageModel.text}` : input.text} END`,
    contentAttributes: sql`CASE WHEN ${seen} THEN ${attrs} ELSE ${attrs} || ${JSON.stringify({ edited: true, editedBy: input.by })}::jsonb || jsonb_build_object('editHistory', ${history}, 'coexistEditIds', COALESCE(${attrs}->'coexistEditIds', '[]'::jsonb) || ${JSON.stringify([input.eventId])}::jsonb) END`,
  }
}
