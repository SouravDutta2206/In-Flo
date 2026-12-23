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
  const settingsRegion = page.getByRole("region", { name: "Settings" })
  await expect(settingsRegion.getByRole("heading", { level: 2, name: "Providers" })).toBeVisible()
  await expect(settingsRegion.getByRole("searchbox", { name: "Search providers" })).toBeVisible()
  await settingsRegion.getByRole("button", { name: "Local Models" }).first().click()
  await expect(settingsRegion.getByRole("heading", { level: 2, name: "Local Models" })).toBeVisible()
  await expect(settingsRegion.getByRole("textbox", { name: "Ollama server URL" })).toBeVisible()
  await settingsRegion.getByRole("button", { name: "Workspace & Cache" }).first().click()
  await expect(settingsRegion.getByRole("heading", { level: 2, name: "Workspace & Cache" })).toBeVisible()
  await expect(settingsRegion.getByRole("button", { name: /Allow edits/ })).toBeVisible()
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

test("G1: empty Code welcome stays centered with <=1px shift when toggling inline thread details", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.route("**/api/threads?archived=1", (route) => route.fulfill({ json: { threads: [] } }))
  await page.route("**/api/workspace/git*", (route) =>
    route.fulfill({ json: { isGitRepo: false, branch: null, added: 0, removed: 0, files: [] } })
  )
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await page.evaluate(() => document.fonts.ready)

  await page.getByRole("tab", { name: "Code", exact: true }).click()
  await expect(page.getByRole("heading", { level: 1, name: "What are we building?" })).toBeVisible()
  await page.getByRole("button", { name: "Explore", exact: true }).click()

  const measure = async (expectCardOpen: boolean) => {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    )
    const canvas = (await page.locator("[data-chat-canvas]").boundingBox())!
    const welcome = (await page.locator("[data-welcome-block]").boundingBox())!
    const heading = (await page.getByRole("heading", { level: 1 }).boundingBox())!
    const composer = (await page.locator('[data-slot="composer-host"]').boundingBox())!
    const card = expectCardOpen
      ? await page.locator('[data-thread-details-panel="inline"]').boundingBox()
      : null
    return { canvas, welcome, heading, composer, card }
  }

  const toggle = page.getByRole("button", { name: "Toggle thread details" })
  await expect(toggle).toBeVisible()

  const initial = await measure(true)
  expect(initial.card).not.toBeNull()
  const canvasCenter = initial.canvas.x + initial.canvas.width / 2
  const welcomeCenter = initial.welcome.x + initial.welcome.width / 2
  expect(Math.abs(welcomeCenter - canvasCenter)).toBeLessThanOrEqual(1.5)
  expect(initial.card!.x - (initial.welcome.x + initial.welcome.width)).toBeGreaterThanOrEqual(12)

  // Close inline details card
  await toggle.click()
  await expect(page.locator('[data-thread-details-panel="inline"]')).toHaveCount(0)
  const closed = await measure(false)
  expect(Math.abs(closed.welcome.x - initial.welcome.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(closed.welcome.y - initial.welcome.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(closed.welcome.width - initial.welcome.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(closed.heading.x - initial.heading.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(closed.composer.y - initial.composer.y)).toBeLessThanOrEqual(1)

  // Re-open inline details card
  await toggle.click()
  await expect(page.locator('[data-thread-details-panel="inline"]')).toBeVisible()
  const reopened = await measure(true)
  expect(Math.abs(reopened.welcome.x - initial.welcome.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(reopened.welcome.y - initial.welcome.y)).toBeLessThanOrEqual(1)
  expect(reopened.card!.x - (reopened.welcome.x + reopened.welcome.width)).toBeGreaterThanOrEqual(12)

  // Verify narrow inline boundary (1160x768) still clears the 272px card by >= 12px and shifts <= 1px
  await page.setViewportSize({ width: 1160, height: 768 })
  await expect
    .poll(async () => Math.round((await page.locator("[data-chat-canvas]").boundingBox())?.width ?? 0))
    .toBe(1160 - 226)
  const narrowOpen = await measure(true)
  expect(narrowOpen.card).not.toBeNull()
  expect(narrowOpen.card!.x - (narrowOpen.welcome.x + narrowOpen.welcome.width)).toBeGreaterThanOrEqual(11.5)
  await toggle.click()
  await expect(page.locator('[data-thread-details-panel="inline"]')).toHaveCount(0)
  const narrowClosed = await measure(false)
  expect(Math.abs(narrowClosed.welcome.x - narrowOpen.welcome.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(narrowClosed.welcome.width - narrowOpen.welcome.width)).toBeLessThanOrEqual(1)

  // Verify app is dark-only with no theme toggle
  await expect(page.getByTitle(/Switch to (light|dark) mode/)).toHaveCount(0)
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
    .toBe("dark")
})

test("populated Code thread stays stationary when toggling inline thread details", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const createdAt = "2026-01-01T00:00:00.000Z"
  const thread = {
    id: "code-populated",
    title: "Populated Code Thread",
    usageTelemetry: {
      usedTokens: 100,
      maxTokens: 100,
      inputTokens: 77,
      cacheReadTokens: 23,
      cacheWriteTokens: 0,
      outputTokens: 5,
      cacheHitRatio: 0.23,
    },
    space: "code",
    selectedBankIds: [],
    createdAt,
    updatedAt: createdAt,
    messages: [
      { id: "u1", role: "user", content: "Check the layout.", parts: [], createdAt },
      { id: "a1", role: "assistant", content: "Layout stays centered.", parts: [], createdAt },
    ],
  }
  await page.route("**/api/threads?archived=1", (route) => route.fulfill({ json: { threads: [thread] } }))
  await page.route("**/api/threads/code-populated", (route) => route.fulfill({ json: thread }))
  await page.route("**/api/workspace/git*", (route) =>
    route.fulfill({ json: { isGitRepo: false, branch: null, added: 0, removed: 0, files: [] } })
  )

  await page.goto("/", { waitUntil: "domcontentloaded" })
  await page.getByRole("tab", { name: "Code", exact: true }).click()
  await expect(page.getByText("Layout stays centered.")).toBeVisible()

  const toggle = page.getByRole("button", { name: "Toggle thread details" })
  const lane = page.locator("[data-chat-canvas] .chat-content-lane")
  await expect(page.locator('[data-thread-details-panel="inline"]')).toBeVisible()
  const badge = page.getByTitle("Prompt cache hit rate across this thread")
  await expect(badge).toHaveText("23% cache")
  expect((await badge.boundingBox())!.height).toBeLessThan(24)
  const openBox = (await lane.boundingBox())!

  await toggle.click()
  await expect(page.locator('[data-thread-details-panel="inline"]')).toHaveCount(0)
  const closedBox = (await lane.boundingBox())!

  expect(Math.abs(closedBox.x - openBox.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(closedBox.width - openBox.width)).toBeLessThanOrEqual(1)

  // At 806px the chat column is just below the maximum lane width plus margins.
  await page.setViewportSize({ width: 1032, height: 900 })
  await expect(page.locator("[data-chat-column]")).toHaveCSS("width", "806px")
  const composer = (await page.locator(".chat-composer-lane .chat-content-lane").boundingBox())!
  const timeline = page.locator(".messages-timeline-scroll")
  await expect(timeline).toHaveCSS("scrollbar-gutter", "stable both-edges")
  for (const height of ["100%", "200%"]) {
    await lane.evaluate((el, value) => (el.style.minHeight = value), height)
    const box = (await lane.boundingBox())!
    expect(Math.abs(box.x - composer.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(box.width - composer.width)).toBeLessThanOrEqual(1)
  }
})

test("G4: file explorer and diff files tree share the same clean layout without tree lines, search, and keyboard navigation", async ({
  page,
}) => {
  await page.route("**/api/threads?archived=1", (route) => route.fulfill({ json: { threads: [] } }))
  await page.route("**/api/workspace/tree*", (route) => {
    const url = new URL(route.request().url())
    const dir = url.searchParams.get("path") || "."
    if (dir === "." || dir === "") {
      return route.fulfill({
        json: {
          entries: [
            { name: "src", relativePath: "src", type: "dir" },
            { name: "README.md", relativePath: "README.md", type: "file", size: 128 },
          ],
        },
      })
    }
    if (dir === "src") {
      return route.fulfill({
        json: {
          entries: [{ name: "app", relativePath: "src/app", type: "dir" }],
        },
      })
    }
    if (dir === "src/app") {
      return route.fulfill({
        json: {
          entries: [{ name: "page.tsx", relativePath: "src/app/page.tsx", type: "file", size: 512 }],
        },
      })
    }
    return route.fulfill({ json: { entries: [] } })
  })
  await page.route("**/api/workspace/diff*", (route) =>
    route.fulfill({
      json: {
        isGitRepo: true,
        branch: "main",
        totalAdded: 4,
        totalRemoved: 1,
        files: [
          { path: "src/app/page.tsx", status: "modified", added: 3, removed: 1, binary: false },
          { path: "README.md", status: "added", added: 1, removed: 0, binary: false },
        ],
      },
    })
  )

  await page.goto("/", { waitUntil: "domcontentloaded" })
  await page.getByRole("tab", { name: "Code", exact: true }).click()
  await page.getByRole("button", { name: "Files", exact: true }).click()

  const firstDir = page.getByRole("treeitem", { name: "src" })
  const readme = page.getByRole("treeitem", { name: "README.md" })
  await expect(firstDir).toBeVisible()
  await expect(readme).toBeVisible()
  await expect(firstDir).toHaveAttribute("aria-level", "1")
  await expect(firstDir).not.toHaveAttribute("data-branch", /.+/)
  await expect(readme).not.toHaveAttribute("data-branch", /.+/)
  const explorerRowHeight = (await readme.boundingBox())!.height

  // Expand directory via keyboard ArrowRight (flattens src/app and reveals page.tsx)
  await firstDir.focus()
  await firstDir.press("ArrowRight")
  const childFile = page.getByRole("treeitem", { name: "page.tsx" })
  await expect(childFile).toBeVisible()
  await expect(childFile).toHaveAttribute("aria-level", "2")

  // Switch to Diff and open the Diff file tree — confirm identical tree look, search & keyboard behavior
  await page.getByTitle("Working Tree Diff (Ctrl+Shift+D)").click()
  await page.getByRole("button", { name: "Show file tree" }).click()
  const diffTree = page.getByRole("tree", { name: "Changed files" })
  await expect(diffTree).toBeVisible()
  const diffDir = diffTree.getByRole("treeitem", { name: "src/app" })
  const diffPage = diffTree.getByRole("treeitem", { name: /page\.tsx/ })
  const diffReadme = diffTree.getByRole("treeitem", { name: /README\.md/ })
  await expect(diffDir).toHaveAttribute("aria-level", "1")
  await expect(diffPage).toHaveAttribute("aria-level", "2")
  await expect(diffReadme).toHaveAttribute("aria-level", "1")
  await expect(diffDir).not.toHaveAttribute("data-branch", /.+/)
  expect(Math.abs((await diffReadme.boundingBox())!.height - explorerRowHeight)).toBeLessThanOrEqual(1)

  // Keyboard ArrowLeft collapses expanded directory in Diff tree just like File Explorer
  await diffDir.focus()
  await diffDir.press("ArrowLeft")
  await expect(diffPage).toHaveCount(0)
  await diffDir.press("ArrowRight")
  await expect(diffPage).toBeVisible()

  // Right-click context menu renders inside the viewport (portaled out of CSS-contained panel)
  await diffReadme.click({ button: "right" })
  const menu = page.getByRole("menu")
  await expect(menu).toBeVisible()
  const menuBox = (await menu.boundingBox())!
  const viewport = page.viewportSize()!
  expect(menuBox.x).toBeGreaterThanOrEqual(0)
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(viewport.width)
  expect(menuBox.y).toBeGreaterThanOrEqual(0)
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(viewport.height)
  await page.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)

  // Pressing Enter on toolbar Refresh button refreshes instead of selecting the focused tree row
  let diffRequests = 0
  await page.route("**/api/workspace/diff*", (route) => {
    diffRequests++
    return route.fulfill({
      json: {
        isGitRepo: true,
        branch: "main",
        totalAdded: 4,
        totalRemoved: 1,
        files: [
          { path: "src/app/page.tsx", status: "modified", added: 3, removed: 1, binary: false },
          { path: "README.md", status: "added", added: 1, removed: 0, binary: false },
        ],
      },
    })
  })
  const refreshBtn = page.getByRole("button", { name: "Refresh changed files" })
  await refreshBtn.focus()
  await refreshBtn.press("Enter")
  await expect.poll(() => diffRequests).toBeGreaterThanOrEqual(1)

  // Collapsing all folders then selecting a compacted folder via search expands the full chain
  await page.getByRole("button", { name: "Collapse all folders" }).click()
  await expect(diffPage).toHaveCount(0)
  const diffSearch = page.getByRole("searchbox", { name: "Search changed files" })
  await diffSearch.fill("src")
  await diffTree.getByRole("treeitem", { name: "src", exact: true }).click()
  await expect(diffSearch).toHaveValue("")
  await expect(diffTree.getByRole("treeitem", { name: "src/app" })).toHaveAttribute("aria-expanded", "true")
  await expect(diffPage).toBeVisible()

  // Inline search filters changed files identically to File Explorer
  await diffSearch.fill("README")
  await expect(diffTree.getByRole("treeitem", { name: /README\.md/ })).toBeVisible()
  await expect(diffTree.getByRole("treeitem", { name: /page\.tsx/ })).toHaveCount(0)
})

test("G6: Settings frame stays identical across tabs, preserves drafts, opens provider detail and saves preferences", async ({
  page,
}) => {
  const prefUpdates: Array<Record<string, unknown>> = []
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "POST" || route.request().method() === "PATCH") {
      prefUpdates.push(route.request().postDataJSON() as Record<string, unknown>)
    }
    const response = await route.fetch()
    return route.fulfill({ response })
  })
  await page.setViewportSize({ width: 1350, height: 870 })
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await page.evaluate(() => document.fonts.ready)

  await page.getByRole("button", { name: "Settings", exact: true }).first().click()
  const region = page.getByRole("region", { name: "Settings" })
  const header = region.locator("header")
  const closeBtn = region.getByRole("button", { name: "Close settings" })
  await expect(region).toBeVisible()

  const snap = async () => {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    )
    const scrollPane = region.locator("[data-settings-scroll-pane]")
    const overflow = await scrollPane.evaluate((el) => el.scrollWidth - el.clientWidth)
    return {
      region: (await region.boundingBox())!,
      header: (await header.boundingBox())!,
      close: (await closeBtn.boundingBox())!,
      overflow,
    }
  }

  const providersBox = await snap()
  expect(providersBox.overflow).toBeLessThanOrEqual(1)

  // Open a provider detail and return
  await region.getByRole("button", { name: /OpenAI/ }).click()
  await expect(region.getByRole("button", { name: "All providers" })).toBeVisible()
  const detailBox = await snap()
  expect(Math.abs(detailBox.region.width - providersBox.region.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(detailBox.region.height - providersBox.region.height)).toBeLessThanOrEqual(1)
  await region.getByRole("button", { name: "All providers" }).click()
  await expect(region.getByRole("searchbox", { name: "Search providers" })).toBeVisible()

  // Switch to Local Models, verify frame stability and enter unsaved drafts
  await region.getByRole("button", { name: "Local Models" }).first().click()
  const ollamaBox = await snap()
  expect(Math.abs(ollamaBox.region.x - providersBox.region.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(ollamaBox.region.y - providersBox.region.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(ollamaBox.region.width - providersBox.region.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(ollamaBox.region.height - providersBox.region.height)).toBeLessThanOrEqual(1)
  expect(Math.abs(ollamaBox.close.x - providersBox.close.x)).toBeLessThanOrEqual(1)
  expect(ollamaBox.overflow).toBeLessThanOrEqual(1)

  await region.getByRole("textbox", { name: "Model name" }).fill("qwen3:8b")
  await region.getByRole("button", { name: "64K", exact: true }).click()

  // Switch to Workspace & Cache, verify frame stability and save preferences
  await region.getByRole("button", { name: "Workspace & Cache" }).first().click()
  const workspaceBox = await snap()
  expect(Math.abs(workspaceBox.region.width - providersBox.region.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(workspaceBox.region.height - providersBox.region.height)).toBeLessThanOrEqual(1)
  expect(Math.abs(workspaceBox.header.height - providersBox.header.height)).toBeLessThanOrEqual(1)
  expect(workspaceBox.overflow).toBeLessThanOrEqual(1)

  await region.getByRole("button", { name: /Allow edits/ }).click()
  await region.getByRole("button", { name: /Extended/ }).click()

  // Return to Local Models and confirm unsaved model draft survived without auto-saving
  await region.getByRole("button", { name: "Local Models" }).first().click()
  await expect(region.getByRole("textbox", { name: "Model name" })).toHaveValue("qwen3:8b")

  // Verify exact stored preference values were dispatched
  expect(prefUpdates.some((u) => u.ollamaNumCtx === 65536)).toBe(true)
  expect(prefUpdates.some((u) => u.approvalPolicy === "auto-edits")).toBe(true)
  expect(prefUpdates.some((u) => u.cacheRetention === "long")).toBe(true)

  // Verify mobile layout (390x844) stays stable across tabs with no horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 })
  const mobileOllama = await snap()
  expect(mobileOllama.overflow).toBeLessThanOrEqual(1)
  await region.getByRole("button", { name: "Workspace & Cache" }).first().click()
  const mobileWorkspace = await snap()
  expect(Math.abs(mobileWorkspace.region.width - mobileOllama.region.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(mobileWorkspace.region.height - mobileOllama.region.height)).toBeLessThanOrEqual(1)
  expect(mobileWorkspace.overflow).toBeLessThanOrEqual(1)
})
