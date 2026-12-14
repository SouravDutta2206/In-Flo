import test from "node:test"
import assert from "node:assert/strict"
import {
  detectBinaryPreviewMeta,
  detectFilePreviewKind,
  detectTextPreviewKind,
  getDefaultRenderedPreference,
  getFileFormatDescriptor,
  getRawMimeType,
  getToggleablePreviewMode,
  isBinaryPreviewKind,
  isEditablePreviewKind,
} from "@/shared/files/file-preview-formats"

test("classifies office, opendocument, sqlite, font, and media formats as binary preview kinds", () => {
  assert.equal(detectBinaryPreviewMeta("report.docx")?.kind, "docx")
  assert.equal(detectBinaryPreviewMeta("sheet.XLSX")?.kind, "xlsx")
  assert.equal(detectBinaryPreviewMeta("slides.pptx")?.kind, "pptx")
  assert.equal(detectBinaryPreviewMeta("writer.odt")?.kind, "odt")
  assert.equal(detectBinaryPreviewMeta("calc.ods")?.kind, "ods")
  assert.equal(detectBinaryPreviewMeta("impress.odp")?.kind, "odp")
  assert.equal(detectBinaryPreviewMeta("app.sqlite")?.kind, "sqlite")
  assert.equal(detectBinaryPreviewMeta("data.sqlite3")?.kind, "sqlite")
  assert.equal(detectBinaryPreviewMeta("inflo.db")?.kind, "sqlite")
  assert.equal(detectBinaryPreviewMeta("Inter.woff2")?.kind, "font")
  assert.equal(detectBinaryPreviewMeta("Font.TTF")?.kind, "font")
  assert.equal(detectBinaryPreviewMeta("Font.otf")?.kind, "font")
  assert.equal(detectBinaryPreviewMeta("Font.woff")?.kind, "font")
  assert.equal(detectBinaryPreviewMeta("photo.png")?.kind, "image")
  assert.equal(detectBinaryPreviewMeta("doc.pdf")?.kind, "pdf")
})

test("classifies notebook, diagram, log, diff, markdown, csv, and source text formats", () => {
  assert.equal(detectTextPreviewKind("package.json"), "code")
  assert.equal(detectTextPreviewKind("events.jsonl"), "code")
  assert.equal(detectTextPreviewKind("config.yaml"), "code")
  assert.equal(detectTextPreviewKind("ci.yml"), "code")
  assert.equal(detectTextPreviewKind("Cargo.toml"), "code")
  assert.equal(detectTextPreviewKind("php.ini"), "code")
  assert.equal(detectTextPreviewKind("server.log"), "log")
  assert.equal(detectTextPreviewKind("analysis.ipynb"), "ipynb")
  assert.equal(detectTextPreviewKind("flow.mmd"), "mermaid")
  assert.equal(detectTextPreviewKind("arch.mermaid"), "mermaid")
  assert.equal(detectTextPreviewKind("diagram.drawio"), "drawio")
  assert.equal(detectTextPreviewKind("diagram.drawio.xml"), "drawio")
  assert.equal(detectTextPreviewKind("changes.diff"), "diff")
  assert.equal(detectTextPreviewKind("fix.patch"), "diff")
  assert.equal(detectTextPreviewKind("notes.md"), "markdown")
  assert.equal(detectTextPreviewKind("notes.mdown"), "markdown")
  assert.equal(detectTextPreviewKind("table.csv"), "csv")
  assert.equal(detectTextPreviewKind("index.ts"), "code")
})

test("exposes consistent descriptor metadata and mime types", () => {
  assert.equal(detectFilePreviewKind("a/b/file.drawio.xml"), "drawio")
  assert.equal(isBinaryPreviewKind("docx"), true)
  assert.equal(isBinaryPreviewKind("sqlite"), true)
  assert.equal(isBinaryPreviewKind("code"), false)
  assert.equal(isEditablePreviewKind("code"), true)
  assert.equal(isEditablePreviewKind("diff"), true)
  assert.equal(isEditablePreviewKind("ipynb"), false)
  assert.equal(isEditablePreviewKind("docx"), false)
  assert.equal(getToggleablePreviewMode("csv"), "table")
  assert.equal(getToggleablePreviewMode("mermaid"), "mermaid")
  assert.equal(getToggleablePreviewMode("ipynb"), null)
  assert.equal(getToggleablePreviewMode("code"), null)
  assert.equal(getDefaultRenderedPreference("markdown"), false)
  assert.equal(getDefaultRenderedPreference("log"), true)
  assert.equal(getFileFormatDescriptor("ipynb").defaultRendered, true)
  assert.ok(getRawMimeType("book.xlsx").includes("spreadsheetml"))
  assert.equal(getRawMimeType("db.sqlite"), "application/vnd.sqlite3")
  assert.equal(getRawMimeType("font.woff2"), "font/woff2")
})
