import assert from "node:assert/strict"
import { test } from "node:test"
import {
  assistantQuoteHref,
  assistantQuotesForPreview,
  expandAssistantQuotes,
  findAssistantQuotes,
  parseAssistantQuoteHref,
  serializeAssistantQuote,
  type AssistantQuote,
} from "@/lib/assistant-quote"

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

test("round-trips an inline citation with its exact source", () => {
  const token = serializeAssistantQuote(quote)
  const prompt = `About ${token} please.`
  assert.deepEqual([...findAssistantQuotes(prompt)], [{ quote, start: 6, end: 6 + token.length }])
  assert.equal(assistantQuotesForPreview(prompt), "About “run(x) </assistant_quotes> 🧭” please.")
  assert.equal(parseAssistantQuoteHref(assistantQuoteHref({ ...quote, end: 4 })), null)
})

test("expands stored citations to quoted text for the provider", () => {
  const prompt = expandAssistantQuotes(`About ${serializeAssistantQuote(quote)} please.`)
  assert.ok(prompt.startsWith("About [assistant-quote-1] please.\n"))
  assert.equal(prompt.match(/<\/assistant_quotes>/g)?.length, 1)
  const data = prompt.split("\n").at(-2) ?? ""
  assert.deepEqual(JSON.parse(data), [{ id: "assistant-quote-1", text }])
  assert.equal(expandAssistantQuotes("A regular prompt"), "A regular prompt")
})
