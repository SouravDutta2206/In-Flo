"use client"

import * as React from "react"
import {
  Bookmark,
  Brain,
  Download,
  Eraser,
  FileDiff,
  Files,
  Globe,
  HelpCircle,
  Library,
  Loader2,
  LogOut,
  PlusSquare,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Telescope,
  Terminal,
  type LucideIcon,
} from "lucide-react"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { ComposerBanner } from "@/features/chat/composer/actions/composer-surface"
import { cn } from "@/lib/utils"
import {
  BUILTIN_AGENT_SLASH_COMMANDS,
  filterAcpSlashCommands,
  formatAgentCommandLabel,
  scoreSlashCommandMatch,
} from "@/shared/chat/slash-commands"
import type { AgentSlashCommand, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export type ComposerTriggerKind = "path" | "slash-command"

export interface ComposerTrigger {
  kind: ComposerTriggerKind
  query: string
  rangeStart: number
  rangeEnd: number
}

export type ComposerSlashCommandId =
  | "new"
  | "stash"
  | "clear"
  | "logout"
  | "model"
  | "think"
  | "rewind"
  | "export"
  | "help"
  | "files"
  | "diff"
  | "permissions"
  | "search"
  | "research"
  | "banks"

export type ComposerCommandItem =
  | {
      id: string
      type: "path"
      path: string
      pathKind: "file" | "dir"
      label: string
      description: string
    }
  | {
      id: string
      type: "slash-command"
      command: ComposerSlashCommandId
      label: string
      description: string
      inputHint?: string
      icon: LucideIcon
      active?: boolean
    }
  | {
      id: string
      type: "agent-slash-command"
      command: AgentSlashCommand
      source: "builtin" | "acp"
      agentName?: string
      label: string
      insertLabel?: string
      description: string
      inputHint?: string
    }

/**
 * Detects an active `@path` mention (Code space) or leading `/command` trigger at the caret.
 * Supports `:` inside command names (e.g. `/mcp:foo`) and rejects path-like words (`/a/b`).
 */
export function detectComposerTrigger(
  text: string,
  cursor: number,
  space: WorkspaceSpace
): ComposerTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length))
  const before = text.slice(0, safeCursor)

  const slashMatch = /^\/([a-zA-Z0-9_:-]*)$/.exec(before)
  if (slashMatch) {
    let wordEnd = safeCursor
    while (wordEnd < text.length && !/\s/.test(text[wordEnd] ?? "")) {
      wordEnd += 1
    }
    if (!/[/\\]/.test(text.slice(1, wordEnd))) {
      return {
        kind: "slash-command",
        query: slashMatch[1] ?? "",
        rangeStart: 0,
        rangeEnd: wordEnd,
      }
    }
  }

  if (space === "code") {
    const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(before)
    if (atMatch) {
      const token = atMatch[1] ?? ""
      const atIdx = before.lastIndexOf("@")
      return {
        kind: "path",
        query: token,
        rangeStart: atIdx,
        rangeEnd: safeCursor,
      }
    }
  }

  return null
}

