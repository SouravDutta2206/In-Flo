import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import type { DispatchTurnParams } from "@/server/agent/runs/run-contracts"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-durable-transcript-"))
process.env.INFLO_DATA_DIR = dir
process.env.INFLO_EMBED_OFFLINE = "1"
delete process.env.INFLO_ATTACHMENTS_DIR

const db = await import("@/server/db")
const { getRunManager } = await import("@/server/agent/runs/run-manager")
const { BuiltinPiBackend } = await import("@/server/agent/builtin/builtin-backend")
const { registerBackendResolver } = await import("@/server/agent/backend")
const { Agent } = await import("@/server/agent/engine")
const { resolveUserAnswers, steerRun } = await import("@/server/agent/interactions/run-interactions")
const { createCheckpointHooks, rollbackThreadToOrdinal } = await import("@/server/agent/recovery/checkpoints")
const { projectTranscriptEntries, TEXT_ONLY_PROJECTION } =
  await import("@/server/agent/builtin/transcript/projection")
const backend = new BuiltinPiBackend()
const manager = getRunManager()
registerBackendResolver((id) => (id === backend.id ? backend : null))

test.after(() => {
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true })
})

function turn(threadId: string, userContent: string): DispatchTurnParams {
  return {
    threadId,
    userContent,
    modelId: "mock-durable",
    provider: "ollama",
    space: "chat",
    enabledToolGroups: [],
    approvalPolicy: "ask",
    workspacePath: null,
    selectedDocumentBanks: [],
    attachedFiles: [],
  }
}

async function start(params: DispatchTurnParams) {
  const result = await manager.dispatchTurn(params)
  assert.equal(result.status, "started")
  return result.liveRun
}

function done(content: string) {
  return Response.json({
    model: "mock-served-model",
    message: { role: "assistant", content },
    done: true,
    prompt_eval_count: 12,
    prompt_eval_cached_count: 2,
    eval_count: 3,
  })
}

function toolCall(name: string, args: object) {
  return Response.json({
    message: {
      role: "assistant",
      tool_calls: [{ id: "call-retained", function: { name, arguments: args } }],
    },
    done: true,
    prompt_eval_count: 12,
    eval_count: 3,
  })
}

function mockChat(t: TestContext, reply: (n: number) => Response) {
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion", "tools"] })
    assert.ok(url.endsWith("/api/chat"), url)
    requests.push(JSON.parse(String(init.body)))
    return reply(requests.length)
  })
  return requests
}

function entries(threadId: string) {
  const session = db.getAgentSession(threadId, backend.id)
  assert.ok(session)
  return db.listTranscriptEntries(threadId, session.id)
}

test("partial replies and completed tools survive failed turns, and output-free turns are omitted", async (t) => {
  const threadId = db.createThread().id
  const requests = mockChat(t, (n) => {
    if (n === 1)
      return new Response('{"message":{"content":"visible fragment"}}\n{"error":"mock interrupted"}\n')
    if (n === 2) return toolCall("thread_search", { query: "with-tool" })
    if (n === 3 || n === 4) return Response.json({ error: "mock interrupted" })
    return done("next answer")
  })

  for (const prompt of ["partial turn", "with-tool", "hidden failed prompt"]) {
    const run = await start(turn(threadId, prompt))
    await run.done
    assert.equal(run.status, "failed")
    assert.equal(db.getRun(run.runId)?.failedBeforeOutput, prompt === "hidden failed prompt")
  }
  assert.equal(db.getAgentSession(threadId, backend.id)?.lastSyncedRunOrdinal, 2)
  const transcript = entries(threadId)
  assert.ok(transcript.some((entry) => entry.entryType === "tool_result"))
  const missing = transcript.find(
    (entry) => entry.entryType === "user_input" && entry.content.userText === "hidden failed prompt"
  )
  assert.ok(missing)
  assert.ok(
    transcript.some(
      (entry) => entry.entryType === "context_edit" && entry.content.targetEntryId === missing.id
    )
  )

  const next = await start(turn(threadId, "follow-up"))
  await next.done
  assert.equal(next.status, "completed")
  const projected = JSON.stringify(requests.at(-1))
  assert.match(projected, /partial turn/)
  assert.match(projected, /visible fragment/)
  assert.match(projected, /with-tool/)
  assert.ok(requests.at(-1)?.messages.some((message) => message.role === "tool"))
  assert.doesNotMatch(projected, /hidden failed prompt/)
  const usage = db.listRequestUsageForThread(threadId)
  assert.ok(usage.every((row) => /^[a-f0-9]{64}$/.test(row.prefixHash ?? "")))
  assert.notEqual(usage[1].prefixHash, usage[2].prefixHash)
  assert.deepEqual(
    usage.map((row) => row.stopReason),
    ["error", "toolUse", "error", "error", "stop"]
  )
  assert.deepEqual(
    db.listRequestUsageForRun(next.runId).map((row) => row.servedModel),
    ["mock-served-model"]
  )
})

