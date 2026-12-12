import type { AcpConfigOption } from "@/shared/contracts/agents/configuration"
import type { ApprovalPolicy } from "@/shared/contracts/agents/permissions"

const DROPPED_MODE_RE = /^(?:plan|planning|plan[-_ ]?mode|architect)$/i
const normalizeToken = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")

export function isDroppedAcpMode(value: string, name?: string): boolean {
  return DROPPED_MODE_RE.test(value.trim()) || Boolean(name && DROPPED_MODE_RE.test(name.trim()))
}

export function filterAcpModeOption(option: AcpConfigOption): AcpConfigOption {
  if (option.category !== "mode" && option.id !== "mode") return option
  const filtered = option.options.filter((o) => !isDroppedAcpMode(o.value, o.name))
  return {
    ...option,
    options: filtered,
    currentValue: filtered.some((o) => o.value === option.currentValue)
      ? option.currentValue
      : filtered[0]?.value || "",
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
  fuzzy?: (val: string, name: string, desc: string) => boolean
): string | null {
  for (const candidate of candidates) {
    const exact = options.find(
      (o) => normalizeToken(o.value) === candidate || normalizeToken(o.name) === candidate
    )
    if (exact) return exact.value
  }
  if (!fuzzy) return null
  return (
    options.find((o) =>
      fuzzy(normalizeToken(o.value), normalizeToken(o.name), (o.description || "").toLowerCase())
    )?.value ?? null
  )
}

export function mapApprovalPolicyToAcpMode(
  policy: ApprovalPolicy,
  modeOption?: AcpConfigOption | null
): string | null {
  if (!modeOption || !Array.isArray(modeOption.options) || modeOption.options.length === 0) return null
  const eligible = modeOption.options.filter((o) => !isDroppedAcpMode(o.value, o.name))
  if (eligible.length === 0) return null

  const findAskMode = () =>
    findMatchingOption(
      eligible,
      ASK_CANDIDATES,
      (v, n, d) =>
        v.includes("ask") || n.includes("supervised") || d.includes("ask before edits and commands")
    )

  if (policy === "ask") return findAskMode()
  if (policy === "auto-edits") {
    return (
      findMatchingOption(
        eligible,
        AUTO_EDITS_CANDIDATES,
        (v, n, d) =>
          (v.includes("edit") && (v.includes("accept") || v.includes("auto"))) ||
          (n.includes("edit") && (n.includes("accept") || n.includes("auto"))) ||
          d.includes("approve file edits")
      ) ?? findAskMode()
    )
  }

  return findMatchingOption(
    eligible,
    AUTO_ALL_CANDIDATES,
    (v, n, d) =>
      v.includes("bypass") ||
      v.includes("full") ||
      n.includes("full-access") ||
      d.includes("without asking") ||
      d.includes("safe commands")
  )
}
