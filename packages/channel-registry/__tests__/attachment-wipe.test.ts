import { beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  deleteObject: vi.fn(),
  findById: vi.fn(),
  loggerInfo: vi.fn(),
  runExclusive: vi.fn(),
  updateAttachment: vi.fn(),
}))

vi.mock("@chatbotx.io/business", () => ({
  isStoredObjectPath: (originPath: string) =>
    !(
      originPath.startsWith("http://") ||
      originPath.startsWith("https://") ||
      originPath.startsWith("wa-media:") ||
      originPath.startsWith("failed:")
    ),
  isWipedOriginPath: (originPath: string) => originPath === "failed:wiped",
  updateAttachmentOrThrow: async (
    repository: { updateAttachment: (params: { id: string }) => unknown },
    params: { id: string },
  ) => {
    if ((await repository.updateAttachment(params)) === 0) {
      throw new Error(`Attachment ${params.id} row was not updated`)
    }
  },
  WIPED_ORIGIN_PATH: "failed:wiped",
}))

vi.mock("@chatbotx.io/database/repositories", () => ({
  createMessageRepository: async () => ({
    findById: mocks.findById,
    updateAttachment: mocks.updateAttachment,
  }),
}))

vi.mock("@chatbotx.io/filesystem", () => ({
  uploader: { deleteObject: mocks.deleteObject },
}))

vi.mock("@chatbotx.io/logger", () => ({
  getChildLogger: () => ({ info: mocks.loggerInfo }),
}))

vi.mock("@chatbotx.io/redis", () => ({
  distributedLock: { runExclusive: mocks.runExclusive },
}))

const { AttachmentToWipeNotFoundError, wipeMessageAttachment } = await import(
  "../src/attachment-wipe"
)

const messageCreatedAt = new Date("2026-12-20T10:00:00.000Z")
const attachmentCreatedAt = new Date("2026-12-20T10:00:01.000Z")

const attachment = (overrides: Record<string, unknown> = {}) => ({
  id: "att-1",
  createdAt: attachmentCreatedAt,
  messageId: "msg-1",
  originPath: "workspace/whatsapp/ws-1/int-1/2026/12/20/abc.jpg",
  thumbnailPath: "workspace/whatsapp/ws-1/int-1/2026/12/20/abc-thumb.jpg",
  mimeType: "image/jpeg",
  name: "diploma.jpg",
  size: 1234,
  ...overrides,
})

const input = {
  workspaceId: "ws-1",
  conversationId: "conv-1",
  messageId: "msg-1",
  messageCreatedAt,
  index: 0,
  wipeId: "wis-1",
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.runExclusive.mockImplementation(
    ({ fn }: { fn: () => Promise<unknown> }) => fn(),
  )
  mocks.updateAttachment.mockResolvedValue(1)
  mocks.deleteObject.mockResolvedValue({})
})

describe("wipeMessageAttachment", () => {
  test("deletes original and thumbnail, then marks the row wiped", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [attachment()],
    })

    const result = await wipeMessageAttachment(input)

    expect(result).toEqual({ attachmentId: "att-1", alreadyWiped: false })
    expect(mocks.deleteObject.mock.calls).toEqual([
      ["workspace/whatsapp/ws-1/int-1/2026/12/20/abc.jpg"],
      ["workspace/whatsapp/ws-1/int-1/2026/12/20/abc-thumb.jpg"],
    ])
    expect(mocks.updateAttachment).toHaveBeenCalledWith({
      id: "att-1",
      workspaceId: "ws-1",
      createdAt: attachmentCreatedAt,
      fields: {
        originPath: "failed:wiped",
        thumbnailPath: null,
        name: null,
        mimeType: "image/jpeg",
        size: 0,
      },
    })
    // Storage before the row: a failed row update leaves nothing served.
    expect(mocks.deleteObject.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.updateAttachment.mock.invocationCallOrder[0],
    )
  })

  test("looks the message up within its conversation and shard window", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [attachment()],
    })

    await wipeMessageAttachment(input)

    expect(mocks.findById).toHaveBeenCalledWith({
      id: "msg-1",
      createdAt: messageCreatedAt,
      conversationId: "conv-1",
      workspaceId: "ws-1",
    })
  })

  test("holds the per-message lock that mirror and restore use", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [attachment()],
    })

    await wipeMessageAttachment(input)

    expect(mocks.runExclusive).toHaveBeenCalledWith(
      expect.objectContaining({ key: "media-hydration:ws-1:msg-1" }),
    )
  })

  test("wipes the attachment at the given index and leaves the others", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [
        attachment(),
        attachment({
          id: "att-2",
          originPath: "workspace/x/second.pdf",
          thumbnailPath: null,
        }),
      ],
    })

    const result = await wipeMessageAttachment({ ...input, index: 1 })

    expect(result.attachmentId).toBe("att-2")
    expect(mocks.deleteObject.mock.calls).toEqual([["workspace/x/second.pdf"]])
    expect(mocks.updateAttachment).toHaveBeenCalledTimes(1)
    expect(mocks.updateAttachment.mock.calls[0][0].id).toBe("att-2")
  })

  test("a second call finds the marker and deletes nothing", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [
        attachment({ originPath: "failed:wiped", thumbnailPath: null }),
      ],
    })

    const result = await wipeMessageAttachment(input)

    expect(result).toEqual({ attachmentId: "att-1", alreadyWiped: true })
    expect(mocks.deleteObject).not.toHaveBeenCalled()
    expect(mocks.updateAttachment).not.toHaveBeenCalled()
  })

  test("a not yet mirrored attachment has no object to delete but is still marked", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [
        attachment({
          originPath: "https://lookaside.fbsbx.com/whatsapp_business/x",
          thumbnailPath: null,
        }),
      ],
    })

    const result = await wipeMessageAttachment(input)

    expect(result.alreadyWiped).toBe(false)
    expect(mocks.deleteObject).not.toHaveBeenCalled()
    expect(mocks.updateAttachment.mock.calls[0][0].fields.originPath).toBe(
      "failed:wiped",
    )
  })

  test("an earlier failed marker is overwritten with the wiped marker", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [
        attachment({ originPath: "failed:too-large", thumbnailPath: null }),
      ],
    })

    await wipeMessageAttachment(input)

    expect(mocks.deleteObject).not.toHaveBeenCalled()
    expect(mocks.updateAttachment.mock.calls[0][0].fields.originPath).toBe(
      "failed:wiped",
    )
  })

  test("a failed storage delete leaves the row untouched, so a retry deletes again", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [attachment()],
    })
    mocks.deleteObject.mockRejectedValueOnce(new Error("storage down"))

    await expect(wipeMessageAttachment(input)).rejects.toThrow("storage down")
    expect(mocks.updateAttachment).not.toHaveBeenCalled()
  })

  test("an unknown message is not found", async () => {
    mocks.findById.mockResolvedValue(null)

    await expect(wipeMessageAttachment(input)).rejects.toBeInstanceOf(
      AttachmentToWipeNotFoundError,
    )
    expect(mocks.deleteObject).not.toHaveBeenCalled()
  })

  test("an index past the attachments is not found", async () => {
    mocks.findById.mockResolvedValue({
      id: "msg-1",
      attachments: [attachment()],
    })

    await expect(
      wipeMessageAttachment({ ...input, index: 1 }),
    ).rejects.toBeInstanceOf(AttachmentToWipeNotFoundError)
    expect(mocks.deleteObject).not.toHaveBeenCalled()
    expect(mocks.updateAttachment).not.toHaveBeenCalled()
  })
})
