import assert from "node:assert/strict"
import { test } from "node:test"
import JSZip from "jszip"
import initSqlJs from "sql.js"
import { createWorkerClient, type Method } from "../runtime/office/worker-rpc"
import { readBoundedDocument } from "../runtime/preview-utils"
import { buildTableRowsQuery, quoteSqlIdentifier } from "../runtime/sqlite-preview.worker"
import { parseLogLines, parseNotebookJson, serializeDelimited } from "../runtime/text-parsers"
import { parseMultiFileDiff } from "../viewers/diff-file-viewer"
import { parseDrawioXml } from "../viewers/drawio-file-viewer"
import { detectFontFormatLabel } from "../viewers/font-file-viewer"
import { parseOdp, parseOds, parseOdt } from "../viewers/office/opendocument-parser"

// ---------------------------------------------------------------------------
// Runtime: worker timeout, bounded streaming, delimited CSV serialization
// ---------------------------------------------------------------------------

test("worker timeout rejects all outstanding page requests and terminates the worker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let terminated = false
  const worker = Object.assign(new EventTarget(), {
    postMessage: () => {},
    terminate: () => {
      terminated = true
    },
  })
  const client = createWorkerClient<{ page: Method<number, number> }>(worker as unknown as Worker)
  const first = client.call("page", 1)
  const second = client.call("page", 2)
  t.mock.timers.tick(30_001)
  await Promise.all([first, second].map((request) => assert.rejects(request, { code: "office-timeout" })))
  assert.ok(terminated)
  assert.ok(client.failed())
})

test("document byte limits apply while streaming even without a Content-Length", async (t) => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(6))
    },
    cancel() {
      cancelled = true
    },
  })
  t.mock.method(globalThis, "fetch", async () => new Response(body))
  await assert.rejects(readBoundedDocument("unused", new AbortController().signal, 5), {
    code: "document-too-large",
  })
  assert.equal(cancelled, true)
})

test("serializeDelimited preserves RFC-4180 quoting and line endings", () => {
  assert.equal(
    serializeDelimited(
      [
        ["Item", "Notes"],
        ["Kiwi", 'Fresh, "sweet"'],
      ],
      ",",
      "Item,Notes\r\nKiwi,Old\r\n"
    ),
    'Item,Notes\r\nKiwi,"Fresh, ""sweet"""\r\n'
  )
})

// ---------------------------------------------------------------------------
// Notebooks, Draw.io, and Diff/Patch
// ---------------------------------------------------------------------------

test("notebooks normalize cell sources and preserve saved outputs and kernel metadata", () => {
  const output = { output_type: "stream", name: "stdout", text: ["hello\n"] }
  const notebook = parseNotebookJson(
    JSON.stringify({
      metadata: { kernelspec: { display_name: "Python 3", language: "python" } },
      cells: [
        { cell_type: "markdown", source: ["# Title\n", "Notebook"] },
        { cell_type: "code", source: "print('hello')", execution_count: 0, outputs: [output] },
        { cell_type: "raw", source: "Notes" },
      ],
    })
  )

  assert.equal(notebook.kernel, "Python 3")
  assert.equal(notebook.language, "python")
  assert.deepEqual(
    notebook.cells.map(({ type, source }) => [type, source]),
    [
      ["markdown", "# Title\nNotebook"],
      ["code", "print('hello')"],
      ["raw", "Notes"],
    ]
  )
  assert.equal(notebook.cells[1].executionCount, 0)
  assert.equal(notebook.cells[2].executionCount, null)
  assert.deepEqual(notebook.cells[1].outputs, [output])
})

test("notebooks reject invalid JSON and missing cells", () => {
  assert.throws(() => parseNotebookJson("{"), /valid notebook JSON/)
  assert.throws(() => parseNotebookJson('{"metadata":{}}'), /cells array/)
  assert.deepEqual(parseNotebookJson('{"cells":[]}').cells, [])
})

