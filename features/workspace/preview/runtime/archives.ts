// Portions adapted from T3 Code (MIT).
import {
  ERR_ENCRYPTED,
  ERR_INVALID_COMPRESSED_DATA,
  ERR_INVALID_CRC32,
  ERR_INVALID_PASSWORD,
  ERR_INVALID_UNCOMPRESSED_SIZE,
  ERR_UNSUPPORTED_COMPRESSION,
  ERR_UNSUPPORTED_ENCRYPTION,
  Uint8ArrayReader,
  ZipReader,
  type FileEntry,
} from "@zip.js/zip.js"
import { XMLParser, XMLValidator } from "fast-xml-parser"
import { OFFICE_PREVIEW_MAX_BYTES, PreviewError, ZipError } from "./preview-utils"

export type XmlNode = {
  name: string
  attrs: Record<string, string>
  children: XmlNode[]
  text: string
}
type OrderedXml = { [key: string]: OrderedXml[] | Record<string, string> | string }

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
}

function decodeXmlEntities(value: string): string {
  if (!value.includes("&")) return value
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    if (entity[0] !== "#") return XML_ENTITIES[entity.toLowerCase()] ?? match
    const code =
      entity[1]!.toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1))
    return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
  })
}

export function parseXml(source: string): XmlNode {
  // Reject DTD/entity declarations outside CDATA, comments and processing instructions.
  let declares = false
  source.replaceAll(
    /<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[[\s\S]*?(?:]]>|$)|<!--[\s\S]*?(?:-->|$)|(<!\s*(?:DOCTYPE|ENTITY))/gi,
    (markup, declaration?: string) => {
      if (declaration) declares = true
      return markup
    }
  )
  if (source.length > 8 * 1024 * 1024 || declares || XMLValidator.validate(source) !== true)
    throw new PreviewError({ code: "xml-invalid" })
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "",
    processEntities: false,
    trimValues: false,
    parseTagValue: false,
    cdataPropName: "#cdata",
  })
  let ordered: OrderedXml[]
  try {
    ordered = parser.parse(source) as OrderedXml[]
  } catch (cause) {
    const deep = cause instanceof Error && cause.message === "Maximum nested tags exceeded"
    throw new PreviewError({ code: deep ? "xml-too-deep" : "xml-invalid" })
  }
  let count = 0
  function convert(items: OrderedXml[], depth: number, inherited: Record<string, string>): XmlNode[] {
    if (depth > 100) throw new PreviewError({ code: "xml-too-deep" })
    return items.map((item) => {
      if (++count > 100_000) throw new PreviewError({ code: "xml-too-much-content" })
      const name = Object.keys(item).find((key) => key !== ":@") ?? "#text"
      const value = item[name]
      if (name === "#cdata") {
        const literal = Array.isArray(value) ? value.map((part) => part["#text"] ?? "").join("") : ""
        return { name: "#text", attrs: {}, children: [], text: literal }
      }
      const attrs = Object.fromEntries(
        Object.entries((item[":@"] ?? {}) as Record<string, string>).map(([key, attrValue]) => {
          // fast-xml-parser accepts raw '<' in element attributes, which can mask declarations
          // above. Processing instructions end at their first '?>', so their data may hold '<'.
          if (!name.startsWith("?") && attrValue.includes("<"))
            throw new PreviewError({ code: "xml-invalid" })
          return [key, decodeXmlEntities(attrValue)]
        })
      )
      const namespaces = Object.create(inherited) as Record<string, string>
      for (const [key, attrValue] of Object.entries(attrs)) {
        if (key === "xmlns") namespaces[""] = attrValue
        else if (key.startsWith("xmlns:")) namespaces[key.slice(6)] = attrValue
      }
      const expanded = (rawName: string, attribute = false) => {
        if (rawName.startsWith("#")) return rawName
        const colon = rawName.indexOf(":")
        if (colon < 0 && attribute) return rawName
        const uri = namespaces[colon < 0 ? "" : rawName.slice(0, colon)]
        if (!uri) return rawName
        return `{${uri}}${rawName.slice(colon + 1)}`
      }
      return {
        name: expanded(name),
        attrs: Object.fromEntries(
          Object.entries(attrs).map(([key, attrValue]) => [expanded(key, true), attrValue])
        ),
        children: Array.isArray(value) ? convert(value, depth + 1, namespaces) : [],
        text: typeof value === "string" ? decodeXmlEntities(value) : "",
      }
    })
  }
  return {
    name: "root",
    attrs: {},
    children: convert(ordered, 0, Object.create(null) as Record<string, string>),
    text: "",
  }
}

