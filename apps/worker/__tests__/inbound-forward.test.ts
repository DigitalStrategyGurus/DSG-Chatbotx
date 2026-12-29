/**
 * DSG forkpatch 7: inbound channel messages forwarded to Unibox.
 */
import { createHash } from "node:crypto"
import type { MessageReceivedPayload } from "@chatbotx.io/event-bus"
import { verifyApiSignature } from "@chatbotx.io/integration-api/lib/signature"
import { beforeEach, describe, expect, test, vi } from "vitest"

const REACTION_JOB_ID = /^chatbotx-event-msg_1-reaction-[0-9a-f]{64}$/
const EARLY_REACTION_JOB_ID = /^chatbotx-event-early-reaction-[0-9a-f]{64}$/

const mocks = vi.hoisted(() => ({
  addBulk: vi.fn(),
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}))

vi.mock("@chatbotx.io/worker-config", () => ({
  WebhookJobAction: {
    evaluateWebhooks: "evaluateWebhooks",
    forwardInbound: "forwardInbound",
    forwardMessageEvent: "forwardMessageEvent",
  },
  webhookQueue: { addBulk: mocks.addBulk },
}))
vi.mock("@chatbotx.io/business", () => ({
  contactInboxService: { findManyByIds: vi.fn() },
  messageService: { findByIdWithUrls: vi.fn() },
}))
vi.mock("../src/env", () => ({ env: {} }))
vi.mock("../src/lib/logger", () => ({ logger: mocks.logger }))

const { resolveInboundForwardConfig } = await import(
  "../src/events/message/handlers/forward-inbound-config"
)
const { enqueueInboundForwards, inboundForwardJobId } = await import(
  "../src/events/message/handlers/forward-inbound"
)
const { forwardInboundMessage } = await import(
  "../src/webhook/services/forward-inbound"
)

const SECRET = "s".repeat(32)
const URL_ = "https://unibox.example.test/hooks/chatbotx-inbound"
const enabledConfig = resolveInboundForwardConfig({ url: URL_, secret: SECRET })

const payload = (
  overrides: Partial<MessageReceivedPayload> = {},
): MessageReceivedPayload => ({
  workspaceId: "ws_1",
  contactId: "ct_1",
  contactInboxId: "ci_1",
  channel: "whatsapp",
  inboxId: "inb_1",
  occurredAt: new Date("2026-11-14T10:15:01.000Z"),
  origin: "inbound",
  messageId: "msg_1",
  ...overrides,
})

const earlyReaction = {
  event: "message_reaction" as const,
  workspaceId: "ws_1",
  channel: "whatsapp",
  inboxId: "inb_1",
  messageId: null,
  messageSourceId: "wamid.original",
  by: "contact" as const,
  at: "2026-11-14T10:15:01.000Z",
  eventId: "wamid.reaction",
  emoji: "👍",
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.addBulk.mockResolvedValue([])
})

describe("resolveInboundForwardConfig (fail closed)", () => {
  test("disabled without URL", () => {
    expect(resolveInboundForwardConfig({ secret: SECRET }).enabled).toBe(false)
  })

  test("disabled with a secret shorter than 32 characters", () => {
    expect(
      resolveInboundForwardConfig({ url: URL_, secret: "s".repeat(31) })
        .enabled,
    ).toBe(false)
  })

  test("disabled with a malformed or non-http URL", () => {
    expect(
      resolveInboundForwardConfig({ url: "not a url", secret: SECRET }).enabled,
    ).toBe(false)
    expect(
      resolveInboundForwardConfig({ url: "ftp://x.test", secret: SECRET })
        .enabled,
    ).toBe(false)
  })

  test("defaults to whatsapp and never includes api", () => {
    expect(enabledConfig).toMatchObject({ enabled: true })
    expect(enabledConfig.enabled && [...enabledConfig.channels]).toEqual([
      "whatsapp",
    ])

    const withApi = resolveInboundForwardConfig({
      url: URL_,
      secret: SECRET,
      channels: " WhatsApp, api ,instagram",
    })
    expect(withApi.enabled && [...withApi.channels]).toEqual([
      "whatsapp",
      "instagram",
    ])
  })

  test("only api configured disables forwarding", () => {
    expect(
      resolveInboundForwardConfig({
        url: URL_,
        secret: SECRET,
        channels: "api",
      }).enabled,
    ).toBe(false)
  })
})

