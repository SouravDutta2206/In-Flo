import type { AgentSlashCommand } from "@/shared/contracts/agents/configuration"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export interface ParsedSlashCommand {
  /** Normalized lowercase command name without leading `/`. */
  name: string
  /** Original-case command name without leading `/`. */
  rawName: string
  /** Trimmed argument text after the command name. */
  args: string
}

const LEADING_SLASH_COMMAND_RE = /^\s*\/([a-zA-Z0-9][a-zA-Z0-9_:-]*)(?:\s+([\s\S]*)|\s*$)/u

/**
 * Parses a leading slash command from user input.
 * Rejects ordinary prose and path-like tokens such as `/src/app.ts`.
 */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("/")) return null
  const firstSpace = trimmed.search(/\s/u)
  const firstToken = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)
  if (/[/\\]/.test(firstToken.slice(1))) return null

  const match = LEADING_SLASH_COMMAND_RE.exec(trimmed)
  if (!match) return null
  const rawName = match[1] ?? ""
  if (!rawName) return null
  return {
    name: rawName.toLowerCase(),
    rawName,
    args: (match[2] ?? "").trim(),
  }
}

export function isSlashCommandText(text: string): boolean {
  return parseSlashCommand(text) !== null
}

const MAINTENANCE_COMMANDS = new Set(["clear", "compact", "logout", "context", "usage"])

/** Maintenance commands only intercept when no files are attached. */
export function isMaintenanceSlashCommand(text: string, attachmentCount: number): boolean {
  if (attachmentCount > 0) return false
  const parsed = parseSlashCommand(text)
  return Boolean(parsed && MAINTENANCE_COMMANDS.has(parsed.name))
}

/** External ACP maintenance commands whose active turns must never accept mid-turn steers. */
export function isAcpMaintenanceCommand(text: string, attachmentCount: number): boolean {
  if (attachmentCount > 0) return false
  const name = parseSlashCommand(text)?.name
  return name === "compact" || name === "logout"
}

export function isSkillReloadSlashCommand(text: string, attachmentCount = 0): boolean {
  if (attachmentCount > 0) return false
  const parsed = parseSlashCommand(text)
  return Boolean(
    parsed && !parsed.args && (parsed.name === "reload-skills" || parsed.name === "reload-plugins")
  )
}

export type GoalCommand =
  { action: "show" | "pause" | "resume" | "clear" } | { action: "set"; objective: string }

export function parseGoalSlashCommand(text: string): GoalCommand | null {
  const parsed = parseSlashCommand(text)
  if (parsed?.name !== "goal") return null
  const lower = parsed.args.toLowerCase()
  if (!lower || lower === "show") return { action: "show" }
  if (lower === "pause" || lower === "resume" || lower === "clear") return { action: lower }
  return { action: "set", objective: parsed.args }
}

export function advertisesGoal(commands?: readonly AgentSlashCommand[]): boolean {
  return Boolean(commands?.some((c) => c.kind !== "skill" && c.name.trim().toLowerCase() === "goal"))
}

export interface BuiltinSlashCommandSpec extends AgentSlashCommand {
  spaces: WorkspaceSpace[]
}

export const BUILTIN_AGENT_SLASH_COMMANDS: readonly BuiltinSlashCommandSpec[] = [
  {
    name: "compact",
    description: "Summarize earlier conversation to free context window",
    inputHint: "Optional focus instructions",
    spaces: ["chat", "code"],
  },
  {
    name: "context",
    description: "Show current thread context window usage and compaction status",
    spaces: ["chat", "code"],
  },
  {
    name: "plan",
    description: "Write a read-only implementation plan before making edits",
    inputHint: "Task to plan",
    spaces: ["code"],
  },
  {
    name: "review",
    description: "Review uncommitted git diff or a target scope for bugs and edge cases",
    inputHint: "Optional branch, file, or scope",
    spaces: ["code"],
  },
]

/** Commands owned by In-Flo's UI/composer that shadow identically named ACP commands. */
export const INFLO_SHADOWED_ACP_COMMANDS = new Set([
  "clear",
  "logout",
  "model",
  "models",
  "think",
  "effort",
  "rewind",
  "undo",
  "export",
  "help",
  "new",
  "stash",
  "files",
  "diff",
  "permissions",
  "search",
  "research",
  "banks",
])

/** Terminal/TUI-only commands that cannot work inside a web/desktop chat composer. */
export const INFLO_SUPPRESSED_TUI_ACP_COMMANDS = new Set([
  "exit",
  "quit",
  "login",
  "config",
  "settings",
  "theme",
  "themes",
  "vim",
  "terminal-setup",
  "statusline",
  "approvals",
  "editor",
  "connect",
  "sessions",
  "resume",
  "doctor",
  "ide",
  "bug",
  "privacy-settings",
  "migrate-installer",
  "upgrade",
])

