import { NextRequest, NextResponse } from "next/server"
import {
  getClientSettings,
  setSettingValue,
  updateAppPreferences,
  updateProviderSettings,
} from "@/server/db"
import { syncAgentsForApiKeyChange } from "@/server/agent/auth/shared-api-keys"
import { getConfiguredOllamaNumCtx, getOllamaBaseUrl } from "@/server/llm/pi-adapter"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  return NextResponse.json({
    ...getClientSettings(),
    ollamaBaseUrl: getOllamaBaseUrl(),
    ollamaNumCtx: getConfiguredOllamaNumCtx(),
  })
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))

    if (body.providerUpdate && typeof body.providerUpdate === "object") {
      const provider = String(body.providerUpdate.provider || "")
      const hasKeyUpdate =
        typeof body.providerUpdate.apiKey === "string" || Boolean(body.providerUpdate.clearKey)
      updateProviderSettings({
        provider,
        apiKey:
          typeof body.providerUpdate.apiKey === "string" ? body.providerUpdate.apiKey : undefined,
        clearKey: Boolean(body.providerUpdate.clearKey),
        models: Array.isArray(body.providerUpdate.models)
          ? body.providerUpdate.models.map(String)
          : undefined,
      })
      const cleared =
        Boolean(body.providerUpdate.clearKey) ||
        (typeof body.providerUpdate.apiKey === "string" && body.providerUpdate.apiKey.trim() === "")
      if (hasKeyUpdate && provider) {
        await syncAgentsForApiKeyChange(provider, cleared)
      }
    }

    if (Array.isArray(body.providerUpdates)) {
      for (const u of body.providerUpdates) {
        if (!u?.provider) continue
        const provider = String(u.provider)
        const hasKeyUpdate = typeof u.apiKey === "string" || Boolean(u.clearKey)
        updateProviderSettings({
          provider,
          apiKey: typeof u.apiKey === "string" ? u.apiKey : undefined,
          clearKey: Boolean(u.clearKey),
          models: Array.isArray(u.models) ? u.models.map(String) : undefined,
        })
        const cleared =
          Boolean(u.clearKey) || (typeof u.apiKey === "string" && u.apiKey.trim() === "")
        if (hasKeyUpdate) {
          await syncAgentsForApiKeyChange(provider, cleared)
        }
      }
    }

    if (typeof body.ollamaBaseUrl === "string") {
      setSettingValue("ollama_base_url", body.ollamaBaseUrl.trim() || "http://127.0.0.1:11434")
    }

    if (typeof body.ollamaNumCtx === "number" && Number.isFinite(body.ollamaNumCtx)) {
      const clamped = Math.min(Math.max(Math.round(body.ollamaNumCtx), 4096), 262_144)
      setSettingValue("ollama_num_ctx", String(clamped))
    }

const VALID_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])

    updateAppPreferences({
      activeModel: typeof body.activeModel === "string" ? body.activeModel : undefined,
      activeProvider: typeof body.activeProvider === "string" ? body.activeProvider : undefined,
      thinkingLevel:
        typeof body.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(body.thinkingLevel)
          ? (body.thinkingLevel as "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")
          : undefined,
      geminiFreeTier:
        typeof body.geminiFreeTier === "boolean" ? body.geminiFreeTier : undefined,
      nvidiaRateLimit:
        typeof body.nvidiaRateLimit === "boolean" ? body.nvidiaRateLimit : undefined,
      defaultWorkspace:
        typeof body.defaultWorkspace === "string" ? body.defaultWorkspace : undefined,
      approvalPolicy:
        body.approvalPolicy === "ask" ||
        body.approvalPolicy === "auto-edits" ||
        body.approvalPolicy === "auto-all"
          ? body.approvalPolicy
          : undefined,
      enabledToolGroups: Array.isArray(body.enabledToolGroups)
        ? body.enabledToolGroups
        : undefined,
      cacheRetention:
        body.cacheRetention === "short" ||
        body.cacheRetention === "long" ||
        body.cacheRetention === "none"
          ? body.cacheRetention
          : undefined,
      idleCompactionEnabled:
        typeof body.idleCompactionEnabled === "boolean"
          ? body.idleCompactionEnabled
          : undefined,
    })

    return NextResponse.json({
      ...getClientSettings(),
      ollamaBaseUrl: getOllamaBaseUrl(),
      ollamaNumCtx: getConfiguredOllamaNumCtx(),
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update settings" },
      { status: 500 }
    )
  }
}