describe("enqueueInboundForwards (listener)", () => {
  test("enqueues an inbound whatsapp message with a stable job id", async () => {
    await enqueueInboundForwards([payload()], enabledConfig)

    expect(mocks.addBulk).toHaveBeenCalledTimes(1)
    const [jobs] = mocks.addBulk.mock.calls[0]
    expect(jobs).toHaveLength(1)
    expect(jobs[0].opts.jobId).toBe("chatbotx-inbound-msg_1")
    expect(jobs[0].opts.jobId).toBe(inboundForwardJobId("msg_1"))
    expect(jobs[0].opts.attempts).toBe(5)
    expect(jobs[0].data).toEqual({
      type: "forwardInbound",
      data: {
        workspaceId: "ws_1",
        channel: "whatsapp",
        inboxId: "inb_1",
        messageId: "msg_1",
        messageCreatedAt: "2026-11-14T10:15:01.000Z",
      },
    })
  })

  test("accepts occurredAt as an ISO string (event bus JSON round trip)", async () => {
    await enqueueInboundForwards(
      [
        payload({
          occurredAt: "2026-11-14T10:15:01.000Z" as unknown as Date,
        }),
      ],
      enabledConfig,
    )
    expect(mocks.addBulk.mock.calls[0][0][0].data.data.messageCreatedAt).toBe(
      "2026-11-14T10:15:01.000Z",
    )
  })

  test("does not forward the api channel", async () => {
    await enqueueInboundForwards([payload({ channel: "api" })], enabledConfig)
    expect(mocks.addBulk).not.toHaveBeenCalled()
  })

  test("skips echoes, status events and payloads without messageId", async () => {
    await enqueueInboundForwards(
      [
        payload({ origin: undefined }),
        payload({ messageId: undefined }),
        payload({ channel: "messenger" }),
      ],
      enabledConfig,
    )
    expect(mocks.addBulk).not.toHaveBeenCalled()
  })

  test("does nothing when disabled (fail closed)", async () => {
    await enqueueInboundForwards([payload()], resolveInboundForwardConfig({}))
    expect(mocks.addBulk).not.toHaveBeenCalled()
  })

  test("an enqueue failure is logged, never thrown", async () => {
    mocks.addBulk.mockRejectedValueOnce(new Error("redis down"))
    await expect(
      enqueueInboundForwards([payload()], enabledConfig),
    ).resolves.toBeUndefined()
    expect(mocks.logger.error).toHaveBeenCalledTimes(1)
  })
})

