import type { SupportedImageMimeType } from "@/shared/contracts/attachments"

export function imageMimeTypeFromBytes(bytes: Uint8Array): SupportedImageMimeType | null {
  const matches = (offset: number, signature: number[]) =>
    signature.every((byte, i) => bytes[offset + i] === byte)
  if (matches(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png"
  if (matches(0, [0xff, 0xd8, 0xff])) return "image/jpeg"
  if (matches(0, [0x52, 0x49, 0x46, 0x46]) && matches(8, [0x57, 0x45, 0x42, 0x50])) return "image/webp"
  return null
}

export function isSvgUpload(input: { name?: string; mimeType?: string }): boolean {
  return (
    input.mimeType?.split(";")[0]?.trim().toLowerCase() === "image/svg+xml" ||
    Boolean(input.name?.trim().toLowerCase().endsWith(".svg"))
  )
}