test(
  "Deep Research persists the full report and accounts for every model request",
  { timeout: 10_000 },
  async (t) => {
    const threadId = db.createThread().id
    const requests = mockChat(t, (n) =>
      done(
        [
          "[]",
          '{"title":"Mock research plan","sub_questions":[{"question":"What is the finding?","source":"web"}]}',
          "Mock sub-agent finding.",
          "# Durable research report\n\nComplete evidence and conclusions.",
          "Follow-up answer.",
        ][n - 1]
      )
    )

    const research = await start({ ...turn(threadId, "Research a mock topic"), deepResearch: true })
    const question = Promise.withResolvers<string>()
    const unsubscribe = manager.subscribeRunEvents(research, 0, ({ event }) => {
      if (event.type === "ask_user") question.resolve(event.requestId)
    })
    try {
      const requestId = await question.promise
      assert.equal(resolveUserAnswers(requestId, ["Technical depth", "Detailed"]), true)
      await research.done
    } finally {
      unsubscribe()
    }
    assert.equal(research.status, "completed")
    const report = entries(threadId).find((entry) => entry.entryType === "research_result")
    assert.ok(report)
    assert.match(report.content.reportText, /Complete evidence and conclusions/)
    assert.equal(report.content.planTitle, "Mock research plan")
    assert.deepEqual(report.content.clarifications, ["Technical depth", "Detailed"])
    const usage = db.listRequestUsageForRun(research.runId)
    assert.equal(usage.length, 4)
    assert.ok(usage.every((row) => row.prefixHash))
    assert.ok(
      usage.every(
        (row) =>
          row.purpose === "research" && row.inputTokens === 10 && row.servedModel === "mock-served-model"
      )
    )
    assert.equal(db.getRun(research.runId)?.inputTokens, 40)
    assert.equal(db.getRun(research.runId)?.outputTokens, 12)

    const next = await start(turn(threadId, "Continue from the findings"))
    await next.done
    assert.match(JSON.stringify(requests.at(-1)), /Complete evidence and conclusions/)
  }
)

