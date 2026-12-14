// Adapted from T3 Code (MIT).
import { cbc, ecb } from "@noble/ciphers/aes.js"
import { hmac } from "@noble/hashes/hmac.js"
import { sha1 } from "@noble/hashes/legacy.js"
import { pbkdf2 } from "@noble/hashes/pbkdf2.js"
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js"
import { concatBytes } from "@noble/hashes/utils.js"
import type JSZip from "jszip"
import { SaxesParser } from "saxes"
import { find, parseXml } from "./archives"
import { officeXmlDecoder } from "./office-archive"
import { OFFICE_PREVIEW_MAX_BYTES, PreviewError } from "./preview-utils"

const END_OF_CHAIN = 0xfffffffe
const MAX_DIRECTORY_BYTES = 1024 * 1024
const CBC = { disablePadding: true }
const ENCRYPTION_NS = "http://schemas.microsoft.com/office/2006/encryption"
const PASSWORD_NS = "http://schemas.microsoft.com/office/2006/keyEncryptor/password"
const AGILE_HASHES = { SHA1: sha1, SHA256: sha256, SHA384: sha384, SHA512: sha512 }
const ODF_MANIFEST_NS = "{urn:oasis:names:tc:opendocument:xmlns:manifest:1.0}"
const ODF_MANIFEST_ALG = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#"
type Hash = typeof sha256

function invalid(): never {
  throw new PreviewError({ code: "office-invalid" })
}

function unsupported(): never {
  throw new PreviewError({ code: "encryption-unsupported" })
}

function wrongPassword(): never {
  throw new PreviewError({ code: "password-incorrect" })
}

function base64(value: string | undefined) {
  if (!value) invalid()
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
  } catch {
    invalid()
  }
}

// ---------------------------------------------------------------------------
// MS-CFB container reader for encrypted OOXML
// ---------------------------------------------------------------------------

