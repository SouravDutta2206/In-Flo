import { expect, test } from "@playwright/test"

test("a reattached stream paints live deltas before completion without losing the draft", async ({
  page,
}) => {
  const id = "streaming-fixture"
  const thread = {
    id,
    title: "Live stream",
    space: "chat",
    projectId: null,
    workspacePath: null,
    selectedBankIds: [],
    pinned: false,
    archived: false,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    messages: [],
  }
  await page.route("**/api/threads?archived=1", (route) => route.fulfill({ json: { threads: [thread] } }))
  await page.route("**/api/threads/" + id, (route) => route.fulfill({ json: thread }))
  await page.route("**/api/models*", (route) => route.fulfill({ json: { data: [] } }))
  await page.route("**/api/agents*", (route) => route.fulfill({ json: { agents: [] } }))
  const snapshot = {
    type: "snapshot",
    threads: [{ threadId: id, runId: "live", status: "running", agentId: "builtin", queuedCount: 0 }],
  }
  await page.route("**/api/runs/status", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: "retry: 60000\ndata: " + JSON.stringify(snapshot) + "\n\n",
    })
  )
  // Keep the SSE response open so final-message reconciliation cannot mask a missing live update.
  await page.addInitScript((threadId) => {
    const fetchOriginal = window.fetch.bind(window)
    window.fetch = (input, init) => {
      if (!String(input).includes("/api/threads/" + threadId + "/runs/stream"))
        return fetchOriginal(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (event: unknown) =>
            controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"))
          send({ type: "run_started", runId: "live", messageId: "assistant-live" })
          send({ type: "text_delta", delta: "First" })
          window.addEventListener(
            "append-output",
            () => {
              send({ type: "text_delta", delta: " second" })
              send({ type: "text_delta", delta: " third" })
            },
            { once: true }
          )
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }))
    }
  }, id)
  await page.goto("/", { waitUntil: "domcontentloaded" })
  const row = page.locator('[data-message-id="assistant-live"]')
  await expect(row).toContainText("First", { timeout: 15000 })
  const editor = page.getByRole("textbox", { name: "Message", exact: true })
  await editor.fill("unfinished draft")
  await page.evaluate(() => window.dispatchEvent(new Event("append-output")))
  await expect(row).toContainText("First second third")
  await expect(editor).toContainText("unfinished draft")
})
