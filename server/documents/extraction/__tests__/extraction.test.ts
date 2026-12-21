import assert from "node:assert/strict"
import test from "node:test"
import JSZip from "jszip"
import { extractDocument, extractDocumentPages } from "@/server/documents/extraction/document-pages"
import { DocumentExtractionError } from "@/server/documents/extraction/limits"
import {
  isExtractedDocumentFilename,
  isSupportedDocumentFilename,
} from "@/shared/documents/supported-formats"

function createMinimalTextPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${Buffer.byteLength(stream, "ascii")} >> stream\n${stream}\nendstream endobj`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
  ]
  let pdf = "%PDF-1.4\n"
  const offsets: number[] = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "ascii"))
    pdf += `${obj}\n`
  }
  const xrefOffset = Buffer.byteLength(pdf, "ascii")
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, "ascii")
}

async function createMinimalDocxBuffer(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`
  )
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  )
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
  )
  zip.file(
    "word/styles.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
</w:styles>`
  )
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Report</w:t></w:r></w:p>
    <w:p><w:r><w:t>Revenue rose sharply in Q4.</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>ARR</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>12M</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`
  )
  return zip.generateAsync({ type: "nodebuffer" })
}

async function createMinimalXlsxBuffer(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`
  )
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`
  )
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Summary" sheetId="1" r:id="rId1"/>
    <sheet name="Details" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`
  )
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`
  )
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>Region</t></si>
  <si><t>North</t></si>
  <si><t>Item</t></si>
  <si><t>Widget</t></si>
</sst>`
  )
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>100</v></c></row>
    <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>250</v></c></row>
  </sheetData>
</worksheet>`
  )
  zip.file(
    "xl/worksheets/sheet2.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>2</v></c><c r="B1" t="s"><v>3</v></c></row>
  </sheetData>
</worksheet>`
  )
  return zip.generateAsync({ type: "nodebuffer" })
}

async function createMinimalPptxWithNotesBuffer(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>
</Types>`
  )
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`
  )
  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
</p:presentation>`
  )
  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`
  )
  zip.file(
    "ppt/slides/_rels/slide1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`
  )
  zip.file(
    "ppt/slides/slide1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Launch Roadmap</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Ship Phase 1 by Friday.</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`
  )
  zip.file(
    "ppt/notesSlides/notesSlide1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Mention the latency benchmarks.</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>`
  )
  return zip.generateAsync({ type: "nodebuffer" })
}

test("supported formats classify extracted vs pure-text attachments", () => {
  for (const name of ["report.pdf", "deck.pptx", "page.html", "page.htm", "mail.eml", "nb.ipynb"]) {
    assert.equal(isSupportedDocumentFilename(name), true)
    assert.equal(isExtractedDocumentFilename(name), true)
  }
  for (const name of ["notes.md", "config.json", "data.xml", "settings.toml", "icon.svg", "code.ts"]) {
    assert.equal(isSupportedDocumentFilename(name), true)
    assert.equal(isExtractedDocumentFilename(name), false)
  }
})

test("extractDocument extracts text PDF via LiteParse or offline unpdf fallback", async () => {
  const prevOffline = process.env.INFLO_EMBED_OFFLINE
  process.env.INFLO_EMBED_OFFLINE = "1"
  try {
    const pdfBuffer = createMinimalTextPdf("Hello In-Flo PDF extraction")
    const doc = await extractDocument("sample.pdf", pdfBuffer)
    assert.equal(doc.needsMarkdownSidecar, true)
    assert.equal(doc.pages.length, 1)
    assert.equal(doc.pages[0]?.kind, "page")
    assert.match(doc.pages[0]?.markdown ?? "", /Hello In-Flo PDF extraction/)
    assert.equal(doc.outline.length, 1)

    const compat = await extractDocumentPages("sample.pdf", pdfBuffer)
    assert.equal(compat.length, 1)
    assert.match(compat[0]?.text ?? "", /Hello In-Flo PDF extraction/)
  } finally {
    if (prevOffline === undefined) delete process.env.INFLO_EMBED_OFFLINE
    else process.env.INFLO_EMBED_OFFLINE = prevOffline
  }
})

