"use client"

import { memo, useMemo } from "react"
import ReactMarkdown, { type Options } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
import { MarkdownPre } from "@/components/files/code-block"
import { dirnameOfPath } from "@/features/workspace/explorer/file-path"

const REMARK_BASE = [remarkGfm]
const REMARK_MATH = [remarkGfm, remarkMath]
const REHYPE_MATH: Options["rehypePlugins"] = [
  [rehypeKatex, { strict: false, throwOnError: false, trust: true }],
]
const HAS_MATH_RE = /\$|\(\(/

function resolveRelativeLink(currentFilePath: string, href: string): string | null {
  if (!href || /^(?:https?:|mailto:|tel:|#)/i.test(href)) return null
  const cleanHref = href.split(/[?#]/)[0]
  if (!cleanHref) return null

  const baseDir = dirnameOfPath(currentFilePath)
  const segments = (baseDir ? `${baseDir}/${cleanHref}` : cleanHref).split("/")
  const resolved: string[] = []
  for (const seg of segments) {
    if (!seg || seg === ".") continue
    if (seg === "..") {
      if (resolved.length === 0) return null
      resolved.pop()
    } else {
      resolved.push(seg)
    }
  }
  return resolved.join("/")
}

/** Toggle the N-th markdown GFM task checkbox (`- [ ]` / `- [x]`) in raw content. */
function toggleNthMarkdownCheckbox(markdown: string, targetIndex: number): string {
  let idx = 0
  return markdown.replace(
    /^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\])/gm,
    (match, prefix: string, state: string, suffix: string) => {
      if (idx++ !== targetIndex) return match
      const next = state.toLowerCase() === "x" ? " " : "x"
      return `${prefix}${next}${suffix}`
    }
  )
}

interface MarkdownFileViewerProps {
  relativePath: string
  content: string
  readOnly?: boolean
  onOpenFile?: (relativePath: string) => void
  onUpdateContent?: (nextContent: string) => Promise<void>
}

export const MarkdownFileViewer = memo(function MarkdownFileViewer({
  relativePath,
  content,
  readOnly = true,
  onOpenFile,
  onUpdateContent,
}: MarkdownFileViewerProps) {
  const components = useMemo(() => {
    let checkboxCounter = 0

    return {
      pre: MarkdownPre,
      a: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
        if (href && onOpenFile) {
          const target = resolveRelativeLink(relativePath, href)
          if (target) {
            return (
              <button
                type="button"
                onClick={() => onOpenFile(target)}
                className="inline text-primary hover:underline font-medium cursor-pointer text-left"
              >
                {children}
              </button>
            )
          }
        }
        return (
          <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
            {children}
          </a>
        )
      },
      input: ({ type, checked, ...props }: React.InputHTMLAttributes<HTMLInputElement>) => {
        if (type === "checkbox") {
          const index = checkboxCounter++
          if (!readOnly && onUpdateContent) {
            return (
              <input
                type="checkbox"
                checked={Boolean(checked)}
                onChange={() => {
                  const next = toggleNthMarkdownCheckbox(content, index)
                  if (next !== content) {
                    void onUpdateContent(next)
                  }
                }}
                className="mr-1.5 h-3.5 w-3.5 rounded accent-primary cursor-pointer align-middle"
              />
            )
          }
          return (
            <input
              type="checkbox"
              checked={Boolean(checked)}
              readOnly
              className="mr-1.5 h-3.5 w-3.5 rounded accent-primary align-middle"
            />
          )
        }
        return <input type={type} checked={checked} {...props} />
      },
    }
  }, [content, onOpenFile, onUpdateContent, readOnly, relativePath])

  const hasMath = HAS_MATH_RE.test(content)

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background">
      <article className="prose prose-sm dark:prose-invert max-w-3xl mx-auto px-6 py-5 prose-pre:p-0 prose-pre:bg-transparent prose-code:before:content-none prose-code:after:content-none">
        <ReactMarkdown
          remarkPlugins={hasMath ? REMARK_MATH : REMARK_BASE}
          rehypePlugins={hasMath ? REHYPE_MATH : undefined}
          components={components}
        >
          {content}
        </ReactMarkdown>
      </article>
    </div>
  )
})
