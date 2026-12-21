import { NextRequest, NextResponse } from "next/server"
import { getClientSettings, setSettingValue, updateAppPreferences, updateProviderSettings } from "@/server/db"
import { syncAgentsForApiKeyChange } from "@/server/agent/auth/credentials/shared-api-keys"
import { isValidThinkingLevel, jsonError } from "@/server/http/route-helpers"
import { getConfiguredOllamaNumCtx, getOllamaBaseUrl } from "@/server/llm/adapters/pi-adapter"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function buildSettingsResponse() {
  return NextResponse.json({
    ...getClientSettings(),
    ollamaBaseUrl: getOllamaBaseUrl(),
    ollamaNumCtx: getConfiguredOllamaNumCtx(),
  })
}

export async function GET() {
  return buildSettingsResponse()
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))

    const updates: Array<Record<string, unknown>> = []
    if (body.providerUpdate && typeof body.providerUpdate === "object") {
      updates.push(body.providerUpdate as Record<string, unknown>)
    }
    if (Array.isArray(body.providerUpdates)) {
      for (const u of body.providerUpdates) {
        if (u && typeof u === "object" && (u as Record<string, unknown>).provider) {
          updates.push(u as Record<string, unknown>)
        }
      }
    }

    for (const u of updates) {
      const provider = String(u.provider || "")
      const hasKeyUpdate = typeof u.apiKey === "string" || Boolean(u.clearKey)
      updateProviderSettings({
        provider,
        apiKey: typeof u.apiKey === "string" ? u.apiKey : undefined,
        clearKey: Boolean(u.clearKey),
        models: Array.isArray(u.models) ? u.models.map(String) : undefined,
      })
      const cleared = Boolean(u.clearKey) || (typeof u.apiKey === "string" && u.apiKey.trim() === "")
      if (hasKeyUpdate && provider) {
        await syncAgentsForApiKeyChange(provider, cleared)
      }
    }

    if (typeof body.ollamaBaseUrl === "string") {
      setSettingValue("ollama_base_url", body.ollamaBaseUrl.trim() || "http://127.0.0.1:11434")
    }

    if (typeof body.ollamaNumCtx === "number" && Number.isFinite(body.ollamaNumCtx)) {
      const clamped = Math.min(Math.max(Math.round(body.ollamaNumCtx), 4096), 262_144)
      setSettingValue("ollama_num_ctx", String(clamped))
    }

    updateAppPreferences({
      activeModel: typeof body.activeModel === "string" ? body.activeModel : undefined,
      activeProvider: typeof body.activeProvider === "string" ? body.activeProvider : undefined,
      thinkingLevel: isValidThinkingLevel(body.thinkingLevel) ? body.thinkingLevel : undefined,
      geminiFreeTier: typeof body.geminiFreeTier === "boolean" ? body.geminiFreeTier : undefined,
      nvidiaRateLimit: typeof body.nvidiaRateLimit === "boolean" ? body.nvidiaRateLimit : undefined,
      defaultWorkspace: typeof body.defaultWorkspace === "string" ? body.defaultWorkspace : undefined,
      approvalPolicy:
        body.approvalPolicy === "ask" ||
        body.approvalPolicy === "auto-edits" ||
        body.approvalPolicy === "auto-all"
          ? body.approvalPolicy
          : undefined,
      enabledToolGroups: Array.isArray(body.enabledToolGroups) ? body.enabledToolGroups : undefined,
      cacheRetention:
        body.cacheRetention === "short" || body.cacheRetention === "long" || body.cacheRetention === "none"
          ? body.cacheRetention
          : undefined,
      idleCompactionEnabled:
        typeof body.idleCompactionEnabled === "boolean" ? body.idleCompactionEnabled : undefined,
      attachmentReadMode:
        body.attachmentReadMode === "auto" ||
        body.attachmentReadMode === "tools" ||
        body.attachmentReadMode === "direct"
          ? body.attachmentReadMode
          : undefined,
    })

    return buildSettingsResponse()
  } catch (err) {
    return jsonError(err, "Failed to update settings", 500)
  }
}
