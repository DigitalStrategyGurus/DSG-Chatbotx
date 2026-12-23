/**
 * One lock per message for every write to its attachments: mirror, restore
 * and (DSG forkpatch 10) wipe. Kept in its own dependency-free module so the
 * wipe service can share the key without importing the hydration pipeline.
 */
export const mediaHydrationLockKey = (
  workspaceId: string,
  messageId: string,
): string => `media-hydration:${workspaceId}:${messageId}`
