import { NextRequest, NextResponse } from "next/server"
import { getOllamaBaseUrl } from "@/server/llm/adapters/pi-adapter"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const model = typeof body.model === "string" ? body.model.trim() : ""
    if (!model) {
      return NextResponse.json({ error: "Model name is required" }, { status: 400 })
    }

    const baseUrl = getOllamaBaseUrl()
    const upstream = await fetch(`${baseUrl}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, stream: true }),
      signal: req.signal,
    })

    if (!upstream.ok || !upstream.body) {
      const msg = await upstream.text().catch(() => "Failed to reach Ollama")
      return NextResponse.json(
        { error: msg || `Ollama returned HTTP ${upstream.status}` },
        { status: upstream.status || 502 }
      )
    }

    return new Response(upstream.body, {
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache",
      },
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to connect to Ollama" },
      { status: 500 }
    )
  }
}
