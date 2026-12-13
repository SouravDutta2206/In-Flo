"use client"

import React, { memo, useCallback, useMemo, useRef } from "react"
import ReactMarkdown, { type Options } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
import "katex/dist/katex.min.css"
import {
  AlertTriangle,
  ExternalLink,
  Info,
  Lightbulb,
  MessageSquareWarning,
  OctagonAlert,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { MarkdownPre } from "@/components/files/code-block"
import { MarkdownTable } from "@/features/chat/messages/rendering/markdown-table"
import { MarkdownFileLink } from "@/features/chat/messages/rendering/markdown-file-link"
import { CitationLink, SourcesFooter } from "@/features/chat/messages/citations/sources-footer"
import { useChat } from "@/features/chat/use-chat"
import { getThreadPanelKey } from "@/features/workspace/panel/right-panel-store"
import {
  extractContextualWorkspacePaths,
  matchContextualPath,
  openWorkspaceFileResolved,
  stripWorkspacePrefix,
} from "@/features/workspace/external-editors/workspace-file-open"
import { ComposerCitationLink } from "@/features/chat/messages/citations/assistant-quote-navigation"
import { parseCitationHref } from "@/shared/chat/composer-citation"
import type { SourceItem } from "@/shared/contracts/chat/messages"

interface MessageContentProps {
  content: string
  isUser: boolean
  isStreaming?: boolean
  sources?: Record<string, SourceItem>
  hideSourcesFooter?: boolean
  compact?: boolean
  className?: string
  assistantQuoteSourceId?: string
  assistantQuoteSection?: string
}

const KNOWN_FILE_EXT =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|md|mdx|css|scss|html|htm|xml|py|rs|go|java|kt|c|cpp|h|hpp|cs|sh|zsh|ps1|yml|yaml|toml|sql|csv|tsv|txt|svg|png|jpg|jpeg|webp|gif|pdf|env|gitignore|lock|prisma|graphql|rb|php|swift|dart|lua)$/i

export function parseWorkspaceFileTarget(raw: string): { path: string; line: number | null } | null {
  const trimmed = raw
    .trim()
    .replace(/^@+/, "")
    .replace(/^file:\/\/\/?/i, "")
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) || trimmed.includes(" ")) {
    return null
  }

  let clean = trimmed
  let line: number | null = null

  const hashMatch = clean.match(/#L(\d+)(?:-L?\d+)?$/i)
  if (hashMatch) {
    line = Number.parseInt(hashMatch[1], 10)
    clean = clean.slice(0, hashMatch.index)
  } else {
    const colonMatch = clean.match(/:(\d+)(?::\d+)?$/)
    if (colonMatch) {
      line = Number.parseInt(colonMatch[1], 10)
      clean = clean.slice(0, colonMatch.index)
    }
  }

  if (!KNOWN_FILE_EXT.test(clean)) return null
  return { path: clean.replace(/\\/g, "/"), line }
}

