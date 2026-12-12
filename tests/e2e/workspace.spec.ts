import { test, expect } from "@playwright/test"

test.beforeEach(async ({ page }) => {
  await page.route("**/api/models*", (route) => route.fulfill({ json: { data: [] } }))
  await page.route("**/api/agents*", (route) => route.fulfill({ json: { agents: [] } }))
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
