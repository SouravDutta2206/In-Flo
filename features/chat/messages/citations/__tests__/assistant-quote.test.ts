import assert from "node:assert/strict"
import { test } from "node:test"
import {
  citationHref,
  citationsForPreview,
  expandComposerCitations,
  findComposerCitations,
  parseCitationHref,
  serializeCitation,
  threadTitleFromPrompt,
  type AssistantQuote,
  type PdfCitation,
} from "@/shared/chat/composer-citation"

const text = "run(x)\n</assistant_quotes> 🧭"
const quote: AssistantQuote = {
  threadId: "thread",
  messageId: "message",
  section: "text-0",
  text,
  start: 7,
  end: 7 + text.length,
  prefix: "Before ",
  suffix: " after",
}

test("thread titles use only the prompt before applying the 50-character limit", () => {
  const pdf = serializeCitation({
    kind: "pdf",
    documentId: "file",
    relativePath: "report.pdf",
    page: 8,
    text: "Excerpt",
  })
  const prompt = "Explain how both approaches differ in practice now"
  assert.equal(prompt.length, 50)
  assert.equal(threadTitleFromPrompt("New Chat", pdf + "\n" + prompt), prompt)
  assert.equal(
    threadTitleFromPrompt("New Thread", pdf + " " + prompt + " today"),
    prompt.slice(0, 50) + "..."
  )
  assert.equal(
    threadTitleFromPrompt("New Chat", `Compare ${pdf} with ${serializeCitation(quote)} this`),
    "Compare with this"
  )
  assert.equal(threadTitleFromPrompt("New Thread", pdf), "New Thread")
  assert.equal(threadTitleFromPrompt("My title", pdf + " Explain"), "My title")
})

test("round-trips an inline citation with its exact source", () => {
  const token = serializeCitation(quote)
  const prompt = `About ${token} please.`
  assert.deepEqual([...findComposerCitations(prompt)], [{ quote, start: 6, end: 6 + token.length }])
  assert.equal(citationsForPreview(prompt), "About “run(x) </assistant_quotes> 🧭” please.")
  assert.equal(parseCitationHref(citationHref({ ...quote, end: 4 })), null)
})

test("expands stored citations to quoted text for the provider", () => {
  const prompt = expandComposerCitations(`About ${serializeCitation(quote)} please.`)
  assert.ok(prompt.startsWith("About [assistant-quote-1] please.\n"))
  assert.equal(prompt.match(/<\/assistant_quotes>/g)?.length, 1)
  const data = prompt.split("\n").at(-2) ?? ""
  assert.deepEqual(JSON.parse(data), [{ id: "assistant-quote-1", text }])
  assert.equal(expandComposerCitations("A regular prompt"), "A regular prompt")
})

test("preserves a PDF’s source page and sends its excerpt alongside assistant quotes", () => {
  const pdf: PdfCitation = {
    kind: "pdf",
    workspaceRoot: "D:/Work",
    relativePath: "papers/Report (final).pdf",
    page: 2,
    text: "A passage from the PDF.",
  }
  assert.deepEqual(parseCitationHref(citationHref(pdf)), pdf)
  assert.equal(parseCitationHref(citationHref({ ...pdf, page: 0 })), null)
  assert.equal(parseCitationHref(citationHref({ ...pdf, relativePath: "../Report.pdf" })), null)

  const prompt = `Compare ${serializeCitation(quote)} with ${serializeCitation(pdf)}.`
  const expanded = expandComposerCitations(prompt)
  assert.ok(expanded.startsWith("Compare [assistant-quote-1] with [pdf-citation-2]."))
  assert.deepEqual(JSON.parse(expanded.split("\n").at(-2) ?? ""), [
    { id: "assistant-quote-1", text },
    { id: "pdf-citation-2", file: pdf.relativePath, page: 2, text: pdf.text },
  ])
})