const drawioGraph = `<mxGraphModel><root>
  <mxCell id="0"/><mxCell id="1" parent="0"/>
  <mxCell id="start" vertex="1" parent="1" value="&lt;div&gt;Start &amp;amp; review&lt;/div&gt;&lt;div&gt;Next &amp;#x2192;&lt;/div&gt;" style="rounded=1;fillColor=#dae8fc;align=left;verticalAlign=top;fontSize=14;fontStyle=3;">
    <mxGeometry x="10" y="20" width="80" height="40" as="geometry"/>
  </mxCell>
  <object id="finish" label="Finish">
    <mxCell vertex="1" parent="1" style="ellipse;strokeColor=#ddd;">
      <mxGeometry x="150" y="30" width="70" height="40" as="geometry"/>
    </mxCell>
  </object>
  <mxCell id="connector" edge="1" parent="1" source="start" target="finish" value="Continue" style="dashed=1;startArrow=none;endArrow=classic;">
    <mxGeometry relative="1" as="geometry">
      <Array as="points"><mxPoint x="120" y="15"/></Array>
    </mxGeometry>
  </mxCell>
</root></mxGraphModel>`

test("Draw.io parses uncompressed pages, geometry, label text, styles and connectors", async () => {
  const pages = await parseDrawioXml(`<mxfile>
    <diagram id="first" name="Flow">${drawioGraph}</diagram>
    <diagram id="second" name="Empty"><mxGraphModel><root/></mxGraphModel></diagram>
  </mxfile>`)
  const [page, empty] = pages

  assert.deepEqual(
    pages.map(({ id, name }) => [id, name]),
    [
      ["first", "Flow"],
      ["second", "Empty"],
    ]
  )
  assert.deepEqual(page.bounds, { x: 10, y: 15, width: 210, height: 55 })
  assert.deepEqual(
    page.vertices.map(({ id, label }) => [id, label]),
    [
      ["start", "Start & review\nNext →"],
      ["finish", "Finish"],
    ]
  )
  assert.equal(page.vertices[0].style.fillColor, "#dae8fc")
  assert.equal(page.vertices[1].style.ellipse, "1")
  assert.deepEqual(page.edges[0], {
    id: "connector",
    label: "Continue",
    source: "start",
    target: "finish",
    sourcePoint: undefined,
    targetPoint: undefined,
    waypoints: [{ x: 120, y: 15 }],
    style: { dashed: "1", startArrow: "none", endArrow: "classic" },
  })
  assert.deepEqual(empty.vertices, [])
})

test("Draw.io accepts the standard URL-encoded, raw-deflate, base64 page format", async () => {
  const stream = new Blob([encodeURIComponent(drawioGraph)])
    .stream()
    .pipeThrough(new CompressionStream("deflate-raw"))
  const bytes = await new Response(stream).bytes()
  const compressed = btoa(String.fromCharCode(...bytes))
  const [page] = await parseDrawioXml(`<mxfile><diagram name="Compressed">${compressed}</diagram></mxfile>`)

  assert.equal(page.name, "Compressed")
  assert.equal(page.vertices.length, 2)
  assert.equal(page.edges.length, 1)
})

test("Git patches keep per-file statistics, paths, status and hunk offsets", () => {
  const files = parseMultiFileDiff(
    [
      "diff --git a/src/hello world.ts b/src/hello world.ts",
      "--- a/src/hello world.ts",
      "+++ b/src/hello world.ts",
      "@@ -2,2 +4,2 @@",
      " unchanged",
      "-old",
      "+new",
      "diff --git a/docs/readme.md b/docs/readme.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/docs/readme.md",
      "@@ -0,0 +1,2 @@",
      "+# Readme",
      "+Text",
      "diff --git a/before.txt b/after.txt",
      "similarity index 100%",
      "rename from before.txt",
      "rename to after.txt",
      "",
    ].join("\n")
  )

  assert.deepEqual(
    files.map(({ path, status, added, removed }) => [path, status, added, removed]),
    [
      ["src/hello world.ts", "modified", 1, 1],
      ["docs/readme.md", "added", 2, 0],
      ["after.txt", "renamed", 0, 0],
    ]
  )
  assert.equal(files[0].lines[2].oldLine, 3)
  assert.equal(files[0].lines[3].newLine, 5)
  assert.equal(files[2].oldPath, "before.txt")
})

