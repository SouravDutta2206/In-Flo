import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { crc32 } from "node:zlib"
import sharp from "sharp"
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_RAW_IMAGE_UPLOAD_BYTES,
  SUPPORTED_IMAGE_MIME_TYPES,
} from "@/shared/contracts/attachments"
import { imageMimeTypeFromBytes } from "@/shared/documents/image-mime"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-normalize-image-"))
process.env.INFLO_DATA_DIR = dir
delete process.env.INFLO_ATTACHMENTS_DIR
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

const { normalizeUploadedImage, ImageValidationError } = await import("@/server/attachments/normalize-image")

function raster(width = 30, height = 20) {
  return sharp({ create: { width, height, channels: 3, background: "#1144cc" } })
}

function animatedGif() {
  const pixels = Buffer.concat([Buffer.alloc(30 * 20 * 3), Buffer.alloc(30 * 20 * 3, 255)])
  return sharp(pixels, { raw: { width: 30, height: 40, channels: 3, pageHeight: 20 } })
    .gif({ delay: [50, 100] })
    .toBuffer()
}

async function assertStaticOutput(raw: Buffer, filename: string) {
  const output = await normalizeUploadedImage(raw, filename)
  assert.ok(SUPPORTED_IMAGE_MIME_TYPES.includes(output.mimeType))
  assert.equal(imageMimeTypeFromBytes(output.buffer), output.mimeType)
  assert.equal(output.sizeBytes, output.buffer.length)
  assert.ok(output.sizeBytes <= MAX_IMAGE_BYTES)
  const decoded = await sharp(output.buffer, { animated: true }).raw().toBuffer({ resolveWithObject: true })
  assert.equal(decoded.info.pages ?? 1, 1)
  assert.equal(decoded.info.width, output.width)
  assert.equal(decoded.info.height, output.height)
  return output
}

for (const format of ["png", "jpeg", "webp", "gif", "tiff", "avif"] as const) {
  test(`normalizes ${format.toUpperCase()} to a decodable static raster`, async () => {
    const raw = await (format === "gif" ? animatedGif() : raster().toFormat(format).toBuffer())
    const output = await assertStaticOutput(raw, `upload.${format}`)
    assert.deepEqual([output.width, output.height], [30, 20])
  })
}

test("limits the longest edge to 2048 pixels and leaves small images at their original size", async () => {
  assert.equal(MAX_IMAGE_DIMENSION, 2048)
  const large = await assertStaticOutput(await raster(2600, 1200).png().toBuffer(), "large.png")
  assert.deepEqual([large.width, large.height], [2048, 945])
  const small = await assertStaticOutput(await raster(300, 200).png().toBuffer(), "small.png")
  assert.deepEqual([small.width, small.height], [300, 200])
})

test("bakes EXIF rotation into the pixels and strips EXIF metadata", async () => {
  const raw = await raster()
    .withExif({ IFD0: { Artist: "Attachment test" } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer()
  const input = await sharp(raw).metadata()
  assert.equal(input.orientation, 6)
  assert.ok(input.exif?.includes("Attachment test"))
  const output = await assertStaticOutput(raw, "rotated.jpg")
  assert.deepEqual([output.width, output.height], [20, 30])
  const metadata = await sharp(output.buffer).metadata()
  assert.equal(metadata.orientation, undefined)
  assert.equal(metadata.exif, undefined)
})

test("falls back to lossy encoding when a noisy PNG exceeds 3.5 MiB", async () => {
  const width = 1400
  const height = 1000
  const pixels = Buffer.alloc(width * height * 3)
  let state = 42
  for (let i = 0; i < pixels.length; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    pixels[i] = state & 255
  }
  const raw = await sharp(pixels, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 9 })
    .toBuffer()
  assert.ok(raw.length > 3.5 * 1024 * 1024)
  assert.equal(MAX_IMAGE_BYTES, 4 * 1024 * 1024)
  const output = await assertStaticOutput(raw, "noise.png")
  assert.match(output.mimeType, /^image\/(webp|jpeg)$/)
  assert.deepEqual([output.width, output.height], [width, height])
})

test("flattens a two-frame GIF to its first frame", async () => {
  const raw = await animatedGif()
  assert.equal((await sharp(raw, { animated: true }).metadata()).pages, 2)
  const output = await assertStaticOutput(raw, "animated.gif")
  assert.match(output.mimeType, /^image\/(png|webp)$/)
  const decoded = await sharp(output.buffer).removeAlpha().raw().toBuffer()
  assert.deepEqual(decoded, Buffer.alloc(30 * 20 * 3))
})

test("rejects SVG by filename or declared MIME even when the bytes are PNG", async () => {
  const png = await raster().png().toBuffer()
  for (const [name, mime] of [
    ["drawing.svg", "image/png"],
    ["drawing", "image/svg+xml"],
    ["drawing.png", "image/svg+xml"],
  ]) {
    await assert.rejects(normalizeUploadedImage(png, name, mime), {
      constructor: ImageValidationError,
      status: 422,
      message: /SVG/,
    })
  }
})

test("rejects corrupt, truncated, and empty image inputs with 422", async () => {
  const png = await raster().png().toBuffer()
  for (const raw of [Buffer.from("invalid raster"), png.subarray(0, 40), Buffer.alloc(0)]) {
    await assert.rejects(normalizeUploadedImage(raw, "upload.png"), {
      constructor: ImageValidationError,
      status: 422,
    })
  }
})

test("rejects a PNG header over the pixel limit with 422", async () => {
  const png = await raster().png().toBuffer()
  // Rewrite IHDR dimensions and checksum so metadata can parse without allocating the declared raster.
  const edge = Math.floor(Math.sqrt(MAX_IMAGE_PIXELS)) + 1
  png.writeUInt32BE(edge, 16)
  png.writeUInt32BE(edge, 20)
  png.writeUInt32BE(crc32(png.subarray(12, 29)), 29)
  const metadata = await sharp(png, { limitInputPixels: false }).metadata()
  assert.equal(metadata.width * metadata.height, edge * edge)
  assert.ok(metadata.width * metadata.height > 40_000_000)
  await assert.rejects(normalizeUploadedImage(png, "pixel-bomb.png"), {
    constructor: ImageValidationError,
    status: 422,
  })
})

test("rejects raw uploads over 20 MiB with 413 before decoding", async () => {
  assert.equal(MAX_RAW_IMAGE_UPLOAD_BYTES, 20 * 1024 * 1024)
  await assert.rejects(normalizeUploadedImage(Buffer.alloc(MAX_RAW_IMAGE_UPLOAD_BYTES + 1), "huge.png"), {
    constructor: ImageValidationError,
    status: 413,
  })
})

test("sniffs supported magic bytes and rejects unsupported or incomplete signatures", async () => {
  for (const format of ["png", "jpeg", "webp"] as const) {
    assert.equal(imageMimeTypeFromBytes(await raster().toFormat(format).toBuffer()), `image/${format}`)
  }
  const unsupported = [
    await animatedGif(),
    Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    Buffer.from("<!doctype html><img src='fake.png'>"),
    Buffer.from([0x23, 0x9f, 0xcf, 0x51]),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]),
    Buffer.from([0xff, 0xd8, 0x00, 0xff]),
    Buffer.from("RIFF\x00\x00\x00\x00WAVE"),
    Buffer.from("FAKE\x00\x00\x00\x00WEBP"),
    Buffer.from("RIFFWEBP\x00\x00\x00\x00"),
  ]
  for (const bytes of unsupported) assert.equal(imageMimeTypeFromBytes(bytes), null)
})
