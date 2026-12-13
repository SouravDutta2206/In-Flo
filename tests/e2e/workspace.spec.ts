import { test, expect } from "@playwright/test"

test.beforeEach(async ({ page }) => {
  await page.route("**/api/models*", (route) => route.fulfill({ json: { data: [] } }))
  await page.route("**/api/agents*", (route) => route.fulfill({ json: { agents: [] } }))
})

test("chat Markdown renders display math and preserves user line breaks and literal code", async ({
  page,
}) => {
  const createdAt = "2026-01-01"
  const thread = {
    id: "markdown",
    title: "Math rendering",
    space: "chat",
    createdAt,
    updatedAt: createdAt,
    selectedBankIds: [],
    messages: [
      {
        id: "question",
        role: "user",
        content: "Line one\nLine two\n\n$$\na +\nb\n$$",
        parts: [],
        createdAt,
      },
      {
        id: "answer",
        role: "assistant",
        content: [
          "$$",
          "\\text{score}(d, q) = \\sum_{i=1}^{n} \\underbrace{IDF(t_i)}_{\\text{inverse doc freq}} \\cdot",
          "\\underbrace{\\frac{freq_{i,d}}{freq_{i,d} + k_1}}_{\\text{tf-normalisation}}",
          "$$",
          "",
          "| Symbol | Meaning |",
          "|--------|---------|",
          "| `IDF(t_i)` | $\\log x$ |",
          "",
          "Before $$a^2 + b^2 = c^2$$ after.",
          "",
          "Use `$$not_math$$` and:",
          "```sql",
          "SELECT '$$still_not_math$$';",
          "```",
        ].join("\n"),
        parts: [],
        createdAt,
      },
    ],
  }
  await page.route("**/api/threads?archived=1", (route) => route.fulfill({ json: { threads: [thread] } }))
  await page.route("**/api/threads/markdown", (route) => route.fulfill({ json: thread }))
  await page.goto("/")
  const question = page.locator('[data-message-id="question"] .chat-markdown')
  const answer = page.locator('[data-message-id="answer"] .chat-markdown')
  await expect(question.locator("br")).toHaveCount(1)
  await expect(question.locator(".katex-display")).toHaveCount(1)
  await expect(answer.locator(".katex-display")).toHaveCount(2)
  await expect(answer.locator("table .katex")).toHaveCount(1)
  await expect(answer.locator("p code")).toContainText("$$not_math$$")
  await expect(answer.locator("pre")).toContainText("$$still_not_math$$")
  await expect(page.locator(".katex-error")).toHaveCount(0)
})

test("chat, code workspace, navigation and settings mount without client errors", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto("/", { waitUntil: "domcontentloaded" })
  const editor = page.getByRole("textbox", { name: "Message", exact: true })
  await expect(editor).toBeVisible({ timeout: 15000 })
  await editor.fill("draft for chat")
  await page.getByRole("tab", { name: "Code", exact: true }).click()
  await expect(page.getByRole("tab", { name: "Code", exact: true })).toHaveAttribute("aria-selected", "true")
  await page.getByRole("tab", { name: "Chat", exact: true }).click()
  await expect(editor).toContainText("draft for chat")
  await page.getByRole("button", { name: "Settings", exact: true }).first().click()
  await expect(page.getByText("Providers & Coding Agents", { exact: true }).first()).toBeVisible()
  await page.getByText("Workspace & Cache", { exact: true }).first().click()
  await expect(page.getByText("Workspace & Performance", { exact: true }).first()).toBeVisible()
  expect(errors).toEqual([])
})

