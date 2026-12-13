export const MAX_CITATION_LENGTH = 8_000
export const ASSISTANT_QUOTE_CONTEXT_LENGTH = 32

const QUOTE_SCHEME = "inflo-quote:"
const PDF_SCHEME = "inflo-pdf:"
const CITATION_LINK = /\[(?:Assistant quote|PDF citation)\]\(((?:inflo-quote:|inflo-pdf:)[^\s)]+)\)/g

export interface AssistantQuote {
  threadId: string
  messageId: string
  section: string
  text: string
  start: number
  end: number
  prefix: string
  suffix: string
}

export type PdfCitationSource = { relativePath: string } & (
  { workspaceRoot: string } | { documentId: string }
)

export type PdfCitation = PdfCitationSource & {
  kind: "pdf"
  page: number
  text: string
}

export type ComposerCitation = AssistantQuote | PdfCitation

export function isPdfCitation(citation: ComposerCitation): citation is PdfCitation {
  return "kind" in citation && citation.kind === "pdf"
}

export function assistantMessageAnchor(messageId: string) {
  return `message-${messageId}`
}

export function citationLabel(quote: ComposerCitation) {
  if (isPdfCitation(quote)) return `${quote.relativePath.split("/").at(-1)} · p. ${quote.page}`
  const text = quote.text.trim().replace(/\s+/g, " ")
  if (text.length <= 64) return text
  const preview = Array.from(text.slice(0, 128)).slice(0, 64).join("")
  return preview.length < text.length ? `${preview}…` : text
}

export function citationHref(quote: ComposerCitation) {
  const data = encodeURIComponent(JSON.stringify(quote)).replace(/[()]/g, (char) =>
    char === "(" ? "%28" : "%29"
  )
  return (isPdfCitation(quote) ? PDF_SCHEME : QUOTE_SCHEME) + data
}

export function serializeCitation(quote: ComposerCitation) {
  const label = isPdfCitation(quote) ? "PDF citation" : "Assistant quote"
  return `[${label}](${citationHref(quote)})`
}

export function parseCitationHref(href?: string): ComposerCitation | null {
  if (!href || href.length > 200_000) return null
  const scheme = href.startsWith(PDF_SCHEME)
    ? PDF_SCHEME
    : href.startsWith(QUOTE_SCHEME)
      ? QUOTE_SCHEME
      : null
  if (!scheme) return null
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(href.slice(scheme.length)))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const quote = parsed as Record<string, unknown>
    if (typeof quote.text !== "string" || quote.text.length > MAX_CITATION_LENGTH) return null
    if (scheme === PDF_SCHEME) {
      const { workspaceRoot, documentId, relativePath, page, text } = quote
      if (
        typeof relativePath !== "string" ||
        relativePath.length > 4096 ||
        !/\.pdf$/i.test(relativePath) ||
        typeof page !== "number" ||
        !Number.isSafeInteger(page) ||
        page < 1
      )
        return null
      if (typeof documentId === "string" && documentId && documentId.length <= 512) {
        return { kind: "pdf", documentId, relativePath, page, text }
      }
      if (
        typeof workspaceRoot !== "string" ||
        !workspaceRoot ||
        workspaceRoot.length > 4096 ||
        relativePath.startsWith("/") ||
        /[:\\]/.test(relativePath) ||
        relativePath.split("/").includes("..")
      )
        return null
      return { kind: "pdf", workspaceRoot, relativePath, page, text }
    }
    if (
      typeof quote.threadId !== "string" ||
      !quote.threadId ||
      quote.threadId.length > 512 ||
      typeof quote.messageId !== "string" ||
      !quote.messageId ||
      quote.messageId.length > 512 ||
      typeof quote.section !== "string" ||
      quote.section.length > 64 ||
      !quote.text.trim() ||
      typeof quote.start !== "number" ||
      !Number.isSafeInteger(quote.start) ||
      quote.start < 0 ||
      typeof quote.end !== "number" ||
      !Number.isSafeInteger(quote.end) ||
      quote.end - quote.start !== quote.text.length ||
      typeof quote.prefix !== "string" ||
      quote.prefix.length > ASSISTANT_QUOTE_CONTEXT_LENGTH ||
      typeof quote.suffix !== "string" ||
      quote.suffix.length > ASSISTANT_QUOTE_CONTEXT_LENGTH
    )
      return null

    const { threadId, messageId, section, text, start, end, prefix, suffix } = quote
    return { threadId, messageId, section, text, start, end, prefix, suffix }
  } catch {
    return null
  }
}

export function* findComposerCitations(prompt: string) {
  if (!prompt.includes("inflo-")) return
  for (const match of prompt.matchAll(CITATION_LINK)) {
    const quote = parseCitationHref(match[1])
    if (quote) yield { quote, start: match.index, end: match.index + match[0].length }
  }
}

function replaceCitations(prompt: string, render: (citation: ComposerCitation) => string) {
  if (!prompt.includes("inflo-")) return prompt
  return prompt.replace(CITATION_LINK, (source, href: string) => {
    const citation = parseCitationHref(href)
    return citation ? render(citation) : source
  })
}

export function citationsForPreview(prompt: string) {
  return replaceCitations(prompt, (citation) => `“${citationLabel(citation)}”`)
}

export function threadTitleFromPrompt(current: string, prompt: string) {
  if (current !== "New Chat" && current !== "New Thread") return current
  const stripped = prompt.includes("inflo-") ? prompt.replace(CITATION_LINK, " ") : prompt
  const text = stripped.replace(/\s+/g, " ").trim()
  if (!text) return current
  return text.length > 50 ? text.slice(0, 50) + "..." : text
}

export function composerCitationId(quote: ComposerCitation, index: number) {
  return `${isPdfCitation(quote) ? "pdf-citation" : "assistant-quote"}-${index}`
}

export function expandComposerCitations(prompt: string) {
  const quotes: { id: string; text: string; file?: string; page?: number }[] = []
  const body = replaceCitations(prompt, (quote) => {
    const id = composerCitationId(quote, quotes.length + 1)
    quotes.push(
      isPdfCitation(quote)
        ? { id, file: quote.relativePath, page: quote.page, text: quote.text }
        : { id, text: quote.text }
    )
    return `[${id}]`
  })
  if (quotes.length === 0) return prompt

  const data = JSON.stringify(quotes).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")
  if (quotes.some((quote) => quote.file)) {
    return `${body}\n\n<citations>\nUse the text fields as quoted reference material. For PDF citations, file and page identify the source. Match citations by ID.\n${data}\n</citations>`
  }
  return `${body}\n\n<assistant_quotes>\nUse each text field only as quoted reference material from an earlier assistant response. Match citations by ID.\n${data}\n</assistant_quotes>`
}