describe("forwardInboundMessage (job)", () => {
  const jobData = {
    workspaceId: "ws_1",
    channel: "whatsapp",
    inboxId: "inb_1",
    messageId: "msg_1",
    messageCreatedAt: "2026-11-14T10:15:01.000Z",
  }

  const storedMessage = {
    id: "msg_1",
    type: "message",
    messageType: "incoming",
    contentType: "text",
    text: "Hola, quiero pedir cita",
    sourceId: "wamid.1",
    conversationId: "cv_1",
    contactInboxId: "ci_1",
    attachments: [],
    contentAttributes: {},
    createdAt: new Date("2026-11-14T10:15:01.000Z"),
  }

  const makeDeps = (
    response: Response | Error = new Response(null, { status: 202 }),
    message: Record<string, unknown> = storedMessage,
  ) => {
    const fetchImpl = vi.fn(() =>
      response instanceof Error
        ? Promise.reject(response)
        : Promise.resolve(response),
    )
    return {
      fetchImpl,
      deps: {
        loadMessage: vi.fn().mockResolvedValue(message),
        loadContactInboxes: vi
          .fn()
          .mockResolvedValue([
            { id: "ci_1", contactId: "ct_1", sourceId: "34600000000" },
          ]),
        fetchImpl: fetchImpl as unknown as typeof fetch,
        now: () => new Date("2026-11-14T10:15:02.000Z"),
      },
    }
  }

  test("posts a signed envelope with a stable delivery id", async () => {
    const { deps, fetchImpl } = makeDeps()

    await expect(
      forwardInboundMessage(jobData, enabledConfig, deps as any),
    ).resolves.toBe("sent")

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit & { headers: Record<string, string>; body: string },
    ]
    expect(url).toBe(URL_)
    expect(init.headers["X-ChatbotX-Delivery"]).toBe("msg_1")
    const signature = init.headers["X-ChatbotX-Signature"].replace(
      "sha256=",
      "",
    )
    await expect(
      verifyApiSignature(
        SECRET,
        init.headers["X-ChatbotX-Timestamp"],
        init.body,
        signature,
      ),
    ).resolves.toBe(true)

    expect(JSON.parse(init.body)).toEqual({
      event: "message_created",
      timestamp: "2026-11-14T10:15:02.000Z",
      workspaceId: "ws_1",
      channel: "whatsapp",
      inboxId: "inb_1",
      contact: { id: "ct_1", sourceId: "34600000000" },
      conversation: { id: "cv_1" },
      message: {
        id: "msg_1",
        sourceId: "wamid.1",
        text: "Hola, quiero pedir cita",
        messageType: "incoming",
        contentType: "text",
        attachments: [],
        contentAttributes: {},
        createdAt: "2026-11-14T10:15:01.000Z",
      },
    })
  })

  test("forwards outgoing echoes but skips other outgoing messages", async () => {
    for (const echo of [true, false]) {
      const { deps, fetchImpl } = makeDeps(undefined, {
        ...storedMessage,
        messageType: "outgoing",
        contentAttributes: echo ? { coexistEcho: true } : {},
      })
      expect(
        await forwardInboundMessage(jobData, enabledConfig, deps as any),
      ).toBe(echo ? "sent" : "skipped")
      expect(fetchImpl).toHaveBeenCalledTimes(echo ? 1 : 0)
      if (echo) {
        expect(
          JSON.parse((fetchImpl.mock.calls[0] as any)[1].body).message,
        ).toMatchObject({
          messageType: "outgoing",
          contentAttributes: { coexistEcho: true },
        })
      }
    }
  })

  test.each([
    { event: "message_revoked", by: "contact", at: "2026-11-14T10:15:01.000Z" },
    {
      event: "message_edited",
      by: "business",
      at: "2026-11-14T10:15:01.000Z",
      eventId: "wamid.edit",
      text: "fixture-v2",
      contentAttributes: { edited: true },
    },
    ...["👍", null].map((emoji) => ({
      event: "message_reaction",
      by: "contact",
      at: "2026-11-14T10:15:01.000Z",
      eventId: "wamid.reaction",
      emoji,
    })),
    ...["sent", "delivered", "read", "failed"].map((status) => ({
      event: "message_status",
      status,
      statusAt: "2026-11-14T10:15:01.000Z",
      error: { code: 123 },
    })),
  ])("signs $event $status with its delivery id", async (event) => {
    const { deps, fetchImpl } = makeDeps(undefined, {
      ...storedMessage,
      messageType: "outgoing",
    })
    await forwardInboundMessage(
      { ...jobData, ...event } as any,
      enabledConfig,
      deps as any,
    )
    const init = (fetchImpl.mock.calls[0] as any)[1]
    const body = JSON.parse(init.body)
    expect(body.event).toBe(event.event)
    expect(body.message.id).toBe(jobData.messageId)
    let delivery: string
    if (event.event === "message_revoked") {
      delivery = "msg_1:revoked"
    } else if (event.event === "message_edited") {
      delivery = "msg_1:edited:wamid.edit"
    } else if (event.event === "message_reaction") {
      delivery = `msg_1:reaction:${createHash("sha256").update("wamid.reaction").digest("hex")}`
    } else {
      delivery = `msg_1:status:${event.status}`
    }
    expect(init.headers["X-ChatbotX-Delivery"]).toBe(delivery)
    expect(
      await verifyApiSignature(
        SECRET,
        init.headers["X-ChatbotX-Timestamp"],
        init.body,
        init.headers["X-ChatbotX-Signature"].replace("sha256=", ""),
      ),
    ).toBe(true)
    if (event.event === "message_status") {
      expect(body.status).toBe(event.status)
      expect(body.statusAt).toBe(event.statusAt)
      expect(body.error).toEqual(
        event.status === "failed" ? { code: 123 } : undefined,
      )
      expect(body.message).toEqual({ id: "msg_1", sourceId: "wamid.1" })
    } else if (event.event === "message_revoked") {
      expect(body.revoke).toEqual({ by: "contact", at: event.at })
    } else if (event.event === "message_reaction") {
      expect(body.message).toEqual({ id: "msg_1", sourceId: "wamid.1" })
      expect(body.reaction).toEqual({
        by: "contact",
        emoji: (event as { emoji: string | null }).emoji,
        at: event.at,
      })
      expect(JSON.stringify(mocks.logger.info.mock.calls)).not.toContain("👍")
    } else {
      expect(body.message.text).toBe("fixture-v2")
    }
  })

  test.each([
    "👍",
    null,
  ])("an early reaction (%j) carries only the original's source id", async (emoji) => {
    const { deps, fetchImpl } = makeDeps()
    const result = await forwardInboundMessage(
      {
        ...earlyReaction,
        emoji,
      },
      enabledConfig,
      deps as any,
    )
    expect(result).toBe("sent")
    expect(deps.loadMessage).not.toHaveBeenCalled()
    const init = (fetchImpl.mock.calls[0] as any)[1]
    const { timestamp, ...body } = JSON.parse(init.body)
    expect(timestamp).toEqual(expect.any(String))
    expect(body).toEqual({
      event: "message_reaction",
      workspaceId: "ws_1",
      channel: "whatsapp",
      inboxId: "inb_1",
      message: { sourceId: "wamid.original" },
      reaction: { by: "contact", emoji, at: earlyReaction.at },
    })
    const hash = createHash("sha256").update("wamid.reaction").digest("hex")
    expect(init.headers["X-ChatbotX-Delivery"]).toBe(`reaction:${hash}`)
    expect(
      await verifyApiSignature(
        SECRET,
        init.headers["X-ChatbotX-Timestamp"],
        init.body,
        init.headers["X-ChatbotX-Signature"].replace("sha256=", ""),
      ),
    ).toBe(true)
    expect(mocks.logger.info.mock.calls[0]?.[0]).toMatchObject({
      messageId: null,
      eventId: "wamid.reaction",
    })
    expect(JSON.stringify(mocks.logger.info.mock.calls)).not.toContain("👍")
  })

  test("an early reaction is retried on 503", async () => {
    const { deps, fetchImpl } = makeDeps()
    fetchImpl.mockResolvedValue(new Response(null, { status: 503 }))
    await expect(
      forwardInboundMessage(earlyReaction, enabledConfig, deps as any),
    ).rejects.toThrow("HTTP 503")
  })

  test("long Meta edit ids keep delivery headers below 100 characters", async () => {
    const { deps, fetchImpl } = makeDeps()
    await forwardInboundMessage(
      {
        ...jobData,
        event: "message_edited",
        eventId: "w".repeat(200),
        by: "business",
        at: jobData.messageCreatedAt,
        text: "fixture",
        contentAttributes: {},
      },
      enabledConfig,
      deps as any,
    )
    expect(
      (fetchImpl.mock.calls[0] as any)[1].headers["X-ChatbotX-Delivery"].length,
    ).toBeLessThanOrEqual(100)
  })

  test("never logs message text or phone numbers", async () => {
    const { deps } = makeDeps()
    await forwardInboundMessage(jobData, enabledConfig, deps as any)
    const logged = JSON.stringify([
      ...mocks.logger.info.mock.calls,
      ...mocks.logger.warn.mock.calls,
    ])
    expect(logged).not.toContain("Hola")
    expect(logged).not.toContain("34600000000")
  })

  test("skips a post comment", async () => {
    const { deps, fetchImpl } = makeDeps(undefined, {
      ...storedMessage,
      type: "comment",
    })
    await expect(
      forwardInboundMessage(jobData, enabledConfig, deps as any),
    ).resolves.toBe("skipped")
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test("skips when forwarding was switched off after enqueue", async () => {
    const { deps, fetchImpl } = makeDeps()
    await expect(
      forwardInboundMessage(
        jobData,
        resolveInboundForwardConfig({}),
        deps as any,
      ),
    ).resolves.toBe("skipped")
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test("a 5xx or network error throws so BullMQ retries", async () => {
    const server = makeDeps(new Response(null, { status: 503 }))
    await expect(
      forwardInboundMessage(jobData, enabledConfig, server.deps as any),
    ).rejects.toThrow("HTTP 503")

    const network = makeDeps(new Error("ECONNREFUSED"))
    await expect(
      forwardInboundMessage(jobData, enabledConfig, network.deps as any),
    ).rejects.toThrow("ECONNREFUSED")
  })

  test("a 4xx is unrecoverable (no retry)", async () => {
    const { deps } = makeDeps(new Response(null, { status: 404 }))
    await expect(
      forwardInboundMessage(jobData, enabledConfig, deps as any),
    ).rejects.toMatchObject({ name: "UnrecoverableError" })
  })
})

describe("forkpatch 8 enqueue gates", () => {
  test("echo jobs reuse inbound dedup and retry options", async () => {
    const { enqueueCoexistEchoes } = await import(
      "../src/events/message/handlers/forward-coexist-echoes"
    )
    await enqueueCoexistEchoes(
      {
        workspaceId: "ws_1",
        inboxId: "inb_1",
        echoes: [{ id: "msg_1", createdAt: new Date("2026-11-14T10:15:01Z") }],
      },
      enabledConfig,
    )
    expect(mocks.addBulk.mock.calls[0]?.[0][0]).toMatchObject({
      name: "forwardInbound",
      opts: { jobId: inboundForwardJobId("msg_1"), attempts: 5 },
    })
  })
  test("statuses dedup by message and status; edits by event id", async () => {
    const { enqueueMessageEvent } = await import(
      "../src/events/message/handlers/forward-message-event"
    )
    for (const status of ["sent", "delivered", "read", "failed"] as const) {
      await enqueueMessageEvent(
        {
          event: "message_status",
          workspaceId: "ws_1",
          inboxId: "inb_1",
          channel: "whatsapp",
          messageId: "msg_1",
          messageCreatedAt: "2026-11-14T10:15:01Z",
          status,
          statusAt: "2026-11-14T10:15:01Z",
        },
        enabledConfig,
      )
    }
    const ids = mocks.addBulk.mock.calls.map(([jobs]) => jobs[0].opts.jobId)
    expect(new Set(ids).size).toBe(4)
    expect(ids[0]).toBe("chatbotx-event-msg_1-sent")
  })
  test("reactions dedup by the reaction's own wamid", async () => {
    const { enqueueMessageEvent } = await import(
      "../src/events/message/handlers/forward-message-event"
    )
    for (const eventId of ["wamid.r1", "wamid.r2", "wamid.r1"]) {
      await enqueueMessageEvent(
        {
          event: "message_reaction",
          workspaceId: "ws_1",
          inboxId: "inb_1",
          channel: "whatsapp",
          messageId: "msg_1",
          messageCreatedAt: "2026-11-14T10:15:01Z",
          by: "contact",
          at: "2026-11-14T10:15:01Z",
          eventId,
          emoji: "👍",
        },
        enabledConfig,
      )
    }
    const ids = mocks.addBulk.mock.calls.map(([jobs]) => jobs[0].opts.jobId)
    expect(ids[0]).toBe(ids[2])
    expect(ids[0]).not.toBe(ids[1])
    expect(ids[0]).toMatch(REACTION_JOB_ID)
  })
  test("early reactions dedup by the reaction's own wamid too", async () => {
    const { enqueueMessageEvent } = await import(
      "../src/events/message/handlers/forward-message-event"
    )
    for (const eventId of ["wamid.r1", "wamid.r2", "wamid.r1"]) {
      await enqueueMessageEvent({ ...earlyReaction, eventId }, enabledConfig)
    }
    const ids = mocks.addBulk.mock.calls.map(([jobs]) => jobs[0].opts.jobId)
    expect(ids[0]).toBe(ids[2])
    expect(ids[0]).not.toBe(ids[1])
    expect(ids[0]).toMatch(EARLY_REACTION_JOB_ID)
  })
  test("disabled or disallowed config enqueues no echoes or events", async () => {
    const { enqueueMessageEvent } = await import(
      "../src/events/message/handlers/forward-message-event"
    )
    const { enqueueCoexistEchoes } = await import(
      "../src/events/message/handlers/forward-coexist-echoes"
    )
    for (const config of [
      resolveInboundForwardConfig({}),
      resolveInboundForwardConfig({
        url: URL_,
        secret: SECRET,
        channels: "instagram",
      }),
    ]) {
      await enqueueCoexistEchoes(
        {
          workspaceId: "ws_1",
          inboxId: "inb_1",
          echoes: [{ id: "msg_1", createdAt: new Date() }],
        },
        config,
      )
      await enqueueMessageEvent(
        {
          event: "message_revoked",
          by: "business",
          at: "2026-11-14T10:15:01Z",
          workspaceId: "ws_1",
          inboxId: "inb_1",
          channel: "whatsapp",
          messageId: "msg_1",
          messageCreatedAt: "2026-11-14T10:15:01Z",
        },
        config,
      )
    }
    expect(mocks.addBulk).not.toHaveBeenCalled()
  })
})
