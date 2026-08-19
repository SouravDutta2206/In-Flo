"use client"

import Prism from "prismjs"
// Load base grammars first in dependency order
import "prismjs/components/prism-clike"
import "prismjs/components/prism-markup"
import "prismjs/components/prism-markup-templating"
import "prismjs/components/prism-css"
import "prismjs/components/prism-javascript"
import "prismjs/components/prism-c"
// Derived grammars
import "prismjs/components/prism-typescript"
import "prismjs/components/prism-jsx"
import "prismjs/components/prism-tsx"
import "prismjs/components/prism-scss"
import "prismjs/components/prism-json"
import "prismjs/components/prism-markdown"
import "prismjs/components/prism-python"
import "prismjs/components/prism-bash"
import "prismjs/components/prism-powershell"
import "prismjs/components/prism-rust"
import "prismjs/components/prism-go"
import "prismjs/components/prism-java"
import "prismjs/components/prism-kotlin"
import "prismjs/components/prism-cpp"
import "prismjs/components/prism-csharp"
import "prismjs/components/prism-sql"
import "prismjs/components/prism-yaml"
import "prismjs/components/prism-toml"
import "prismjs/components/prism-diff"
import "prismjs/components/prism-docker"
import "prismjs/components/prism-graphql"
import "prismjs/components/prism-ini"
import "prismjs/components/prism-ruby"
import "prismjs/components/prism-php"
import "prismjs/components/prism-swift"
import "prismjs/components/prism-dart"
import "prismjs/components/prism-lua"
import "prismjs/components/prism-makefile"

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  html: "markup",
  htm: "markup",
  xml: "markup",
  svg: "markup",
  md: "markdown",
  mdx: "markdown",
  yml: "yaml",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  py: "python",
  rs: "rust",
  cs: "csharp",
  kt: "kotlin",
  ps1: "powershell",
  dockerfile: "docker",
  rb: "ruby",
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

/**
 * Split Prism HTML output into per-line HTML strings while properly closing
 * and reopening any open `<span ...>` tags across line boundaries.
 */
function splitHighlightedHtmlByLine(html: string): string[] {
  const rawLines = html.split("\n")
  const out: string[] = []
  let openTags: string[] = []

  const tagRegex = /<\/?span(?:\s[^>]*)?>/g

  for (const rawLine of rawLines) {
    const prefix = openTags.join("")
    const nextStack = [...openTags]

    let match: RegExpExecArray | null
    tagRegex.lastIndex = 0
    while ((match = tagRegex.exec(rawLine)) !== null) {
      const tag = match[0]
      if (tag.startsWith("</")) {
        nextStack.pop()
      } else {
        nextStack.push(tag)
      }
    }

    const suffix = "</span>".repeat(nextStack.length)
    out.push(`${prefix}${rawLine}${suffix}`)
    openTags = nextStack
  }

  return out
}

const MAX_HIGHLIGHT_CHARS = 350_000

/**
 * Highlight source code into per-line HTML strings.
 * Falls back gracefully to escaped plain text for unknown languages or very large files.
 */
export function highlightCodeToLines(content: string, language?: string): string[] {
  const normalized = content.replace(/\r\n/g, "\n")
  if (!language || language === "text" || normalized.length > MAX_HIGHLIGHT_CHARS) {
    return normalized.split("\n").map(escapeHtml)
  }

  const key = LANGUAGE_ALIASES[language.toLowerCase()] || language.toLowerCase()
  const grammar = Prism.languages[key]
  if (!grammar) {
    return normalized.split("\n").map(escapeHtml)
  }

  try {
    const html = Prism.highlight(normalized, grammar, key)
    return splitHighlightedHtmlByLine(html)
  } catch {
    return normalized.split("\n").map(escapeHtml)
  }
}