test("Git rollback removes later transcript and usage rows while preserving tool structure and baseline", async (t) => {
  const workspacePath = fs.mkdtempSync(path.join(dir, "git-"))
  const file = path.join(workspacePath, "sample.txt")
  fs.writeFileSync(file, "baseline contents")
  execFileSync("git", ["init"], { cwd: workspacePath, stdio: "ignore" })
  execFileSync("git", ["add", "-A"], { cwd: workspacePath, stdio: "ignore" })
  execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"],
    {
      cwd: workspacePath,
      stdio: "ignore",
    }
  )
  const threadId = db.createThread({ space: "code", workspacePath }).id
  const hooks = createCheckpointHooks()
  manager.registerCheckpointHooks(hooks)
  mockChat(t, (n) => (n === 1 ? toolCall("read_file", { path: "sample.txt" }) : done(`Answer ${n}`)))
  const runs = []
  for (const ordinal of [1, 2, 3]) {
    const run = await start({ ...turn(threadId, `workspace turn ${ordinal}`), space: "code", workspacePath })
    await run.done
    assert.equal(run.status, "completed")
    runs.push(run.runId)
    fs.writeFileSync(file, `changed after turn ${ordinal}`)
  }
  const retained = entries(threadId).filter((entry) => entry.runOrdinal === 1)
  assert.ok(retained.some((entry) => entry.entryType === "system_baseline"))
  assert.ok(
    retained.some(
      (entry) =>
        entry.entryType === "assistant_message" &&
        entry.content.message.content.some((block) => block.type === "toolCall")
    )
  )
  assert.ok(retained.some((entry) => entry.entryType === "tool_result"))

  await rollbackThreadToOrdinal(threadId, 1)
  assert.equal(fs.readFileSync(file, "utf8"), "baseline contents")
  assert.deepEqual(entries(threadId), retained)
  const projected = projectTranscriptEntries(retained, TEXT_ONLY_PROJECTION)
  assert.ok(
    projected.providerMessages.some(
      (message) => message.role === "toolResult" && message.toolCallId === "call-retained"
    )
  )
  assert.equal(db.listRequestUsageForRun(runs[0]).length, 2)
  assert.deepEqual(db.listRequestUsageForRun(runs[1]), [])
  assert.deepEqual(db.listRequestUsageForRun(runs[2]), [])
})

test("ephemeral turns use run-specific provider session IDs and skip persistence", async (t) => {
  mockChat(t, () => done("ephemeral answer"))
  const sessionIds: Array<string | undefined> = []
  const prompt = Agent.prototype.prompt
  t.mock.method(
    Agent.prototype,
    "prompt",
    function (this: InstanceType<typeof Agent>, ...args: Parameters<typeof prompt>) {
      sessionIds.push(this.sessionId)
      return prompt.apply(this, args)
    }
  )
  const runs = []
  for (const content of ["first ephemeral prompt", "second ephemeral prompt"]) {
    const run = await start({ ...turn("ephemeral", content), ephemeral: true })
    await run.done
    assert.equal(run.status, "completed")
    runs.push(run)
    assert.equal(db.getRun(run.runId), null)
  }
  assert.deepEqual(
    sessionIds,
    runs.map((run) => `ephemeral:${run.runId}`)
  )
  assert.equal(db.getAgentSession("ephemeral", backend.id), null)
  assert.deepEqual(db.listRequestUsageForThread("ephemeral"), [])
})

const { loadWorkspaceProjectInstructions } = await import("../instructions")
const { computeCacheWaste } = await import("../usage/cache-stats")
const { resolveBuiltinSlashCommand } = await import("../slash-commands")

test("Code persists only changed project sections and removes deleted instructions", async (t) => {
  const workspacePath = fs.mkdtempSync(path.join(dir, "instructions-"))
  const file = path.join(workspacePath, "AGENTS.md")
  const threadId = db.createThread({ space: "code", workspacePath }).id
  const requests = mockChat(t, () => done("ok"))
  for (const body of ["First rule", "Second rule", null, null]) {
    if (body) fs.writeFileSync(file, body)
    else fs.rmSync(file, { force: true })
    const run = await start({ ...turn(threadId, "go"), space: "code", workspacePath })
    await run.done
    assert.equal(run.status, "completed")
  }
  const transcript = entries(threadId)
  const baseline = transcript.find((e) => e.entryType === "system_baseline")
  assert.equal(baseline?.content.content, "")
  assert.deepEqual(Object.keys(baseline?.content.sections ?? {}), [
    "identity",
    "interaction",
    "space",
    "capabilities",
    "project_instructions",
    "runtime_info",
  ])
  const patches = transcript.filter((e) => e.entryType === "system_patch").map((e) => e.content.sections)
  assert.deepEqual(patches, [
    { project_instructions: "## Workspace project instructions (AGENTS.md)\nSecond rule" },
    { project_instructions: null },
  ])
  assert.match(requests[1].messages[0].content, /Second rule/)
  assert.doesNotMatch(requests[2].messages[0].content, /Second rule|First rule/)
})

