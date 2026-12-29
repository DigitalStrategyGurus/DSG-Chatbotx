import { describe, expect, test, vi } from "vitest"

vi.mock("../src/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import { extractFromValue } from "../src/integration/handlers/coexist/whatsapp-history-payload"

const item = (fields: Record<string, unknown>) => ({
  from: "business_fake",
  to: "contact_fake",
  id: "wamid.fake",
  timestamp: "1700000000",
  ...fields,
})
const card = item({
  type: "contacts",
  contacts: [
    { name: { formatted_name: "Jane Doe" }, phones: [{ phone: "+34 600" }] },
  ],
})
const pin = item({
  type: "location",
  location: { latitude: 10.5, longitude: 20, name: "Office" },
})
const wrap = {
  smb_message_echoes: (message: unknown) => ({ smb_message_echoes: [message] }),
  message_echoes: (message: unknown) => ({ message_echoes: [message] }),
  history: (message: unknown) => ({
    history: [{ threads: [{ id: "contact_fake", messages: [message] }] }],
  }),
}
const texts = (value: unknown) =>
  extractFromValue(value as Parameters<typeof extractFromValue>[0]).entries.map(
    (entry) => entry.message?.text,
  )

describe.each(Object.entries(wrap))("forkpatch 13: %s", (_field, build) => {
  test.each([
    ["contact card", card, "👤 Jane Doe, +34 600"],
    ["location", pin, "📍 Office\nhttps://www.google.com/maps?q=10.5,20"],
    ["empty card", item({ type: "contacts", contacts: [] }), "[contacts]"],
    ["location without data", item({ type: "location" }), "[location]"],
    ["other type", item({ type: "poll" }), "[poll]"],
    ["text", item({ type: "text", text: { body: "hello" } }), "hello"],
  ])("%s", (_name, message, expected) => {
    expect(texts(build(message))).toEqual([expected])
  })
})
