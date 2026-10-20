import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { getExternalAgent, listExternalAgents } from "@/server/db"
import { execCrossPlatform } from "@/server/agent/acp/process-utils"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import {
  buildAgentProcessEnv,
  resolveExecutablePath,
} from "@/server/agent/auth/env-hygiene"
import type { ExternalAgentConfig } from "@/types/agent"

export interface OpenCodeKeyFormField {
  key: string
  title: string
  required: boolean
  placeholder?: string
}

export interface OpenCodeKeyCredential {
  id: string
  label: string
}

export interface OpenCodeCatalogProvider {
  id: string
  name: string
  keyLabel: string
  envVars: string[]
  formFields: OpenCodeKeyFormField[]
  credentials: OpenCodeKeyCredential[]
}

interface RawOpenCodeFormField {
  key?: unknown
  title?: unknown
  required?: unknown
  placeholder?: unknown
  hidden?: unknown
}

interface RawOpenCodeMethod {
  id?: unknown
  type?: unknown
  label?: unknown
  names?: unknown
  form?: unknown
}

interface RawOpenCodeConnection {
  type?: unknown
  id?: unknown
  label?: unknown
  method?: unknown
}

interface RawOpenCodeIntegration {
  id?: unknown
  name?: unknown
  methods?: unknown
  connections?: unknown
}

const POPULAR_PROVIDER_ORDER = [
  "deepseek",
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "groq",
  "xai",
  "mistral",
  "opencode",
  "moonshotai",
  "zhipuai",
  "alibaba",
  "togetherai",
  "fireworks-ai",
  "perplexity",
  "cohere",
  "cerebras",
  "nvidia",
  "huggingface",
  "azure",
  "amazon-bedrock",
  "google-vertex",
] as const

const POPULAR_RANK = new Map<string, number>(
  POPULAR_PROVIDER_ORDER.map((id, idx) => [id, idx])
)

const SAFE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i
const SAFE_CREDENTIAL_ID_RE = /^[a-zA-Z0-9._-]{2,128}$/

export function findOpenCodeAgent(): ExternalAgentConfig | null {
  return (
    getExternalAgent("acp:opencode") ||
    listExternalAgents().find((a) => a.authDriver === "opencode") ||
    null
  )
}

/**
 * On Windows, npm installs `opencode.cmd` which delegates to `@opencode/cli/bin/opencode.exe`.
 * Spawning `.cmd` passes arguments through `cmd.exe`, which corrupts JSON payloads and API keys
 * containing `&`, `%`, `!`, `^`, or `"`. Unwrapping to the `.exe` lets us spawn with `shell: false`.
 */
export function resolveDirectOpenCodeBinary(
  command: string,
  env: NodeJS.ProcessEnv
): string | null {
  const resolved = resolveExecutablePath(command, env)
  if (!resolved) return null

  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    const dir = path.dirname(resolved)
    try {
      const content = fs.readFileSync(resolved, "utf-8")
      const match = content.match(/"%dp0%\\([^"\r\n]+\.exe)"/i)
      if (match) {
        const candidate = path.resolve(dir, match[1].replace(/^\\+/, ""))
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate
        }
      }
    } catch {
      // fall through to standard layout probe
    }
    const fallbackExe = path.join(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe")
    try {
      if (fs.existsSync(fallbackExe) && fs.statSync(fallbackExe).isFile()) {
        return fallbackExe
      }
    } catch {
      // ignore
    }
  }

  return resolved
}

async function runOpenCodeApi(
  agent: ExternalAgentConfig,
  args: string[],
  timeoutMs = 15_000
): Promise<{ stdout: string; stderr: string }> {
  const env = buildAgentProcessEnv(agent)
  const bin = resolveDirectOpenCodeBinary(agent.command, env)
  if (!bin) {
    throw new Error(`OpenCode CLI (\`${agent.command}\`) was not found on PATH.`)
  }
  return execCrossPlatform(bin, ["api", ...args], {
    cwd: os.tmpdir(),
    env,
    timeoutMs,
  })
}

function parseOpenCodeErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err || "")
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim()
    }
  } catch {
    // not JSON
  }
  const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().length > 0)
  return firstLine ? firstLine.slice(0, 240) : fallback
}