test("workspace instructions reject malformed UTF-8 and cap the prefix at a character boundary", () => {
  const root = fs.mkdtempSync(path.join(dir, "bounded-"))
  const file = path.join(root, "AGENTS.md")
  assert.equal(loadWorkspaceProjectInstructions(root), null)
  fs.writeFileSync(file, Buffer.from([255]))
  assert.equal(loadWorkspaceProjectInstructions(root), null)
  fs.writeFileSync(file, "a".repeat(15999) + "€hidden")
  const text = loadWorkspaceProjectInstructions(root)
  assert.ok(text)
  assert.ok(text.includes("a".repeat(15999)))
  assert.match(text, /truncated/)
  assert.doesNotMatch(text, /hidden|�/)
})
test("workspace instructions reject a symlink outside the workspace", (t) => {
  const root = fs.mkdtempSync(path.join(dir, "escape-"))
  const outside = path.join(dir, "outside.md")
  fs.writeFileSync(outside, "outside")
  try {
    fs.symlinkSync(outside, path.join(root, "AGENTS.md"), "file")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM")
      return t.skip("File symlinks require Windows privileges")
    throw error
  }
  assert.equal(loadWorkspaceProjectInstructions(root), null)
})

test("429 and 503 recover without resubmitting the user entry", async (t) => {
  const id = db.createThread().id
  const requests = mockChat(t, (n) =>
    n <= 2 ? Response.json({ error: "busy" }, { status: n === 1 ? 429 : 503 }) : done("recovered")
  )
  const run = await start(turn(id, "retry me"))
  await run.done
  assert.equal(run.status, "completed")
  assert.equal(requests.length, 3)
  assert.equal(entries(id).filter((e) => e.entryType === "user_input").length, 1)
  for (const request of requests) assert.equal(request.messages.filter((m) => m.role === "user").length, 1)
})
test("401, partial 503 and 503 after tool execution never retry", async (t) => {
  const requests = mockChat(t, (n) => {
    if (n === 1) return Response.json({ error: "unauthorized" }, { status: 401 })
    if (n === 2) return new Response('{"message":{"content":"already visible"}}\n{"error":"503 busy"}\n')
    if (n === 3) return toolCall("thread_search", { query: "hello" })
    return Response.json({ error: "503 busy" })
  })
  for (const expected of [1, 2, 4]) {
    const run = await start(turn(db.createThread().id, "fail"))
    await run.done
    assert.equal(run.status, "failed")
    assert.equal(requests.length, expected)
  }
})

test("usage stores the canonical Gemini provider", () => {
  const threadId = db.createThread().id
  db.recordRequestUsage({ threadId, provider: "google", purpose: "main", requestedModel: "gemini-test" })
  assert.equal(db.listRequestUsageForThread(threadId)[0].provider, "gemini")
})

test("cache waste uses reported reads, noise floor, compaction boundaries and paid rate", () => {
  const threadId = db.createThread().id
  const row = db.recordRequestUsage({
    threadId,
    purpose: "main",
    provider: "mock",
    requestedModel: "mock",
    inputTokens: 5000,
    costUsd: 1,
    cacheMissRateUsd: 0.0001,
  })
  const full = { ...row, createdAt: "01", inputTokens: 0, cacheReadTokens: 5000 }
  const miss = { ...row, createdAt: "03" }
  assert.equal(computeCacheWaste([row, row]).missCount, 0)
  assert.equal(computeCacheWaste([full, { ...miss, inputTokens: 1024, cacheReadTokens: 3976 }]).missCount, 0)
  assert.equal(computeCacheWaste([full, miss], ["02"]).missCount, 0)
  assert.equal(
    computeCacheWaste([full, { ...row, createdAt: "02", purpose: "compaction" }, miss]).missCount,
    0
  )
  const stats = computeCacheWaste([miss, full])
  assert.equal(stats.missedTokens, 5000)
  assert.equal(stats.missedCostUsd, 0.5)
  assert.equal(stats.cacheHitRatio, 0.5)
})

