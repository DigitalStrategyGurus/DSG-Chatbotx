import { beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  contactInbox: vi.fn(),
  config: vi.fn(),
  messages: vi.fn(),
  forward: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock("@chatbotx.io/database/repositories", () => ({
  createMessageRepository: async () => ({
    findManyBySourceIds: mocks.messages,
  }),
  contactInboxRepository: { findWithContact: mocks.contactInbox },
}))
vi.mock("../src/events/message/handlers/forward-message-event", () => ({
  enqueueMessageEvent: mocks.forward,
}))
vi.mock("../src/events/message/handlers/forward-inbound-config", () => ({
  getInboundForwardConfig: mocks.config,
}))
vi.mock("../src/lib/logger", () => ({ logger: mocks.logger }))

import { extractFromValue } from "../src/integration/handlers/coexist/whatsapp-history-payload"
import { forwardBusinessReactions } from "../src/integration/handlers/whatsapp-reaction"

const at = "2023-11-14T22:13:20.000Z"
const reactionItem = (emoji: string | undefined, id = "wamid.reaction") => ({
  from: "business_fake",
  to: "contact_fake",
  id,
  timestamp: "1700000000",
  type: "reaction",
  reaction: { message_id: "wamid.original", emoji },
})
const scope = { workspaceId: "ws_fake", inboxId: "inbox_fake" }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.config.mockReturnValue({
    enabled: true,
    channels: new Set(["whatsapp"]),
  })
  mocks.contactInbox.mockResolvedValue({ id: "ci_fake" })
  mocks.messages.mockResolvedValue([
    {
      id: "100",
      createdAt: new Date(at),
      contactInboxId: "ci_fake",
      sourceId: "wamid.original",
    },
  ])
})

describe("forkpatch 11: parsing", () => {
  test.each([
    ["message_echoes", "👍", "👍"],
    ["smb_message_echoes", "👍", "👍"],
    ["smb_message_echoes", "", null],
    ["smb_message_echoes", undefined, null],
  ])("%s reaction %j becomes a reaction, never a message", (field, sent, emoji) => {
    const result = extractFromValue({ [field]: [reactionItem(sent)] })
    expect(result.entries).toEqual([])
    expect(result.reactions).toEqual([
      {
        sourceId: "wamid.original",
        contactWaId: "contact_fake",
        eventId: "wamid.reaction",
        emoji,
        at,
      },
    ])
  })

  test("an echo without a target is logged by id and leaves no message", () => {
    const result = extractFromValue({
      smb_message_echoes: [{ ...reactionItem("👍"), reaction: {} }],
    })
    expect(result.entries).toEqual([])
    expect(result.reactions).toEqual([])
    expect(mocks.logger.warn.mock.calls[0]?.[0]).toEqual({
      eventId: "wamid.reaction",
    })
  })

  test("history reactions give neither a row nor an event", () => {
    const text = { ...reactionItem("👍"), id: "wamid.text", type: "text" }
    const result = extractFromValue({
      history: [
        {
          threads: [
            {
              id: "contact_fake",
              messages: [
                reactionItem("👍"),
                { ...text, text: { body: "fixture" } },
              ],
            },
          ],
        },
      ],
    })
    expect(result.entries.map((e) => e.message?.sourceId)).toEqual([
      "wamid.text",
    ])
    expect(result.reactions).toEqual([])
  })
})

describe("forkpatch 11 and 12: forwarding business reactions", () => {
  const early = {
    ...scope,
    event: "message_reaction",
    channel: "whatsapp",
    messageId: null,
    messageSourceId: "wamid.original",
    by: "business",
    at,
    eventId: "wamid.reaction",
    emoji: "👍",
  }
  const send = (...items: ReturnType<typeof reactionItem>[]) =>
    forwardBusinessReactions({
      ...scope,
      reactions: extractFromValue({ smb_message_echoes: items }).reactions,
    })

  test("resolves the original within the contact inbox and enqueues", async () => {
    await send(reactionItem("👍"), reactionItem("", "wamid.removed"))
    expect(mocks.messages).toHaveBeenCalledTimes(1)
    expect(mocks.messages).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws_fake",
        contactInboxIds: ["ci_fake"],
        sourceIds: ["wamid.original"],
      }),
    )
    const common = {
      ...scope,
      event: "message_reaction",
      channel: "whatsapp",
      messageId: "100",
      messageCreatedAt: at,
      by: "business",
      at,
    }
    expect(mocks.forward.mock.calls.map(([data]) => data)).toEqual([
      { ...common, eventId: "wamid.reaction", emoji: "👍" },
      { ...common, eventId: "wamid.removed", emoji: null },
    ])
  })

  test.each([
    "contact",
    "message",
  ])("unknown %s is forwarded by source id, logging ids only", async (kind) => {
    if (kind === "contact") {
      mocks.contactInbox.mockResolvedValue(undefined)
    } else {
      mocks.messages.mockResolvedValue([])
    }
    await send(reactionItem("👍"))
    expect(mocks.forward.mock.calls).toEqual([[early]])
    expect(mocks.messages).toHaveBeenCalledTimes(kind === "contact" ? 0 : 1)
    expect(mocks.logger.info.mock.calls[0]?.[0]).toEqual({
      inboxId: "inbox_fake",
      eventId: "wamid.reaction",
      sourceId: "wamid.original",
    })
  })

  test("one batch mixes a known and an early original", async () => {
    await send(reactionItem("👍"), {
      ...reactionItem("👍", "wamid.r2"),
      reaction: { message_id: "wamid.later", emoji: "👍" },
    })
    expect(
      mocks.forward.mock.calls.map(([d]) => [d.messageId, d.messageSourceId]),
    ).toEqual([
      ["100", undefined],
      [null, "wamid.later"],
    ])
  })

  test("finds a phone-keyed contact when the echo has only the user id", async () => {
    mocks.contactInbox.mockImplementation(({ where }) =>
      Promise.resolve(
        where.sourceUserId === "bsuid_fake" ? { id: "ci_fake" } : undefined,
      ),
    )
    await send({
      ...reactionItem("👍"),
      to: "",
      to_user_id: "bsuid_fake",
    } as ReturnType<typeof reactionItem>)
    expect(mocks.contactInbox).toHaveBeenLastCalledWith({
      where: { inboxId: "inbox_fake", sourceUserId: "bsuid_fake" },
    })
    expect(mocks.forward).toHaveBeenCalledTimes(1)
  })

  test("without a receiver there is no lookup", async () => {
    mocks.config.mockReturnValue({ enabled: false })
    await send(reactionItem("👍"))
    expect(mocks.contactInbox).not.toHaveBeenCalled()
    expect(mocks.messages).not.toHaveBeenCalled()
    expect(mocks.forward).not.toHaveBeenCalled()
  })

  test("a message of another contact never lends its id", async () => {
    mocks.messages.mockResolvedValue([
      {
        id: "200",
        createdAt: new Date(at),
        contactInboxId: "ci_other",
        sourceId: "wamid.original",
      },
    ])
    await send(reactionItem("👍"))
    expect(mocks.forward.mock.calls).toEqual([[early]])
  })
})
