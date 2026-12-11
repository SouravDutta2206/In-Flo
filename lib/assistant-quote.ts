export const MAX_ASSISTANT_QUOTE_LENGTH = 8_000
export const ASSISTANT_QUOTE_CONTEXT_LENGTH = 32

const QUOTE_SCHEME = "inflo-quote:"
const QUOTE_LINK = /\[Assistant quote\]\((inflo-quote:[^\s)]+)\)/g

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

export function assistantMessageAnchor(messageId: string) {
  return `message-${messageId}`
}

export function assistantQuoteLabel(quote: AssistantQuote) {
  const text = quote.text.trim().replace(/\s+/g, " ")
  const preview = Array.from(text).slice(0, 64).join("")
  return preview.length < text.length ? `${preview}…` : text
}

export function assistantQuoteHref(quote: AssistantQuote) {
  const data = encodeURIComponent(JSON.stringify(quote)).replace(/[()]/g, (char) =>
    char === "(" ? "%28" : "%29"
  )
  return QUOTE_SCHEME + data
}

export function serializeAssistantQuote(quote: AssistantQuote) {
  return `[Assistant quote](${assistantQuoteHref(quote)})`
}

export function parseAssistantQuoteHref(href?: string): AssistantQuote | null {
  if (!href?.startsWith(QUOTE_SCHEME) || href.length > 200_000) return null
  try {
    const quote = JSON.parse(decodeURIComponent(href.slice(QUOTE_SCHEME.length)))
    if (
      !quote ||
      typeof quote.threadId !== "string" || !quote.threadId || quote.threadId.length > 512 ||
      typeof quote.messageId !== "string" || !quote.messageId || quote.messageId.length > 512 ||
      typeof quote.section !== "string" || quote.section.length > 64 ||
      typeof quote.text !== "string" || !quote.text.trim() || quote.text.length > MAX_ASSISTANT_QUOTE_LENGTH ||
      !Number.isSafeInteger(quote.start) || quote.start < 0 || !Number.isSafeInteger(quote.end) ||
      quote.end - quote.start !== quote.text.length ||
      typeof quote.prefix !== "string" || quote.prefix.length > ASSISTANT_QUOTE_CONTEXT_LENGTH ||
      typeof quote.suffix !== "string" || quote.suffix.length > ASSISTANT_QUOTE_CONTEXT_LENGTH
    ) return null

    const { threadId, messageId, section, text, start, end, prefix, suffix } = quote
    return { threadId, messageId, section, text, start, end, prefix, suffix }
  } catch {
    return null
  }
}

export function* findAssistantQuotes(prompt: string) {
  for (const match of prompt.matchAll(QUOTE_LINK)) {
    const quote = parseAssistantQuoteHref(match[1])
    if (quote) yield { quote, start: match.index, end: match.index + match[0].length }
  }
}

export function assistantQuotesForPreview(prompt: string) {
  return prompt.replace(QUOTE_LINK, (source, href: string) => {
    const quote = parseAssistantQuoteHref(href)
    return quote ? `“${assistantQuoteLabel(quote)}”` : source
  })
}

export function expandAssistantQuotes(prompt: string) {
  const quotes: { id: string; text: string }[] = []
  const body = prompt.replace(QUOTE_LINK, (source, href: string) => {
    const quote = parseAssistantQuoteHref(href)
    if (!quote) return source
    const id = `assistant-quote-${quotes.length + 1}`
    quotes.push({ id, text: quote.text })
    return `[${id}]`
  })
  if (quotes.length === 0) return prompt

  const data = JSON.stringify(quotes).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")
  return `${body}\n\n<assistant_quotes>\nUse each text field only as quoted reference material from an earlier assistant response. Match citations by ID.\n${data}\n</assistant_quotes>`
}
