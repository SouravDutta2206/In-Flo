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

test("G3: assistant message renders cleanly and queued follow-up turns support editing and removal", async ({
  page,
}) => {
  const id = "queue-fixture"
  const thread = {
    id,
    title: "Queue controls",
    space: "chat",
    projectId: null,
    workspacePath: null,
    selectedBankIds: [],
    pinned: false,
    archived: false,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    messages: [
      {
        id: "u1",
        role: "user",
        content: "Initial prompt",
        parts: [],
        createdAt: "2026-01-01",
      },
      {
        id: "a1",
        role: "assistant",
        content: "First assistant response.",
        parts: [],
        createdAt: "2026-01-01",
      },
    ],
    queuedMessages: [
      {
        id: "q1",
        threadId: id,
        position: 1,
        content: "Original queued prompt",
        status: "queued",
        createdAt: "2026-01-01",
      },
    ],
    queueHeld: false,
  }
  let editedContent = ""
  let deletedId = ""
  await page.route("**/api/threads?archived=1", (route) => route.fulfill({ json: { threads: [thread] } }))
  await page.route("**/api/threads/" + id, (route) => route.fulfill({ json: thread }))
  await page.route("**/api/models*", (route) => route.fulfill({ json: { data: [] } }))
  await page.route("**/api/agents*", (route) => route.fulfill({ json: { agents: [] } }))
  await page.route("**/api/threads/" + id + "/queue/q1", async (route) => {
    const method = route.request().method()
    if (method === "PATCH") {
      const body = route.request().postDataJSON() as { content: string }
      editedContent = body.content
      return route.fulfill({
        json: {
          queued: [{ ...thread.queuedMessages[0], content: body.content }],
          queueHeld: false,
        },
      })
    }
    if (method === "DELETE") {
      deletedId = "q1"
      return route.fulfill({ json: { queued: [], queueHeld: false } })
    }
    return route.continue()
  })

  await page.goto("/", { waitUntil: "domcontentloaded" })
  const assistantRow = page.locator('[data-message-id="a1"]')
  await expect(assistantRow).toContainText("First assistant response.")
  await expect(assistantRow).not.toContainText("In-Flo")

  await expect(page.getByText("Original queued prompt")).toBeVisible()
  await page.getByRole("button", { name: "Edit queued message" }).click()
  const editBox = page.getByLabel("Edit queued message")
  await expect(editBox).toContainText("Original queued prompt")
  await editBox.click()
  await editBox.press("ControlOrMeta+a")
  await editBox.press("Backspace")
  await editBox.fill("Updated queued prompt")
  await editBox.press("Enter")
  await expect(page.getByText("Updated queued prompt")).toBeVisible()
  expect(editedContent).toBe("Updated queued prompt")

  await page.getByRole("button", { name: "Remove queued message" }).click()
  await expect(page.getByText("Updated queued prompt")).toHaveCount(0)
  expect(deletedId).toBe("q1")
})
