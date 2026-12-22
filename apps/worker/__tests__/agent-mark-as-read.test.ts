import { beforeEach, describe, expect, test, vi } from "vitest"

// Forkpatch 9: `agentMarkAsRead` turns a public-API read into the channel
// "Seen" receipt by reusing the Mark Read step's `sendReadReceipt`.
const mocks = vi.hoisted(() => ({
  findByIdWithContactUnscoped: vi.fn(),
  sendReadReceipt: vi.fn().mockResolvedValue(undefined),
  loggerDebug: vi.fn(),
}))

vi.mock("@chatbotx.io/business", () => ({
  conversationService: {
    findByIdWithContactUnscoped: mocks.findByIdWithContactUnscoped,
  },
  contactInboxService: {},
}))
vi.mock("@chatbotx.io/event-bus", () => ({ emit: vi.fn() }))
vi.mock("../src/services/integrations", () => ({ integrationService: {} }))
vi.mock("../src/integration/handlers/step-handlers", () => ({
  sendReadReceipt: mocks.sendReadReceipt,
}))
vi.mock("../src/lib/logger", () => ({
  logger: {
    warn: vi.fn(),
    debug: mocks.loggerDebug,
    info: vi.fn(),
    error: vi.fn(),
  },
}))

const { agentMarkAsRead } = await import(
  "../src/integration/handlers/conversation"
)

const dm = { id: "c-1", workspaceId: "ws-1", contactId: "ct-1", sourceId: null }

beforeEach(() => {
  vi.clearAllMocks()
})

describe("agentMarkAsRead", () => {
  test("looks up the conversation by id and sends the receipt", async () => {
    mocks.findByIdWithContactUnscoped.mockResolvedValueOnce(dm)

    await agentMarkAsRead({ conversationId: "c-1" })

    expect(mocks.findByIdWithContactUnscoped).toHaveBeenCalledWith({
      id: "c-1",
    })
    expect(mocks.sendReadReceipt).toHaveBeenCalledWith({
      conversation: dm,
      contactInbox: null,
    })
  })

  test("uses a passed conversation model without a lookup", async () => {
    await agentMarkAsRead({ conversationId: dm as never })

    expect(mocks.findByIdWithContactUnscoped).not.toHaveBeenCalled()
    expect(mocks.sendReadReceipt).toHaveBeenCalledWith({
      conversation: dm,
      contactInbox: null,
    })
  })

  test("an unknown conversation is logged and skipped", async () => {
    mocks.findByIdWithContactUnscoped.mockResolvedValueOnce(undefined)

    await agentMarkAsRead({ conversationId: "missing" })

    expect(mocks.sendReadReceipt).not.toHaveBeenCalled()
    expect(mocks.loggerDebug).toHaveBeenCalled()
  })

  test("a comment-thread conversation never sends a DM receipt", async () => {
    mocks.findByIdWithContactUnscoped.mockResolvedValueOnce({
      ...dm,
      sourceId: "post-1",
    })

    await agentMarkAsRead({ conversationId: "c-1" })

    expect(mocks.sendReadReceipt).not.toHaveBeenCalled()
  })
})
