import { deduplicateCommands, parseSlashCommand } from "@/shared/chat/slash-commands"
import type { AgentSlashCommand } from "@/shared/contracts/agents/configuration"

/**
 * Normalizes an ACP `available_commands_update` payload (or raw `availableCommands` array)
 * into a deduplicated list of `AgentSlashCommand` entries.
 */
export function normalizeAcpAvailableCommands(raw: unknown): AgentSlashCommand[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).availableCommands)
      ? ((raw as Record<string, unknown>).availableCommands as unknown[])
      : []

  const out: AgentSlashCommand[] = []

  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const token = typeof rec.name === "string" ? rec.name.trim().replace(/^\/+/, "") : ""
    const rawName = token.replace(/^\$/, "")
    const meta = rec._meta as Record<string, unknown> | undefined
    const isSkill =
      rawName !== token || rec.source === "skill" || meta?.["cognition.ai/category"] === "Skills"

    if (!rawName || parseSlashCommand("/" + rawName)?.rawName !== rawName) continue

    const description = typeof rec.description === "string" ? rec.description.trim() : ""
    const inputObj =
      rec.input && typeof rec.input === "object" ? (rec.input as Record<string, unknown>) : null
    const inputHint = typeof inputObj?.hint === "string" ? inputObj.hint.trim() : ""

    out.push({
      name: rawName,
      ...(isSkill ? { kind: "skill" as const } : {}),
      ...(token !== rawName ? { wireName: token } : {}),
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    })
  }

  return deduplicateCommands(out)
}
