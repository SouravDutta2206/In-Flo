// Portions adapted from T3 Code (MIT) and opencode (MIT). See office/LICENSE.opencode.

// ---------------------------------------------------------------------------
// Errors & failure codes
// ---------------------------------------------------------------------------

const ZIP_ERROR_MESSAGES = {
  "archive-too-many-entries": "This archive contains more than 2,048 entries.",
  "archive-path-too-long": "An archive path is too long to preview.",
  "archive-expanded-too-large": "The expanded archive exceeds the preview size or compression ratio limit.",
  "password-required": "This file requires a password.",
  "password-incorrect": "Incorrect password. Try again.",
  "encryption-unsupported": "This file uses encryption that the preview cannot open.",
  "zip-unreadable": "This is not a readable ZIP archive.",
  "zip64-unsupported": "Unsupported ZIP64 directory.",
  "zip64-damaged": "This ZIP64 directory is too large or damaged.",
  "zip-directory-damaged": "This ZIP directory is damaged.",
} as const

export type ZipErrorCode = keyof typeof ZIP_ERROR_MESSAGES

/** A ZIP the preview limits reject; `message` stays English for logs. */
export class ZipError extends Error {
  readonly code: ZipErrorCode
  constructor(input: { readonly code: ZipErrorCode }) {
    super(ZIP_ERROR_MESSAGES[input.code])
    this.name = "ZipError"
    this.code = input.code
  }
}

type PreviewFailureCode = string

/** A preview failure that crosses a worker boundary: a code the window translates, or text from a library. */
export type PreviewFailure = {
  readonly message: string
  readonly code?: PreviewFailureCode
  readonly sizeBytes?: number | undefined
}

export class PreviewError extends Error {
  readonly code: PreviewFailureCode
  readonly sizeBytes?: number | undefined
  constructor(input: { readonly code: PreviewFailureCode; readonly sizeBytes?: number | undefined }) {
    super(input.code)
    this.name = "PreviewError"
    this.code = input.code
    this.sizeBytes = input.sizeBytes
  }
}

export function isPreviewError(cause: unknown): cause is PreviewError {
  return cause instanceof PreviewError
}

export function previewFailure(cause: unknown, fallback: PreviewFailureCode): PreviewFailure {
  if (cause instanceof PreviewError)
    return { code: cause.code, message: cause.code, sizeBytes: cause.sizeBytes }
  if (cause instanceof ZipError) return { code: cause.code, message: cause.message }
  if (cause instanceof Error) return { message: cause.message }
  return { code: fallback, message: fallback }
}

// ---------------------------------------------------------------------------
// Office preview limits & shared protocol types
// ---------------------------------------------------------------------------

export const OFFICE_PREVIEW_MAX_BYTES = 50 * 1024 * 1024
export const OFFICE_PREVIEW_MAX_ROWS = 250_000
export const OFFICE_PREVIEW_MAX_COLUMNS = 1024

export type OfficePreviewKind = "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp"

/** Workbook settings used by the preview worker. */
export type WorkbookView = {
  /** The default cell style's widest digit, in CSS pixels. */
  readonly digitWidth: number
  /** The theme's heading and body fonts, which chart text names as `+mj-lt` and `+mn-lt`. */
  readonly themeFonts: { readonly major: string; readonly minor: string }
}

export type OfficeWorkerRequest = { type: "open"; kind: OfficePreviewKind; bytes: ArrayBuffer }

// ---------------------------------------------------------------------------
// Bounded document loading, one-shot worker runner & resize helper
// ---------------------------------------------------------------------------

export async function readBoundedDocument(
  src: string,
  signal: AbortSignal,
  limit: number,
  options: { cache?: RequestCache; sizeBytes?: number | undefined } = {}
) {
  if (options.sizeBytes !== undefined && options.sizeBytes > limit)
    throw new PreviewError({ code: "document-too-large", sizeBytes: options.sizeBytes })
  const response = await fetch(src, { signal, cache: options.cache ?? "default" }).catch(() => {
    signal.throwIfAborted()
    throw new PreviewError({ code: "document-unavailable" })
  })
  const sizeBytes = Number(response.headers.get("content-length")) || options.sizeBytes
  if (response.status === 413 || (sizeBytes ?? 0) > limit) {
    void response.body?.cancel().catch(() => undefined)
    throw new PreviewError({ code: "document-too-large", sizeBytes })
  }
  if (!response.ok || !response.body) throw new PreviewError({ code: "document-unavailable" })
  if (limit === Infinity) return response.arrayBuffer()
  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) throw new PreviewError({ code: "document-too-large" })
      chunks.push(value.buffer instanceof ArrayBuffer ? (value as Uint8Array<ArrayBuffer>) : value.slice())
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return new Blob(chunks).arrayBuffer()
}

