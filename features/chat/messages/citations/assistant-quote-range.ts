import { ASSISTANT_QUOTE_CONTEXT_LENGTH, type AssistantQuote } from "@/shared/chat/composer-citation"

export const ASSISTANT_QUOTE_SOURCE = "[data-assistant-quote-source]"

const SKIP =
  "button, input, textarea, select, svg, [hidden], [aria-hidden=true], .chat-markdown-codeblock-header"
const BLOCK = "br, blockquote, div, h1, h2, h3, h4, h5, h6, li, p, pre, table, td, th, tr"

function readQuoteSource(source: Element) {
  const chunks: { node: Text; start: number; end: number }[] = []
  let text = ""
  let breakBeforeText = false

  const visit = (node: Node) => {
    if (node instanceof Text) {
      if (!node.length) return
      if (breakBeforeText && text && !text.endsWith("\n") && !node.data.startsWith("\n")) text += "\n"
      breakBeforeText = false
      const start = text.length
      text += node.data
      chunks.push({ node, start, end: text.length })
      return
    }
    if (!(node instanceof Element) || node.matches(SKIP)) return
    const block = node.matches(BLOCK)
    if (block) breakBeforeText = true
    node.childNodes.forEach(visit)
    if (block) breakBeforeText = true
  }
  visit(source)
  return { text, chunks }
}

export function captureAssistantQuote(
  source: HTMLElement,
  range: Range,
  threadId: string
): AssistantQuote | null {
  const messageId = source.dataset.assistantQuoteSource
  if (!messageId) return null
  const stream = readQuoteSource(source)
  let first: number | undefined
  let last = 0
  for (const { node, start, end } of stream.chunks) {
    if (!range.intersectsNode(node)) continue
    const from = node === range.startContainer ? start + range.startOffset : start
    const to = node === range.endContainer ? start + range.endOffset : end
    if (from >= to) continue
    first ??= from
    last = to
  }
  if (first === undefined) return null
  const text = stream.text.slice(first, last)
  if (!text.trim()) return null
  return {
    threadId,
    messageId,
    section: source.dataset.assistantQuoteSection ?? "",
    text,
    start: first,
    end: last,
    prefix: stream.text.slice(Math.max(0, first - ASSISTANT_QUOTE_CONTEXT_LENGTH), first),
    suffix: stream.text.slice(last, last + ASSISTANT_QUOTE_CONTEXT_LENGTH),
  }
}

function findQuoteStart(text: string, quote: AssistantQuote) {
  const matchesContext = (index: number) => {
    const end = index + quote.text.length
    return (
      text.slice(Math.max(0, index - quote.prefix.length), index) === quote.prefix &&
      text.slice(end, end + quote.suffix.length) === quote.suffix
    )
  }
  if (text.slice(quote.start, quote.end) === quote.text && matchesContext(quote.start)) return quote.start

  let count = 0
  let only = -1
  let contextualMatch = -1
  for (let index = text.indexOf(quote.text); index >= 0; index = text.indexOf(quote.text, index + 1)) {
    count++
    only = index
    if (!matchesContext(index)) continue
    if (contextualMatch >= 0) return -1
    contextualMatch = index
  }
  return count === 1 ? only : contextualMatch
}

export function resolveAssistantQuoteRange(source: HTMLElement, quote: AssistantQuote): Range | null {
  const { text, chunks } = readQuoteSource(source)
  const start = findQuoteStart(text, quote)
  if (start < 0) return null
  const end = start + quote.text.length
  const first = chunks.find((chunk) => start >= chunk.start && start < chunk.end)
  const last = chunks.find((chunk) => end > chunk.start && end <= chunk.end)
  if (!first || !last) return null

  const range = source.ownerDocument.createRange()
  range.setStart(first.node, start - first.start)
  range.setEnd(last.node, end - last.start)
  return range
}