test("plain unified patches distinguish file headers from changed lines and ignore trailers", () => {
  const files = parseMultiFileDiff(
    [
      "--- before one.txt\t2026-07-01",
      "+++ after one.txt\t2026-07-02",
      "@@ -1 +1 @@",
      "--- a removed line",
      "+++ an added line",
      "--- unused.txt\t2026-07-01",
      "+++ /dev/null",
      "@@ -7 +0,0 @@",
      "-unused",
      "\\ No newline at end of file",
      "-- ",
      "2.50.0",
    ].join("\r\n")
  )

  assert.deepEqual(
    files.map(({ path, oldPath, status }) => [path, oldPath, status]),
    [
      ["after one.txt", "before one.txt", "modified"],
      ["unused.txt", "unused.txt", "deleted"],
    ]
  )
  assert.deepEqual(
    files[0].lines.slice(1).map(({ type, text }) => [type, text]),
    [
      ["del", "-- a removed line"],
      ["add", "++ an added line"],
    ]
  )
  assert.equal(files[1].removed, 1)
  assert.equal(files[1].lines.length, 2)
})

// ---------------------------------------------------------------------------
// SQLite & Fonts
// ---------------------------------------------------------------------------

const sqliteTable = 'order "log'
const sqliteColumns = ["id", "display name", "payload"]
const sqliteDefaults = { table: sqliteTable, columns: sqliteColumns, limit: 100, offset: 0 }

async function querySqliteRows(options: Partial<Parameters<typeof buildTableRowsQuery>[0]> = {}) {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  try {
    db.run(`
      CREATE TABLE "order ""log" (id INTEGER, "display name" TEXT, payload BLOB);
      INSERT INTO "order ""log" VALUES
        (1, 'A 50%_ \\ sale', X'00FF'),
        (2, 'ordinary', '[blob: 2 bytes]'),
        (3, 'B 50XX \\ sale', NULL),
        (10, 'ordinary', 'C 50%_ \\ sale');
    `)
    const { sql, params } = buildTableRowsQuery({ ...sqliteDefaults, ...options })
    return db.exec(sql, params)[0]?.values ?? []
  } finally {
    db.close()
  }
}

test("quotes SQLite identifiers and doubles embedded double quotes", () => {
  assert.equal(quoteSqlIdentifier("select"), '"select"')
  assert.equal(quoteSqlIdentifier(sqliteTable), '"order ""log"')
  assert.equal(quoteSqlIdentifier(""), '""')
})

test("sorts by the original column value and binds the page size and offset", async () => {
  const result = await querySqliteRows({ sortColumn: "id", sortDir: "desc", limit: 2, offset: 1 })
  assert.deepEqual(
    result.map(([id]) => id),
    [3, 2]
  )

  const ascending = await querySqliteRows({ sortColumn: "display name", limit: 2 })
  assert.deepEqual(
    ascending.map(([id]) => id),
    [1, 3]
  )
})

test("searches across columns with literal percent, underscore, and backslash characters", async () => {
  const result = await querySqliteRows({ search: " 50%_ \\ ", sortColumn: "id" })
  assert.deepEqual(
    result.map(([id]) => id),
    [1, 10]
  )

  const whitespace = buildTableRowsQuery({ ...sqliteDefaults, search: "  " })
  assert.doesNotMatch(whitespace.sql, /WHERE/)
  assert.deepEqual(whitespace.params, ["100", "0"])
})

test("binds search terms and ignores sort names outside the selected columns", async () => {
  const sortColumn = 'id"; DROP TABLE "order ""log"; --'
  const search = "' OR 1=1 --"
  const { sql, params } = buildTableRowsQuery({ ...sqliteDefaults, sortColumn, search })
  assert.doesNotMatch(sql, /ORDER BY|DROP TABLE|OR 1=1/)
  assert.deepEqual(params, Array(sqliteColumns.length).fill(`%${search}%`).concat("100", "0"))
  assert.deepEqual(await querySqliteRows({ sortColumn, search }), [])
  assert.equal((await querySqliteRows({ sortColumn })).length, 4)
})

test("summarizes binary values while preserving matching text and NULL", async () => {
  const result = await querySqliteRows({ sortColumn: "id" })
  const blob = result[0][2]
  assert.ok(blob instanceof Uint8Array)
  assert.equal(new TextDecoder().decode(blob), "[blob: 2 bytes]")
  assert.equal(result[1][2], "[blob: 2 bytes]")
  assert.equal(result[2][2], null)
})

test("labels font formats by case-insensitive file extension", () => {
  assert.equal(detectFontFormatLabel("sample.TTF"), "TrueType (TTF)")
  assert.equal(detectFontFormatLabel("sample.otf"), "OpenType (OTF)")
  assert.equal(detectFontFormatLabel("sample.woff"), "WOFF")
  assert.equal(detectFontFormatLabel("sample.WoFF2"), "WOFF2")
  assert.equal(detectFontFormatLabel("sample.ttc"), "TrueType Collection (TTC)")
  assert.equal(detectFontFormatLabel("sample.otc"), "OpenType Collection (OTC)")
  assert.equal(detectFontFormatLabel("sample.unknown"), "Font")
})

