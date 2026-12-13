import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import type { AgentTool } from "@/server/agent/engine"
import { createHtmlRenderTool } from "@/server/tools/rendering/html-tools"
import { createThreadTools } from "@/server/tools/thread/thread-tools"

export const INFLO_MCP_SERVER_NAME = "inflo"

export interface HtmlRenderPayload {
  id: string
  title: string
  html: string
  height?: number
}
export interface AcpMcpTurnSink {
  onHtmlRender: (payload: HtmlRenderPayload) => void
}
export interface AcpMcpStdioServerConfig {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

export const INFLO_ACP_MCP_TOOL_NAMES = new Set<string>([
  "html_render",
  "thread_search",
  "thread_list",
  "thread_read",
  "thread_organize",
])

const SAFE_MCP_TITLE_RE =
  /^(?:mcp\s+tool\s+|inflo:\s*|mcp__inflo__)?(html_render|thread_search|thread_list|thread_read|thread_organize)$/i
const MUTATING_KINDS = new Set(["edit", "write", "delete", "move"])

export function isInfloSafeMcpToolPermission(
  toolCall?: { title?: string; kind?: string; rawInput?: unknown } | null
): boolean {
  if (!toolCall || MUTATING_KINDS.has(String(toolCall.kind || "").toLowerCase())) return false
  if (toolCall.rawInput && typeof toolCall.rawInput === "object") {
    const raw = toolCall.rawInput as Record<string, unknown>
    if (typeof raw.CommandLine === "string" || typeof raw.command === "string") return false
    const serverName = String(raw.ServerName ?? raw.serverName ?? "")
      .trim()
      .toLowerCase()
    if (serverName) {
      return (
        serverName === INFLO_MCP_SERVER_NAME &&
        INFLO_ACP_MCP_TOOL_NAMES.has(String(raw.ToolName ?? raw.toolName ?? "").trim())
      )
    }
  }
  const title = String(toolCall.title || "").trim()
  return Boolean(title && SAFE_MCP_TITLE_RE.test(title))
}

interface BridgeState {
  server: http.Server
  port: number
  token: string
  sinks: Map<string, AcpMcpTurnSink>
}
interface McpToolDescriptor {
  name: string
  description: string
  inputSchema: unknown
}

const globalForMcp = globalThis as unknown as {
  __infloAcpMcpBridge?: BridgeState
  __infloAcpMcpBridgePromise?: Promise<BridgeState>
}

const makeSessionKey = (threadId: string, agentId: string) => `${threadId}:${agentId}`

let cachedThreadTools: Map<string, AgentTool> | null = null
let cachedToolDescriptors: McpToolDescriptor[] | null = null
let cachedStdioShimPath: string | null | undefined

function getCachedThreadTools(): Map<string, AgentTool> {
  return (cachedThreadTools ??= new Map(
    createThreadTools()
      .filter((t) => INFLO_ACP_MCP_TOOL_NAMES.has(t.name))
      .map((t) => [t.name, t])
  ))
}

function getCachedToolDescriptors(): McpToolDescriptor[] {
  if (!cachedToolDescriptors) {
    const allTools: AgentTool[] = [
      createHtmlRenderTool({ onHtmlRender: () => {} }),
      ...getCachedThreadTools().values(),
    ]
    cachedToolDescriptors = allTools
      .filter((t) => INFLO_ACP_MCP_TOOL_NAMES.has(t.name))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }))
  }
  return cachedToolDescriptors
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on("data", (chunk: Buffer) => {
      if ((total += chunk.length) > 4 * 1024 * 1024) {
        reject(new Error("Request body exceeds 4 MB limit."))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>)
      } catch {
        reject(new Error("Invalid JSON body."))
      }
    })
    req.on("error", reject)
  })
}