function readOfficeEncryptedStreams(bytes: ArrayBuffer) {
  const view = new DataView(bytes)
  if (bytes.byteLength < 512) invalid()
  const version = view.getUint16(26, true)
  const shift = view.getUint16(30, true)
  if (
    view.getUint16(28, true) !== 0xfffe ||
    view.getUint16(32, true) !== 6 ||
    view.getUint32(56, true) !== 4096 ||
    !((version === 3 && shift === 9) || (version === 4 && shift === 12))
  )
    invalid()
  const sectorSize = 2 ** shift
  const sectorCount = bytes.byteLength / sectorSize - 1
  if (!Number.isInteger(sectorCount) || sectorCount < 1) invalid()
  function sector(id: number) {
    if (id >= sectorCount) invalid()
    return new Uint8Array(bytes, (id + 1) * sectorSize, sectorSize)
  }

  const fatCount = view.getUint32(44, true)
  const difatCount = view.getUint32(72, true)
  if (fatCount > sectorCount || difatCount > sectorCount) invalid()
  const fat: DataView[] = []
  const used = new Set<number>()
  function reserve(id: number) {
    if (used.has(id)) invalid()
    used.add(id)
    return sector(id)
  }
  function addFat(id: number) {
    const data = reserve(id)
    fat.push(new DataView(data.buffer, data.byteOffset, sectorSize))
  }
  for (let i = 0; i < Math.min(109, fatCount); i++) addFat(view.getUint32(76 + i * 4, true))
  let difat = view.getUint32(68, true)
  for (let i = 0; i < difatCount; i++) {
    const data = reserve(difat)
    const table = new DataView(data.buffer, data.byteOffset, sectorSize)
    for (let offset = 0; offset < sectorSize - 4 && fat.length < fatCount; offset += 4)
      addFat(table.getUint32(offset, true))
    difat = table.getUint32(sectorSize - 4, true)
  }
  if (fat.length !== fatCount) invalid()

  function readChain(start: number, maxBytes: number, size?: number) {
    const chunks: Uint8Array<ArrayBuffer>[] = []
    for (let id = start; id !== END_OF_CHAIN;) {
      if (chunks.length >= Math.ceil(maxBytes / sectorSize)) invalid()
      chunks.push(reserve(id))
      const fatOffset = id * 4
      const table = fat[Math.floor(fatOffset / sectorSize)]
      if (!table) invalid()
      id = table.getUint32(fatOffset % sectorSize, true)
    }
    const capacity = chunks.length * sectorSize
    if (size !== undefined && chunks.length !== Math.ceil(size / sectorSize)) invalid()
    const data = new Uint8Array(capacity)
    chunks.forEach((chunk, index) => data.set(chunk, index * sectorSize))
    return data.subarray(0, size ?? capacity)
  }

  const directory = readChain(view.getUint32(48, true), MAX_DIRECTORY_BYTES)
  const entries = new DataView(directory.buffer)
  const decoder = new TextDecoder("utf-16le")
  function entryAt(index: number) {
    const offset = index * 128
    if (offset + 128 > directory.length) invalid()
    return {
      offset,
      type: entries.getUint8(offset + 66),
      start: entries.getUint32(offset + 116, true),
      // [MS-CFB] 2.6.1: version 3 uses 32-bit stream sizes and ignores the upper 32 bits.
      size:
        version === 3
          ? entries.getUint32(offset + 120, true)
          : Number(entries.getBigUint64(offset + 120, true)),
    }
  }
  const root = entryAt(0)
  if (root.type !== 5) invalid()
  const pending = [entries.getUint32(76, true)]
  const seen = new Set<number>()
  const streams = new Map<string, ReturnType<typeof entryAt>>()
  while (pending.length > 0) {
    const index = pending.pop()!
    if (index === 0xffffffff) continue
    if (seen.has(index)) invalid()
    seen.add(index)
    const entry = entryAt(index)
    const length = entries.getUint16(entry.offset + 64, true)
    if (length < 2 || length > 64 || length % 2 !== 0) invalid()
    const name = decoder.decode(directory.subarray(entry.offset, entry.offset + length - 2))
    if (entry.type === 2 && (name === "EncryptionInfo" || name === "EncryptedPackage")) {
      if (streams.has(name)) invalid()
      streams.set(name, entry)
    }
    pending.push(entries.getUint32(entry.offset + 68, true), entries.getUint32(entry.offset + 72, true))
  }

  const info = streams.get("EncryptionInfo")
  const pkg = streams.get("EncryptedPackage")
  if (!info || !pkg) throw new PreviewError({ code: "office-not-open-xml" })
  if (info.size < 8 || info.size > 64 * 1024 || pkg.size < 24 || pkg.size > bytes.byteLength) invalid()
  const miniUsed = new Set<number>()
  let miniStream: Uint8Array | undefined
  let miniFat: DataView | undefined
  function readStream(entry: { start: number; size: number }) {
    if (entry.size >= 4096) return readChain(entry.start, entry.size, entry.size)
    miniStream ??= readChain(root.start, Math.min(root.size, bytes.byteLength), root.size)
    miniFat ??= new DataView(
      readChain(view.getUint32(60, true), bytes.byteLength, view.getUint32(64, true) * sectorSize).buffer
    )
    const result = new Uint8Array(entry.size)
    let id = entry.start
    for (let offset = 0; offset < entry.size; offset += 64) {
      if (miniUsed.has(id) || id * 64 + 64 > miniStream.length || id * 4 + 4 > miniFat.byteLength) invalid()
      miniUsed.add(id)
      result.set(miniStream.subarray(id * 64, id * 64 + Math.min(64, entry.size - offset)), offset)
      id = miniFat.getUint32(id * 4, true)
    }
    if (id !== END_OF_CHAIN) invalid()
    return result
  }
  return { info: readStream(info), package: readStream(pkg) }
}

// ---------------------------------------------------------------------------
// OOXML Agile & Standard decryption
// ---------------------------------------------------------------------------

function uint32(number: number) {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, number, true)
  return bytes
}

function equal(left: Uint8Array, right: Uint8Array) {
  if (left.length !== right.length) return false
  let difference = 0
  for (let i = 0; i < left.length; i++) difference |= left[i]! ^ right[i]!
  return difference === 0
}

function pad(bytes: Uint8Array, length: number) {
  const output = new Uint8Array(length).fill(0x36)
  output.set(bytes.subarray(0, length))
  return output
}

function passwordHash(hash: Hash, salt: Uint8Array, password: string, spins: number) {
  const utf16 = new Uint8Array(password.length * 2)
  const view = new DataView(utf16.buffer)
  for (let i = 0; i < password.length; i++) view.setUint16(i * 2, password.charCodeAt(i), true)
  const block = new Uint8Array(4 + hash.outputLen)
  const counter = new DataView(block.buffer)
  block.set(hash(concatBytes(salt, utf16)), 4)
  for (let i = 0; i < spins; i++) {
    counter.setUint32(0, i, true)
    block.set(hash(block), 4)
  }
  return block.subarray(4)
}