test("context describes projection while usage and telemetry count auxiliary work once", async (t) => {
  const threadId = db.createThread().id
  mockChat(t, () => done("answer"))
  await (
    await start(turn(threadId, "question"))
  ).done
  for (const purpose of ["retrieval", "compaction"] as const)
    db.recordRequestUsage({
      threadId,
      purpose,
      provider: "mock",
      requestedModel: "mock",
      inputTokens: 100,
      cacheWriteTokens: 5,
    })
  const telemetry = db.computeThreadUsageTelemetry(threadId, backend.id, db.listRunsForThread(threadId))
  assert.equal(telemetry.inputTokens, 210)
  assert.equal(telemetry.cacheWriteTokens, 10)
  const summary = async (name: string) => {
    const result = await resolveBuiltinSlashCommand({
      threadId,
      parsed: { name, rawName: name, args: "" },
      space: "chat",
      ephemeral: false,
      provider: "",
      modelId: "",
      attachedFiles: [],
      selectedDocumentBanks: [],
    })
    assert.equal(result?.kind, "command_handled")
    return result.message
  }
  const context = await summary("context")
  assert.match(context, /System \+ tools: .*Dialogue: .*Active messages:/)
  assert.doesNotMatch(context, /Recorded usage/)
  assert.match(
    await summary("usage"),
    /Recorded usage: 3 requests.*Input: 210.*Cache write: 10.*compaction: 105.*retrieval: 105/
  )
})

test("read tools overlap within a bound and any mutation serializes the whole batch", async (t) => {
  const workspacePath = fs.mkdtempSync(path.join(dir, "parallel-"))
  const id = db.createThread({ space: "code", workspacePath }).id
  const prompt = Agent.prototype.prompt
  let active = 0,
    peak = 0,
    calls = 0
  t.mock.method(
    Agent.prototype,
    "prompt",
    function (this: InstanceType<typeof Agent>, ...args: Parameters<typeof prompt>) {
      for (const tool of this.state.tools) {
        tool.execute = async () => {
          calls++
          peak = Math.max(peak, ++active)
          await new Promise((resolve) => setTimeout(resolve, 10))
          active--
          return { content: [{ type: "text", text: "ok" }], details: {} }
        }
      }
      return prompt.apply(this, args)
    }
  )
  let names: string[] = []
  const args: Record<string, object> = {
    list_dir: {},
    read_file: { path: "a" },
    write_file: { path: "a", content: "a" },
    edit_file: { path: "a", old_text: "a", new_text: "b" },
    run_command: { command: "echo ok" },
  }
  mockChat(t, (n) =>
    n % 2 === 0
      ? done("ok")
      : Response.json({
          message: {
            role: "assistant",
            tool_calls: names.map((name, i) => ({
              id: "tool-" + n + "-" + i,
              function: { name, arguments: args[name] },
            })),
          },
          done: true,
        })
  )
  for (const mutation of ["", "write_file", "edit_file", "run_command"]) {
    names = mutation
      ? ["list_dir", mutation, "read_file"]
      : ["list_dir", "read_file", "list_dir", "list_dir", "list_dir"]
    calls = peak = 0
    const run = await start({
      ...turn(id, "test tools"),
      space: "code",
      workspacePath,
      approvalPolicy: "auto-all",
    })
    await run.done
    assert.equal(run.status, "completed")
    assert.equal(calls, names.length)
    assert.equal(peak, mutation ? 1 : 4)
  }
})

