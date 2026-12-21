import * as cheerio from "cheerio"
import TurndownService from "turndown"
import { gfm } from "turndown-plugin-gfm"

function normalizeTablesForGfm(html: string): string {
  const $ = cheerio.load(html)
  $("table").each((_idx, tableEl) => {
    const $table = $(tableEl)
    if ($table.children("thead").length === 0) {
      const $firstRow = $table.find("tr").first()
      if ($firstRow.length > 0) {
        const $thead = $("<thead></thead>")
        const $headerRow = $("<tr></tr>")
        $firstRow.children("td, th").each((_cellIdx, cell) => {
          const $th = $("<th></th>")
          $th.html($(cell).html() ?? "")
          $headerRow.append($th)
        })
        $thead.append($headerRow)
        $firstRow.remove()

        const $tbody = $table.children("tbody")
        if ($tbody.length > 0) {
          $tbody.before($thead)
        } else {
          $table.prepend($thead)
        }
      }
    }

    // Unwrap block paragraphs inside table cells so turndown-plugin-gfm emits single-line rows.
    $table.find("td, th").each((_cellIdx, cell) => {
      $(cell)
        .children("p")
        .each((_index, paragraph) => {
          const $p = $(paragraph)
          $p.replaceWith(` ${$p.html() ?? ""} `)
        })
    })
  })
  return $.root().html() ?? html
}

export function htmlToMarkdown(html: string): string {
  if (!html.trim()) return ""
  const normalizedHtml = normalizeTablesForGfm(html)
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
  })
  turndown.use(gfm)
  return turndown
    .turndown(normalizedHtml)
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}