export function runWorker<T>(
  worker: Worker,
  message: unknown,
  signal: AbortSignal,
  transfer: Transferable[] = []
) {
  return new Promise<T>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      worker.terminate()
    }
    const fail = (reason: unknown) => {
      done()
      reject(reason)
    }
    const abort = () => fail(signal.reason)
    const timer = setTimeout(() => fail(new Error("Preview timed out. Open the file in another app.")), 30000)
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener("abort", abort, { once: true })
    worker.onmessage = ({ data }) => {
      if (data.error) {
        fail(new Error(data.error))
        return
      }
      done()
      resolve(data.value)
    }
    worker.onerror = worker.onmessageerror = () => fail(new Error("The preview worker stopped unexpectedly."))
    try {
      worker.postMessage(message, transfer)
    } catch (error) {
      fail(error)
    }
  })
}

export function observeResize(element: Element, callback: ResizeObserverCallback) {
  const observer = new ResizeObserver(callback)
  observer.observe(element)
  return () => observer.disconnect()
}

// ---------------------------------------------------------------------------
// Links, spreadsheet sizing & vector picture rasterization
// ---------------------------------------------------------------------------

/** Where a link in a Word document leads. */
export type WordLink =
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "internal"; readonly bookmark: string }

/** The Word text layer's line height (ems) and measurement font family. */
export const WORD_LINE_HEIGHT = 1.2
export const WORD_LAYER_FONT = "sans-serif"

/** The schemes the host opens outside the app; it refuses any other, such as `javascript:`, `file:` or `tel:`. */
const ALLOWED_LINK_SCHEMES = new Set(["http:", "https:", "mailto:"])

/** A document's link address, normalized, when the host may open it; undefined otherwise, so the link stays text. */
export function externalUrl(href: string) {
  const url = URL.canParse(href) ? new URL(href) : undefined
  return url && ALLOWED_LINK_SCHEMES.has(url.protocol) ? url.href : undefined
}

/** Where a Word link leads, if it is one a reader may follow: a bookmark in the document, or an `externalUrl`. */
export function wordLink(href: string | undefined): WordLink | undefined {
  if (!href) return undefined
  if (href.startsWith("#")) return href.length > 1 ? { kind: "internal", bookmark: href.slice(1) } : undefined
  const url = externalUrl(href)
  return url ? { kind: "external", url } : undefined
}

export const maximumColumnWidth = 255
export const maximumRowHeight = (409.5 * 4) / 3
export const minimumTrackSize = 16

// BetterOffice's screen geometry uses these digit advances at 96 DPI.
const DIGIT_ADVANCES = new Map([
  ["arial", 0.5562],
  ["helvetica", 0.5562],
  ["liberation sans", 0.5562],
  ["arimo", 0.5562],
  ["times new roman", 0.5],
  ["liberation serif", 0.5],
  ["tinos", 0.5],
  ["courier new", 0.6001],
  ["liberation mono", 0.6001],
  ["cousine", 0.6001],
  ["cambria", 0.554],
  ["caladea", 0.554],
  ["aptos", 0.534],
  ["verdana", 0.6362],
  ["tahoma", 0.5464],
  ["trebuchet ms", 0.524],
  ["century gothic", 0.554],
  ["arial narrow", 0.456],
  ["consolas", 0.5498],
])

export function columnDigitWidth(family = "", points = 11) {
  const advance = DIGIT_ADVANCES.get(family.trim().toLowerCase()) ?? 1038 / 2048
  const size = Number.isFinite(points) && points > 0 ? points : 11
  return Math.max(1, Math.round(advance * size * (4 / 3)))
}

/** The longest side a decoded picture keeps: enough for a full-width page or slide on a high-density screen. */
export const maxImageSide = 2560

/** An SVG picture the worker cannot decode, which the window rasterizes at `size`, or at its own size when absent. */
export type VectorRequest = {
  readonly asset: string
  readonly blob: Blob
  readonly size: { readonly width: number; readonly height: number } | undefined
}

/** A rasterized SVG picture, or none when the window could not decode it either. */
export type VectorBitmap = { readonly asset: string; readonly bitmap: ImageBitmap | undefined }

/** Rasterizes a worker's SVG picture in the window. */
export async function rasterize(request: VectorRequest): Promise<VectorBitmap> {
  const url = URL.createObjectURL(request.blob)
  const image = new Image()
  image.src = url
  try {
    await image.decode()
    const shrink = Math.min(1, maxImageSide / Math.max(image.naturalWidth, image.naturalHeight))
    const size = request.size ?? {
      width: Math.max(1, Math.round(image.naturalWidth * shrink)),
      height: Math.max(1, Math.round(image.naturalHeight * shrink)),
    }
    return {
      asset: request.asset,
      bitmap: await createImageBitmap(image, {
        resizeWidth: size.width,
        resizeHeight: size.height,
        resizeQuality: "high",
      }),
    }
  } catch {
    return { asset: request.asset, bitmap: undefined }
  } finally {
    URL.revokeObjectURL(url)
  }
}

// ---------------------------------------------------------------------------
// Bounded image dimension checks & bitmap decoding
// ---------------------------------------------------------------------------