test("failed-before-output run omits delivered steering messages from subsequent requests", async (t) => {
  const id = db.createThread().id
  let steered = false
  const requests = mockChat(t, (n) => {
    if (n === 1) {
      const liveId = db.listRunsForThread(id).at(-1)?.id
      if (!steered && liveId) {
        steered = true
        void steerRun(liveId, { content: "STEER_LEAK_CHECK" })
      }
      return done("")
    }
    if (n === 2) return Response.json({ error: "hard provider failure" }, { status: 400 })
    return done("follow ok")
  })
  const first = await start(turn(id, "MAIN_PROMPT"))
  await first.done
  assert.equal(steered, true)
  assert.equal(first.status, "failed")
  const next = await start(turn(id, "FOLLOW_UP"))
  await next.done
  assert.equal(next.status, "completed")
  const followPayload = JSON.stringify(requests.at(-1)?.messages ?? [])
  assert.match(followPayload, /FOLLOW_UP/)
  assert.doesNotMatch(followPayload, /MAIN_PROMPT/)
  assert.doesNotMatch(followPayload, /STEER_LEAK_CHECK/)
})

test("overflow after visible partial output preserves partial text without continuation crash", async (t) => {
  const id = db.createThread().id
  const sessionId = db.getOrCreateAgentSession({
    threadId: id,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  }).id
  db.appendTranscriptEntry({
    threadId: id,
    sessionId,
    runOrdinal: 1,
    entryType: "user_input",
    content: { userText: "seed", renderedText: "seed" },
  })
  db.appendTranscriptEntry({
    threadId: id,
    sessionId,
    runOrdinal: 1,
    entryType: "assistant_message",
    content: {
      message: {
        role: "assistant",
        api: "ollama-chat",
        provider: "ollama",
        model: "mock-durable",
        timestamp: 1,
        stopReason: "stop",
        usage: {
          input: 100,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 200,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [{ type: "text", text: "history ".repeat(2000) }],
      },
    },
  })
  const enc = new TextEncoder()
  mockChat(
    t,
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              enc.encode(JSON.stringify({ message: { content: "PARTIAL_STREAM" }, done: false }) + "\n")
            )
            controller.enqueue(enc.encode(JSON.stringify({ error: "context length exceeded" }) + "\n"))
            controller.close()
          },
        })
      )
  )
  const run = await start(turn(id, "CURRENT_OVERFLOW"))
  await run.done
  assert.equal(run.status, "failed")
  const persistedRun = db.getRun(run.runId)
  assert.doesNotMatch(persistedRun?.errorMessage ?? "", /Cannot continue from message role: assistant/)
  assert.match(persistedRun?.errorMessage ?? "", /context length exceeded/i)
})

test("computeCacheWaste resets continuity when switching models on the same provider", () => {
  const base = {
    id: "u1",
    threadId: "t1",
    sessionId: null,
    runId: null,
    runOrdinal: 1,
    requestSequence: 1,
    purpose: "main" as const,
    provider: "anthropic",
    requestedModel: "claude-a",
    servedModel: "claude-a",
    inputTokens: 1000,
    outputTokens: 50,
    cacheReadTokens: 4000,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    cacheMissRateUsd: 0.000003,
    stopReason: "stop",
    prefixHash: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  }
  const stats = computeCacheWaste([
    base,
    {
      ...base,
      id: "u2",
      requestSequence: 2,
      requestedModel: "claude-b",
      servedModel: "claude-b",
      inputTokens: 5000,
      cacheReadTokens: 0,
      createdAt: "2026-01-01T00:01:00.000Z",
    },
  ])
  assert.equal(stats.missCount, 0)
  assert.equal(stats.missedTokens, 0)
})

