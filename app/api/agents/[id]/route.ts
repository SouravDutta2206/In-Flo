import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import { setAgentSecretEnvValue } from "@/server/agent/auth/secret-store"
import { getExternalAgent, updateExternalAgent } from "@/server/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agent = getExternalAgent(decodeURIComponent(id))
  if (!agent) {
    return NextResponse.json({ error: "External agent not found" }, { status: 404 })
  }
  return NextResponse.json({ agent })
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agentId = decodeURIComponent(id)
  const existing = getExternalAgent(agentId)
  if (!existing) {
    return NextResponse.json({ error: "External agent not found" }, { status: 404 })
  }

  const body = await req.json().catch(() => ({}))
  const nextSecretKeys = new Set(existing.secretEnvKeys || [])

  // Write-only secret env updates stored in SecretStore (values never echoed back)
  if (body.secretEnvUpdates && typeof body.secretEnvUpdates === "object") {
    for (const [key, val] of Object.entries(body.secretEnvUpdates as Record<string, unknown>)) {
      const trimmedKey = key.trim()
      if (!trimmedKey) continue
      if (val === null || val === "") {
        setAgentSecretEnvValue(agentId, trimmedKey, null)
        nextSecretKeys.delete(trimmedKey)
      } else if (typeof val === "string") {
        setAgentSecretEnvValue(agentId, trimmedKey, val.trim())
        nextSecretKeys.add(trimmedKey)
      }
    }
  }

  const updated = updateExternalAgent(agentId, {
    name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined,
    command:
      typeof body.command === "string" && body.command.trim() ? body.command.trim() : undefined,
    args: Array.isArray(body.args) ? body.args.map(String) : undefined,
    env:
      body.env && typeof body.env === "object"
        ? Object.fromEntries(
            Object.entries(body.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])
          )
        : undefined,
    secretEnvKeys: Array.from(nextSecretKeys),
    authMethodId:
      body.authMethodId === null || typeof body.authMethodId === "string"
        ? body.authMethodId
        : undefined,
    authConfig:
      body.authConfig && typeof body.authConfig === "object"
        ? Object.fromEntries(
            Object.entries(body.authConfig as Record<string, unknown>).map(([k, v]) => [
              k,
              String(v),
            ])
          )
        : undefined,
    enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
    defaultModel:
      body.defaultModel === null || typeof body.defaultModel === "string"
        ? body.defaultModel
        : undefined,
  })

  // If launch command, args, env, authMethodId, or authConfig changed, stop runs/sessions & recycle controller
  if (
    body.command !== undefined ||
    body.args !== undefined ||
    body.env !== undefined ||
    body.authMethodId !== undefined ||
    body.authConfig !== undefined ||
    body.secretEnvUpdates !== undefined
  ) {
    const authService = getAgentAuthService()
    await authService.stopSessionsForAgents(new Set([agentId]))
    await authService.invalidateController(agentId)
  }

  return NextResponse.json({ agent: updated })
}