export function buildSlashCommandItems(opts: {
  space: WorkspaceSpace
  query: string
  webSearch: boolean
  deepResearch: boolean
  selectedAgentId?: string
  activeExternalAgent?: ExternalAgentConfig | null
  hasConversationHistory?: boolean
  currentThinkingLabel?: string | null
}): Array<Exclude<ComposerCommandItem, { type: "path" }>> {
  const isExternal = Boolean(
    opts.space === "code" && opts.selectedAgentId && opts.selectedAgentId !== "builtin"
  )
  const agentItems: Array<Extract<ComposerCommandItem, { type: "agent-slash-command" }>> = []

  if (isExternal) {
    const advertised = opts.activeExternalAgent?.advertisedSlashCommands ?? []
    for (const cmd of filterAcpSlashCommands(advertised, {
      agentId: opts.activeExternalAgent?.id ?? opts.selectedAgentId,
      authDriver: opts.activeExternalAgent?.authDriver,
      hasConversationHistory: opts.hasConversationHistory,
    })) {
      const normalized = cmd.name.trim().toLowerCase()
      const insertLabel = formatAgentCommandLabel(cmd, {
        agentId: opts.activeExternalAgent?.id ?? opts.selectedAgentId,
        authDriver: opts.activeExternalAgent?.authDriver,
      })
      const displayLabel =
        cmd.kind === "skill" && cmd.displayName && insertLabel.startsWith("/skill:")
          ? `/skill:${cmd.displayName}`
          : insertLabel
      agentItems.push({
        id: `agent-cmd:${opts.activeExternalAgent?.id || "acp"}:${normalized}`,
        type: "agent-slash-command",
        command: cmd,
        source: "acp",
        agentName: opts.activeExternalAgent?.name,
        label: displayLabel,
        insertLabel,
        description: cmd.description || `Run ${opts.activeExternalAgent?.name || "agent"} command`,
        inputHint: cmd.inputHint,
      })
    }
  } else {
    for (const spec of BUILTIN_AGENT_SLASH_COMMANDS) {
      if (!spec.spaces.includes(opts.space)) continue
      agentItems.push({
        id: `agent-cmd:builtin:${spec.name}`,
        type: "agent-slash-command",
        command: {
          name: spec.name,
          description: spec.description,
          inputHint: spec.inputHint,
        },
        source: "builtin",
        label: `/${spec.name}`,
        description: spec.description || "",
        inputHint: spec.inputHint,
      })
    }
  }

  const workspaceItems: Array<Extract<ComposerCommandItem, { type: "slash-command" }>> = [
    {
      id: "cmd:clear",
      type: "slash-command",
      command: "clear",
      label: "/clear",
      description: "Reset conversation context; earlier messages stay visible",
      icon: Eraser,
    },
    ...(isExternal
      ? [
          {
            id: "cmd:logout",
            type: "slash-command" as const,
            command: "logout" as const,
            label: "/logout",
            description: `Sign out of ${opts.activeExternalAgent?.name || "active agent"}`,
            icon: LogOut,
          },
        ]
      : []),
    {
      id: "cmd:model",
      type: "slash-command",
      command: "model",
      label: "/model",
      description: "Switch model or agent for this thread",
      inputHint: "Optional query",
      icon: Sparkles,
    },
    {
      id: "cmd:think",
      type: "slash-command",
      command: "think",
      label: "/think",
      description: opts.currentThinkingLabel
        ? `Current: ${opts.currentThinkingLabel} · Change reasoning effort level`
        : "Change reasoning effort level",
      inputHint: "off | low | medium | high",
      icon: Brain,
    },
    {
      id: "cmd:new",
      type: "slash-command",
      command: "new",
      label: "/new",
      description: "Start a new conversation thread",
      icon: PlusSquare,
    },
    {
      id: "cmd:export",
      type: "slash-command",
      command: "export",
      label: "/export",
      description: "Download current thread transcript as Markdown",
      icon: Download,
    },
    {
      id: "cmd:stash",
      type: "slash-command",
      command: "stash",
      label: "/stash",
      description: "Stash current draft prompt for later (Ctrl+Shift+S)",
      icon: Bookmark,
    },
  ]

  if (opts.space === "code") {
    workspaceItems.push(
      {
        id: "cmd:rewind",
        type: "slash-command",
        command: "rewind",
        label: "/rewind",
        description: "Roll back workspace and messages to the previous turn",
        icon: RotateCcw,
      },
      {
        id: "cmd:files",
        type: "slash-command",
        command: "files",
        label: "/files",
        description: "Open Workspace Files Explorer",
        icon: Files,
      },
      {
        id: "cmd:diff",
        type: "slash-command",
        command: "diff",
        label: "/diff",
        description: "Open Working Tree Diff panel",
        icon: FileDiff,
      },
      {
        id: "cmd:permissions",
        type: "slash-command",
        command: "permissions",
        label: "/permissions",
        description: "Change agent permission level",
        icon: ShieldCheck,
      }
    )
  } else {
    workspaceItems.push(
      {
        id: "cmd:search",
        type: "slash-command",
        command: "search",
        label: "/search",
        description: opts.webSearch ? "Turn off Web Search" : "Turn on Web Search",
        icon: Globe,
        active: opts.webSearch,
      },
      {
        id: "cmd:research",
        type: "slash-command",
        command: "research",
        label: "/research",
        description: opts.deepResearch ? "Turn off Deep Research" : "Arm 4-phase Deep Research",
        icon: Telescope,
        active: opts.deepResearch,
      },
      {
        id: "cmd:banks",
        type: "slash-command",
        command: "banks",
        label: "/banks",
        description: "Open Document Banks panel",
        icon: Library,
      }
    )
  }

  workspaceItems.push({
    id: "cmd:help",
    type: "slash-command",
    command: "help",
    label: "/help",
    description: "Show available slash commands",
    icon: HelpCircle,
  })

  // Keep native commands ahead of skills in default ordering
  const sortedAgentItems = [
    ...agentItems.filter((i) => i.command.kind !== "skill"),
    ...agentItems.filter((i) => i.command.kind === "skill"),
  ]
  const all: Array<Exclude<ComposerCommandItem, { type: "path" }>> = [...sortedAgentItems, ...workspaceItems]

  const q = opts.query.trim()
  if (!q) return all

  return all
    .map((item, idx) => {
      const displayToken = item.label.replace(/^\/+/, "")
      const primaryScore = scoreSlashCommandMatch(displayToken, item.description, item.inputHint, q)
      const rawScore =
        item.type === "agent-slash-command" && displayToken !== item.command.name
          ? scoreSlashCommandMatch(item.command.name, item.description, item.inputHint, q)
          : null
      const score =
        primaryScore !== null && rawScore !== null
          ? Math.min(primaryScore, rawScore)
          : (primaryScore ?? rawScore)
      return score === null ? null : { item, score, idx }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => a.score - b.score || a.idx - b.idx)
    .map((entry) => entry.item)
}

function CommandRow({
  item,
  isActive,
  onHighlight,
  onSelect,
}: {
  item: ComposerCommandItem
  isActive: boolean
  onHighlight: () => void
  onSelect: () => void
}) {
  const descRef = React.useRef<HTMLSpanElement>(null)
  const [truncated, setTruncated] = React.useState(false)

  React.useLayoutEffect(() => {
    const el = descRef.current
    if (!el) return
    const check = () => setTruncated(el.scrollWidth > el.clientWidth + 1)
    check()
    const observer = new ResizeObserver(check)
    observer.observe(el)
    return () => observer.disconnect()
  }, [item.description])

  const row = (
    <div
      role="option"
      aria-selected={isActive}
      data-composer-item-id={item.id}
      onMouseMove={() => {
        if (!isActive) onHighlight()
      }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onSelect}
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors",
        isActive ? "bg-accent text-accent-foreground" : "text-foreground/90 hover:bg-accent/60"
      )}
    >
      {item.type === "path" ? (
        <FileEntryIcon pathValue={item.path} kind={item.pathKind} className="h-3.5 w-3.5 shrink-0" />
      ) : item.type === "agent-slash-command" ? (
        <Terminal aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-primary/80" />
      ) : (
        <item.icon
          aria-hidden="true"
          className={cn("h-3.5 w-3.5 shrink-0", item.active ? "text-primary" : "text-secondary-label")}
        />
      )}

      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="max-w-[45%] shrink-0 truncate font-medium">
          {item.label}
          {item.type !== "path" && item.inputHint && (
            <span className="ml-1.5 font-normal text-secondary-label/80">{item.inputHint}</span>
          )}
        </span>
        <span
          ref={descRef}
          data-command-description
          className="min-w-0 flex-1 truncate text-left text-secondary-label"
        >
          {item.description}
        </span>
        {item.type === "agent-slash-command" && (
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {item.command.kind === "skill"
              ? item.command.skillSource === "app"
                ? "App"
                : item.command.skillSource === "system"
                  ? "System"
                  : item.command.skillSource === "personal"
                    ? "Personal"
                    : item.command.skillSource === "project"
                      ? "Project"
                      : "Skill"
              : item.source === "acp"
                ? item.agentName || "Agent"
                : "Built-in"}
          </span>
        )}
      </span>
    </div>
  )

  if (!truncated || !item.description) return row

  return (
    <Tooltip>
      <TooltipTrigger asChild>{row}</TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs whitespace-pre-wrap break-words text-xs">
        {item.description}
      </TooltipContent>
    </Tooltip>
  )
}

