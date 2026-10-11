import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import {
  listOpenCodeCatalogProviders,
  removeOpenCodeCatalogApiKey,
  saveOpenCodeCatalogApiKey,
} from "@/server/agent/auth/opencode-catalog"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  ensureAgentRuntimeInitialized()
  try {
    const result = await listOpenCodeCatalogProviders()
    return NextResponse.json(result)
  } catch (err) {
    return NextResponse.json(
      {
        cliAvailable: false,
        providers: [],
        error: err instanceof Error ? err.message : "Failed to load OpenCode provider catalog.",
      },
      { status: 500 }
    )
  }
}

export async function POST(req: NextRequest) {
  ensureAgentRuntimeInitialized()
  const body = await req.json().catch(() => null)
  if (
    !body ||
    typeof body.providerId !== "string" ||
    typeof body.apiKey !== "string"
  ) {
    return NextResponse.json(
      { error: "providerId and apiKey are required." },
      { status: 400 }
    )
  }

  try {
    const providers = await saveOpenCodeCatalogApiKey({
      providerId: body.providerId,
      apiKey: body.apiKey,
      label: typeof body.label === "string" ? body.label : undefined,
      answer:
        body.answer && typeof body.answer === "object"
          ? (body.answer as Record<string, string>)
          : undefined,
      replaceCredentialId:
        typeof body.replaceCredentialId === "string" ? body.replaceCredentialId : undefined,
    })
    return NextResponse.json({ ok: true, providers })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save OpenCode API key." },
      { status: 400 }
    )
  }
}

export async function DELETE(req: NextRequest) {
  ensureAgentRuntimeInitialized()
  const body = await req.json().catch(() => null)
  if (!body || typeof body.credentialId !== "string") {
    return NextResponse.json({ error: "credentialId is required." }, { status: 400 })
  }

  try {
    const providers = await removeOpenCodeCatalogApiKey(body.credentialId)
    return NextResponse.json({ ok: true, providers })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to remove OpenCode API key." },
      { status: 400 }
    )
  }
}