export function find(node: XmlNode, name: string, skip?: string): XmlNode[] {
  return node.children.flatMap((child) =>
    child.name === skip
      ? []
      : child.name === name || (!name.includes(":") && child.name.endsWith(`:${name}`))
        ? [child]
        : find(child, name, skip)
  )
}

const ARCHIVE_MAX_RATIO = 200

const CP437_HIGH_BYTES =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0"

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function decodeFileName(name: Uint8Array) {
  try {
    return utf8Fatal.decode(name)
  } catch {
    return Array.from(name, (byte) =>
      byte < 128 ? String.fromCharCode(byte) : CP437_HIGH_BYTES[byte - 128]
    ).join("")
  }
}

export function checkZipDirectory(bytes: ArrayBuffer, entryLimit = 2048) {
  // Reject oversized directories before JSZip allocates objects for their entries.
  const view = new DataView(bytes)
  let directoryEnd = -1
  let directorySize = 0
  for (let offset = bytes.byteLength - 22; offset >= Math.max(0, bytes.byteLength - 65557); offset--) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue
    if (offset + 22 + view.getUint16(offset + 20, true) !== bytes.byteLength)
      throw new ZipError({ code: "zip-unreadable" })
    let count = view.getUint16(offset + 10, true)
    directorySize = view.getUint32(offset + 12, true)
    let directoryOffset = view.getUint32(offset + 16, true)
    directoryEnd = offset
    if (
      [4, 6, 8, 10].some((field) => view.getUint16(offset + field, true) === 0xffff) ||
      directorySize === 0xffffffff ||
      directoryOffset === 0xffffffff
    ) {
      const locator = offset - 20
      const record = locator - 56
      // JSZip uses the last locator, including signatures inside the archive comment.
      for (let candidate = bytes.byteLength - 4; candidate > locator; candidate--)
        if (view.getUint32(candidate, true) === 0x07064b50) throw new ZipError({ code: "zip64-unsupported" })
      if (
        record < 0 ||
        view.getUint32(locator, true) !== 0x07064b50 ||
        view.getUint32(record, true) !== 0x06064b50 ||
        view.getBigUint64(record + 4, true) !== BigInt(44) ||
        view.getUint32(record + 16, true) !== 0 ||
        view.getUint32(record + 20, true) !== 0 ||
        view.getUint32(locator + 4, true) !== 0 ||
        view.getUint32(locator + 16, true) !== 1 ||
        view.getBigUint64(locator + 8, true) !== BigInt(record)
      )
        throw new ZipError({ code: "zip64-unsupported" })
      const records = view.getBigUint64(record + 32, true)
      const size = view.getBigUint64(record + 40, true)
      const start = view.getBigUint64(record + 48, true)
      if (
        records > BigInt(entryLimit) ||
        size > BigInt(record) ||
        start > BigInt(record) ||
        view.getBigUint64(locator + 8, true) !== start + size ||
        view.getBigUint64(record + 24, true) !== records
      )
        throw new ZipError({ code: "zip64-damaged" })
      count = Number(records)
      directorySize = Number(size)
      directoryOffset = Number(start)
      directoryEnd = record
    }
    if (count > entryLimit) throw new ZipError({ code: "archive-too-many-entries" })
    if (directoryOffset > directoryEnd - directorySize) throw new ZipError({ code: "zip-directory-damaged" })
    break
  }
  if (directoryEnd < 0 || directorySize > directoryEnd) throw new ZipError({ code: "zip-unreadable" })
  let records = 0
  let encrypted = false
  for (let offset = directoryEnd - directorySize; offset < directoryEnd;) {
    if (offset + 46 > directoryEnd || view.getUint32(offset, true) !== 0x02014b50)
      throw new ZipError({ code: "zip-directory-damaged" })
    if (++records > entryLimit) throw new ZipError({ code: "archive-too-many-entries" })
    encrypted ||= (view.getUint16(offset + 8, true) & 1) !== 0
    const nameLength = view.getUint16(offset + 28, true)
    if (nameLength > 1024) throw new ZipError({ code: "archive-path-too-long" })
    offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true)
    if (offset > directoryEnd) throw new ZipError({ code: "zip-directory-damaged" })
  }
  return { encrypted }
}

