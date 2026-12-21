import { beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  lookupMany: vi.fn(),
  mark: vi.fn(),
  forward: vi.fn(),
  lookup: vi.fn(),
  messages: vi.fn(),
  identify: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock("@chatbotx.io/database/repositories", () => ({
  createMessageRepository: async () => ({
    markOriginalMessage: mocks.mark,
    findManyBySourceIds: mocks.messages,
  }),
  contactInboxRepository: {
    findWithConversationAndContact: mocks.lookup,
    findByInboxAndSourceIds: mocks.lookupMany,
  },
  getSafeSinceTime: () => new Date(0),
}))
vi.mock("../src/events/message/handlers/forward-message-event", () => ({
  enqueueMessageEvent: mocks.forward,
}))
vi.mock("../src/services/integrations", () => ({
  integrationService: {
    identifyInboxAndIntegrationAuthFromIdentifier: mocks.identify,
  },
}))
vi.mock("../src/lib/logger", () => ({ logger: mocks.logger }))

import { messageMarkValues } from "../../../packages/database/src/sharding/message/repository/message-mark"
import {
  applyPostBatchPatches,
  pendingPatchesToBatch,
} from "../src/integration/handlers/coexist/whatsapp-flush-patches"
import { extractFromValue } from "../src/integration/handlers/coexist/whatsapp-history-payload"
import { applyWhatsappMessageMark } from "../src/integration/handlers/whatsapp-apply-mark"
import { handleWhatsappMessageMark } from "../src/integration/handlers/whatsapp-message-mark"

const at = "2023-11-14T22:13:20.000Z"
const message = {
  id: "100",
  createdAt: new Date(at),
  contactInboxId: "ci_fake",
  sourceId: "wamid.original",
}
const echo = (type = "text") => ({
  from: "business_fake",
  to: "contact_fake",
  id: `wamid.${type}`,
  timestamp: "1700000000",
  type,
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.identify.mockResolvedValue({
    inbox: { id: "inbox_fake", workspaceId: "ws_fake" },
  })
  mocks.lookup.mockResolvedValue({ id: "ci_fake" })
  mocks.messages.mockResolvedValue([message])
  mocks.mark.mockResolvedValue({
    id: "100",
    text: "fixture-v2",
    contentAttributes: {
      edited: true,
      editHistory: [{ text: "fixture-v1", editedAt: at }],
    },
  })
})

describe("forkpatch 8 documented Meta shapes", () => {
  test("marks echoes only, leaving historical outgoing rows unmarked", () => {
    const result = extractFromValue({
      message_echoes: [{ ...echo(), text: { body: "fixture" } }],
      history: [
        {
          threads: [
            {
              id: "contact_fake",
              messages: [
                { ...echo(), id: "wamid.history", text: { body: "fixture" } },
              ],
            },
          ],
        },
      ],
    })
    expect(result.entries).toHaveLength(2)
    expect(result.entries[0]?.message?.contentAttributes).toBeUndefined()
    expect(result.entries[1]?.message?.contentAttributes).toEqual({
      coexistEcho: true,
    })
  })
  test.each([
    "message_echoes",
    "smb_message_echoes",
  ])("%s revoke and edit become business patches, never messages", (field) => {
    const result = extractFromValue({
      [field]: [
        {
          ...echo("revoke"),
          revoke: { original_message_id: "wamid.original" },
        },
        {
          ...echo("edit"),
          edit: {
            original_message_id: "wamid.original",
            message: { type: "text", text: { body: "fixture-v2" } },
          },
        },
      ],
    })
    expect(result.entries).toEqual([])
    expect(result.revokes[0]).toMatchObject({
      sourceId: "wamid.original",
      by: "business",
      forward: true,
      at,
      eventId: "wamid.revoke",
    })
    expect(result.edits[0]).toMatchObject({
      sourceId: "wamid.original",
      text: "fixture-v2",
      by: "business",
      forward: true,
      at,
      eventId: "wamid.edit",
    })
  })
  test("history patches carry no forwarding permission", () => {
    const result = extractFromValue({
      messages: [
        {
          ...echo("revoke"),
          from: "contact_fake",
          revoke: { original_message_id: "wamid.original" },
        },
      ],
    })
    expect(result.revokes[0]?.forward).toBe(false)
  })
  test("pending business marks retain actor, event id, time and forwarding permission", () => {
    expect(
      pendingPatchesToBatch([
        {
          kind: "revoke",
          sourceId: "wamid.original",
          contactWaId: "contact_fake",
          stagedAt: at,
          by: "business",
          at,
          eventId: "wamid.revoke",
          forward: true,
        },
      ]).revokes[0],
    ).toMatchObject({
      by: "business",
      at,
      eventId: "wamid.revoke",
      forward: true,
    })
  })
})

describe("shared original mark", () => {
  test.each([
    "revoke",
    "edit",
  ] as const)("live %s targets the original in the resolved inbox without inserting a message", async (kind) => {
    await handleWhatsappMessageMark({
      integrationType: "whatsapp",
      integrationIdentifier: "phone_fake",
      contactSourceId: "contact_fake",
      sourceId: "wamid.original",
      eventId: `wamid.${kind}`,
      timestamp: "1700000000",
      kind,
      text: "fixture-v2",
    })
    expect(mocks.lookup).toHaveBeenCalledWith({
      where: { inboxId: "inbox_fake", sourceId: "contact_fake" },
    })
    expect(mocks.messages).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws_fake",
        contactInboxIds: ["ci_fake"],
        sourceIds: ["wamid.original"],
      }),
    )
    expect(mocks.mark).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: "100",
        contactInboxId: "ci_fake",
        workspaceId: "ws_fake",
        by: "contact",
        kind,
        at,
      }),
    )
    expect(mocks.forward).toHaveBeenCalledWith(
      expect.objectContaining({
        event: kind === "revoke" ? "message_revoked" : "message_edited",
        by: "contact",
        messageId: "100",
      }),
    )
  })
  test("unknown original logs ids and finishes without marking or forwarding", async () => {
    mocks.messages.mockResolvedValue([])
    await handleWhatsappMessageMark({
      integrationType: "whatsapp",
      integrationIdentifier: "phone_fake",
      contactSourceId: "contact_fake",
      sourceId: "wamid.missing",
      eventId: "wamid.revoke",
      kind: "revoke",
    })
    expect(mocks.mark).not.toHaveBeenCalled()
    expect(mocks.forward).not.toHaveBeenCalled()
    expect(mocks.logger.info.mock.calls[0]?.[0]).toEqual({
      inboxId: "inbox_fake",
      sourceId: "wamid.missing",
      eventId: "wamid.revoke",
    })
  })
  test("echo patches run through the same mark operation and forward as business", async () => {
    mocks.lookupMany.mockResolvedValue([
      { id: "ci_fake", sourceId: "contact_fake", createdAt: new Date(at) },
    ])
    const patches = extractFromValue({
      message_echoes: [
        {
          ...echo("revoke"),
          revoke: { original_message_id: "wamid.original" },
        },
      ],
    })
    await applyPostBatchPatches({
      workspaceId: "ws_fake",
      inboxId: "inbox_fake",
      edits: patches.edits,
      revokes: patches.revokes,
      mediaFollowUps: [],
    })
    expect(mocks.mark).toHaveBeenCalledWith(
      expect.objectContaining({
        by: "business",
        messageId: "100",
        kind: "revoke",
        at,
      }),
    )
    expect(mocks.forward).toHaveBeenCalledWith(
      expect.objectContaining({ event: "message_revoked", by: "business" }),
    )
  })
  test("business echo forwards, history marks do not", async () => {
    const common = {
      workspaceId: "ws_fake",
      inboxId: "inbox_fake",
      contactInboxId: "ci_fake",
      message,
      kind: "revoke" as const,
      by: "business" as const,
      at,
      eventId: "wamid.revoke",
    }
    await applyWhatsappMessageMark({ ...common, forward: true })
    await applyWhatsappMessageMark({ ...common, forward: false })
    expect(mocks.mark).toHaveBeenCalledTimes(2)
    expect(mocks.forward).toHaveBeenCalledTimes(1)
    expect(mocks.forward.mock.calls[0]?.[0]).toMatchObject({
      event: "message_revoked",
      by: "business",
      at,
    })
  })
  test("edit forwards the committed text and history snapshot", async () => {
    await applyWhatsappMessageMark({
      workspaceId: "ws_fake",
      inboxId: "inbox_fake",
      contactInboxId: "ci_fake",
      message,
      kind: "edit",
      by: "business",
      at,
      eventId: "wamid.edit",
      text: "fixture-v2",
      forward: true,
    })
    expect(mocks.forward.mock.calls[0]?.[0]).toMatchObject({
      text: "fixture-v2",
      contentAttributes: {
        editHistory: [{ text: "fixture-v1", editedAt: at }],
      },
    })
  })
  test("atomic SQL retains revoke text, appends previous text on edit, and guards edit replay", () => {
    const common = {
      workspaceId: "ws_fake",
      messageId: "100",
      createdAt: new Date(at),
      contactInboxId: "ci_fake",
      by: "business" as const,
      at,
      eventId: "wamid.edit",
      text: "fixture-v2",
    }
    const revoke = messageMarkValues({ ...common, kind: "revoke" })
    expect(Object.keys(revoke)).toEqual(["contentAttributes"])
    const dialect = {
      sqlToQuery: (value: {
        toQuery: (config: any) => { sql: string; params: unknown[] }
      }) =>
        value.toQuery({
          casing: {
            getColumnCasing: (column: { name: string }) => column.name,
          },
          escapeName: (name: string) => `"${name}"`,
          escapeParam: (index: number) => `$${index + 1}`,
          escapeString: (value: string) => `'${value.replaceAll("'", "''")}'`,
        }),
    }
    const rev = dialect.sqlToQuery(revoke.contentAttributes)
    expect(rev.params).toContain(
      JSON.stringify({ revoked: true, revokedBy: "business", revokedAt: at }),
    )
    const edit = messageMarkValues({ ...common, kind: "edit" })
    const query = dialect.sqlToQuery(edit.contentAttributes)
    expect(query.sql).toContain(
      "jsonb_build_object('text', \"Message\".\"text\", 'editedAt'",
    )
    expect(query.sql).toContain("'editHistory'")
    expect(query.sql).toContain("coexistEditIds")
    expect(query.sql).toContain("CASE WHEN")
    expect(Object.keys(edit).sort()).toEqual(["contentAttributes", "text"])
  })
})
