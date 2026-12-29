import { asString } from "./value"

const MAX_LATITUDE = 90
const MAX_LONGITUDE = 180
const WHITESPACE = /\s+/g

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** One line of readable text, or null when Meta sent nothing usable. */
const readLine = (value: unknown): string | null =>
  asString(asString(value)?.replace(WHITESPACE, " ").trim())

const readRecords = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : []

const readPhone = (entry: Record<string, unknown>): string | null => {
  const phone = readLine(entry.phone)
  if (phone) {
    return phone
  }
  const waId = readLine(entry.wa_id)
  return waId ? `+${waId}` : null
}

const readContactName = (contact: Record<string, unknown>): string | null => {
  const name = isRecord(contact.name) ? contact.name : {}
  const org = isRecord(contact.org) ? contact.org : {}
  const parts = [readLine(name.first_name), readLine(name.last_name)]
  return (
    readLine(name.formatted_name) ??
    asString(parts.filter(Boolean).join(" ")) ??
    readLine(org.company)
  )
}

const describeContact = (contact: Record<string, unknown>): string | null => {
  const phones = readRecords(contact.phones).map(readPhone)
  const emails = readRecords(contact.emails).map((entry) =>
    readLine(entry.email),
  )
  const details = [readContactName(contact), ...phones, ...emails].filter(
    (detail) => detail !== null,
  )
  return details.length > 0 ? `👤 ${[...new Set(details)].join(", ")}` : null
}

/** Text of shared contact cards, one line per card; null when unreadable. */
export const describeSharedContacts = (contacts: unknown): string | null =>
  asString(
    readRecords(contacts).map(describeContact).filter(Boolean).join("\n"),
  )

/** Meta sends coordinates as strings or numbers; `""` must not become 0. */
const readCoordinate = (value: unknown, limit: number): number | null => {
  const raw = typeof value === "number" ? value : readLine(value)
  const coordinate = raw === null ? Number.NaN : Number(raw)
  return Math.abs(coordinate) <= limit ? coordinate : null
}

/** Name, address and a map link of a shared location; null when unreadable. */
export const describeSharedLocation = (location: unknown): string | null => {
  if (!isRecord(location)) {
    return null
  }
  const label = [readLine(location.name), readLine(location.address)]
    .filter(Boolean)
    .join(", ")
  const latitude = readCoordinate(location.latitude, MAX_LATITUDE)
  const longitude = readCoordinate(location.longitude, MAX_LONGITUDE)
  const link =
    latitude === null || longitude === null
      ? null
      : `https://www.google.com/maps?q=${latitude},${longitude}`
  const text = [label, link].filter(Boolean).join("\n")
  return text ? `📍 ${text}` : null
}

/**
 * Readable text of a `contacts` or `location` message item; null for every
 * other type and for a payload without usable fields, so the caller keeps its
 * own fallback label.
 */
export const describeSharedContent = (message: unknown): string | null => {
  if (!isRecord(message)) {
    return null
  }
  if (message.type === "contacts") {
    return describeSharedContacts(message.contacts)
  }
  return message.type === "location"
    ? describeSharedLocation(message.location)
    : null
}
