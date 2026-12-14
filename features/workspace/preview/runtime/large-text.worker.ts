import { readBoundedDocument } from "./preview-utils"
let bytes: Uint8Array
let offsets: Uint32Array
const decoder = new TextDecoder()
const maxLines = 5_000_000
self.onmessage = async ({ data }) => {
  try {
    if (data.src) {
      bytes = new Uint8Array(
        await readBoundedDocument(data.src, new AbortController().signal, 128 * 1024 * 1024)
      )
      let count = 1
      for (let i = 0; i < bytes.length; i++)
        if (bytes[i] === 10 && ++count > maxLines) throw new Error("The file exceeds five million lines.")
      offsets = new Uint32Array(count + 1)
      let row = 1
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) offsets[row++] = i + 1
      offsets[count] = bytes.length
      self.postMessage({ count })
    } else {
      const lines: string[] = []
      for (let i = data.start; i < Math.min(offsets.length - 1, data.start + 100); i++) {
        const end = Math.min(offsets[i + 1], offsets[i] + 16384)
        lines.push(
          decoder.decode(bytes.subarray(offsets[i], end)).replace(/\r?\n$/, "") +
            (end < offsets[i + 1] ? " … [line shortened]" : "")
        )
      }
      self.postMessage({ start: data.start, lines })
    }
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Unable to load text." })
  }
}
