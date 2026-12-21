import type { ApprovalPolicy, CacheRetention } from "@/shared/contracts/agents/configuration"
import type { AppSettingsClient, AttachmentReadMode, ToolGroup } from "@/shared/contracts/settings"
import type { ThinkingLevel } from "@/shared/contracts/models"
import {
  getDefaultWorkspaceFallback,
  normalizeProviderId,
  runInTransaction,
  safeJsonParse,
  stmt,
} from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"

import { getAllProvidersRaw } from "./providers"

const maskKey = (key: string): string =>
  !key ? "" : key.length <= 8 ? "••••••••" : `${key.slice(0, 4)}••••${key.slice(-4)}`

export function getSettingValue(key: string, fallback: string): string {
  const row = stmt(getDb(), "SELECT value FROM app_settings WHERE key = ?").get(key) as
    { value: string } | undefined
  return row ? row.value : fallback
}

export function setSettingValue(key: string, value: string): void {
  stmt(getDb(), "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").run(key, value)
}

export function getClientSettings(): AppSettingsClient {
  const providers = getAllProvidersRaw().map((p) => ({
    provider: p.provider,
    hasKey: Boolean(p.apiKey),
    keyPreview: maskKey(p.apiKey),
    models: p.models,
  }))
  const rows = stmt(getDb(), "SELECT key, value FROM app_settings").all() as Array<{
    key: string
    value: string
  }>
  const settings = new Map(rows.map((r) => [r.key, r.value]))
  const get = (k: string, fb: string) => settings.get(k) ?? fb
  const parsedTools = safeJsonParse<unknown>(get("enabled_tool_groups", '["web","documents","coding"]'), null)
  const rawRetention = get("cache_retention", "short")
  const rawAttachmentMode = get("attachment_read_mode", "auto")

  return {
    providers,
    activeModel: get("active_model", ""),
    activeProvider: get("active_provider", ""),
    thinkingLevel: get("thinking_level", "medium") as ThinkingLevel,
    geminiFreeTier: get("gemini_free_tier", "false") === "true",
    nvidiaRateLimit: get("nvidia_rate_limit", "false") === "true",
    defaultWorkspace: get("default_workspace", getDefaultWorkspaceFallback()),
    approvalPolicy: get("approval_policy", "ask") as ApprovalPolicy,
    enabledToolGroups: Array.isArray(parsedTools)
      ? (parsedTools as ToolGroup[])
      : ["web", "documents", "coding"],
    cacheRetention: rawRetention === "long" || rawRetention === "none" ? rawRetention : "short",
    idleCompactionEnabled: get("idle_compaction_enabled", "false") === "true",
    attachmentReadMode:
      rawAttachmentMode === "tools" || rawAttachmentMode === "direct" ? rawAttachmentMode : "auto",
  }
}

export function updateAppPreferences(prefs: {
  activeModel?: string
  activeProvider?: string
  thinkingLevel?: ThinkingLevel
  geminiFreeTier?: boolean
  nvidiaRateLimit?: boolean
  defaultWorkspace?: string
  approvalPolicy?: ApprovalPolicy
  enabledToolGroups?: ToolGroup[]
  cacheRetention?: CacheRetention
  idleCompactionEnabled?: boolean
  attachmentReadMode?: AttachmentReadMode
}): void {
  const db = getDb()
  const upsert = stmt(db, "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)")
  const entries: Array<[string, string | undefined]> = [
    ["active_model", prefs.activeModel],
    [
      "active_provider",
      prefs.activeProvider !== undefined ? normalizeProviderId(prefs.activeProvider) : undefined,
    ],
    ["thinking_level", prefs.thinkingLevel],
    ["gemini_free_tier", prefs.geminiFreeTier !== undefined ? String(prefs.geminiFreeTier) : undefined],
    ["nvidia_rate_limit", prefs.nvidiaRateLimit !== undefined ? String(prefs.nvidiaRateLimit) : undefined],
    ["default_workspace", prefs.defaultWorkspace],
    ["approval_policy", prefs.approvalPolicy],
    [
      "enabled_tool_groups",
      prefs.enabledToolGroups !== undefined ? JSON.stringify(prefs.enabledToolGroups) : undefined,
    ],
    ["cache_retention", prefs.cacheRetention],
    [
      "idle_compaction_enabled",
      prefs.idleCompactionEnabled !== undefined ? String(prefs.idleCompactionEnabled) : undefined,
    ],
    ["attachment_read_mode", prefs.attachmentReadMode],
  ]
  runInTransaction(db, () => {
    for (const [k, v] of entries) {
      if (v !== undefined) upsert.run(k, v)
    }
  })
}
