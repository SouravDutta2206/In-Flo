import { test, expect, type Page, type Locator } from "@playwright/test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { execFileSync } from "node:child_process"
import { deflateRawSync } from "node:zlib"

let root: string
const file = (name: string) => path.join(root, name)
const write = (name: string, data: string) => fs.writeFileSync(file(name), data)
const diagram = "flowchart LR\n Start --> Finish"
const markdown = ["```mermaid", diagram, "```"].join("\n")

// Generate actual document packages with isolated Python dependencies via uv.
function officeFixtures() {
  execFileSync(
    "uv",
    [
      "run",
      "--no-project",
      "--with",
      "python-docx",
      "--with",
      "python-pptx",
      "--with",
      "openpyxl",
      "--with",
      "odfpy",
      "python",
      "-c",
      String.raw`
from docx import Document
from pptx import Presentation
from openpyxl import Workbook
from odf.opendocument import OpenDocumentText, OpenDocumentSpreadsheet, OpenDocumentPresentation
from odf import text, table, draw, presentation
from PIL import Image
Image.new("RGB", (32,32), "blue").save("square.png")
doc = Document()
doc.add_heading("Heading", 1)
doc.add_paragraph("Paragraph")
doc.add_table(rows=1, cols=1).cell(0,0).text = "Table value"
doc.add_page_break()
doc.add_paragraph("Page two")
doc.save("sample.docx")
book = Workbook()
book.active.title = "Alpha"
book.active["A1"] = "Kiwi"
book.active["B1"] = "Banana"
book.create_sheet("Beta")["A1"] = "Pear"
book.save("sample.xlsx")
deck = Presentation()
for n in (1,2):
    slide = deck.slides.add_slide(deck.slide_layouts[0])
    slide.shapes.title.text = f"Topic {n}"
    slide.notes_slide.notes_text_frame.text = f"Presenter {n}"
deck.save("sample.pptx")
def grid(name):
    sheet = table.Table(name=name)
    sheet.addElement(table.TableColumn())
    for fruit in ("Kiwi","Pear"):
        row = table.TableRow()
        cell = table.TableCell(valuetype="string")
        cell.addElement(text.P(text=name+fruit))
        row.addElement(cell)
        sheet.addElement(row)
    return sheet
odt = OpenDocumentText()
odt.text.addElement(text.H(outlinelevel=1,text="Heading"))
odt.text.addElement(text.P(text="Paragraph"))
odt.text.addElement(grid("Alpha"))
frame = draw.Frame(width="1cm",height="1cm",anchortype="paragraph")
frame.addElement(draw.Image(href=odt.addPicture("square.png")))
p = text.P()
p.addElement(frame)
odt.text.addElement(p)
odt.save("sample.odt")
ods = OpenDocumentSpreadsheet()
for name in ("Alpha","Beta"):
    ods.spreadsheet.addElement(grid(name))
ods.save("sample.ods")
odp = OpenDocumentPresentation()
for n in (1,2):
    page = draw.Page(name=f"Page {n}",masterpagename="Default")
    for parent, label in ((page,"Topic"),(presentation.Notes(),"Presenter")):
        frame = draw.Frame(width="10cm",height="5cm")
        box = draw.TextBox()
        box.addElement(text.P(text=f"{label} {n}"))
        frame.addElement(box)
        parent.addElement(frame)
        if parent != page:
            page.addElement(parent)
    odp.presentation.addElement(page)
odp.save("sample.odp")
`,
    ],
    { cwd: root }
  )
}
function drawio(compressed: boolean) {
  return (
    "<mxfile>" +
    ["Alpha", "Beta"]
      .map((name) => {
        const xml = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
<mxCell id="2" value="${name}Start" vertex="1" parent="1"><mxGeometry x="10" y="10" width="110" height="50" as="geometry"/></mxCell>
<mxCell id="3" value="End" style="ellipse;" vertex="1" parent="1"><mxGeometry x="230" y="10" width="100" height="50" as="geometry"/></mxCell>
<mxCell id="4" edge="1" source="2" target="3" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>`
        return `<diagram name="${name}" id="${name}">${compressed ? deflateRawSync(encodeURIComponent(xml)).toString("base64") : xml}</diagram>`
      })
      .join("") +
    "</mxfile>"
  )
}
const patch = `diff --git a/main.txt b/main.txt
--- a/main.txt
+++ b/main.txt
@@ -1 +1 @@
-original
+replacement
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+fresh
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-removed
`
test.beforeAll(async () => {
  test.setTimeout(120000)
  root = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-viewers-"))
  officeFixtures()
  write("wide.csv", "A\n" + "1\n".repeat(51) + "2,late column")
  write(
    "large.ipynb",
    JSON.stringify({
      cells: [{ cell_type: "raw", source: "Full notebook" }],
      metadata: { filler: "x".repeat(1100000) },
    })
  )

  const db = new DatabaseSync(file("sample.sqlite"))
  db.exec(
    "CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT,payload BLOB); CREATE TABLE tags(tag TEXT); INSERT INTO tags VALUES ('blue'); CREATE VIEW labels AS SELECT name FROM items"
  )
  const insert = db.prepare("INSERT INTO items VALUES(?,?,?)")
  for (let i = 1; i <= 105; i++) insert.run(i, "item-" + i, i === 1 ? Buffer.from([1, 2]) : null)
  db.close()
  fs.copyFileSync(file("sample.sqlite"), file("sample.db"))
  fs.copyFileSync(path.join(process.env.WINDIR ?? "C:/Windows", "Fonts", "arial.ttf"), file("sample.ttf"))
  const media = ".next/static/media"
  const woff = fs.readdirSync(media).find((x) => x.endsWith(".woff2") && x.includes("Main-Regular"))
  if (woff) fs.copyFileSync(path.join(media, woff), file("sample.woff2"))
  const obj = { group: { fruit: "kiwi", other: "pear" }, values: [1, 2] }
  write("sample.json", JSON.stringify(obj))
  write("edit.json", JSON.stringify(obj))
  write("sample.jsonl", JSON.stringify(obj) + '\n{"fruit":"mango"}')
  write("sample.yaml", "---\ngroup:\n  fruit: kiwi\n  other: pear\n---\nfruit: mango")
  write("sample.toml", '[group]\nfruit="kiwi"\nother="pear"\n[second]\nfruit="mango"')
  write("sample.ini", "global=world\n[group]\nfruit=kiwi\nother=pear\n[second]\nfruit=mango")
  write(
    "sample.log",
    ["ERROR", "WARN", "INFO", "DEBUG"]
      .map((level, i) => `2026-01-01 12:00:0${i} ${level} event${i}`)
      .join("\n")
  )
  write("sample.mmd", diagram)
  write("sample.mermaid", diagram)
  write("sample.md", markdown)
  write("sample.drawio", drawio(false))
  write("sample.drawio.xml", drawio(true))
  for (const ext of ["patch", "diff"]) write("sample." + ext, patch)
  write(
    "sample.ipynb",
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 4,
      metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", metadata: {}, source: ["$x^2$\n\n| Fruit |\n| --- |\n| Plum |"] },
        {
          cell_type: "code",
          metadata: {},
          execution_count: 1,
          source: ["print(42)"],
          outputs: [
            { output_type: "stream", name: "stdout", text: ["stream output"] },
            { output_type: "error", ename: "ValueError", evalue: "bad", traceback: ["Traceback example"] },
            {
              output_type: "display_data",
              metadata: {},
              data: { "image/png": fs.readFileSync(file("square.png"), "base64") },
            },
            {
              output_type: "display_data",
              metadata: {},
              data: { "text/html": "<table><tr><td>HTML output</td></tr></table>" },
            },
          ],
        },
      ],
    })
  )
  for (const ext of ["docx", "sqlite", "ttf"]) write("broken." + ext, "{invalid bytes")
})
test.afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true })
})
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
// Playwright trace snapshot scripts trigger sandbox violations in notebook srcdoc frames.
test.use({
  trace: "off",
  screenshot: "only-on-failure",
  viewport: { width: 1680, height: 1000 },
  permissions: ["clipboard-read", "clipboard-write"],
})
const errors = new WeakMap<Page, string[]>()
test.beforeEach(async ({ page }) => {
  const issues: string[] = []
  errors.set(page, issues)
  page.on("pageerror", (err) => issues.push(err.stack ?? err.message))
  page.on("console", (msg) => {
    if (msg.type() === "error") issues.push(msg.text() + " " + JSON.stringify(msg.location()))
  })
  page.on("response", (res) => {
    if (res.status() >= 400) issues.push(res.status() + " " + res.url())
  })
  page.on("requestfailed", (req) => {
    if (req.failure()?.errorText !== "net::ERR_ABORTED")
      issues.push(req.failure()?.errorText + " " + req.url())
  })
  await page.route("**/api/models*", (route) => route.fulfill({ json: { data: [] } }))
  await page.route("**/api/agents*", (route) => route.fulfill({ json: { agents: [] } }))
})
test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus)
    console.log(
      (
        await page
          .locator("body")
          .innerText({ timeout: 1000 })
          .catch(() => "")
      ).slice(-800)
    )
  expect(errors.get(page)).toEqual([])
})
async function open(page: Page, name: string, slowProjects = false) {
  await page.route("**/api/threads?archived=1", (r) => r.fulfill({ json: { threads: [] } }))
  if (!slowProjects)
    await page.route("**/api/settings", async (r) => {
      const response = await r.fetch()
      await r.fulfill({ response, json: { ...(await response.json()), defaultWorkspace: root } })
    })
  await page.route("**/api/projects*", async (r) => {
    if (slowProjects) await new Promise((resolve) => setTimeout(resolve, 1600))
    await r.fulfill({ json: { projects: [{ id: "fixture", name: "Fixture", rootPath: root }] } })
  })
  await page.addInitScript((relativePath) => {
    if (window.top !== window) return
    const surface = { id: "file:" + relativePath, relativePath, kind: "file", source: "workspace" }
    const panel = { open: true, activeSurfaceId: surface.id, surfaces: [surface] }
    localStorage.setItem("inflo:active-space", "code")
    localStorage.setItem(
      "inflo:right-panel:v1",
      JSON.stringify({ version: 0, state: { panelWidth: 900, byThread: { "__default__:code": panel } } })
    )
  }, name)
  const response = page.waitForResponse(
    (r) => r.url().includes("/api/workspace/file?") && new URL(r.url()).searchParams.get("root") === root,
    { timeout: 8000 }
  )
  await page.goto("/", { waitUntil: "domcontentloaded" })
  expect((await response).ok()).toBeTruthy()
}
async function painted(canvas: Locator) {
  await expect(canvas).toBeVisible()
  await expect
    .poll(() =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const ctx = el.getContext("2d")!
        const pixels = ctx.getImageData(0, 0, el.width, el.height).data
        return new Set(new Uint32Array(pixels.buffer)).size
      })
    )
    .toBeGreaterThan(3)
}
async function zoom(page: Page) {
  await button(page, "Zoom in").click()
  await expect(page.getByText("125%", { exact: true })).toBeVisible()
  await button(page, "Zoom out").click()
  await expect(page.getByText("100%", { exact: true })).toBeVisible()
}
async function fullscreen(page: Page) {
  await button(page, "Fullscreen").click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible()
  await expect(dialog.locator("canvas, img, svg[role=img], :text-is('Topic 2')").first()).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toBeHidden()
}
test("docx pages and zoom", async ({ page }) => {
  await open(page, "sample.docx")
  await painted(page.locator("canvas").first())
  await zoom(page)
  await button(page, "Next page").click()
  await painted(page.getByLabel("Document page 2"))
  await button(page, "Previous page").click()
  await painted(page.getByLabel("Document page 1"))
})
test("xlsx switches sheets and zooms", async ({ page }) => {
  await open(page, "sample.xlsx")
  await painted(page.locator('[aria-label="Alpha"] canvas'))
  const grid = page.getByRole("grid", { name: "Alpha" })
  await grid.focus()
  await grid.press("ArrowRight")
  await expect(grid).toHaveAttribute("aria-activedescendant", "office-cell-0-1")
  await grid.press("ArrowLeft")
  await page.evaluate(() => {
    let copied = ""
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          copied = text
        },
        readText: async () => copied,
      },
    })
  })
  await grid.press("Control+c")
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("Kiwi")
  await page.getByRole("tab", { name: "Beta" }).click()
  await painted(page.locator('[aria-label="Beta"] canvas'))
  await zoom(page)
})
for (const ext of ["pptx", "odp"])
  test(ext + " slides and notes", async ({ page }) => {
    await open(page, "sample." + ext)
    const thumbnails = page.getByLabel("Slide thumbnails").getByRole("button")
    await expect(thumbnails).toHaveCount(2)
    if (ext === "pptx") {
      await painted(page.locator("canvas").first())
      await painted(thumbnails.last().locator("canvas"))
    } else await expect(page.getByText("Topic 1").first()).toBeVisible()
    await button(page, "Next slide").click()
    await expect(thumbnails.last()).toHaveAttribute("aria-current", "true")
    await page.locator("summary").filter({ hasText: "Speaker notes" }).click()
    await expect(page.getByText("Presenter 2")).toBeVisible()
    await button(page, "Previous slide").click()
    await expect(page.getByText("Presenter 1")).toBeVisible()
    await thumbnails.first().press("ArrowRight")
    await expect(thumbnails.last()).toHaveAttribute("aria-current", "true")
    await fullscreen(page)
  })
test("odt formatted text, image and zoom", async ({ page }) => {
  await open(page, "sample.odt")
  await expect(page.getByRole("heading", { name: "Heading" })).toBeVisible()
  await expect(page.getByText("Paragraph", { exact: true })).toBeVisible()
  await expect(page.locator("td").first()).toContainText("AlphaKiwi")
  await zoom(page)
  await expect(page.locator("article img")).toHaveJSProperty("naturalWidth", 32)
})
test("ods sheet filters", async ({ page }) => {
  await open(page, "sample.ods")
  await expect(page.getByText("AlphaKiwi")).toBeVisible()
  await button(page, "Beta").click()
  await expect(page.getByText("BetaPear")).toBeVisible()
  await page.getByPlaceholder("Filter rows…").fill("Kiwi")
  await expect(page.getByText("BetaPear")).toBeHidden()
  await expect(page.getByText("BetaKiwi")).toBeVisible()
})
for (const ext of ["json", "jsonl", "yaml", "toml", "ini"])
  test(ext + " opens as editable source text", async ({ page }) => {
    const name = "sample." + ext
    await open(page, name)
    const editor = page.getByLabel("Edit " + name)
    await expect(editor).toBeVisible()
    await expect(editor).toHaveValue(/kiwi/)
  })
test("json source autosave roundtrip", async ({ page }) => {
  await open(page, "edit.json")
  const editor = page.getByLabel("Edit edit.json")
  await editor.fill('{"edited":"cranberry"}')
  await expect.poll(() => fs.readFileSync(file("edit.json"), "utf8")).toContain("cranberry")
})
test("CSV supports in-place cell editing and Jupyter notebooks stay strictly read-only", async ({ page }) => {
  write("editable.csv", "Item,Count\nKiwi,5\n")
  await open(page, "editable.csv")
  await page.getByRole("cell", { name: "Kiwi" }).dblclick()
  const cellInput = page.getByLabel("Edit row 1 column 1")
  await cellInput.fill("Mango")
  await cellInput.press("Enter")
  await expect.poll(() => fs.readFileSync(file("editable.csv"), "utf8")).toBe("Item,Count\nMango,5\n")

  await open(page, "sample.ipynb")
  await expect(page.getByText("Saved outputs only", { exact: false })).toBeVisible()
  await expect(page.getByLabel("Edit sample.ipynb")).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Show notebook JSON" })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Edit cell 1" })).toHaveCount(0)
})
test("log severity and wrapping in both themes", async ({ page }) => {
  await open(page, "sample.log")
  const table = page.getByRole("table", { name: "Log lines" })
  await expect(table.locator("tbody tr")).toHaveCount(4)
  await expect(table.locator("tbody tr").last()).toContainText("4")
  for (const [i, label] of ["Error", "Warn", "Info", "Debug"].entries()) {
    const pill = page.getByLabel("Log severity").getByRole("button", { name: new RegExp(label) })
    await expect(pill).toContainText("1")
    await pill.click()
    await expect(table.locator("tbody tr")).toHaveCount(1)
    await expect(table).toContainText("event" + i)
  }
  await page.getByPlaceholder("Search log lines…").fill("event")
  await expect(table.locator("mark")).toHaveText("event")
  await button(page, "Wrap lines").click()
  await expect(table.locator("td").last()).toHaveCSS("white-space", "pre-wrap")
  for (const theme of ["light", "dark"]) {
    await page.getByTitle("Switch to " + theme + " mode").click()
    await expect(page.locator("html")).toHaveClass(new RegExp(theme))
    await expect(table).toBeVisible()
    const contrast = await table.locator("mark").evaluate((mark) => {
      const luminance = (color: string) => {
        const channels = color
          .match(/[\d.]+/g)!
          .slice(0, 3)
          .map((s) => Number(s) / 255)
          .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
      }
      const foreground = luminance(getComputedStyle(mark).color)
      const background = luminance(getComputedStyle(mark.closest('[role="region"]')!).backgroundColor)
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
    })
    expect(contrast).toBeGreaterThan(3)
  }
})
test.describe("notebook", () => {
  test("ipynb rich saved outputs and search", async ({ page }) => {
    await open(page, "sample.ipynb")
    await expect(page.getByText(/Saved outputs only/)).toBeVisible()
    await expect(page.locator(".katex").first()).toBeVisible()
    await expect(page.locator("td").filter({ hasText: "Plum" })).toBeVisible()
    await expect(page.locator("body")).toContainText("print(42)")
    await expect(page.getByText("stream output")).toBeVisible()
    await expect(page.getByText(/Traceback example/)).toBeVisible()
    await expect(page.getByAltText("Saved notebook output")).toHaveJSProperty("naturalWidth", 32)
    await expect(page.frameLocator("iframe[title='Saved notebook HTML output']").locator("td")).toHaveText(
      "HTML output"
    )
    await page.getByPlaceholder("Search cells…").fill("print")
    await expect(page.getByText("Plum")).toBeHidden()
    await expect(page.getByText("stream output")).toBeVisible()
  })
})
async function mermaid(page: Page) {
  const img = page.locator('img[src^="data:image/svg+xml"]')
  await expect(img).toBeVisible({ timeout: 8000 })
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0)
  const svg = decodeURIComponent((await img.getAttribute("src"))!)
  expect(svg).toContain("Start")
  expect(svg).toContain("Finish")
}
for (const ext of ["mmd", "mermaid", "md"])
  test(ext + " rendered Mermaid", async ({ page }) => {
    await open(page, "sample." + ext)
    if (ext === "md") await button(page, "Show rendered markdown").click()
    await mermaid(page)
    if (ext === "mmd") {
      for (const theme of ["light", "dark"]) {
        const img = page.locator('img[src^="data:image/svg+xml"]')
        const before = await img.getAttribute("src")
        await page.getByTitle("Switch to " + theme + " mode").click()
        await expect(img).not.toHaveAttribute("src", before!)
        await mermaid(page)
      }
    }
    await zoom(page)
    await button(page, "Zoom in").click()
    await button(page, "Reset view").click()
    await expect(page.getByText("100%", { exact: true })).toBeVisible()
    await fullscreen(page)
    await button(page, ext === "md" ? "Show markdown source" : "Show Mermaid source").click()
    await expect(page.getByLabel("Edit sample." + ext)).toHaveValue(new RegExp("Start --> Finish"))
  })
test("chat Mermaid", async ({ page }) => {
  const createdAt = "2026-01-01"
  const thread = {
    id: "diagram",
    title: "Diagram",
    space: "chat",
    selectedBankIds: [],
    createdAt,
    updatedAt: createdAt,
    messages: [{ id: "answer", role: "assistant", parts: [], content: markdown, createdAt }],
  }
  await page.route("**/api/threads?archived=1", (r) => r.fulfill({ json: { threads: [thread] } }))
  await page.route("**/api/threads/diagram", (r) => r.fulfill({ json: thread }))
  await page.goto("/")
  await mermaid(page)
})
for (const ext of ["drawio", "drawio.xml"])
  test(ext + " diagram pages", async ({ page }) => {
    await open(page, "sample." + ext)
    const svg = page.locator('svg[role="img"]').filter({ hasText: "Start" })
    await expect(svg).toContainText("AlphaStart")
    await expect(svg.locator("ellipse")).toBeVisible()
    await expect(svg.locator("polyline")).toHaveAttribute("points", "120,35 230,35")
    await expect(svg.locator("polyline")).not.toHaveCSS("stroke", "none")
    await button(page, "Beta").click()
    await expect(svg).toContainText("BetaStart")
    await zoom(page)
    await button(page, "Zoom in").click()
    await button(page, "Fit to view").click()
    await expect(svg).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)")
    await fullscreen(page)
  })
for (const ext of ["diff", "patch"])
  test(ext + " patch layouts", async ({ page }) => {
    await open(page, "sample." + ext)
    const jump = page.getByLabel("Jump to file")
    await expect(jump.locator("option")).toHaveCount(4)
    await expect(button(page, "Unified")).toHaveAttribute("aria-pressed", "true")
    await button(page, "Split").click()
    await expect(button(page, "Split")).toHaveAttribute("aria-pressed", "true")
    await button(page, "Word wrap").click()
    await expect(button(page, "Word wrap")).toHaveAttribute("aria-pressed", "true")
    await expect(page.locator(".grid-cols-2").filter({ hasText: "replacement" }).last()).toBeVisible()
    await button(page, "Collapse all files").click()
    await expect(page.getByText(/removed/)).toBeHidden()
    await jump.selectOption("2")
    await expect(page.getByText(/removed/).last()).toBeInViewport()
    await button(page, "Collapse all files").click()
    await button(page, "Expand all files").click()
    await expect(page.getByText(/fresh/).last()).toBeVisible()
    await button(page, "Unified").click()
    await button(page, "Show raw patch").click()
    await expect(page.getByLabel("Edit sample." + ext)).toHaveValue(patch)
  })
for (const ext of ["sqlite", "db"])
  test(ext + " worker, data and schema", async ({ page }) => {
    const wasm: string[] = []
    page.on("response", (response) => {
      if (response.url().endsWith("/wasm/sql-wasm.wasm")) wasm.push(String(response.status()))
    })
    await open(page, "sample." + ext)
    const nav = page.getByLabel("SQLite tables and views")
    await expect(nav).toBeVisible()
    expect(wasm).toContain("200")
    expect(page.workers().length).toBeGreaterThan(0)
    await expect(nav.getByRole("button")).toHaveCount(3)
    await expect(page.getByTitle("items (table)")).toContainText("105")
    const table = page.getByRole("table", { name: "items data" })
    await expect(table.locator("tbody tr")).toHaveCount(100)
    await expect(table).toContainText("[blob: 2 bytes]")
    await expect(table).toContainText("NULL")
    await button(page, "Next").click()
    await expect(table.locator("tbody tr")).toHaveCount(5)
    await button(page, "Prev").click()
    await expect(table.locator("tbody tr")).toHaveCount(100)
    await button(page, "id").click()
    await expect(table.locator("th").first()).toHaveAttribute("aria-sort", "ascending")
    await button(page, "id").click()
    await expect(table.locator("tbody tr").first()).toContainText("item-105")
    await page.getByPlaceholder("Search rows…").fill("item-104")
    await expect(table.locator("tbody tr")).toHaveCount(1)
    await expect(table).toContainText("item-104")
    await button(page, "Schema").click()
    await expect(page.getByLabel("items columns")).toContainText("payload")
    await expect(page.locator("pre")).toContainText("CREATE TABLE items")
    await button(page, "Data").click()
    await page.getByTitle("tags (table)").click()
    await expect(page.getByLabel("tags data")).toContainText("blue")
    await page.getByTitle("labels (view)").click()
    await expect(page.getByLabel("labels data")).toContainText("item-1")
  })
for (const ext of ["ttf", "woff2"])
  test(ext + " live font specimen", async ({ page }) => {
    test.skip(!fs.existsSync(file("sample." + ext)), "No bundled WOFF2")
    await open(page, "sample." + ext)
    await page.getByLabel("Sample text").fill("Specimen 123")
    const frame = page.frameLocator('iframe[title="Font specimen"]')
    const specimen = frame.getByText("Specimen 123", { exact: true }).first()
    await expect(specimen).toBeVisible()
    await page.getByRole("slider", { name: "Size" }).press("End")
    await expect(specimen).toHaveCSS("font-size", "96px")
    expect(
      await specimen.evaluate((el) =>
        Array.from(document.fonts).some(
          (font) => font.status === "loaded" && getComputedStyle(el).fontFamily.includes(font.family)
        )
      )
    ).toBeTruthy()
    await expect(frame.getByRole("heading", { name: "Size waterfall" })).toBeVisible()
    await expect(frame.getByRole("heading", { name: "Characters" })).toBeVisible()
    await expect(frame.getByTitle("A", { exact: true })).toBeVisible()
  })
for (const ext of ["docx", "sqlite", "ttf"])
  test("invalid " + ext + " can be recovered", async ({ page }) => {
    const name = "broken." + ext
    await open(page, name)
    await expect(
      page.getByRole("alert").filter({ hasText: /Unable to preview|Could not parse/ })
    ).toBeVisible()
    const download = page.waitForEvent("download")
    await button(page, "Download file").click()
    const result = await download
    expect(result.suggestedFilename()).toBe(name)
    expect(fs.readFileSync(await result.path())).toEqual(fs.readFileSync(file(name)))
  })
test("restoring the panel waits for the project root", async ({ page }) => {
  await open(page, "sample.ini", true)
  await expect(page.getByLabel("Edit sample.ini")).toHaveValue(/world/)
})

test("renders full notebooks above the text prefix limit", async ({ page }) => {
  await open(page, "large.ipynb")
  await expect(page.getByText("Full notebook", { exact: true })).toBeVisible()
})
test("shows columns introduced after row fifty", async ({ page }) => {
  await open(page, "wide.csv")
  const table = page.getByRole("table", { name: "wide.csv" })
  await expect(table.getByText("Col 2")).toBeVisible()
  await table.evaluate((element) => {
    element.parentElement!.scrollTop = element.scrollHeight
  })
  await expect(table.getByText("late column")).toBeVisible()
})

test("Word finds a passage on a later page", async ({ page }) => {
  await open(page, "sample.docx")
  await page.getByRole("searchbox", { name: "Find in Word document" }).fill("Page two")
  await expect(page.getByText("1 / 1 pages")).toBeVisible()
  await expect(page.getByLabel("Document page 2")).toBeInViewport()
})
test("PDF search, zoom, and page navigation work together", async ({ page }) => {
  await page.setContent(
    '<p>First page</p><p style="break-before:page">Orchard</p><p style="break-before:page">Third page</p>'
  )
  fs.writeFileSync(file("search.pdf"), await page.pdf())
  await open(page, "search.pdf")
  await zoom(page)
  const pageInput = page.getByLabel("Page number")
  await expect(pageInput).toHaveValue("1")
  await button(page, "Next page").click()
  await expect(pageInput).toHaveValue("2")
  await expect(page.getByLabel("search.pdf, page 2")).toBeInViewport()
  await pageInput.fill("3")
  await pageInput.press("Enter")
  await expect(pageInput).toHaveValue("3")
  await expect(page.getByLabel("search.pdf, page 3")).toBeInViewport()
  await button(page, "Previous page").click()
  await expect(pageInput).toHaveValue("2")
  await pageInput.fill("1")
  await pageInput.press("Enter")
  await expect(pageInput).toHaveValue("1")
  await page.getByRole("searchbox", { name: "Find in PDF" }).fill("Orchard")
  await expect(page.getByText("1 / 1 pages")).toBeVisible()
  await expect(page.getByLabel("search.pdf, page 2")).toBeInViewport()
})
test("large source is paged and stays read only", async ({ page }) => {
  write("large.txt", ("a".repeat(1024) + "\n").repeat(8250) + "Last entry")
  await open(page, "large.txt")
  await page.getByRole("button", { name: /Read full source/ }).click()
  const line = page.getByLabel("Go to line")
  await line.fill("8251")
  await line.press("Enter")
  await expect(page.locator("pre")).toContainText("Last entry")
  await expect(page.getByLabel("Edit large.txt")).toHaveCount(0)
})
