import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import type { AgentTool } from "@/server/agent/engine"
import { createHtmlRenderTool } from "@/server/tools/html"
import { createThreadTools } from "@/server/tools/thread"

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

/**
 * Only In-Flo's safe, non-RAG tools are exposed to external ACP agents:
 * inline HTML visuals + thread history/organization.
 * Document Bank / RAG tools remain Chat-space / built-in only.
 */
export const INFLO_ACP_MCP_TOOL_NAMES = new Set<string>([
  "html_render",
  "thread_search",
  "thread_list",
  "thread_read",
  "thread_organize",
])

const SAFE_MCP_TITLE_PATTERN =
  /^(?:mcp\s+tool\s+|inflo:\s*|mcp__inflo__)?(html_render|thread_search|thread_list|thread_read|thread_organize)$/i

/**
 * Returns true if an ACP `session/request_permission` toolCall refers to one of
 * In-Flo's own safe MCP tools so it can be silently auto-approved without nagging the user.
 */
export function isInfloSafeMcpToolPermission(
  toolCall?: { title?: string; kind?: string; rawInput?: unknown } | null
): boolean {
  if (!toolCall) return false
  const kind = String(toolCall.kind || "").toLowerCase()
  if (kind === "edit" || kind === "write" || kind === "delete" || kind === "move") {
    return false
  }

  if (toolCall.rawInput && typeof toolCall.rawInput === "object") {
    const raw = toolCall.rawInput as Record<string, unknown>
    // Never auto-approve shell commands even if their title happens to match a tool name
    if (typeof raw.CommandLine === "string" || typeof raw.command === "string") {
      return false
    }
    const serverName = String(raw.ServerName ?? raw.serverName ?? "").trim().toLowerCase()
    const toolName = String(raw.ToolName ?? raw.toolName ?? "").trim()
    if (serverName) {
      return serverName === INFLO_MCP_SERVER_NAME && INFLO_ACP_MCP_TOOL_NAMES.has(toolName)
    }
  }

  const title = String(toolCall.title || "").trim()
  if (!title) return false
  return SAFE_MCP_TITLE_PATTERN.test(title)
}

interface BridgeState {
  server: http.Server
  port: number
  token: string
  sinks: Map<string, AcpMcpTurnSink>
}

const globalForMcp = globalThis as unknown as {
  __infloAcpMcpBridge?: BridgeState
  __infloAcpMcpBridgePromise?: Promise<BridgeState>
}

function makeSessionKey(threadId: string, agentId: string): string {
  return `${threadId}:${agentId}`
}

function buildToolList(sink?: AcpMcpTurnSink): AgentTool<any>[] {
  const htmlTool = createHtmlRenderTool({
    onHtmlRender: (payload) => {
      sink?.onHtmlRender(payload)
    },
  })
  return [htmlTool, ...createThreadTools()].filter((t) => INFLO_ACP_MCP_TOOL_NAMES.has(t.name))
}

function toMcpToolDescriptor(tool: AgentTool<any>) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    const MAX_BYTES = 4 * 1024 * 1024 // 4 MB cap for large HTML visuals
    req.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BYTES) {
        reject(new Error("Request body exceeds 4 MB limit."))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim()
      if (!raw) {
        resolve({})
        return
      }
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
  if (globalForMcp.__infloAcpMcpBridge) {
    return globalForMcp.__infloAcpMcpBridge
  }
  if (globalForMcp.__infloAcpMcpBridgePromise) {
    return globalForMcp.__infloAcpMcpBridgePromise
  }

  globalForMcp.__infloAcpMcpBridgePromise = new Promise<BridgeState>((resolve, reject) => {
    const token = crypto.randomBytes(32).toString("hex")
    const sinks = new Map<string, AcpMcpTurnSink>()

    const server = http.createServer(async (req, res) => {
      const sendJson = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" })
        res.end(JSON.stringify(payload))
      }

      const auth = req.headers.authorization || ""
      if (auth !== `Bearer ${token}`) {
        sendJson(401, { error: "Unauthorized" })
        return
      }

      const url = req.url || "/"
      try {
        if (req.method === "GET" && url === "/tools") {
          const tools = buildToolList().map(toMcpToolDescriptor)
          sendJson(200, { tools })
          return
        }

        if (req.method === "POST" && url === "/call") {
          const body = await readJsonBody(req)
          const sessionKey = String(body.sessionKey || "")
          const name = String(body.name || "")
          const args =
            body.arguments && typeof body.arguments === "object"
              ? (body.arguments as Record<string, unknown>)
              : {}

          if (!INFLO_ACP_MCP_TOOL_NAMES.has(name)) {
            sendJson(200, {
              content: [{ type: "text", text: `Unknown or unavailable tool: ${name}` }],
              isError: true,
            })
            return
          }

          const sink = sinks.get(sessionKey)
          if (name === "html_render" && !sink) {
            sendJson(200, {
              content: [
                {
                  type: "text",
                  text: "No active In-Flo turn is attached to render inline HTML right now.",
                },
              ],
              isError: true,
            })
            return
          }

          const tool = buildToolList(sink).find((t) => t.name === name)
          if (!tool) {
            sendJson(200, {
              content: [{ type: "text", text: `Tool not found: ${name}` }],
              isError: true,
            })
            return
          }

          const result = await tool.execute(`acp-mcp-${crypto.randomUUID()}`, args)
          sendJson(200, {
            content: result.content,
          })
          return
        }

        sendJson(404, { error: "Not found" })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        sendJson(500, { error: message })
      }
    })

    server.on("error", (err) => {
      globalForMcp.__infloAcpMcpBridgePromise = undefined
      reject(err)
    })

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      if (!addr || typeof addr === "string") {
        globalForMcp.__infloAcpMcpBridgePromise = undefined
        reject(new Error("Failed to bind In-Flo ACP MCP bridge."))
        return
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
  const state = await ensureBridgeStarted()
  state.sinks.set(makeSessionKey(threadId, agentId), sink)
}

export function unregisterAcpMcpTurnSink(threadId: string, agentId: string): void {
  globalForMcp.__infloAcpMcpBridge?.sinks.delete(makeSessionKey(threadId, agentId))
}

function resolveStdioShimPath(): string | null {
  const candidates = [
    path.join(process.cwd(), "server", "agent", "acp", "inflo-mcp-stdio.mjs"),
    path.join(process.cwd(), "resources", "standalone", "server", "agent", "acp", "inflo-mcp-stdio.mjs"),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

/**
 * Builds the ACP `mcpServers` array exposing In-Flo's inline visual + thread tools
 * (`html_render`, `thread_search`, `thread_list`, `thread_read`, `thread_organize`).
 */
export async function buildInfloAcpMcpServers(
  threadId: string,
  agentId: string
): Promise<AcpMcpStdioServerConfig[]> {
  const shimPath = resolveStdioShimPath()
  if (!shimPath) {
    return []
  }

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
