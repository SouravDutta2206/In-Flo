"use client"

import React, { isValidElement, useMemo, useState } from "react"
import { Check, Copy, WrapText } from "lucide-react"
import { FileEntryIcon } from "@/components/right-panel/files/file-entry-icon"
import { highlightCodeToLines } from "@/lib/prism-highlighter"
import { cn } from "@/lib/utils"

const LANGUAGE_FILE_HINT: Record<string, string> = {
  ts: "file.ts",
  typescript: "file.ts",
  tsx: "file.tsx",
  js: "file.js",
  javascript: "file.js",
  jsx: "file.jsx",
  mjs: "file.js",
  cjs: "file.js",
  py: "file.py",
  python: "file.py",
  json: "file.json",
  css: "file.css",
  scss: "file.scss",
  html: "file.html",
  xml: "file.xml",
  svg: "file.svg",
  md: "file.md",
  markdown: "file.md",
  mdx: "file.mdx",
  sh: "script.sh",
  bash: "script.sh",
  zsh: "script.sh",
  shell: "script.sh",
  ps1: "script.ps1",
  powershell: "script.ps1",
  rs: "main.rs",
  rust: "main.rs",
  go: "main.go",
  java: "Main.java",
  kt: "Main.kt",
  kotlin: "Main.kt",
  c: "main.c",
  cpp: "main.cpp",
  cs: "Program.cs",
  csharp: "Program.cs",
  sql: "query.sql",
  yml: "config.yml",
  yaml: "config.yaml",
  toml: "config.toml",
  docker: "Dockerfile",
  dockerfile: "Dockerfile",
  diff: "changes.diff",
  graphql: "schema.graphql",
  rb: "app.rb",
  ruby: "app.rb",
  php: "index.php",
  swift: "App.swift",
  dart: "main.dart",
  lua: "init.lua",
  makefile: "Makefile",
}

const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  py: "Python",
  python: "Python",
  json: "JSON",
  css: "CSS",
  scss: "SCSS",
  html: "HTML",
  xml: "XML",
  svg: "SVG",
  md: "Markdown",
  markdown: "Markdown",
  mdx: "MDX",
  sh: "Shell",
  bash: "Bash",
  zsh: "Zsh",
  shell: "Shell",
  ps1: "PowerShell",
  powershell: "PowerShell",
  rs: "Rust",
  rust: "Rust",
  go: "Go",
  java: "Java",
  kt: "Kotlin",
  kotlin: "Kotlin",
  c: "C",
  cpp: "C++",
  cs: "C#",
  csharp: "C#",
  sql: "SQL",
  yml: "YAML",
  yaml: "YAML",
  toml: "TOML",
  docker: "Dockerfile",
  dockerfile: "Dockerfile",
  diff: "Diff",
  graphql: "GraphQL",
  rb: "Ruby",
  ruby: "Ruby",
  php: "PHP",
  swift: "Swift",
  dart: "Dart",
  lua: "Lua",
  makefile: "Makefile",
  text: "Text",
  txt: "Text",
  plain: "Text",
  plaintext: "Text",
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
  const lower = lang.toLowerCase()
  return !lower || lower === "text" || lower === "txt" || lower === "plain" || lower === "plaintext"
}

export interface MarkdownCodeBlockProps {
  code: string
  language?: string
  title?: string
  className?: string
}

export function MarkdownCodeBlock({
  code,
  language = "text",
  title,
  className,
}: MarkdownCodeBlockProps) {
  const [copied, setCopied] = useState(false)
  const [wrap, setWrap] = useState(false)

  const normalizedLang = (language || "text").trim().toLowerCase()
  const displayTitle =
    title?.trim() ||
    LANGUAGE_LABELS[normalizedLang] ||
    (normalizedLang && normalizedLang !== "text" ? normalizedLang : "Code")
  const iconHint = title?.trim() || LANGUAGE_FILE_HINT[normalizedLang] || "code.txt"
  const plain = isPlainTextLanguage(normalizedLang)

  // Strip a single trailing newline typical of fenced blocks so there's no blank ghost line
  const trimmedCode = code.endsWith("\n") ? code.slice(0, -1) : code

  const highlightedHtml = useMemo(() => {
    if (plain) return null
    const lines = highlightCodeToLines(trimmedCode, normalizedLang)
    return lines.join("\n")
  }, [trimmedCode, normalizedLang, plain])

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
      {/* T3 Code MarkdownCodeBlockFrame header */}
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
            {copied ? (
              <Check className="h-3.5 w-3.5 text-primary" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Syntax-highlighted or plain pre block */}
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
}

interface MarkdownPreProps extends React.HTMLAttributes<HTMLPreElement> {
  children?: React.ReactNode
}

export function MarkdownPre({ children }: MarkdownPreProps) {
  let language = "text"
  let title: string | undefined
  let codeText = ""

  if (isValidElement<{ className?: string; children?: React.ReactNode; node?: { data?: { meta?: string } } }>(children)) {
    const cls = children.props.className || ""
    const langMatch = /language-([^\s]+)/i.exec(cls)
    if (langMatch?.[1]) {
      language = langMatch[1]
    }
    const meta = children.props.node?.data?.meta
    if (typeof meta === "string") {
      const titleMatch = /(?:title|filename)=["']?([^"'\s]+)["']?/i.exec(meta)
      if (titleMatch?.[1]) title = titleMatch[1]
    }
    codeText = extractTextFromReactNode(children.props.children)
  } else {
    codeText = extractTextFromReactNode(children)
  }

  return <MarkdownCodeBlock code={codeText} language={language} title={title} />
}