test("large integers remain exact without changing numeric order", async () => {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  try {
    db.run(
      "CREATE TABLE ids (id INTEGER); INSERT INTO ids VALUES (9007199254740993),(10),(-9223372036854775808)"
    )
    const { sql, params } = buildTableRowsQuery({
      table: "ids",
      columns: ["id"],
      sortColumn: "id",
      limit: 3,
      offset: 0,
    })
    assert.deepEqual(db.exec(sql, params)[0].values, [["-9223372036854775808"], [10], ["9007199254740993"]])
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

test("logs classify severity aliases, extract timestamps and preserve original line numbers", () => {
  const { lines, counts } = parseLogLines(
    [
      "2026-12-14T12:34:56.123Z FATAL crashed",
      "[2026-12-14 12:34:57] [ERROR] failed",
      "ERR unavailable",
      "[worker] WARN retrying",
      "warning: delayed",
      "INFO message includes ERROR",
      "debug verbose",
      "12:34:58 | TRACE call",
      "  at main (main.ts:1)",
      "",
      "end",
    ].join("\r\n") + "\r\n"
  )
  assert.deepEqual(counts, { error: 3, warn: 2, info: 1, debug: 2, other: 3 })
  assert.deepEqual(lines[0], {
    line: 1,
    text: "2026-12-14T12:34:56.123Z FATAL crashed",
    severity: "error",
    timestamp: "2026-12-14T12:34:56.123Z",
  })
  assert.equal(lines[7].timestamp, "12:34:58")
  assert.equal(lines[9].text, "")
  assert.equal(lines.at(-1)?.line, 11)
  assert.deepEqual(parseLogLines("").lines, [])
})

// ---------------------------------------------------------------------------
// OpenDocument (ODT, ODS, ODP)
// ---------------------------------------------------------------------------

const odfNamespaces = `
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
  xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"
  xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"
  xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"
  xmlns:xlink="http://www.w3.org/1999/xlink"
`
const odfPicture =
  '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2"/></svg>'
const odfPictureUrl = `data:image/svg+xml;base64,${Buffer.from(odfPicture).toString("base64")}`

async function odf(kind: "text" | "spreadsheet" | "presentation", content: string, styles = "") {
  const zip = new JSZip()
  zip.file("mimetype", `application/vnd.oasis.opendocument.${kind}`)
  zip.file(
    "content.xml",
    `
    <?xml version="1.0" encoding="UTF-8"?>
    <office:document-content ${odfNamespaces}>
      <office:automatic-styles>${styles}</office:automatic-styles>
      <office:body><office:${kind}>${content}</office:${kind}></office:body>
    </office:document-content>
  `.trim()
  )
  zip.file("Pictures/sample.svg", odfPicture)
  return zip.generateAsync({ type: "uint8array" })
}

test("parseOdt preserves headings, inline text order, lists, tables and embedded images", async () => {
  const bytes = await odf(
    "text",
    `
      <text:h text:outline-level="2">Contents</text:h>
      <text:p>Before <text:span text:style-name="Strong">bold &amp; bright</text:span><text:s text:c="2"/>after<text:line-break/>next</text:p>
      <text:list text:style-name="Numbered"><text:list-item><text:p>Item</text:p></text:list-item></text:list>
      <table:table><table:table-row><table:table-cell><text:p>Cell</text:p></table:table-cell></table:table-row></table:table>
      <text:p><draw:frame><draw:image xlink:href="./Pictures/sample.svg"/></draw:frame></text:p>
      <draw:frame><draw:image xlink:href="https://example.test/external.png"/></draw:frame>
    `,
    `<style:style style:name="Strong" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
      <text:list-style style:name="Numbered"><text:list-level-style-number text:level="1"/></text:list-style>`
  )
  assert.deepEqual(await parseOdt(bytes), {
    blocks: [
      { type: "heading", level: 2, runs: [{ text: "Contents" }] },
      {
        type: "paragraph",
        runs: [
          { text: "Before " },
          { text: "bold & bright", bold: true },
          { text: "  " },
          { text: "after" },
          { text: "\n" },
          { text: "next" },
        ],
      },
      { type: "list", ordered: true, items: [[{ type: "paragraph", runs: [{ text: "Item" }] }]] },
      { type: "table", rows: [["Cell"]] },
      { type: "image", src: odfPictureUrl, alt: "" },
    ],
  })
})

test("parseOds expands repeats, preserves formatted values and caps large sheets", async () => {
  const bytes = await odf(
    "spreadsheet",
    `
    <table:table table:name="Sales">
      <table:table-header-rows><table:table-row>
        <table:table-cell><text:p>Product</text:p></table:table-cell>
        <table:table-cell><text:p>Total</text:p></table:table-cell>
      </table:table-row></table:table-header-rows>
      <table:table-row table:number-rows-repeated="2">
        <table:table-cell office:string-value="Apple"/>
        <table:table-cell office:value="42"><text:p>$42.00</text:p></table:table-cell>
        <table:covered-table-cell table:number-columns-repeated="2"/>
      </table:table-row>
    </table:table>
    <table:table table:name="Large">
      <table:table-row table:number-rows-repeated="900000">
        <table:table-cell table:number-columns-repeated="900000" office:value="7"/>
      </table:table-row>
    </table:table>
  `
  )
  const { sheets } = await parseOds(new Uint8Array(bytes).buffer)
  assert.deepEqual(sheets[0], {
    name: "Sales",
    rows: [
      ["Product", "Total"],
      ["Apple", "$42.00", "", ""],
      ["Apple", "$42.00", "", ""],
    ],
    colCount: 4,
    truncated: false,
  })
  assert.equal(sheets[1].name, "Large")
  assert.equal(sheets[1].rows.length, 1000)
  assert.equal(sheets[1].colCount, 100)
  assert.deepEqual(sheets[1].rows[999], Array<string>(100).fill("7"))
  assert.equal(sheets[1].truncated, true)
})

test("parseOdp parses ordered slides and keeps speaker notes out of slide content", async () => {
  const bytes = await odf(
    "presentation",
    `
    <draw:page draw:name="Cover">
      <draw:frame presentation:class="title"><draw:text-box><text:p>Quarterly update</text:p></draw:text-box></draw:frame>
      <draw:frame><draw:text-box><text:p>Results</text:p></draw:text-box></draw:frame>
      <draw:frame><draw:image xlink:href="Pictures/sample.svg"/></draw:frame>
      <presentation:notes><draw:frame><draw:text-box><text:p>First note</text:p><text:p>Second note</text:p></draw:text-box></draw:frame></presentation:notes>
    </draw:page>
    <draw:page><draw:frame><draw:text-box><text:p>Questions</text:p></draw:text-box></draw:frame></draw:page>
  `
  )
  const { slides } = await parseOdp(bytes)
  assert.deepEqual(slides, [
    {
      index: 0,
      name: "Cover",
      title: "Quarterly update",
      blocks: [
        { type: "paragraph", runs: [{ text: "Results" }] },
        { type: "image", src: odfPictureUrl, alt: "" },
      ],
      images: [odfPictureUrl],
      notes: "First note\nSecond note",
    },
    {
      index: 1,
      name: "Slide 2",
      title: undefined,
      blocks: [{ type: "paragraph", runs: [{ text: "Questions" }] }],
      images: [],
      notes: undefined,
    },
  ])
})

test("ODT reports omitted rows and preserves list numbering and merged cells", async () => {
  const bytes = await odf(
    "text",
    '<text:list text:style-name="Roman"><text:list-item><text:p>Item</text:p></text:list-item></text:list><table:table><table:table-row><table:table-cell table:number-columns-spanned="2"><text:p>Header</text:p></table:table-cell><table:covered-table-cell/></table:table-row><table:table-row table:number-rows-repeated="1000"/></table:table>',
    '<text:list-style style:name="Roman"><text:list-level-style-number style:num-format="I" text:start-value="4"/></text:list-style>'
  )
  const { blocks } = await parseOdt(bytes)
  assert.ok(blocks[0].type === "list")
  assert.equal(blocks[0].marker, "I")
  assert.equal(blocks[0].start, 4)
  assert.ok(blocks[1].type === "table")
  assert.equal(blocks[1].truncated, true)
  assert.deepEqual(blocks[1].spans?.["0:0"], [2, 1])
})