const CODEX_ALLOWED_NATIVE_COMMANDS = new Set(["compact", "goal", "review", "plan"])
const CLAUDE_SUPPRESSED = new Set([
  "cost",
  "memory",
  "fast",
  "add-dir",
  "install-github-app",
  "mcp",
  "output-style",
  "plugin",
  "status",
  "usage",
  "context",
  "rename",
  "todos",
  "hooks",
  "agents",
  "tasks",
  "sandbox",
  "stats",
  "voice",
  "chrome",
  "desktop",
  "mobile",
  "keybindings",
  "remote-control",
  "extra-usage",
  "insights",
  "copy",
  "color",
  "stickers",
  "passes",
  "bashes",
  "rate-limit-options",
])

export function isCodexAgent(opts: { agentId?: string; authDriver?: string }): boolean {
  return (
    opts.agentId === "acp:codex" || opts.authDriver === "codex_cli" || opts.authDriver === "codex_chatgpt"
  )
}

export const AGENT_SUPPRESSED_ACP_COMMANDS = new Map<string, ReadonlySet<string>>([
  ["acp:claude", CLAUDE_SUPPRESSED],
  ["claude", CLAUDE_SUPPRESSED],
])

/** Formats an advertised ACP command for display in the `/` menu and `/help`. */
export function formatAgentCommandLabel(
  command: AgentSlashCommand,
  opts: { agentId?: string; authDriver?: string } = {}
): string {
  if (command.kind === "skill" && isCodexAgent(opts)) {
    return `/skill:${command.name}`
  }
  return `/${command.name}`
}

/**
 * Translates a composer slash prompt (including `/skill:<name>` or stripped `$skill` names)
 * back to the wire command expected by the ACP server.
 */
export function resolveAcpWirePrompt(promptText: string, commands: readonly AgentSlashCommand[]): string {
  const parsed = parseSlashCommand(promptText)
  if (!parsed) return promptText
  const isSkillPrefix = parsed.name.startsWith("skill:")
  const lookupName = isSkillPrefix ? parsed.name.slice("skill:".length) : parsed.name
  if (!lookupName) return promptText
  const match = commands.find(
    (c) => c.name.trim().toLowerCase() === lookupName && (!isSkillPrefix || c.kind === "skill")
  )
  if (!match) return promptText
  const targetToken = match.wireName || (isSkillPrefix ? match.name : null)
  if (!targetToken) return promptText
  return promptText.replace(/^\s*\/[^\s]+/u, `/${targetToken}`)
}

/** Deduplicates commands case-insensitively; native commands shadow identically named skills. */
export function deduplicateCommands(commands: readonly AgentSlashCommand[]): AgentSlashCommand[] {
  const unique = new Map<string, AgentSlashCommand>()
  for (const command of commands) {
    const key = command.name.trim().toLowerCase()
    if (!key) continue
    const prior = unique.get(key)
    if (!prior || (prior.kind === "skill" && command.kind !== "skill")) {
      unique.set(key, command)
    }
  }
  return [...unique.values()]
}

export function filterAcpSlashCommands(
  commands: readonly AgentSlashCommand[],
  opts: { agentId?: string; authDriver?: string; hasConversationHistory?: boolean } = {}
): AgentSlashCommand[] {
  const codex = isCodexAgent(opts)
  const agentSuppressed =
    AGENT_SUPPRESSED_ACP_COMMANDS.get(opts.agentId ?? "") ??
    AGENT_SUPPRESSED_ACP_COMMANDS.get(opts.authDriver ?? "")

  return deduplicateCommands(commands).filter((command) => {
    const name = command.name.trim().toLowerCase()
    if (codex) {
      if (command.kind === "skill") return true
      return CODEX_ALLOWED_NATIVE_COMMANDS.has(name)
    }
    if (INFLO_SHADOWED_ACP_COMMANDS.has(name)) return false
    if (INFLO_SUPPRESSED_TUI_ACP_COMMANDS.has(name)) return false
    if (agentSuppressed?.has(name)) return false
    return true
  })
}

/**
 * Ranks a slash command against a user query (lower score = better match, null = no match).
 * Matches on command name always outrank description/hint matches.
 */
export function scoreSlashCommandMatch(
  name: string,
  description: string,
  inputHint: string | undefined,
  query: string
): number | null {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  const lowerName = name.toLowerCase()
  if (lowerName === q) return 0
  if (lowerName.startsWith(q)) return 1
  if (lowerName.includes(q)) return 2
  if (description.toLowerCase().includes(q)) return 10
  if (inputHint?.toLowerCase().includes(q)) return 12
  return null
}