export interface ImageDimensions {
  readonly width: number
  readonly height: number
}

/** Allows several 64 KiB JPEG metadata segments before the dimensions header. */
const IMAGE_DIMENSIONS_HEADER_BYTES = 256 * 1024

export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const dimensions = readPng(bytes) ?? readGif(bytes) ?? readWebp(bytes) ?? readJpeg(bytes)
  return dimensions && dimensions.width > 0 && dimensions.height > 0 ? dimensions : null
}

const imageDataView = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

function readPng(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24) return null
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null
  }
  const data = imageDataView(bytes)
  const dimensions = { width: data.getUint32(16), height: data.getUint32(20) }
  for (let offset = 8; offset + 8 <= bytes.length;) {
    const end = offset + 12 + data.getUint32(offset)
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (end > bytes.length || type === "IDAT") break
    if (type === "eXIf") {
      if (!tiffOrientationSwapsAxes(bytes, offset + 8, end - 4)) break
      return { width: dimensions.height, height: dimensions.width }
    }
    offset = end
  }
  return dimensions
}

function readGif(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null
  if (bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x38) return null
  const data = imageDataView(bytes)
  return { width: data.getUint16(6, true), height: data.getUint16(8, true) }
}

function readWebp(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 16) return null
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return null
  }
  const data = imageDataView(bytes)
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
  switch (chunk) {
    case "VP8 ":
      if (bytes.length < 30) return null
      return {
        width: data.getUint16(26, true) & 0x3fff,
        height: data.getUint16(28, true) & 0x3fff,
      }
    case "VP8L": {
      if (bytes.length < 25) return null
      const packed = data.getUint32(21, true)
      return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 }
    }
    case "VP8X":
      if (bytes.length < 30) return null
      return {
        width: (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1,
        height: (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1,
      }
    default:
      return null
  }
}

function readJpeg(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  const data = imageDataView(bytes)
  let offset = 2
  let rotated = false
  let frame: ImageDimensions | null = null
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) break
    const marker = bytes[offset + 1]!
    if (marker === 0xff) {
      offset += 1
      continue
    }
    // Exclude arithmetic-coding and Huffman-table markers from the frame-header range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = data.getUint16(offset + 5)
      const width = data.getUint16(offset + 7)
      frame ??= { width, height }
    }
    if (marker === 0xd9 || marker === 0xda) break
    // TEM and the restart markers stand alone, with no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const length = data.getUint16(offset + 2)
    // EXIF rotation swaps the displayed axes.
    if (marker === 0xe1 && !rotated) {
      rotated = exifOrientationSwapsAxes(bytes, offset + 4, offset + 2 + length)
    }
    if (frame && rotated) return { width: frame.height, height: frame.width }
    if (length < 2) break
    offset += 2 + length
  }
  return frame
}

function exifOrientationSwapsAxes(bytes: Uint8Array, start: number, end: number): boolean {
  end = Math.min(end, bytes.length)
  if (end - start < 14 || String.fromCharCode(...bytes.subarray(start, start + 4)) !== "Exif") {
    return false
  }
  return tiffOrientationSwapsAxes(bytes, start + 6, end)
}

function tiffOrientationSwapsAxes(bytes: Uint8Array, tiff: number, end: number): boolean {
  if (end - tiff < 8) return false
  const data = imageDataView(bytes)
  const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49
  if (!littleEndian && !(bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d)) return false
  const ifd = tiff + data.getUint32(tiff + 4, littleEndian)
  if (ifd + 2 > end) return false
  const entries = data.getUint16(ifd, littleEndian)
  for (let i = 0; i < entries; i += 1) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > end) return false
    if (data.getUint16(entry, littleEndian) === 0x0112) {
      const orientation = data.getUint16(entry + 8, littleEndian)
      return orientation >= 5 && orientation <= 8
    }
  }
  return false
}

export async function officeImageBitmap(blob: Blob) {
  let bytes = new Uint8Array(await blob.slice(0, IMAGE_DIMENSIONS_HEADER_BYTES).arrayBuffer())
  let size = readImageDimensions(bytes)
  // JPEG metadata can precede the frame header by any length; embedded media is already in memory.
  if (!size && blob.size > bytes.length && bytes[0] === 0xff && bytes[1] === 0xd8) {
    bytes = new Uint8Array(await blob.arrayBuffer())
    size = readImageDimensions(bytes)
  }
  if (!size && bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const view = new DataView(bytes.buffer)
    size =
      view.getUint32(14, true) === 12
        ? { width: view.getUint16(18, true), height: view.getUint16(20, true) }
        : { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) }
  }
  // Unknown dimensions cannot be decoded safely: compressed bytes do not bound pixel memory.
  if (!size || size.width <= 0 || size.height <= 0 || size.width > 16_777_216 / size.height)
    throw new Error("This embedded image exceeds the preview pixel limit.")
  return createImageBitmap(blob)
}