test("a retained partial turn gets only the ACP delta, which survives the next built-in turn", async (t) => {
  const { createContextHandoffHooks } = await import("@/server/agent/recovery/handoff")
  const { renderTranscriptEntryForCompaction } = await import("@/server/agent/builtin/compaction/compaction")
  manager.registerHandoffHooks(createContextHandoffHooks())
  const threadId = db.createThread().id
  const requests = mockChat(t, (n) =>
    n === 1
      ? toolCall("thread_search", { query: "original-query" })
      : n === 2
        ? Response.json({ error: "mock interrupted" })
        : done("answer")
  )
  const first = await start(turn(threadId, "original-turn"))
  await first.done
  assert.equal(first.status, "failed")
  const external = db.createRun({
    threadId,
    agentId: "acp:opencode",
    provider: "acp",
    model: "mock",
    status: "completed",
  })
  db.addMessage(threadId, {
    role: "assistant",
    content: "external-result",
    agentId: external.agentId,
    runId: external.id,
    parts: [{ type: "text", text: "external-result" }],
  })
  for (const prompt of ["return-turn", "next-turn"]) {
    const run = await start(turn(threadId, prompt))
    await run.done
    assert.equal(run.status, "completed")
    const request = JSON.stringify(requests.at(-1))
    assert.equal(request.split("original-turn").length, 2)
    assert.equal(request.split("external-result").length, 2)
  }
  const input = entries(threadId).find((e) => e.runOrdinal === 3 && e.entryType === "user_input")
  assert.ok(input?.entryType === "user_input")
  assert.equal(input.content.userText, "return-turn")
  assert.match(input.content.renderedText, /delta_since_target_last_seen.*Covered turns: 2\./)
  assert.match(renderTranscriptEntryForCompaction(input), /^USER:\nreturn-turn[\s\S]*external-result/)
})