function agileParameters(attrs: Record<string, string>) {
  const algorithm = attrs.hashAlgorithm as keyof typeof AGILE_HASHES
  if (!Object.hasOwn(AGILE_HASHES, algorithm)) unsupported()
  const hash = AGILE_HASHES[algorithm]
  const keyBytes = Number(attrs.keyBits) / 8
  if (
    attrs.cipherAlgorithm !== "AES" ||
    attrs.cipherChaining !== "ChainingModeCBC" ||
    Number(attrs.blockSize) !== 16 ||
    ![16, 24, 32].includes(keyBytes)
  )
    unsupported()
  const salt = base64(attrs.saltValue)
  if (salt.length !== Number(attrs.saltSize) || salt.length > 64 || salt.length === 0) invalid()
  return { hash, keyBytes, salt }
}

function agileDecrypt(info: Uint8Array, pkg: Uint8Array, size: number, password?: string) {
  let data: Record<string, string> | undefined
  let key: Record<string, string> | undefined
  let integrity: Record<string, string> | undefined
  const parser = new SaxesParser({ xmlns: true })
  parser.on("doctype", invalid)
  parser.on("error", invalid)
  parser.on("opentag", (tag) => {
    if (tag.uri === ENCRYPTION_NS && tag.local === "keyData")
      data = Object.fromEntries(Object.values(tag.attributes).map((attr) => [attr.local, attr.value]))
    if (tag.uri === PASSWORD_NS && tag.local === "encryptedKey")
      key = Object.fromEntries(Object.values(tag.attributes).map((attr) => [attr.local, attr.value]))
    if (tag.uri === ENCRYPTION_NS && tag.local === "dataIntegrity")
      integrity = Object.fromEntries(Object.values(tag.attributes).map((attr) => [attr.local, attr.value]))
  })
  parser.write(new TextDecoder().decode(info.subarray(8))).close()
  if (!data) invalid()
  if (!key) unsupported()
  const dataParams = agileParameters(data)
  const keyParams = agileParameters(key)
  const spins = Number(key.spinCount)
  if (!Number.isSafeInteger(spins) || spins < 0 || spins > 1_000_000) unsupported()
  if (password === undefined) throw new PreviewError({ code: "password-required" })

  const secret = passwordHash(keyParams.hash, keyParams.salt, password, spins)
  const decryptKeyValue = (value: string | undefined, block: number[]) => {
    const aesKey = pad(keyParams.hash(concatBytes(secret, new Uint8Array(block))), keyParams.keyBytes)
    return cbc(aesKey, pad(keyParams.salt, 16), CBC).decrypt(base64(value))
  }
  const verifier = decryptKeyValue(
    key.encryptedVerifierHashInput,
    [0xfe, 0xa7, 0xd2, 0x76, 0x3b, 0x4b, 0x9e, 0x79]
  )
  const expected = decryptKeyValue(
    key.encryptedVerifierHashValue,
    [0xd7, 0xaa, 0x0f, 0x6d, 0x30, 0x61, 0x34, 0x4e]
  )
  const actual = keyParams.hash(verifier.subarray(0, keyParams.salt.length))
  if (!equal(actual, expected.subarray(0, actual.length))) wrongPassword()

  const dataKey = decryptKeyValue(
    key.encryptedKeyValue,
    [0x14, 0x6e, 0x0b, 0xe7, 0xab, 0xac, 0xd0, 0xd6]
  ).subarray(0, dataParams.keyBytes)
  const decrypt = (block: Uint8Array, value: Uint8Array) =>
    cbc(dataKey, pad(dataParams.hash(concatBytes(dataParams.salt, block)), 16), CBC).decrypt(value)
  if (integrity) {
    const digestSize = dataParams.hash.outputLen
    const hmacKey = decrypt(
      new Uint8Array([0x5f, 0xb2, 0xad, 0x01, 0x0c, 0xb9, 0xe1, 0xf6]),
      base64(integrity.encryptedHmacKey)
    )
    const digest = decrypt(
      new Uint8Array([0xa0, 0x67, 0x7f, 0x02, 0xb2, 0x2c, 0x84, 0x33]),
      base64(integrity.encryptedHmacValue)
    )
    if (!equal(hmac(dataParams.hash, hmacKey.subarray(0, digestSize), pkg), digest.subarray(0, digestSize)))
      invalid()
  }
  const output = new Uint8Array(size)
  for (let offset = 0; offset < size; offset += 4096) {
    const length = Math.min(size - offset, 4096)
    const chunk = decrypt(
      uint32(offset / 4096),
      pkg.subarray(8 + offset, 8 + offset + Math.ceil(length / 16) * 16)
    )
    output.set(chunk.subarray(0, length), offset)
  }
  return output.buffer
}