test("sending a PDF selection from a draft keeps the original page mounted", async ({ page }) => {
  await page.setContent("<p>A passage to cite</p>")
  const pdf = await page.pdf()
  await page.addInitScript(() => {
    const file = {
      kind: "file",
      id: "file:report",
      source: "indexed",
      fileId: "report",
      relativePath: "report.pdf",
    }
    const panel = { open: true, activeSurfaceId: file.id, surfaces: [file] }
    localStorage.setItem(
      "inflo:right-panel:v1",
      JSON.stringify({
        version: 0,
        state: { byThread: { "__default__:chat": panel } },
      })
    )
  })
  await page.route("**/api/threads?archived=1", (route) => route.fulfill({ json: { threads: [] } }))
  await page.route("**/api/settings", async (route) => {
    const response = await route.fetch()
    await route.fulfill({
      response,
      json: { ...(await response.json()), activeProvider: "ollama", activeModel: "local-a" },
    })
  })
  await page.route("**/api/files/report", (route) =>
    route.fulfill({
      json: {
        kind: "pdf",
        documentId: "report",
        name: "report.pdf",
        relativePath: "report.pdf",
        rawUrl: "/report.pdf?raw=1",
      },
    })
  )
  await page.route("**/report.pdf?*", (route) => route.fulfill({ contentType: "application/pdf", body: pdf }))
  await page.route("**/api/threads/*/runs", (route) => {
    const threadId = new URL(route.request().url()).pathname.split("/").at(-2)
    const queuedTurn = { id: "queued", threadId, position: 1, content: "report.pdf" }
    return route.fulfill({ json: { status: "queued", queuedTurn } })
  })
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await page.locator(".pdf-text-layer").getByText("A passage to cite").selectText()
  await page.getByRole("button", { name: "Cite selection" }).click()
  const canvas = page.locator("aside canvas")
  const textbox = page.getByRole("textbox", { name: "Message", exact: true })
  await canvas.evaluate((node) => node.setAttribute("data-original", "true"))
  await textbox.evaluate((node) => node.setAttribute("data-original", "true"))
  const sent = page.waitForRequest("**/api/threads/*/runs")
  await textbox.press("Enter")
  expect((await sent).postData()).toContain("A%20passage%20to%20cite")
  await expect(page.getByText("Message queued for after the current turn")).toBeVisible()
  await expect(canvas).toHaveAttribute("data-original", "true")
  await expect(textbox).toHaveAttribute("data-original", "true")
})

test("composer picker uses the shared format list", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" })
  const picker = page.locator('input[type="file"][accept*=".pdf"]').first()
  await expect(picker).toHaveAttribute("accept", /\.xml/)
  await expect(picker).toHaveAttribute("accept", /\.ps1/)
})

test("model picker loads, searches, and filters the provider catalog", async ({ page }) => {
  await page.route("**/api/models*", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            provider: "ollama",
            model_id: "local-a",
            name: "Local Alpha",
            capabilities: { input: ["text"], output: ["text"] },
          },
          {
            provider: "ollama",
            model_id: "local-b",
            name: "Local Beta",
            capabilities: { input: ["text"], output: ["text"] },
          },
        ],
      },
    })
  )
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await page.locator('[class~="group/model-trigger"]').click()
  const search = page.getByPlaceholder("Search models...")
  await search.fill("Local Alpha")
  await expect(page.getByText("Local Alpha", { exact: true }).last()).toBeVisible()
  await expect(page.getByText("Local Beta", { exact: true })).toHaveCount(0)
})

test("a delayed thread response cannot replace a more recent selection", async ({ page, request }) => {
  const create = async (title: string) => {
    const res = await request.post("/api/threads", { data: { title, space: "chat" } })
    expect(res.ok()).toBeTruthy()
    return (await res.json()) as { id: string; title: string }
  }
  const slow = await create("Delayed thread")
  const fast = await create("Latest thread")
  const initial = await create("Initial thread")
  await page.goto("/", { waitUntil: "domcontentloaded" })
  const header = page.locator("header").first()
  await expect(header).toContainText(initial.title)
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route("**/api/threads/" + slow.id, async (route) => {
    await ready
    await route.continue()
  })
  const started = page.waitForRequest((req) => req.url().endsWith("/" + slow.id))
  await page.getByText(slow.title, { exact: true }).first().click()
  await started
  await page.getByText(fast.title, { exact: true }).first().click()
  await expect(header).toContainText(fast.title)
  const completed = page.waitForResponse((res) => res.url().endsWith("/" + slow.id))
  release()
  await (await completed).finished()
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  )
  await expect(header).toContainText(fast.title)
})

test("document banks allow retry after a failed upload", async ({ page, request }) => {
  const name = "Upload recovery"
  const bank = await request.post("/api/document-banks", { data: { name } })
  expect(bank.ok()).toBeTruthy()
  const { id } = await bank.json()
  let attempts = 0
  await page.route("**/api/document-banks/" + id + "/files", (route) => {
    attempts++
    return attempts === 1 ? route.abort() : route.fulfill({ json: { ok: true } })
  })
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await page.getByRole("button", { name: "Banks", exact: true }).first().click()
  await page.getByText(name, { exact: true }).first().click()
  const picker = page.getByLabel("Upload documents to bank")
  const file = { name: "example.xml", mimeType: "application/xml", buffer: Buffer.from("<example/>") }
  await picker.setInputFiles(file)
  await expect(page.getByText("Failed to index example.xml").first()).toBeVisible()
  await expect(page.getByText("Indexing documents...")).toHaveCount(0)
  await picker.setInputFiles(file)
  await expect(page.getByText("Indexed 1 file", { exact: true }).first()).toBeVisible()
  expect(attempts).toBe(2)
})