async function readEncryptedEntry(entry: FileEntry, password: string) {
  const content = new Uint8Array(entry.uncompressedSize)
  let offset = 0
  try {
    await entry.getData(
      new WritableStream<Uint8Array>({
        write(chunk) {
          if (offset + chunk.length > content.length)
            throw new ZipError({ code: "archive-expanded-too-large" })
          content.set(chunk, offset)
          offset += chunk.length
        },
      }),
      {
        ...(entry.encrypted ? { password } : {}),
        checkCrc32: true,
        checkAuthenticationCode: true,
      }
    )
  } catch (cause) {
    // ZipCrypto checks only one byte of the password before decompression.
    if (
      entry.encrypted &&
      entry.zipCrypto &&
      cause instanceof Error &&
      [ERR_INVALID_CRC32, ERR_INVALID_COMPRESSED_DATA, ERR_INVALID_UNCOMPRESSED_SIZE].includes(cause.message)
    )
      throw new ZipError({ code: "password-incorrect" })
    throw cause
  }
  return content
}

export async function readEncryptedZip(bytes: ArrayBuffer, password: string | undefined) {
  if (password === undefined) throw new ZipError({ code: "password-required" })
  const totalLimit = Math.min(OFFICE_PREVIEW_MAX_BYTES, bytes.byteLength * ARCHIVE_MAX_RATIO)
  const xmlLimit = 8 * 1024 * 1024
  const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(bytes)), {
    useWebWorkers: false,
    decodeText: (name, encoding, type) =>
      type === "filename" && encoding !== "utf-8" ? decodeFileName(name) : undefined,
  })
  const files = new Map<string, { bytes: Uint8Array<ArrayBuffer>; directory: boolean }>()
  let total = 0
  try {
    for (const entry of await reader.getEntries()) {
      if (entry.filename.length > 1024) throw new ZipError({ code: "archive-path-too-long" })
      const name = entry.filename
        .split("/")
        .reduce<string[]>((parts, part) => {
          if (part === "..") parts.pop()
          else if (part && part !== ".") parts.push(part)
          return parts
        }, [])
        .join("/")
      if (!name) continue
      total += entry.uncompressedSize
      if (
        total > totalLimit ||
        entry.uncompressedSize > OFFICE_PREVIEW_MAX_BYTES ||
        (name.toLowerCase().endsWith(".xml") && entry.uncompressedSize > xmlLimit)
      )
        throw new ZipError({ code: "archive-expanded-too-large" })
      const content = entry.directory ? new Uint8Array() : await readEncryptedEntry(entry, password)
      files.set(entry.directory ? `${name}/` : name, { bytes: content, directory: entry.directory })
    }
    return files
  } catch (cause) {
    if (cause instanceof Error) {
      if (cause.message === ERR_INVALID_PASSWORD || cause.message === ERR_ENCRYPTED)
        throw new ZipError({ code: "password-incorrect" })
      if (cause.message === ERR_UNSUPPORTED_ENCRYPTION || cause.message === ERR_UNSUPPORTED_COMPRESSION)
        throw new ZipError({ code: "encryption-unsupported" })
    }
    throw cause
  } finally {
    await reader.close()
  }
}
