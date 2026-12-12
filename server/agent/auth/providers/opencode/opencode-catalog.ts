import fs from "node:fs"
import path from "node:path"
import { getExternalAgent, listExternalAgents } from "@/server/db"
import { execCrossPlatform } from "@/server/agent/acp/processes/process-utils"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import {
  buildAgentProcessEnv,
  resolveExecutablePath,
  runtimeTmpdir,
} from "@/server/agent/auth/credentials/env-hygiene"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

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

const POPULAR_RANK = new Map<string, number>(
  [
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
  ].map((id, idx) => [id, idx])
)

const SAFE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i
const SAFE_CREDENTIAL_ID_RE = /^[a-zA-Z0-9._-]{2,128}$/
const nonEmpty = (v: unknown): string => (typeof v === "string" ? v.trim() : "")

export function findOpenCodeAgent(): ExternalAgentConfig | null {
  return (
    getExternalAgent("acp:opencode") || listExternalAgents().find((a) => a.authDriver === "opencode") || null
  )
}

/** On Windows, unwrap `opencode.cmd` to `opencode.exe` so `shell: false` preserves special chars in API keys/JSON. */
export function resolveDirectOpenCodeBinary(command: string, env: NodeJS.ProcessEnv): string | null {
  const resolved = resolveExecutablePath(command, env)
  if (!resolved) return null
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    const dir = path.dirname(resolved)
    const isFile = (p: string) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile()
      } catch {
        return false
      }
    }
    try {
      const match = fs.readFileSync(resolved, "utf-8").match(/"%dp0%\\([^"\r\n]+\.exe)"/i)
      if (match) {
        const candidate = path.resolve(dir, match[1].replace(/^\\+/, ""))
        if (isFile(candidate)) return candidate
      }
    } catch {
      /* fall through */
    }
    const fallbackExe = path.join(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe")
    if (isFile(fallbackExe)) return fallbackExe
  }
  return resolved
}

async function runOpenCodeApi(
  agent: ExternalAgentConfig,
  args: string[],
  timeoutMs = 15_000,
  prebuilt?: { env: NodeJS.ProcessEnv; bin: string }
): Promise<{ stdout: string; stderr: string }> {
  const env = prebuilt ? prebuilt.env : buildAgentProcessEnv(agent)
  const bin = prebuilt ? prebuilt.bin : resolveDirectOpenCodeBinary(agent.command, env)
  if (!bin) throw new Error(`OpenCode CLI (\`${agent.command}\`) was not found on PATH.`)
  return execCrossPlatform(bin, ["api", ...args], { cwd: runtimeTmpdir(), env, timeoutMs })
}

function parseOpenCodeErrorMessage(err: unknown, fallback: string): string {
  const trimmed = (err instanceof Error ? err.message : String(err || "")).trim()
  if (!trimmed) return fallback
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown }
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim()
  } catch {
    /* not JSON */
  }
  return (
    trimmed
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)
      ?.slice(0, 240) || fallback
  )
}