test("extractDocument extracts DOCX headings and promotes headerless tables to GFM", async () => {
  const buf = await createMinimalDocxBuffer()
  const doc = await extractDocument("report.docx", buf)
  assert.equal(doc.needsMarkdownSidecar, true)
  assert.equal(doc.extractor, "mammoth")
  const combined = doc.pages.map((p) => p.markdown).join("\n\n")
  assert.match(combined, /# Quarterly Report/)
  assert.match(combined, /\| Metric \| Value \|/)
  assert.match(combined, /\| --- \| --- \|/)
  assert.match(combined, /\| ARR \| 12M \|/)
})

test("extractDocument extracts multi-sheet XLSX with sheet boundaries", async () => {
  const buf = await createMinimalXlsxBuffer()
  const doc = await extractDocument("metrics.xlsx", buf)
  assert.equal(doc.needsMarkdownSidecar, true)
  assert.equal(doc.pages.length, 2)
  assert.equal(doc.pages[0]?.kind, "sheet")
  assert.equal(doc.pages[1]?.kind, "sheet")
  assert.match(doc.pages[0]?.markdown ?? "", /Region/)
  assert.match(doc.pages[0]?.markdown ?? "", /North/)
  assert.match(doc.pages[1]?.markdown ?? "", /Widget/)
  assert.doesNotMatch(doc.pages[0]?.markdown ?? "", /<!--\s*xlsx-export:/)
})

test("extractDocument extracts PPTX slides and built-in speaker notes", async () => {
  const buf = await createMinimalPptxWithNotesBuffer()
  const doc = await extractDocument("roadmap.pptx", buf)
  assert.equal(doc.needsMarkdownSidecar, true)
  assert.equal(doc.pages.length, 1)
  assert.equal(doc.pages[0]?.kind, "slide")
  assert.match(doc.pages[0]?.markdown ?? "", /Launch Roadmap/)
  assert.match(doc.pages[0]?.markdown ?? "", /Ship Phase 1 by Friday/)
  assert.equal(doc.extractor, "betteroffice-pptx")
  assert.match(doc.pages[0]?.markdown ?? "", /### Speaker Notes/)
  assert.match(doc.pages[0]?.markdown ?? "", /latency benchmarks/)
})

test("extractDocument extracts HTML (stripping script/style/nav/footer) and EML", async () => {
  const html = Buffer.from(
    `<!doctype html><html><head><style>body{color:red}</style><script>alert(1)</script></head>
     <body><nav>Menu</nav><main><h1>Architecture</h1><p>Fast local extraction.</p></main><footer>Copyright</footer></body></html>`,
    "utf8"
  )
  const htmlDoc = await extractDocument("index.html", html)
  assert.equal(htmlDoc.needsMarkdownSidecar, true)
  const htmlMd = htmlDoc.pages.map((p) => p.markdown).join("\n")
  assert.match(htmlMd, /# Architecture/)
  assert.match(htmlMd, /Fast local extraction/)
  assert.doesNotMatch(htmlMd, /alert\(1\)|Menu|Copyright|color:red/)

  const eml = Buffer.from(
    [
      "From: Alice <alice@example.com>",
      "To: Bob <bob@example.com>",
      "Subject: Release Notes",
      "Date: Mon, 01 Jan 2026 10:00:00 +0000",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "All systems are green.",
    ].join("\r\n"),
    "utf8"
  )
  const emlDoc = await extractDocument("update.eml", eml)
  assert.equal(emlDoc.needsMarkdownSidecar, true)
  const emlMd = emlDoc.pages.map((p) => p.markdown).join("\n")
  assert.match(emlMd, /Release Notes/)
  assert.match(emlMd, /alice@example\.com/)
  assert.match(emlMd, /All systems are green/)
})

test("extractDocument passes pure-text formats through without markdown sidecars", async () => {
  const mdText = `# Intro\n\n${"Alpha paragraph. ".repeat(60)}\n\n## Details\n\n${"Beta details. ".repeat(60)}`
  const mdDoc = await extractDocument("notes.md", Buffer.from(mdText, "utf8"))
  assert.equal(mdDoc.needsMarkdownSidecar, false)
  assert.ok(mdDoc.pages.length >= 2)
  assert.equal(mdDoc.pages[0]?.kind, "section")

  for (const [name, content] of [
    ["config.json", JSON.stringify({ feature: true, retries: 3 }, null, 2)],
    ["schema.xml", "<root><item id='1'>ok</item></root>"],
    ["settings.toml", "[server]\nport = 3000\n"],
    ["diagram.svg", "<svg xmlns='http://www.w3.org/2000/svg'><rect width='10' height='10'/></svg>"],
  ] as const) {
    const doc = await extractDocument(name, Buffer.from(content, "utf8"))
    assert.equal(doc.needsMarkdownSidecar, false, `${name} should not need markdown sidecar`)
    assert.equal(doc.pages.length, 1)
    assert.equal(doc.pages[0]?.markdown, content.trim())
  }
})

test("extractDocument detects magic bytes and rejects malformed/oversized/binary inputs with 422/413", async () => {
  // PDF bytes with wrong .txt extension still sniff as PDF
  const spoofedPdf = createMinimalTextPdf("Magic byte sniffed")
  const prevOffline = process.env.INFLO_EMBED_OFFLINE
  process.env.INFLO_EMBED_OFFLINE = "1"
  try {
    const doc = await extractDocument("renamed.txt", spoofedPdf)
    assert.equal(doc.needsMarkdownSidecar, true)
    assert.match(doc.pages[0]?.markdown ?? "", /Magic byte sniffed/)
  } finally {
    if (prevOffline === undefined) delete process.env.INFLO_EMBED_OFFLINE
    else process.env.INFLO_EMBED_OFFLINE = prevOffline
  }

  // Binary NUL bytes in .txt rejected with 422
  await assert.rejects(
    () => extractDocument("binary.txt", Buffer.from([0x41, 0x00, 0x42])),
    (err: unknown) => err instanceof DocumentExtractionError && err.status === 422
  )

  // Fake PDF rejected with 422
  await assert.rejects(
    () => extractDocument("broken.pdf", Buffer.from("not a pdf", "utf8")),
    (err: unknown) => err instanceof DocumentExtractionError && err.status === 422
  )

  // Zip bomb (> 32 MiB inflated) rejected with 413
  const bombZip = new JSZip()
  bombZip.file("word/document.xml", "A".repeat(33 * 1024 * 1024))
  const bombBuf = await bombZip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  })
  await assert.rejects(
    () => extractDocument("bomb.docx", bombBuf),
    (err: unknown) => err instanceof DocumentExtractionError && err.status === 413
  )
})

test("table paragraphs preserve siblings in original order", async () => {
  const doc = await extractDocument(
    "mixed.html",
    Buffer.from(
      "<table><tr><th>Name</th></tr><tr><td>before<p>one</p><ul><li>middle</li></ul><p>two</p><b>after</b></td></tr></table>"
    )
  )
  assert.match(doc.pages[0].markdown, /before.*one.*middle.*two.*after/s)
})

test("non-object notebook roots produce controlled extraction errors", async () => {
  for (const root of ["null", "42", "true"]) {
    await assert.rejects(
      extractDocument("bad.ipynb", Buffer.from(root)),
      (err: unknown) => err instanceof DocumentExtractionError && err.status === 422
    )
  }
})
