"use client"

import Prism from "prismjs"
// Base grammars first in dependency order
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
import { normalizePrismLanguage } from "@/shared/documents/file-language"

const MAX_HIGHLIGHT_CHARS = 350_000
const SPAN_TAG_REGEX = /<\/?span(?:\s[^>]*)?>/g

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

function splitHighlightedHtmlByLine(html: string): string[] {
  const rawLines = html.split("\n")
  const out = new Array<string>(rawLines.length)
  let openTags: string[] = []

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!
    if (openTags.length === 0 && !rawLine.includes("<span") && !rawLine.includes("</span")) {
      out[i] = rawLine
      continue
    }
    const prefix = openTags.join("")
    const nextStack = openTags.slice()
    SPAN_TAG_REGEX.lastIndex = 0
    for (let m: RegExpExecArray | null; (m = SPAN_TAG_REGEX.exec(rawLine)) !== null;) {
      if (m[0].charCodeAt(1) === 47) nextStack.pop()
      else nextStack.push(m[0])
    }
    out[i] = `${prefix}${rawLine}${"</span>".repeat(nextStack.length)}`
    openTags = nextStack
  }

  return out
}

export function highlightCodeToHtml(code: string, lang?: string | null): string {
  const normalized = code.replace(/\r\n/g, "\n")
  const key = normalized.length <= MAX_HIGHLIGHT_CHARS ? normalizePrismLanguage(lang) : null
  const grammar = key ? Prism.languages[key] : null
  if (!key || !grammar) return escapeHtml(normalized)
  try {
    return Prism.highlight(normalized, grammar, key)
  } catch {
    return escapeHtml(normalized)
  }
}

export function highlightCodeToLines(content: string, language?: string): string[] {
  return splitHighlightedHtmlByLine(highlightCodeToHtml(content, language))
}