export function ComposerCommandMenu({
  items,
  agentNotice,
  isLoading,
  triggerKind,
  activeItemId,
  onHighlightedItemChange,
  onSelect,
}: {
  items: ComposerCommandItem[]
  agentNotice?: string | null
  isLoading: boolean
  triggerKind: ComposerTriggerKind
  activeItemId: string | null
  onHighlightedItemChange: (itemId: string) => void
  onSelect: (item: ComposerCommandItem) => void
}) {
  const listRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (!activeItemId || !listRef.current) return
    const el = listRef.current.querySelector<HTMLElement>(
      `[data-composer-item-id="${CSS.escape(activeItemId)}"]`
    )
    el?.scrollIntoView({ block: "nearest" })
  }, [activeItemId])

  return (
    <div className="pointer-events-auto absolute inset-x-0 bottom-[calc(100%-1rem-1px)] z-[5] mx-auto w-[calc(100%-2*var(--chat-composer-drawer-inset))]">
      <ComposerBanner.Surface
        ref={listRef}
        data-composer-command-drawer="true"
        className="flex max-h-72 flex-col overflow-hidden"
      >
        {agentNotice && (
          <div
            role="status"
            className="border-b border-border/40 px-3 py-1.5 text-[11px] text-secondary-label"
          >
            {agentNotice}
          </div>
        )}
        {items.length > 0 ? (
          <TooltipProvider delayDuration={300}>
            <div
              role="listbox"
              aria-label={triggerKind === "path" ? "Files and folders" : "Commands"}
              className="flex-1 overflow-y-auto p-1.5"
            >
              {items.map((item) => (
                <CommandRow
                  key={item.id}
                  item={item}
                  isActive={item.id === activeItemId}
                  onHighlight={() => onHighlightedItemChange(item.id)}
                  onSelect={() => onSelect(item)}
                />
              ))}
            </div>
          </TooltipProvider>
        ) : agentNotice ? null : (
          <div className="flex items-center gap-2 px-4 py-3 text-xs text-secondary-label">
            {isLoading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Searching workspace files…</span>
              </>
            ) : (
              <span>{triggerKind === "path" ? "No matching files or folders." : "No matching command."}</span>
            )}
          </div>
        )}
      </ComposerBanner.Surface>
    </div>
  )
}
