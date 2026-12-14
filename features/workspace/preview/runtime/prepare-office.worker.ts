import { boundedArchive, prepareOffice } from "./office-archive"
import { previewFailure, type OfficePreviewKind } from "./preview-utils"
import { parseOdp, parseOds, parseOdt } from "../viewers/office/opendocument-parser"

async function prepare({
  kind,
  bytes,
  password,
}: {
  kind: OfficePreviewKind
  bytes: ArrayBuffer
  password?: string
}) {
  if (kind === "odt" || kind === "ods" || kind === "odp") {
    const { archive } = await boundedArchive({ kind, bytes, type: "open" }, password)
    const { unlockOpenDocument } = await import("./office-encryption")
    await unlockOpenDocument(archive, password)
    return { value: await { odt: parseOdt, ods: parseOds, odp: parseOdp }[kind](archive), transfer: [] }
  }
  if (new DataView(bytes).getUint32(0) === 0xd0cf11e0) {
    bytes = (await import("./office-encryption")).decryptOffice(bytes, password)
  }
  const value = await prepareOffice(bytes, kind, password)
  return { value, transfer: [value.bytes] }
}

self.onmessage = ({ data }) => {
  void prepare(data)
    .then(({ value, transfer }) => self.postMessage({ value }, { transfer }))
    .catch((error) => {
      const failure = previewFailure(error, "parse-failed")
      self.postMessage({ error: failure.code || failure.message })
    })
}