const HAS_MATH_RE = /\$|\(\(/
const IDENTITY_URL_TRANSFORM = (url: string) => url

function normalizeMarkdownContent(
  text: string,
  sources?: MessageContentProps["sources"],
  preserveSingleLineBreaks?: boolean
): string {
  const hasSources = Boolean(sources && Object.keys(sources).length > 0)
  const hasMath = HAS_MATH_RE.test(text)
  if (!hasMath && !hasSources && !preserveSingleLineBreaks) return text.trim()

  const codeBlocks: string[] = []
  let processedText = text.includes("`")
    ? text.replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => {
        codeBlocks.push(match)
        return `___CODE${codeBlocks.length - 1}___`
      })
    : text

  const displayMath: string[] = []
  const inlineMath: string[] = []
  if (hasMath) {
    processedText = processedText.replace(/\$\$([\s\S]*?)\$\$/g, (match, formula) => {
      const trimmed = String(formula).trim()
      displayMath.push(trimmed ? `$$\n${trimmed}\n$$` : match)
      return `___DISPLAY_MATH${displayMath.length - 1}___`
    })

    processedText = processedText.replace(
      /\$([^$\n]+?)\$|\(\(([^$\n]+?)\)\)/g,
      (match, formula1, formula2) => {
        const formula = (formula1 || formula2 || "").toString()
        const usesDollar = match.startsWith("$")
        inlineMath.push(usesDollar ? `$${formula.trim()}$` : `\\(${formula.trim()}\\)`)
        return `___INLINE_MATH${inlineMath.length - 1}___`
      }
    )
  }

  if (hasSources && sources) {
    processedText = processedText.replace(/\[(\d+)\](?!\()/g, (match, id) => {
      return sources[id] ? `[${id}](citation:${id})` : match
    })
  }

  if (preserveSingleLineBreaks) {
    processedText = processedText.replace(/([^\n])\n(?![\n#>*\-+`]|\d+\.\s|\|)/g, "$1  \n")
  }

  if (displayMath.length > 0) {
    processedText = processedText.replace(
      /___DISPLAY_MATH(\d+)___/g,
      (_m, index) => `\n\n${displayMath[parseInt(index, 10)]}\n\n`
    )
  }
  if (inlineMath.length > 0) {
    processedText = processedText.replace(
      /___INLINE_MATH(\d+)___/g,
      (_m, index) => inlineMath[parseInt(index, 10)]
    )
  }
  if (codeBlocks.length > 0) {
    processedText = processedText.replace(/___CODE(\d+)___/g, (_m, index) => codeBlocks[parseInt(index, 10)])
  }
  return processedText.trim()
}

type GitHubAlertKind = "note" | "tip" | "important" | "warning" | "caution"

const ALERT_META: Record<
  GitHubAlertKind,
  { label: string; icon: React.ComponentType<{ className?: string }>; colorClass: string }
> = {
  note: { label: "Note", icon: Info, colorClass: "text-info-foreground" },
  tip: { label: "Tip", icon: Lightbulb, colorClass: "text-success-foreground" },
  important: {
    label: "Important",
    icon: MessageSquareWarning,
    colorClass: "text-purple-500 dark:text-purple-400",
  },
  warning: { label: "Warning", icon: AlertTriangle, colorClass: "text-warning-foreground" },
  caution: { label: "Caution", icon: OctagonAlert, colorClass: "text-error-foreground" },
}

function parseGitHubAlertFromBlockquote(children: React.ReactNode): {
  kind: GitHubAlertKind
  body: React.ReactNode
} | null {
  const childArray = React.Children.toArray(children)
  for (let i = 0; i < childArray.length; i++) {
    const child = childArray[i]
    if (!React.isValidElement<{ children?: React.ReactNode }>(child)) continue
    const innerArray = React.Children.toArray(child.props.children)
    const firstInner = innerArray[0]
    if (typeof firstInner !== "string") return null
    const match = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:\r?\n)?/i.exec(firstInner)
    if (!match) return null

    const kind = match[1].toLowerCase() as GitHubAlertKind
    const remainingFirstText = firstInner.slice(match[0].length)
    const restInner = [...(remainingFirstText ? [remainingFirstText] : []), ...innerArray.slice(1)]
    const updatedParagraph = restInner.length > 0 ? React.cloneElement(child, {}, ...restInner) : null
    const body = [
      ...childArray.slice(0, i),
      ...(updatedParagraph ? [updatedParagraph] : []),
      ...childArray.slice(i + 1),
    ]
    return { kind, body }
  }
  return null
}

interface CodeProps extends React.HTMLAttributes<HTMLElement> {
  className?: string
  children?: React.ReactNode
}

const REMARK_BASE = [remarkGfm]
const REMARK_MATH = [remarkGfm, remarkMath]
const REHYPE_MATH: Options["rehypePlugins"] = [
  [
    rehypeKatex,
    {
      strict: false,
      throwOnError: false,
      trust: true,
      macros: { "\\eqref": "\\href{#1}{}" },
    },
  ],
]

export const MessageContent = memo(function MessageContent({
  content,
  isUser,
  isStreaming,
  sources,
  hideSourcesFooter = false,
  compact = false,
  className,
  assistantQuoteSourceId,
  assistantQuoteSection,
}: MessageContentProps) {
  const { activeSpace, threadId, threadWorkspacePath, threadProjectId, projects, defaultWorkspace } = useChat(
    (state) => ({
      activeSpace: state.activeSpace,
      threadId: state.currentThread?.id,
      threadWorkspacePath: state.currentThread?.workspacePath,
      threadProjectId: state.currentThread?.projectId,
      projects: state.projects,
      defaultWorkspace: state.settings.defaultWorkspace,
    })
  )
  const threadKey = getThreadPanelKey(threadId, activeSpace)

  const workspaceRoot = useMemo(() => {
    if (activeSpace !== "code") return null
    if (threadWorkspacePath) return threadWorkspacePath
    if (threadProjectId) {
      const found = projects.find((p) => p.id === threadProjectId)
      if (found) return found.rootPath
    }
    return projects[0]?.rootPath || defaultWorkspace || null
  }, [activeSpace, threadWorkspacePath, threadProjectId, projects, defaultWorkspace])

  const contentRef = useRef(content)
  contentRef.current = content
  const workspaceRootRef = useRef(workspaceRoot)
  workspaceRootRef.current = workspaceRoot
  const sourcesRef = useRef(sources)
  sourcesRef.current = sources

  const localContextPathsRef = useRef<string[]>([])
  const localContextCacheKeyRef = useRef<string>("")
  const getLocalContextPaths = useCallback(() => {
    if (activeSpace !== "code") return []
    const key = `${workspaceRootRef.current ?? ""}\0${contentRef.current}`
    if (localContextCacheKeyRef.current !== key) {
      localContextCacheKeyRef.current = key
      localContextPathsRef.current = extractContextualWorkspacePaths(
        contentRef.current,
        undefined,
        workspaceRootRef.current
      )
    }
    return localContextPathsRef.current
  }, [activeSpace])

  const resolveDisplayPath = useCallback(
    (rawPath: string) => {
      const stripped = stripWorkspacePrefix(rawPath, workspaceRootRef.current)
      if (!stripped.includes("/")) {
        const contextual = matchContextualPath(stripped, getLocalContextPaths())
        if (contextual) return contextual
      }
      return stripped
    },
    [getLocalContextPaths]
  )

  const openWorkspaceFile = useCallback(
    (target: { path: string; line: number | null }) => {
      void openWorkspaceFileResolved({
        threadKey,
        workspaceRoot: workspaceRootRef.current,
        rawPath: target.path,
        line: target.line,
        contextPaths: getLocalContextPaths(),
      })
    },
    [getLocalContextPaths, threadKey]
  )

  const components = useMemo(
    () => ({
      pre: MarkdownPre,
      table: MarkdownTable,
      blockquote: ({ children, ...props }: React.BlockquoteHTMLAttributes<HTMLQuoteElement>) => {
        const alert = parseGitHubAlertFromBlockquote(children)
        if (alert) {
          const meta = ALERT_META[alert.kind]
          const Icon = meta.icon
          return (
            <div className="chat-markdown-alert" data-alert={alert.kind}>
              <div className={cn("mb-1 flex items-center gap-1.5 text-xs font-semibold", meta.colorClass)}>
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{meta.label}</span>
              </div>
              <div className="text-sm leading-relaxed [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">
                {alert.body}
              </div>
            </div>
          )
        }
        return <blockquote {...props}>{children}</blockquote>
      },
      code: ({ className: codeClassName, children, ...props }: CodeProps) => {
        const isFenced = Boolean(/language-/.test(codeClassName || ""))
        if (!isFenced) {
          const rawText = typeof children === "string" ? children : ""
          const fileTarget = activeSpace === "code" && rawText ? parseWorkspaceFileTarget(rawText) : null

          if (fileTarget) {
            return (
              <MarkdownFileLink
                path={resolveDisplayPath(fileTarget.path)}
                line={fileTarget.line}
                label={rawText}
                onOpen={openWorkspaceFile}
              />
            )
          }

          return (
            <code {...props} className={codeClassName}>
              {children}
            </code>
          )
        }
        return (
          <code {...props} className={cn(codeClassName, "bg-transparent")}>
            {children}
          </code>
        )
      },
      a: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
        const citation = isUser ? parseCitationHref(href) : null
        if (citation) return <ComposerCitationLink citation={citation} />

        if (href?.startsWith("citation:")) {
          const id = href.slice(9)
          const source = sourcesRef.current?.[id]
          if (source) return <CitationLink id={id} source={source} />
        }
        if (activeSpace === "code" && href) {
          const fileTarget = parseWorkspaceFileTarget(href)
          if (fileTarget) {
            return (
              <MarkdownFileLink
                path={resolveDisplayPath(fileTarget.path)}
                line={fileTarget.line}
                label={children}
                onOpen={openWorkspaceFile}
              />
            )
          }
        }
        const isExternal = Boolean(href && /^https?:\/\//i.test(href))
        return (
          <a
            href={href}
            target={isExternal ? "_blank" : undefined}
            rel={isExternal ? "noopener noreferrer" : undefined}
            {...props}
          >
            {children}
            {isExternal && (
              <ExternalLink
                aria-hidden="true"
                className="ml-0.5 inline h-[0.75em] w-[0.75em] align-[-0.05em] opacity-65"
              />
            )}
          </a>
        )
      },
    }),
    [activeSpace, isUser, resolveDisplayPath, openWorkspaceFile]
  )

  const normalizedContent = useMemo(
    () => normalizeMarkdownContent(content, sources, isUser),
    [content, sources, isUser]
  )
  const hasMath = HAS_MATH_RE.test(normalizedContent)

  return (
    <div
      data-streaming={isStreaming ? "true" : undefined}
      data-assistant-quote-source={assistantQuoteSourceId}
      data-assistant-quote-section={assistantQuoteSection}
      className={cn(
        "chat-markdown",
        compact && "chat-markdown-sm",
        isUser && "user-message-markdown text-message-foreground text-[0.9375rem]",
        className
      )}
    >
      <ReactMarkdown
        remarkPlugins={hasMath ? REMARK_MATH : REMARK_BASE}
        rehypePlugins={hasMath ? REHYPE_MATH : undefined}
        components={components}
        urlTransform={IDENTITY_URL_TRANSFORM}
      >
        {normalizedContent}
      </ReactMarkdown>

      {!isUser && !hideSourcesFooter && sources && Object.keys(sources).length > 0 && (
        <SourcesFooter content={content} sources={sources} />
      )}
    </div>
  )
})