test("database upgrade migrates legacy builtin_transcript_json before dropping old columns", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { initializeDatabase } = await import("@/server/db/schema/initialize")
  const legacyPath = path.join(dir, "legacy-upgrade.db")
  const legacyDb = new DatabaseSync(legacyPath)
  try {
    legacyDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE agent_sessions (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, driver_kind TEXT NOT NULL,
        native_session_id TEXT, workspace_path TEXT, status TEXT NOT NULL DEFAULT 'idle',
        last_synced_message_id TEXT, last_synced_run_ordinal INTEGER NOT NULL DEFAULT 0,
        negotiated_capabilities_json TEXT, config_options_json TEXT, context_usage_json TEXT,
        builtin_transcript_json TEXT, builtin_system_date TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `)
    const legacyTranscript = [
      { role: "system", content: "Old system prompt", timestamp: 1 },
      { role: "user", content: "Legacy question", timestamp: 2 },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "deep thought", thinkingSignature: "sig-1" },
          { type: "text", text: "Legacy answer" },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        stopReason: "stop",
        timestamp: 3,
      },
    ]
    legacyDb
      .prepare(
        "INSERT INTO threads (id, title, created_at, updated_at) VALUES ('t-old', 'Old', '2026-01-01', '2026-01-01')"
      )
      .run()
    legacyDb
      .prepare(
        `INSERT INTO agent_sessions
         (id, thread_id, agent_id, driver_kind, last_synced_run_ordinal, builtin_transcript_json, builtin_system_date, created_at, updated_at)
         VALUES ('s-old', 't-old', 'builtin', 'builtin', 2, ?, '2026-01-01', '2026-01-01', '2026-01-01')`
      )
      .run(JSON.stringify(legacyTranscript))

    initializeDatabase(legacyDb)
    // Repeat initialization to verify idempotency.
    initializeDatabase(legacyDb)

    const cols = (legacyDb.prepare("PRAGMA table_info(agent_sessions)").all() as Array<{ name: string }>).map(
      (c) => c.name
    )
    assert.equal(cols.includes("builtin_transcript_json"), false)
    assert.equal(cols.includes("builtin_system_date"), false)

    const migrated = legacyDb
      .prepare(
        "SELECT sequence, entry_type, role, content_json FROM agent_transcript_entries WHERE thread_id = 't-old' ORDER BY sequence"
      )
      .all() as Array<{ sequence: number; entry_type: string; role: string; content_json: string }>
    assert.deepEqual(
      migrated.map((r) => r.entry_type),
      ["system_baseline", "user_input", "assistant_message"]
    )
    assert.equal(JSON.parse(migrated[0].content_json).systemDate, "2026-01-01")
    assert.equal(JSON.parse(migrated[1].content_json).userText, "Legacy question")
    assert.equal(JSON.parse(migrated[2].content_json).message.content[0].thinkingSignature, "sig-1")
  } finally {
    legacyDb.close()
  }
})

test("live and SQLite transcripts stay replay-equivalent for out-of-order parallel tools and tool-group patches", async (t) => {
  const workspacePath = fs.mkdtempSync(path.join(dir, "replay-equiv-"))
  fs.writeFileSync(path.join(workspacePath, "slow.txt"), "slow")
  fs.writeFileSync(path.join(workspacePath, "fast.txt"), "fast")
  const threadId = db.createThread({ space: "code", workspacePath }).id

  const prompt = Agent.prototype.prompt
  t.mock.method(
    Agent.prototype,
    "prompt",
    function (this: InstanceType<typeof Agent>, ...args: Parameters<typeof prompt>) {
      for (const tool of this.state.tools) {
        if (tool.name !== "read_file") continue
        const exec = tool.execute
        tool.execute = async (id, params, signal, onUpdate) => {
          const p = String((params as { path?: string }).path ?? "")
          await new Promise((resolve) => setTimeout(resolve, p.includes("slow") ? 45 : 5))
          return exec(id, params, signal, onUpdate)
        }
      }
      return prompt.apply(this, args)
    }
  )

  let call = 0
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/api/show")) {
      return Response.json({
        capabilities: call >= 2 ? ["completion", "tools", "vision"] : ["completion", "tools"],
      })
    }
    call += 1
    if (call === 1) {
      return Response.json({
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            { function: { name: "read_file", arguments: { path: "slow.txt" } } },
            { function: { name: "read_file", arguments: { path: "fast.txt" } } },
          ],
        },
        done: true,
      })
    }
    return done("done")
  })

  const first = await start({
    ...turn(threadId, "read both"),
    modelId: "mock-text-only",
    space: "code",
    workspacePath,
  })
  await first.done
  assert.equal(first.status, "completed")

  const second = await start({
    ...turn(threadId, "now with vision"),
    modelId: "mock-vision",
    space: "code",
    workspacePath,
  })
  await second.done
  assert.equal(second.status, "completed")

  const allEntries = entries(threadId)
  const toolResults = allEntries.filter((e) => e.entryType === "tool_result")
  assert.equal(toolResults.length, 2)
  assert.match(JSON.stringify(toolResults[0].content.message.content), /slow/)
  assert.match(JSON.stringify(toolResults[1].content.message.content), /fast/)

  const toolPatchIdx = allEntries.findIndex(
    (e) =>
      e.entryType === "system_patch" &&
      Boolean(e.content.toolsAdded?.some((tool) => tool.name === "view_image"))
  )
  const secondUserIdx = allEntries.findIndex(
    (e) => e.entryType === "user_input" && e.content.userText === "now with vision"
  )
  assert.ok(toolPatchIdx >= 0 && secondUserIdx > toolPatchIdx)
})

test("interrupted partial output keeps error stopReason and failed compaction does not reset cache baseline", async (t) => {
  const threadId = db.createThread().id
  mockChat(t, () => new Response('{"message":{"content":"partial output"}}\n{"error":"upstream failed"}\n'))
  const run = await start(turn(threadId, "interrupt me"))
  await run.done
  assert.equal(run.status, "failed")
  const partialEntry = entries(threadId).find((e) => e.entryType === "assistant_message")
  assert.ok(partialEntry?.entryType === "assistant_message")
  assert.equal(partialEntry.content.message.stopReason, "error")

  const row = db.recordRequestUsage({
    threadId,
    purpose: "main",
    provider: "mock",
    requestedModel: "mock",
    inputTokens: 5000,
    costUsd: 1,
    cacheMissRateUsd: 0.0001,
  })
  const full = { ...row, createdAt: "01", inputTokens: 0, cacheReadTokens: 5000 }
  const failedCompaction = { ...row, createdAt: "02", purpose: "compaction" as const, stopReason: "length" }
  const miss = { ...row, createdAt: "03" }
  assert.equal(computeCacheWaste([full, failedCompaction, miss]).missCount, 1)
})