function standardDecrypt(info: Uint8Array, pkg: Uint8Array, size: number, password?: string) {
  if (info.length < 44) invalid()
  const view = new DataView(info.buffer, info.byteOffset, info.byteLength)
  const verifierOffset = 12 + view.getUint32(8, true)
  const keyBits = view.getUint32(28, true)
  const algorithm = view.getUint32(20, true)
  if (
    ![128, 192, 256].includes(keyBits) ||
    algorithm !== 0x660e + (keyBits - 128) / 64 ||
    view.getUint32(24, true) !== 0x8004
  )
    unsupported()
  if (
    verifierOffset < 44 ||
    verifierOffset + 72 > info.length ||
    view.getUint32(verifierOffset, true) !== 16 ||
    view.getUint32(verifierOffset + 36, true) !== 20
  )
    invalid()
  if (password === undefined) throw new PreviewError({ code: "password-required" })
  const salt = info.subarray(verifierOffset + 4, verifierOffset + 20)
  const secret = passwordHash(sha1, salt, password, 50_000)
  const hash = sha1(concatBytes(secret, uint32(0)))
  const key = concatBytes(
    ...[0x36, 0x5c].map((byte) => {
      const block = new Uint8Array(64).fill(byte)
      hash.forEach((value, i) => {
        block[i] = value ^ byte
      })
      return sha1(block)
    })
  ).subarray(0, keyBits / 8)
  const verifier = ecb(key, CBC).decrypt(info.subarray(verifierOffset + 20, verifierOffset + 36))
  const digest = ecb(key, CBC).decrypt(info.subarray(verifierOffset + 40, verifierOffset + 72))
  if (!equal(sha1(verifier), digest.subarray(0, 20))) wrongPassword()
  return ecb(key, CBC).decrypt(pkg.subarray(8)).slice(0, size).buffer
}

export function decryptOffice(bytes: ArrayBuffer, password?: string) {
  const { info, package: pkg } = readOfficeEncryptedStreams(bytes)
  const size = Number(new DataView(pkg.buffer, pkg.byteOffset).getBigUint64(0, true))
  if (size < 22 || Math.ceil(size / 16) * 16 !== pkg.length - 8) invalid()
  const header = new DataView(info.buffer, info.byteOffset)
  const major = header.getUint16(0, true)
  const minor = header.getUint16(2, true)
  if (major === 4 && minor === 4) return agileDecrypt(info, pkg, size, password)
  if ((major === 2 || major === 3 || major === 4) && minor === 2)
    return standardDecrypt(info, pkg, size, password)
  unsupported()
}

// ---------------------------------------------------------------------------
// OpenDocument (ODF) manifest decryption
// ---------------------------------------------------------------------------

async function inflateRaw(compressed: Uint8Array<ArrayBuffer>, size: number) {
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
  const reader = stream.getReader()
  const output = new Uint8Array(size)
  let length = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (length + value.length > size) invalid()
      output.set(value, length)
      length += value.length
    }
    if (length !== size) invalid()
    return output
  } finally {
    void reader.cancel().catch(() => undefined)
  }
}

