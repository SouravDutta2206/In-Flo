"use client"

import React, { isValidElement, lazy, memo, Suspense, useMemo, useState } from "react"
import { Check, Copy, WrapText } from "lucide-react"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import { highlightCodeToHtml } from "@/components/files/prism-highlighter"
import { cn } from "@/lib/utils"

const LazyMermaidDiagram = lazy(() => import("@/components/files/mermaid-diagram"))

// [displayLabel, iconFilenameHint]
const LANGUAGE_META: Readonly<Record<string, readonly [string, string]>> = {
  typescript: ["TypeScript", "file.ts"],
  ts: ["TypeScript", "file.ts"],
  tsx: ["TSX", "file.tsx"],
  javascript: ["JavaScript", "file.js"],
  js: ["JavaScript", "file.js"],
  mjs: ["JavaScript", "file.js"],
  cjs: ["JavaScript", "file.js"],
  jsx: ["JSX", "file.jsx"],
  python: ["Python", "file.py"],
  py: ["Python", "file.py"],
  json: ["JSON", "file.json"],
  css: ["CSS", "file.css"],
  scss: ["SCSS", "file.scss"],
  html: ["HTML", "file.html"],
  xml: ["XML", "file.xml"],
  svg: ["SVG", "file.svg"],
  markdown: ["Markdown", "file.md"],
  md: ["Markdown", "file.md"],
  mdx: ["MDX", "file.mdx"],
  sh: ["Shell", "script.sh"],
  shell: ["Shell", "script.sh"],
  bash: ["Bash", "script.sh"],
  zsh: ["Zsh", "script.sh"],
  powershell: ["PowerShell", "script.ps1"],
  ps1: ["PowerShell", "script.ps1"],
  rust: ["Rust", "main.rs"],
  rs: ["Rust", "main.rs"],
  go: ["Go", "main.go"],
  java: ["Java", "Main.java"],
  kotlin: ["Kotlin", "Main.kt"],
  kt: ["Kotlin", "Main.kt"],
  c: ["C", "main.c"],
  cpp: ["C++", "main.cpp"],
  csharp: ["C#", "Program.cs"],
  cs: ["C#", "Program.cs"],
  sql: ["SQL", "query.sql"],
  yaml: ["YAML", "config.yaml"],
  yml: ["YAML", "config.yml"],
  toml: ["TOML", "config.toml"],
  dockerfile: ["Dockerfile", "Dockerfile"],
  docker: ["Dockerfile", "Dockerfile"],
  diff: ["Diff", "changes.diff"],
  graphql: ["GraphQL", "schema.graphql"],
  ruby: ["Ruby", "app.rb"],
  rb: ["Ruby", "app.rb"],
  php: ["PHP", "index.php"],
  swift: ["Swift", "App.swift"],
  dart: ["Dart", "main.dart"],
  lua: ["Lua", "init.lua"],
  makefile: ["Makefile", "Makefile"],
  mermaid: ["Mermaid", "diagram.mmd"],
  mmd: ["Mermaid", "diagram.mmd"],
  ini: ["INI", "config.ini"],
  log: ["Log", "app.log"],
  text: ["Text", "code.txt"],
  txt: ["Text", "code.txt"],
  plain: ["Text", "code.txt"],
  plaintext: ["Text", "code.txt"],
}

function extractTextFromReactNode(node: React.ReactNode): string {
  if (typeof node === "string") return node
  if (typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractTextFromReactNode).join("")
  if (isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractTextFromReactNode(node.props.children)
  }
  return ""
}

function isPlainTextLanguage(lang: string): boolean {
  return !lang || lang === "text" || lang === "txt" || lang === "plain" || lang === "plaintext"
}

interface MarkdownCodeBlockProps {
  code: string
  language?: string
  title?: string
  className?: string
}

const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  code,
  language = "text",
  title,
  className,
}: MarkdownCodeBlockProps) {
  const [copied, setCopied] = useState(false)
  const [wrap, setWrap] = useState(false)

  const normalizedLang = (language || "text").trim().toLowerCase()
  const meta = LANGUAGE_META[normalizedLang]
  const trimmedTitle = title?.trim()
  const displayTitle =
    trimmedTitle || meta?.[0] || (normalizedLang && normalizedLang !== "text" ? normalizedLang : "Code")
  const iconHint = trimmedTitle || meta?.[1] || "code.txt"
  const plain = isPlainTextLanguage(normalizedLang)

  // Strip a single trailing newline typical of fenced blocks so there's no blank ghost line
  const trimmedCode = code.endsWith("\n") ? code.slice(0, -1) : code

  const highlightedHtml = useMemo(
    () => (plain ? null : highlightCodeToHtml(trimmedCode, normalizedLang)),
    [trimmedCode, normalizedLang, plain]
  )

  const handleCopy = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(trimmedCode)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      // Ignore clipboard error
    }
  }

  return (
    <div
      className={cn(
        "chat-markdown-codeblock relative overflow-hidden rounded-lg border border-border/75 bg-secondary dark:border-border/65 dark:bg-code",
        className
      )}
      data-wrap={wrap ? "true" : "false"}
      data-language={normalizedLang || "text"}
    >
      <div className="chat-markdown-codeblock-header flex h-8 items-center justify-between gap-2 border-b border-border/45 px-3 select-none">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
          <FileEntryIcon pathValue={iconHint} kind="file" className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{displayTitle}</span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => setWrap((v) => !v)}
            aria-pressed={wrap}
            title={wrap ? "Disable word wrap" : "Toggle word wrap"}
            className={cn(
              "inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors",
              wrap
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            )}
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => void handleCopy()}
            title={copied ? "Copied" : "Copy code"}
            aria-label={copied ? "Copied" : "Copy code"}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-primary" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      <pre className="inflo-code-view overflow-x-auto">
        {highlightedHtml !== null ? (
          <code
            className={`language-${normalizedLang}`}
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <code>{trimmedCode}</code>
        )}
      </pre>
    </div>
  )
})

interface MarkdownPreProps extends React.HTMLAttributes<HTMLPreElement> {
  children?: React.ReactNode
}

export const MarkdownPre = memo(function MarkdownPre({ children }: MarkdownPreProps) {
  let language = "text"
  let title: string | undefined
  let codeText = ""

  if (
    isValidElement<{ className?: string; children?: React.ReactNode; node?: { data?: { meta?: string } } }>(
      children
    )
  ) {
    const cls = children.props.className || ""
    const langMatch = /language-([^\s]+)/i.exec(cls)
    if (langMatch?.[1]) language = langMatch[1]
    const meta = children.props.node?.data?.meta
    if (typeof meta === "string") {
      const titleMatch = /(?:title|filename)=["']?([^"'\s]+)["']?/i.exec(meta)
      if (titleMatch?.[1]) title = titleMatch[1]
    }
    codeText = extractTextFromReactNode(children.props.children)
  } else {
    codeText = extractTextFromReactNode(children)
  }

  const normalized = language.trim().toLowerCase()
  if (normalized === "mermaid" || normalized === "mmd") {
    const trimmed = codeText.endsWith("\n") ? codeText.slice(0, -1) : codeText
    return (
      <Suspense
        fallback={
          <div className="my-2 rounded-lg border border-border/75 bg-muted/30 px-4 py-6 text-center text-xs text-muted-foreground">
            Rendering Mermaid diagram…
          </div>
        }
      >
        <LazyMermaidDiagram code={trimmed} title={title} compact showSourceToggle />
      </Suspense>
    )
  }

  return <MarkdownCodeBlock code={codeText} language={language} title={title} />
})
