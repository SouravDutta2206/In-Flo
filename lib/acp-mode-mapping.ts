import type { AcpConfigOption, ApprovalPolicy } from "@/types/agent"

const DROPPED_MODE_RE = /^(?:plan|planning|plan[-_ ]?mode|architect)$/i

function normalizeToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_]+/g, "-")
}

/**
 * Returns true for agent-specific workflow modes (such as `plan` in Antigravity / Claude Code)
 * that do not correspond to In-Flo's permission/restriction levels and should be dropped.
 */
export function isDroppedAcpMode(value: string, name?: string): boolean {
  if (DROPPED_MODE_RE.test(value.trim())) return true
  if (name && DROPPED_MODE_RE.test(name.trim())) return true
  return false
}

/**
 * Filters out dropped non-permission modes from an ACP `mode` configOption.
 */
export function filterAcpModeOption(option: AcpConfigOption): AcpConfigOption {
  if (option.category !== "mode" && option.id !== "mode") return option
  const filtered = option.options.filter((o) => !isDroppedAcpMode(o.value, o.name))
  const currentValid = filtered.some((o) => o.value === option.currentValue)
  return {
    ...option,
    options: filtered,
    currentValue: currentValid ? option.currentValue : filtered[0]?.value || "",
  }
}

const ASK_CANDIDATES = [
  "default",
  "ask",
  "supervised",
  "approval-required",
  "suggest",
  "on-request",
  "untrusted",
]

const AUTO_EDITS_CANDIDATES = [
  "accept-edits",
  "acceptedits",
  "auto-edits",
  "auto-edit",
  "auto-accept-edits",
  "workspace-write",
  "edit",
  "auto",
]

const AUTO_ALL_CANDIDATES = [
  "full-access",
  "full-auto",
  "bypass-permissions",
  "bypasspermissions",
  "danger-full-access",
  "allow-all",
  "yolo",
  "never",
  "auto",
]

function findMatchingOption(
  options: AcpConfigOption["options"],
  candidates: string[],
  fuzzyMatcher?: (val: string, name: string, desc: string) => boolean
): string | null {
  for (const candidate of candidates) {
    const exact = options.find(
      (o) => normalizeToken(o.value) === candidate || normalizeToken(o.name) === candidate
    )
    if (exact) return exact.value
  }
  if (fuzzyMatcher) {
    const fuzzy = options.find((o) =>
      fuzzyMatcher(
        normalizeToken(o.value),
        normalizeToken(o.name),
        (o.description || "").toLowerCase()
      )
    )
    if (fuzzy) return fuzzy.value
  }
  return null
}

/**
 * Maps In-Flo's unified restriction level (`ask` / `auto-edits` / `auto-all`) to the
 * matching permission mode advertised by an external ACP agent.
 *
 * Examples:
 * - Antigravity (`default`, `accept-edits`, `auto`, [dropped: `plan`]):
 *   - `ask` -> `default`
 *   - `auto-edits` -> `accept-edits`
 *   - `auto-all` -> `auto`
 * - Claude Code (`default`, `acceptEdits`, `bypassPermissions`, [dropped: `plan`]):
 *   - `ask` -> `default`
 *   - `auto-edits` -> `acceptEdits`
 *   - `auto-all` -> `bypassPermissions`
 */
export function mapApprovalPolicyToAcpMode(
  policy: ApprovalPolicy,
  modeOption?: AcpConfigOption | null
): string | null {
  if (!modeOption || !Array.isArray(modeOption.options) || modeOption.options.length === 0) {
    return null
  }
  const eligible = modeOption.options.filter((o) => !isDroppedAcpMode(o.value, o.name))
  if (eligible.length === 0) return null

  if (policy === "ask") {
    return findMatchingOption(
      eligible,
      ASK_CANDIDATES,
      (val, name, desc) =>
        val.includes("ask") ||
        name.includes("supervised") ||
        desc.includes("ask before edits and commands")
    )
  }

  if (policy === "auto-edits") {
    const match = findMatchingOption(
      eligible,
      AUTO_EDITS_CANDIDATES,
      (val, name, desc) =>
        (val.includes("edit") && (val.includes("accept") || val.includes("auto"))) ||
        (name.includes("edit") && (name.includes("accept") || name.includes("auto"))) ||
        desc.includes("approve file edits")
    )
    if (match) return match
    // Fall back to supervised mode so In-Flo's permission callback still enforces auto-edits safely
    return mapApprovalPolicyToAcpMode("ask", modeOption)
  }

  // policy === "auto-all"
  return findMatchingOption(
    eligible,
    AUTO_ALL_CANDIDATES,
    (val, name, desc) =>
      val.includes("bypass") ||
      val.includes("full") ||
      name.includes("full-access") ||
      desc.includes("without asking") ||
      desc.includes("safe commands")
  )
}