export async function unlockOpenDocument(archive: JSZip, password?: string) {
  const source = await archive.file("META-INF/manifest.xml")?.async("uint8array")
  if (!source?.length) return
  const xml = parseXml(officeXmlDecoder(source).decode(source))
  const parts = find(xml, ODF_MANIFEST_NS + "file-entry").flatMap((entry) => {
    const encryption = find(entry, ODF_MANIFEST_NS + "encryption-data")[0]
    if (!encryption) return []
    const path = entry.attrs[ODF_MANIFEST_NS + "full-path"]
    const size = Number(entry.attrs[ODF_MANIFEST_NS + "size"])
    const key = find(encryption, ODF_MANIFEST_NS + "key-derivation")[0]?.attrs
    const algorithm = find(encryption, ODF_MANIFEST_NS + "algorithm")[0]?.attrs
    const start = find(encryption, ODF_MANIFEST_NS + "start-key-generation")[0]?.attrs
    const cipher = algorithm?.[ODF_MANIFEST_NS + "algorithm-name"]
    const keyBytes =
      Number(/^http:\/\/www\.w3\.org\/2001\/04\/xmlenc#aes(128|192|256)-cbc$/.exec(cipher ?? "")?.[1]) / 8
    const derivation = key?.[ODF_MANIFEST_NS + "key-derivation-name"]
    const startName = start?.[ODF_MANIFEST_NS + "start-key-generation-name"]
    const check = encryption.attrs[ODF_MANIFEST_NS + "checksum-type"]
    if (
      !key ||
      !algorithm ||
      !Number.isFinite(keyBytes) ||
      (derivation !== "PBKDF2" && derivation !== ODF_MANIFEST_ALG + "pbkdf2") ||
      (startName &&
        startName !== "SHA1" &&
        startName !== "http://www.w3.org/2000/09/xmldsig#sha1" &&
        startName !== "http://www.w3.org/2000/09/xmldsig#sha256" &&
        startName !== "http://www.w3.org/2001/04/xmlenc#sha256") ||
      (check !== "SHA1/1K" &&
        check !== ODF_MANIFEST_ALG + "sha1-1k" &&
        check !== ODF_MANIFEST_ALG + "sha256-1k")
    )
      unsupported()
    const iterations = Number(key[ODF_MANIFEST_NS + "iteration-count"])
    if (!Number.isSafeInteger(iterations) || iterations < 1) invalid()
    if (!path || !Number.isSafeInteger(size) || size < 0) invalid()
    return [
      {
        path,
        size,
        iterations,
        keyBytes,
        iv: base64(algorithm[ODF_MANIFEST_NS + "initialisation-vector"]),
        salt: base64(key[ODF_MANIFEST_NS + "salt"]),
        expected: base64(encryption.attrs[ODF_MANIFEST_NS + "checksum"]),
        startHash: startName?.endsWith("sha256") ? sha256 : sha1,
        checksum: check.endsWith("sha256-1k") ? sha256 : sha1,
      },
    ]
  })
  if (parts.length === 0) return
  if (parts.some((part) => part.path === "encrypted-package")) unsupported()
  if (password === undefined) throw new PreviewError({ code: "password-required" })
  const total = parts.reduce((sum, part) => sum + part.size, 0)
  const rounds = parts.reduce((sum, part) => sum + part.iterations * Math.ceil(part.keyBytes / 20), 0)
  if (rounds > 4_000_000 || parts.some((part) => part.iterations > 1_000_000))
    throw new PreviewError({ code: "office-decryption-limit" })
  if (
    total > OFFICE_PREVIEW_MAX_BYTES ||
    parts.some((part) => part.path.toLowerCase().endsWith(".xml") && part.size > 8 * 1024 * 1024)
  )
    throw new PreviewError({ code: "office-too-large-expanded" })
  const utf8 = new TextEncoder().encode(password)
  for (const part of parts) {
    const encrypted = await archive.file(part.path)?.async("uint8array")
    if (!encrypted?.length || encrypted.length % 16 !== 0 || part.iv.length !== 16 || part.salt.length > 64)
      invalid()
    const key = pbkdf2(sha1, part.startHash(utf8), part.salt, {
      c: part.iterations,
      dkLen: part.keyBytes,
    })
    const padded = new Uint8Array(encrypted.length)
    cbc(key, part.iv, { disablePadding: true }).decrypt(encrypted, padded)
    const padding = padded.at(-1)!
    const compressed = padded.subarray(0, padded.length - padding)
    const hash = part.checksum(compressed.subarray(0, 1024))
    if (
      padding < 1 ||
      padding > 16 ||
      hash.length !== part.expected.length ||
      hash.some((value, index) => value !== part.expected[index])
    )
      wrongPassword()
    archive.file(part.path, await inflateRaw(compressed, part.size), { createFolders: false })
  }
}
