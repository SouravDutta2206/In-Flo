import * as cheerio from "cheerio"
import { simpleParser, type AddressObject } from "mailparser"
import { assertUtf8Text, DocumentExtractionError } from "@/server/documents/extraction/limits"
import { htmlToMarkdown } from "@/server/documents/extraction/extractors/markdown-helpers"
import { splitPlainTextIntoSections } from "@/server/documents/extraction/extractors/text-splitter"
import type { ExtractedPage } from "@/server/documents/extraction/types"

export function extractHtmlDocument(buffer: Buffer): {
  pages: ExtractedPage[]
  extractor: string
  warnings: string[]
} {
  const rawHtml = assertUtf8Text(buffer)
  const $ = cheerio.load(rawHtml)
  $("script, style, noscript, nav, footer").remove()

  const mainEl = $("main").first()
  const articleEl = $("article").first()
  const bodyEl = $("body").first()

  let targetHtml = ""
  if (mainEl.length > 0 && mainEl.text().trim()) {
    targetHtml = mainEl.html() ?? ""
  } else if (articleEl.length > 0 && articleEl.text().trim()) {
    targetHtml = articleEl.html() ?? ""
  } else if (bodyEl.length > 0) {
    targetHtml = bodyEl.html() ?? ""
  } else {
    targetHtml = $.root().html() ?? ""
  }

  const markdown = htmlToMarkdown(targetHtml)
  const pages = splitPlainTextIntoSections(markdown, "document.md", "section")
  return {
    pages,
    extractor: "cheerio-turndown",
    warnings: [],
  }
}

function formatAddress(addr: AddressObject | AddressObject[] | undefined): string {
  if (!addr) return ""
  if (Array.isArray(addr)) {
    return addr
      .map((a) => a.text)
      .filter(Boolean)
      .join(", ")
  }
  return addr.text || ""
}

export async function extractEmlDocument(buffer: Buffer): Promise<{
  pages: ExtractedPage[]
  extractor: string
  warnings: string[]
}> {
  let mail: Awaited<ReturnType<typeof simpleParser>>
  try {
    mail = await simpleParser(buffer)
  } catch {
    throw new DocumentExtractionError("Invalid or corrupted EML email file.", 422)
  }

  const headerLines: string[] = []
  const from = formatAddress(mail.from)
  const to = formatAddress(mail.to)
  const subject = mail.subject?.trim() || ""
  const date = mail.date ? mail.date.toISOString() : ""

  if (subject) headerLines.push(`# ${subject}`)
  if (from) headerLines.push(`**From:** ${from}`)
  if (to) headerLines.push(`**To:** ${to}`)
  if (date) headerLines.push(`**Date:** ${date}`)

  let body = (mail.text ?? "").replace(/\r\n/g, "\n").trim()
  if (!body && typeof mail.html === "string" && mail.html.trim()) {
    body = htmlToMarkdown(mail.html)
  }

  const combined = [headerLines.join("\n"), body].filter(Boolean).join("\n\n").trim()
  const pages = splitPlainTextIntoSections(combined, "email.md", "section")
  return {
    pages,
    extractor: "mailparser",
    warnings: [],
  }
}