export async function listOpenCodeCatalogProviders(): Promise<{
  cliAvailable: boolean
  providers: OpenCodeCatalogProvider[]
}> {
  const agent = findOpenCodeAgent()
  if (!agent) {
    return { cliAvailable: false, providers: [] }
  }

  const env = buildAgentProcessEnv(agent)
  const bin = resolveDirectOpenCodeBinary(agent.command, env)
  if (!bin) {
    return { cliAvailable: false, providers: [] }
  }

  const { stdout } = await runOpenCodeApi(agent, ["GET", "/api/integration"], 15_000)
  const parsed = JSON.parse(stdout.trim()) as { data?: unknown }
  const rawList = Array.isArray(parsed?.data)
    ? (parsed.data as RawOpenCodeIntegration[])
    : Array.isArray(parsed)
      ? (parsed as RawOpenCodeIntegration[])
      : []

  const providers: OpenCodeCatalogProvider[] = []

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue
    const id = typeof item.id === "string" ? item.id.trim() : ""
    if (!id) continue
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id
    const methods = Array.isArray(item.methods) ? (item.methods as RawOpenCodeMethod[]) : []
    const keyMethod = methods.find((m) => m && m.type === "key")
    // Strictly API-key-capable providers only (no OAuth-only or external-only integrations)
    if (!keyMethod) continue

    const envMethod = methods.find((m) => m && m.type === "env")
    const envVars = Array.isArray(envMethod?.names)
      ? envMethod.names.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
      : []

    const rawForm = Array.isArray(keyMethod.form)
      ? (keyMethod.form as RawOpenCodeFormField[])
      : []
    const formFields: OpenCodeKeyFormField[] = rawForm
      .filter((f) => f && !f.hidden && typeof f.key === "string" && f.key.trim().length > 0)
      .map((f) => ({
        key: String(f.key).trim(),
        title:
          typeof f.title === "string" && f.title.trim() ? f.title.trim() : String(f.key).trim(),
        required: Boolean(f.required),
        placeholder:
          typeof f.placeholder === "string" && f.placeholder.trim()
            ? f.placeholder.trim()
            : undefined,
      }))

    const rawConns = Array.isArray(item.connections)
      ? (item.connections as RawOpenCodeConnection[])
      : []
    // Strictly list stored API-key credentials only (never OAuth or env/external credentials)
    const credentials: OpenCodeKeyCredential[] = rawConns
      .filter(
        (c) =>
          c &&
          c.type === "credential" &&
          c.method === "key" &&
          typeof c.id === "string" &&
          c.id.trim().length > 0
      )
      .map((c) => ({
        id: String(c.id).trim(),
        label: typeof c.label === "string" && c.label.trim() ? c.label.trim() : "API key",
      }))

    providers.push({
      id,
      name,
      keyLabel:
        typeof keyMethod.label === "string" && keyMethod.label.trim()
          ? keyMethod.label.trim()
          : "API key",
      envVars,
      formFields,
      credentials,
    })
  }

  providers.sort((a, b) => {
    const aConn = a.credentials.length > 0 ? 0 : 1
    const bConn = b.credentials.length > 0 ? 0 : 1
    if (aConn !== bConn) return aConn - bConn

    const aRank = POPULAR_RANK.get(a.id) ?? 9999
    const bRank = POPULAR_RANK.get(b.id) ?? 9999
    if (aRank !== bRank) return aRank - bRank

    return a.name.localeCompare(b.name)
  })

  return { cliAvailable: true, providers }
}

async function refreshOpenCodeAfterKeyChange(agent: ExternalAgentConfig): Promise<void> {
  await getAgentAuthService()
    .stopSessionsForAgents(new Set([agent.id]))
    .catch(() => {})
  const { probeExternalAgentActive, probeExternalAgentPassive } = await import(
    "@/server/agent/registry"
  )
  await probeExternalAgentPassive(agent.id).catch(() => {})
  // Refresh discovered models so newly unlocked provider models show up immediately
  await probeExternalAgentActive(agent.id).catch(() => {})
}

export async function saveOpenCodeCatalogApiKey(input: {
  providerId: string
  apiKey: string
  label?: string
  answer?: Record<string, string>
  replaceCredentialId?: string
}): Promise<OpenCodeCatalogProvider[]> {
  const agent = findOpenCodeAgent()
  if (!agent) {
    throw new Error("OpenCode agent configuration not found.")
  }

  const providerId = input.providerId.trim()
  if (!SAFE_PROVIDER_ID_RE.test(providerId)) {
    throw new Error("Invalid OpenCode provider ID.")
  }

  const apiKey = input.apiKey.trim()
  if (!apiKey) {
    throw new Error("API key is required.")
  }

  const payload: {
    key: string
    label?: string | null
    answer?: Record<string, string> | null
  } = { key: apiKey }

  const trimmedLabel = input.label?.trim()
  if (trimmedLabel) {
    payload.label = trimmedLabel
  }

  if (input.answer && Object.keys(input.answer).length > 0) {
    const cleaned: Record<string, string> = {}
    for (const [k, v] of Object.entries(input.answer)) {
      if (k.trim() && v.trim()) {
        cleaned[k.trim()] = v.trim()
      }
    }
    if (Object.keys(cleaned).length > 0) {
      payload.answer = cleaned
    }
  }

  // If replacing an existing key credential for this provider, remove the old one after saving the new one
  try {
    await runOpenCodeApi(
      agent,
      ["POST", `/api/integration/${encodeURIComponent(providerId)}/connect/key`, "--data", JSON.stringify(payload)],
      15_000
    )
  } catch (err) {
    throw new Error(parseOpenCodeErrorMessage(err, `Failed to save API key for ${providerId}.`))
  }

  if (input.replaceCredentialId && SAFE_CREDENTIAL_ID_RE.test(input.replaceCredentialId)) {
    await runOpenCodeApi(
      agent,
      ["DELETE", `/api/credential/${encodeURIComponent(input.replaceCredentialId)}`],
      10_000
    ).catch(() => {})
  }

  await refreshOpenCodeAfterKeyChange(agent)
  const { providers } = await listOpenCodeCatalogProviders()
  return providers
}

export async function removeOpenCodeCatalogApiKey(
  credentialId: string
): Promise<OpenCodeCatalogProvider[]> {
  const agent = findOpenCodeAgent()
  if (!agent) {
    throw new Error("OpenCode agent configuration not found.")
  }

  const trimmedId = credentialId.trim()
  if (!SAFE_CREDENTIAL_ID_RE.test(trimmedId)) {
    throw new Error("Invalid credential ID.")
  }

  try {
    await runOpenCodeApi(
      agent,
      ["DELETE", `/api/credential/${encodeURIComponent(trimmedId)}`],
      10_000
    )
  } catch (err) {
    throw new Error(parseOpenCodeErrorMessage(err, "Failed to remove API key."))
  }

  await refreshOpenCodeAfterKeyChange(agent)
  const { providers } = await listOpenCodeCatalogProviders()
  return providers
}
