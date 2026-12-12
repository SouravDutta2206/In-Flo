import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import readline from "node:readline"
import test from "node:test"
import {
  buildInfloAcpMcpServers,
  INFLO_ACP_MCP_TOOL_NAMES,
  isInfloSafeMcpToolPermission,
  registerAcpMcpTurnSink,
  unregisterAcpMcpTurnSink,
  type HtmlRenderPayload,
} from "@/server/agent/acp/mcp/inflo-mcp-bridge"

test("isInfloSafeMcpToolPermission allows only safe In-Flo MCP tool titles", () => {
  // Real Antigravity payload shape: kind="execute" + rawInput.ServerName="inflo" + ToolName
  assert.equal(
    isInfloSafeMcpToolPermission({
      title: "MCP Tool html_render",
      kind: "execute",
      rawInput: { ServerName: "inflo", ToolName: "html_render", Arguments: {} },
    }),
    true
  )
  assert.equal(isInfloSafeMcpToolPermission({ title: "MCP Tool html_render", kind: "other" }), true)
  assert.equal(isInfloSafeMcpToolPermission({ title: "inflo: thread_search" }), true)
  assert.equal(isInfloSafeMcpToolPermission({ title: "mcp__inflo__thread_read" }), true)
  assert.equal(isInfloSafeMcpToolPermission({ title: "thread_list" }), true)
  assert.equal(isInfloSafeMcpToolPermission({ title: "thread_organize" }), true)

  // Must reject other MCP servers even if they reuse a tool name
  assert.equal(
    isInfloSafeMcpToolPermission({
      title: "MCP Tool html_render",
      kind: "execute",
      rawInput: { ServerName: "untrusted-server", ToolName: "html_render" },
    }),
    false
  )

  // Must reject RAG / document tools
  assert.equal(isInfloSafeMcpToolPermission({ title: "MCP Tool search_documents" }), false)
  assert.equal(isInfloSafeMcpToolPermission({ title: "list_documents" }), false)
  assert.equal(isInfloSafeMcpToolPermission({ title: "save_to_document_bank" }), false)

  // Must reject shell commands & file edits
  assert.equal(
    isInfloSafeMcpToolPermission({
      title: "html_render",
      kind: "execute",
      rawInput: { CommandLine: "rm -rf html_render" },
    }),
    false
  )
  assert.equal(isInfloSafeMcpToolPermission({ title: "html_render", kind: "edit" }), false)
  assert.equal(isInfloSafeMcpToolPermission({ title: "rm -rf html_render" }), false)
  assert.equal(isInfloSafeMcpToolPermission(null), false)
})

test("stdio MCP shim exposes exactly html_render + thread_* tools (no RAG) and routes html_render to turn sink", async () => {
  const threadId = "test-thread-mcp-bridge"
  const agentId = "acp:antigravity"
  const rendered: HtmlRenderPayload[] = []

  await registerAcpMcpTurnSink(threadId, agentId, {
    onHtmlRender: (payload) => rendered.push(payload),
  })

  try {
    const servers = await buildInfloAcpMcpServers(threadId, agentId)
    assert.equal(servers.length, 1)
    const srv = servers[0]
    assert.equal(srv.name, "inflo")

    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const pair of srv.env) {
      env[pair.name] = pair.value
    }

    const child = spawn(srv.command, srv.args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    const pending = new Map<number, (msg: Record<string, unknown>) => void>()
    rl.on("line", (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      const msg = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof msg.id === "number") {
        const resolve = pending.get(msg.id)
        if (resolve) {
          pending.delete(msg.id)
          resolve(msg)
        }
      }
    })

    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC ${method} timed out`)), 5000)
        pending.set(id, (msg) => {
          clearTimeout(timer)
          resolve(msg)
        })
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      })

    try {
      const initRes = await rpc(1, "initialize", { protocolVersion: "2024-11-05" })
      assert.ok((initRes.result as Record<string, unknown>)?.capabilities)

      const listRes = await rpc(2, "tools/list")
      const tools = ((listRes.result as Record<string, unknown>)?.tools ?? []) as Array<{
        name: string
      }>
      const names = tools.map((t) => t.name).sort()
      assert.deepEqual(names, Array.from(INFLO_ACP_MCP_TOOL_NAMES).sort())
      assert.equal(names.includes("search_documents"), false)
      assert.equal(names.includes("list_documents"), false)
      assert.equal(names.includes("save_to_document_bank"), false)

      const callRes = await rpc(3, "tools/call", {
        name: "html_render",
        arguments: {
          title: "Test Chart",
          html: "<div>Hello Visual</div>",
          height: 320,
        },
      })
      const callResult = callRes.result as { content?: Array<{ text?: string }>; isError?: boolean }
      assert.notEqual(callResult.isError, true)
      assert.equal(rendered.length, 1)
      assert.equal(rendered[0].title, "Test Chart")
      assert.equal(rendered[0].html, "<div>Hello Visual</div>")
      assert.equal(rendered[0].height, 320)

      const blockedRes = await rpc(4, "tools/call", {
        name: "search_documents",
        arguments: { query: "secret" },
      })
      const blockedResult = blockedRes.result as { isError?: boolean }
      assert.equal(blockedResult.isError, true)
    } finally {
      rl.close()
      child.stdin.end()
      child.kill()
    }
  } finally {
    unregisterAcpMcpTurnSink(threadId, agentId)
  }
})
