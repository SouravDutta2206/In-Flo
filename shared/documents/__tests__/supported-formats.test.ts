import test from "node:test"
import assert from "node:assert/strict"
import {
  ACCEPTED_ATTACHMENT_TYPES,
  isSupportedDocFile,
  isSupportedDocumentFilename,
} from "../supported-formats"

test("picker, file validator and server accept the same formats", () => {
  const formats = ACCEPTED_ATTACHMENT_TYPES.split(",")
  for (const ext of [".pdf", ".xml", ".ps1", ".sh", ".ts"]) assert.ok(formats.includes(ext))
  for (const ext of formats) {
    const name = "report" + ext.toUpperCase()
    assert.ok(isSupportedDocumentFilename(name))
    assert.ok(isSupportedDocFile({ name }))
  }
  for (const name of [".pdf", "file.pdf.exe", "file", "folder.pdf/readme", "file.png"])
    assert.equal(isSupportedDocumentFilename(name), false)
})
