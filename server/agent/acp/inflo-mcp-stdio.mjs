import readline from "node:readline"

const BRIDGE_URL = process.env.INFLO_MCP_URL || ""
const BRIDGE_TOKEN = process.env.INFLO_MCP_TOKEN || ""
const SESSION_KEY = process.env.INFLO_MCP_SESSION_KEY || ""

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n")
}

async function callBridge(pathname, method, body) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) {
    throw new Error("In-Flo MCP bridge is not configured.")
  }
  const res = await fetch(`${BRIDGE_URL}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`Invalid bridge response (${res.status}): ${text.slice(0, 200)}`)
  }
  if (!res.ok) {
    throw new Error(parsed?.error || `Bridge HTTP ${res.status}`)
  }
  return parsed
}

async function handleRequest(req) {
  if (req.id === undefined || req.id === null) {
    // JSON-RPC notification — no response expected
    return
  }

  try {
    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: req.params?.protocolVersion || "2024-11-05",
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "inflo",
            version: "1.0.0",
          },
        },
      })
      return
    }

    if (req.method === "ping") {
      send({ jsonrpc: "2.0", id: req.id, result: {} })
      return
    }

    if (req.method === "tools/list") {
      const data = await callBridge("/tools", "GET")
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: Array.isArray(data.tools) ? data.tools : [],
        },
      })
      return
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name || "")
      const args =
        req.params?.arguments && typeof req.params.arguments === "object"
          ? req.params.arguments
          : {}
      const data = await callBridge("/call", "POST", {
        sessionKey: SESSION_KEY,
        name,
        arguments: args,
      })
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: Array.isArray(data.content)
            ? data.content
            : [{ type: "text", text: String(data.text || "OK") }],
          ...(data.isError ? { isError: true } : {}),
        },
      })
      return
    }

    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (req.method === "tools/call") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
        },
      })
      return
    }
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32603, message },
    })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on("line", (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try {
    req = JSON.parse(trimmed)
  } catch {
    return
  }
  void handleRequest(req)
})

rl.on("close", () => {
  process.exit(0)
})