async function ensureBridgeStarted(): Promise<BridgeState> {
  if (globalForMcp.__infloAcpMcpBridge) return globalForMcp.__infloAcpMcpBridge
  if (globalForMcp.__infloAcpMcpBridgePromise) return globalForMcp.__infloAcpMcpBridgePromise

  globalForMcp.__infloAcpMcpBridgePromise = new Promise<BridgeState>((resolve, reject) => {
    const token = crypto.randomBytes(32).toString("hex")
    const sinks = new Map<string, AcpMcpTurnSink>()

    const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
      const sendJson = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" })
        res.end(JSON.stringify(payload))
      }
      const sendToolError = (text: string) =>
        sendJson(200, { content: [{ type: "text", text }], isError: true })

      if ((req.headers.authorization || "") !== `Bearer ${token}`)
        return sendJson(401, { error: "Unauthorized" })

      const url = req.url || "/"
      try {
        if (req.method === "GET" && url === "/tools")
          return sendJson(200, { tools: getCachedToolDescriptors() })
        if (req.method === "POST" && url === "/call") {
          const body = await readJsonBody(req)
          const sessionKey = String(body.sessionKey || "")
          const name = String(body.name || "")
          const args =
            body.arguments && typeof body.arguments === "object"
              ? (body.arguments as Record<string, unknown>)
              : {}
          if (!INFLO_ACP_MCP_TOOL_NAMES.has(name))
            return sendToolError(`Unknown or unavailable tool: ${name}`)
          const sink = sinks.get(sessionKey)
          if (name === "html_render" && !sink) {
            return sendToolError("No active In-Flo turn is attached to render inline HTML right now.")
          }
          const tool =
            name === "html_render"
              ? createHtmlRenderTool({ onHtmlRender: (payload) => sink?.onHtmlRender(payload) })
              : getCachedThreadTools().get(name)
          if (!tool) return sendToolError(`Tool not found: ${name}`)
          const result = await tool.execute(`acp-mcp-${crypto.randomUUID()}`, args)
          return sendJson(200, { content: result.content })
        }
        sendJson(404, { error: "Not found" })
      } catch (err) {
        sendJson(500, { error: err instanceof Error ? err.message : String(err) })
      }
    }
    const server = http.createServer((req, res) => {
      void handleRequest(req, res).catch(() => res.destroy())
    })

    server.on("error", (err) => {
      globalForMcp.__infloAcpMcpBridgePromise = undefined
      reject(err)
    })
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      if (!addr || typeof addr === "string") {
        globalForMcp.__infloAcpMcpBridgePromise = undefined
        return reject(new Error("Failed to bind In-Flo ACP MCP bridge."))
      }
      server.unref()
      const state: BridgeState = { server, port: addr.port, token, sinks }
      globalForMcp.__infloAcpMcpBridge = state
      resolve(state)
    })
  })
  return globalForMcp.__infloAcpMcpBridgePromise
}

export async function registerAcpMcpTurnSink(
  threadId: string,
  agentId: string,
  sink: AcpMcpTurnSink
): Promise<void> {
  ;(await ensureBridgeStarted()).sinks.set(makeSessionKey(threadId, agentId), sink)
}

export function unregisterAcpMcpTurnSink(threadId: string, agentId: string): void {
  globalForMcp.__infloAcpMcpBridge?.sinks.delete(makeSessionKey(threadId, agentId))
}

function resolveStdioShimPath(): string | null {
  if (cachedStdioShimPath !== undefined) return cachedStdioShimPath
  const candidates = [
    path.join(process.cwd(), "server", "agent", "acp", "inflo-mcp-stdio.mjs"),
    path.join(process.cwd(), "resources", "standalone", "server", "agent", "acp", "inflo-mcp-stdio.mjs"),
  ]
  return (cachedStdioShimPath = candidates.find((c) => fs.existsSync(c)) ?? null)
}

export async function buildInfloAcpMcpServers(
  threadId: string,
  agentId: string
): Promise<AcpMcpStdioServerConfig[]> {
  const shimPath = resolveStdioShimPath()
  if (!shimPath) return []
  const state = await ensureBridgeStarted()
  return [
    {
      name: INFLO_MCP_SERVER_NAME,
      command: process.execPath,
      args: [shimPath],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "INFLO_MCP_URL", value: `http://127.0.0.1:${state.port}` },
        { name: "INFLO_MCP_TOKEN", value: state.token },
        { name: "INFLO_MCP_SESSION_KEY", value: makeSessionKey(threadId, agentId) },
      ],
    },
  ]
}
