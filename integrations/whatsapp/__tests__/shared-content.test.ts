import { describe, expect, test } from "vitest"
import { describeSharedContent } from "../src/lib/shared-content"

const contacts = (...items: unknown[]) =>
  describeSharedContent({ type: "contacts", contacts: items })
const location = (value: unknown) =>
  describeSharedContent({ type: "location", location: value })

describe("forkpatch 13: shared contacts", () => {
  test("name, phones and email on one line, duplicates once", () => {
    expect(
      contacts({
        name: { formatted_name: " Jane\nDoe ", first_name: "Jane" },
        phones: [
          { phone: "+34 600 000 000", wa_id: "34600000000" },
          { phone: "+34 600 000 000", type: "WORK" },
          { wa_id: "34600000001" },
        ],
        emails: [{ email: "jane@example.com" }],
      }),
    ).toBe("👤 Jane Doe, +34 600 000 000, +34600000001, jane@example.com")
  })

  test("one line per card; an empty card is skipped", () => {
    expect(
      contacts(
        { name: { first_name: "Jane", last_name: "Doe" } },
        {},
        { org: { company: "Example" }, phones: [{ phone: "123" }] },
      ),
    ).toBe("👤 Jane Doe\n👤 Example, 123")
  })

  test.each([
    [undefined],
    ["text"],
    [[]],
    [[null, 1, { name: "Jane", phones: "123" }]],
  ])("unreadable payload %j gives null", (value) => {
    expect(
      describeSharedContent({ type: "contacts", contacts: value }),
    ).toBeNull()
  })
})

describe("forkpatch 13: shared location", () => {
  test.each([
    ["10.5", "-20.25"],
    [10.5, -20.25],
  ])("name, address and map link for %j,%j", (latitude, longitude) => {
    expect(
      location({ latitude, longitude, name: "Office", address: "Main St 1" }),
    ).toBe("📍 Office, Main St 1\nhttps://www.google.com/maps?q=10.5,-20.25")
  })

  test("a bare pin gives the link, also at 0,0", () => {
    expect(location({ latitude: 0, longitude: 0 })).toBe(
      "📍 https://www.google.com/maps?q=0,0",
    )
  })

  test.each([
    ["", ""],
    [undefined, 20],
    ["abc", "20"],
    [91, 20],
    [10, 181],
  ])("no link for coordinates %j,%j", (latitude, longitude) => {
    expect(location({ latitude, longitude, name: "Office" })).toBe("📍 Office")
    expect(location({ latitude, longitude })).toBeNull()
  })
})

test.each([
  [null],
  ["x"],
  [{ type: "text", text: { body: "x" } }],
  [{}],
])("other input %j gives null", (value) => {
  expect(describeSharedContent(value)).toBeNull()
})