export async function listOpenCodeCatalogProviders(): Promise<{
  cliAvailable: boolean
  providers: OpenCodeCatalogProvider[]
}> {
  const agent = findOpenCodeAgent()
  if (!agent) return { cliAvailable: false, providers: [] }
  const env = buildAgentProcessEnv(agent)
  const bin = resolveDirectOpenCodeBinary(agent.command, env)
  if (!bin) return { cliAvailable: false, providers: [] }

  const { stdout } = await runOpenCodeApi(agent, ["GET", "/api/integration"], 15_000, { env, bin })
  const parsed = JSON.parse(stdout.trim()) as { data?: unknown }
  const rawList = (Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed) ? parsed : []) as Array<
    Record<string, unknown>
  >
  const providers: OpenCodeCatalogProvider[] = []

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue
    const id = nonEmpty(item.id)
    if (!id) continue
    const methods = Array.isArray(item.methods) ? (item.methods as Array<Record<string, unknown>>) : []
    const keyMethod = methods.find((m) => m?.type === "key")
    if (!keyMethod) continue

    const envMethod = methods.find((m) => m?.type === "env")
    const envVars = Array.isArray(envMethod?.names)
      ? envMethod.names.filter((n): n is string => Boolean(nonEmpty(n)))
      : []
    const formFields: OpenCodeKeyFormField[] = (
      Array.isArray(keyMethod.form) ? (keyMethod.form as Array<Record<string, unknown>>) : []
    )
      .filter((f) => f && !f.hidden && Boolean(nonEmpty(f.key)))
      .map((f) => ({
        key: nonEmpty(f.key),
        title: nonEmpty(f.title) || nonEmpty(f.key),
        required: Boolean(f.required),
        placeholder: nonEmpty(f.placeholder) || undefined,
      }))
    const credentials: OpenCodeKeyCredential[] = (
      Array.isArray(item.connections) ? (item.connections as Array<Record<string, unknown>>) : []
    )
      .filter((c) => c?.type === "credential" && c?.method === "key" && Boolean(nonEmpty(c.id)))
      .map((c) => ({ id: nonEmpty(c.id), label: nonEmpty(c.label) || "API key" }))

    providers.push({
      id,
      name: nonEmpty(item.name) || id,
      keyLabel: nonEmpty(keyMethod.label) || "API key",
      envVars,
      formFields,
      credentials,
    })
  }

  providers.sort(
    (a, b) =>
      (a.credentials.length > 0 ? 0 : 1) - (b.credentials.length > 0 ? 0 : 1) ||
      (POPULAR_RANK.get(a.id) ?? 9999) - (POPULAR_RANK.get(b.id) ?? 9999) ||
      a.name.localeCompare(b.name)
  )
  return { cliAvailable: true, providers }
}

async function refreshOpenCodeAfterKeyChange(agent: ExternalAgentConfig): Promise<OpenCodeCatalogProvider[]> {
  await getAgentAuthService()
    .stopSessionsForAgents(new Set([agent.id]))
    .catch(() => {})
  const { probeExternalAgentActive, probeExternalAgentPassive } = await import("@/server/agent/registry")
  await probeExternalAgentPassive(agent.id).catch(() => {})
  await probeExternalAgentActive(agent.id, { skipPassive: true }).catch(() => {})
  return (await listOpenCodeCatalogProviders()).providers
}

export async function saveOpenCodeCatalogApiKey(input: {
  providerId: string
  apiKey: string
  label?: string
  answer?: Record<string, string>
  replaceCredentialId?: string
}): Promise<OpenCodeCatalogProvider[]> {
  const agent = findOpenCodeAgent()
  if (!agent) throw new Error("OpenCode agent configuration not found.")
  const providerId = input.providerId.trim()
  if (!SAFE_PROVIDER_ID_RE.test(providerId)) throw new Error("Invalid OpenCode provider ID.")
  const apiKey = input.apiKey.trim()
  if (!apiKey) throw new Error("API key is required.")

  const payload: { key: string; label?: string; answer?: Record<string, string> } = { key: apiKey }
  if (input.label?.trim()) payload.label = input.label.trim()
  if (input.answer) {
    const cleaned = Object.fromEntries(
      Object.entries(input.answer)
        .map(([k, v]) => [k.trim(), v.trim()])
        .filter(([k, v]) => k && v)
    )
    if (Object.keys(cleaned).length > 0) payload.answer = cleaned
  }

  try {
    await runOpenCodeApi(
      agent,
      [
        "POST",
        `/api/integration/${encodeURIComponent(providerId)}/connect/key`,
        "--data",
        JSON.stringify(payload),
      ],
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
  return refreshOpenCodeAfterKeyChange(agent)
}

export async function removeOpenCodeCatalogApiKey(credentialId: string): Promise<OpenCodeCatalogProvider[]> {
  const agent = findOpenCodeAgent()
  if (!agent) throw new Error("OpenCode agent configuration not found.")
  const trimmedId = credentialId.trim()
  if (!SAFE_CREDENTIAL_ID_RE.test(trimmedId)) throw new Error("Invalid credential ID.")
  try {
    await runOpenCodeApi(agent, ["DELETE", `/api/credential/${encodeURIComponent(trimmedId)}`], 10_000)
  } catch (err) {
    throw new Error(parseOpenCodeErrorMessage(err, "Failed to remove API key."))
  }
  return refreshOpenCodeAfterKeyChange(agent)
}
