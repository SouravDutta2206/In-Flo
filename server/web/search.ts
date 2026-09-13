import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import * as cheerio from "cheerio"
import TurndownService from "turndown"

export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}

export interface ScrapedPage {
  title: string
  url: string
  markdown: string
}

export type WebSearchProvider = "duckduckgo" | "tavily" | "wikipedia" | "none"

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const EXCLUDED_HOSTS = ["quora.com", "youtube.com", "duckduckgo.com"]

const NOISE_TAGS = [
  "script",
  "style",
  "noscript",
  "iframe",
  "svg",
  "nav",
  "header",
  "footer",
  "aside",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "advertisement",
  "ads",
  "social-share",
  "figure",
  "figcaption",
  "picture",
  "source",
  "img",
  "video",
  "audio",
  "canvas",
  "map",
  "object",
  "embed",
  "[role='navigation']",
  "[aria-hidden='true']",
]

const NOISE_CLASS_ID_REGEX =
  /nav|menu|sidebar|footer|header|comment|social|share|advertisement|\bads\b|cookie|popup|modal|banner|promo|related|recommended|subscribe|newsletter|breadcrumb|pagination|widget|byline|timestamp|\btoc\b|table-of-contents|call-to-action|\bcta\b|read-more|see-also|also-read|(?:^|[-_\s])(tag|tags|category|categories|author|meta|date|jump|skip|link|btn|button|more)(?:$|[-_\s])/i

const CONTENT_KEEP_REGEX = /main|content|article|post|body|text/i

const MAIN_CONTENT_SELECTORS = [
  "article",
  "main",
  "[role='main']",
  ".post-content",
  ".article-content",
  ".entry-content",
  ".content",
  "#content",
  ".post",
  ".article",
]

function isExcludedUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true
    const host = parsed.hostname.toLowerCase()
    return EXCLUDED_HOSTS.some((ex) => host === ex || host.endsWith(`.${ex}`))
  } catch {
    return true
  }
}

function resolveDdgsCommand(): { cmd: string; args: string[]; cwd: string } {
  const baseCandidates = [
    process.env.INFLO_RESOURCES_DIR,
    process.cwd(),
  ].filter((p): p is string => Boolean(p))

  const isWin = process.platform === "win32"
  let scriptPath = path.join(process.cwd(), "server", "web", "ddgs_search.py")
  let baseDir = process.cwd()

  for (const base of baseCandidates) {
    const candidate = path.join(base, "server", "web", "ddgs_search.py")
    if (fs.existsSync(candidate)) {
      scriptPath = candidate
      baseDir = base
      break
    }
  }

  for (const base of baseCandidates) {
    const venvPython = path.join(
      base,
      "server",
      "web",
      ".venv",
      isWin ? "Scripts" : "bin",
      isWin ? "python.exe" : "python"
    )
    if (fs.existsSync(venvPython)) {
      return { cmd: venvPython, args: [scriptPath], cwd: baseDir }
    }
  }
  return { cmd: "uv", args: ["run", "--with", "ddgs", "python", scriptPath], cwd: baseDir }
}

/**
 * Search via the official Python `ddgs` library (`server/web/ddgs_search.py`).
 * Uses stdin/stdout JSON to avoid shell-quoting issues and respects AbortSignal.
 */
async function searchDuckDuckGo(
  query: string,
  maxResults: number,
  signal?: AbortSignal
): Promise<WebSearchResult[]> {
  if (signal?.aborted) {
    throw new Error("Search aborted")
  }

  const { cmd, args, cwd } = resolveDdgsCommand()
  const payload = JSON.stringify({ query, max_results: maxResults })

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      windowsHide: true,
    })

    let out = ""
    let err = ""
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      fn()
    }

    const onAbort = () => {
      child.kill("SIGTERM")
      finish(() => reject(new Error("DDGS search aborted")))
    }

    const timer = setTimeout(() => {
      child.kill("SIGTERM")
      finish(() => reject(new Error("DDGS search timed out after 20s")))
    }, 20_000)

    signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf-8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf-8")
    })
    child.on("error", (spawnErr) => {
      finish(() => reject(new Error(`Failed to launch Python ddgs: ${spawnErr.message}`)))
    })
    child.on("close", (code) => {
      if (code !== 0) {
        const msg = err.trim().split(/\r?\n/).pop() || `exit code ${code}`
        finish(() => reject(new Error(`Python ddgs failed: ${msg}`)))
        return
      }
      finish(() => resolve(out))
    })

    child.stdin.write(payload)
    child.stdin.end()
  })

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim() || "[]")
  } catch (e) {
    throw new Error(`Invalid JSON from Python ddgs: ${e instanceof Error ? e.message : String(e)}`)
  }

  if (!Array.isArray(parsed)) return []

  const results: WebSearchResult[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue
    const rec = item as { title?: unknown; url?: unknown; snippet?: unknown }
    const url = typeof rec.url === "string" ? rec.url.trim() : ""
    if (!url || seen.has(url) || isExcludedUrl(url)) continue
    seen.add(url)
    results.push({
      title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : url,
      url,
      snippet: typeof rec.snippet === "string" ? rec.snippet.replace(/\s+/g, " ").trim() : "",
    })
    if (results.length >= maxResults) break
  }

  return results
}

async function searchTavily(
  query: string,
  apiKey: string,
  maxResults: number,
  signal?: AbortSignal
): Promise<WebSearchResult[]> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
      include_answer: false,
      exclude_domains: ["quora.com", "youtube.com"],
    }),
    signal: signal ?? AbortSignal.timeout(15_000),
  })

  if (!res.ok) {
    throw new Error(`Tavily returned HTTP ${res.status}`)
  }

  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>
  }
  return (data.results || [])
    .filter((r) => Boolean(r.url) && !isExcludedUrl(r.url!))
    .slice(0, maxResults)
    .map((r) => ({
      title: r.title || r.url!,
      url: r.url!,
      snippet: (r.content || "").replace(/\s+/g, " ").trim().slice(0, 400),
    }))
}

const PROMPT_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with", "by", "from",
  "about", "into", "as", "is", "are", "was", "were", "be", "been", "being", "it", "its", "this",
  "that", "these", "those", "me", "my", "you", "your", "i", "we", "our", "please", "can", "could",
  "would", "should", "make", "write", "writeup", "give", "tell", "explain", "describe", "create",
  "generate", "summarize", "summary", "topic", "article", "essay", "report", "words", "word",
  "more", "less", "not", "no", "just", "only", "add", "include", "also", "too", "some", "any",
  "detail", "details", "detailed", "short", "brief", "concise", "long",
])

function extractFallbackKeywords(rawQuery: string): string {
  // Prefer quoted phrase(s) if the user explicitly quoted a topic
  const quoted = Array.from(rawQuery.matchAll(/"([^"]{3,80})"/g))
    .map((m) => m[1].trim())
    .filter(Boolean)
  if (quoted.length > 0) {
    return quoted.join(" ")
  }
  const tokens = rawQuery
    .replace(/[^\w\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !/^\d+$/.test(w) && !PROMPT_STOPWORDS.has(w.toLowerCase()))
  return tokens.slice(0, 8).join(" ")
}

async function queryWikipediaApi(
  query: string,
  maxResults: number,
  signal?: AbortSignal
): Promise<WebSearchResult[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${Math.min(maxResults, 10)}&format=json`
  const res = await fetch(url, {
    headers: { "User-Agent": "In-Flo/1.0 (local assistant)" },
    signal: signal ?? AbortSignal.timeout(8_000),
  })
  if (!res.ok) {
    throw new Error(`Wikipedia API returned HTTP ${res.status}`)
  }
  const data = (await res.json()) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> }
  }
  const hits = data.query?.search || []
  return hits
    .filter((h) => Boolean(h.title))
    .map((h) => {
      const title = h.title!.trim()
      const cleanSnippet = (h.snippet || "")
        .replace(/<[^>]+>/g, "")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&#039;/g, "'")
        .replace(/\s+/g, " ")
        .trim()
      return {
        title,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`,
        snippet: cleanSnippet,
      }
    })
}

async function searchWikipedia(
  query: string,
  maxResults: number,
  signal?: AbortSignal
): Promise<WebSearchResult[]> {
  const direct = await queryWikipediaApi(query, maxResults, signal)
  if (direct.length > 0) return direct

  const simplified = extractFallbackKeywords(query)
  if (simplified && simplified.toLowerCase() !== query.trim().toLowerCase()) {
    return queryWikipediaApi(simplified, maxResults, signal)
  }
  return []
}

function formatSnippetWords(text: string, maxWords = 10): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean)
  if (words.length === 0) return "(no snippet)"
  if (words.length <= maxWords) return words.join(" ")
  return `${words.slice(0, maxWords).join(" ")}...`
}

function logWebSearchResult(
  query: string,
  provider: WebSearchProvider,
  results: WebSearchResult[]
): void {
  const method = provider === "duckduckgo" ? "ddgs" : provider
  const lines = [
    `[In-Flo Web Search] method=${method} | query="${query}" | retrieved=${results.length} site(s)`,
    ...results.map(
      (r, idx) => `  ${idx + 1}. ${r.url} — "${formatSnippetWords(r.snippet || r.title, 10)}"`
    ),
  ]
  console.log(lines.join("\n"))
}

/**
 * Search the web with DuckDuckGo (HTML + Lite) primary, Tavily automatic fallback
 * when configured, and Wikipedia API as a last-resort zero-key fallback.
 */
export async function searchWeb(opts: {
  query: string
  maxResults?: number
  tavilyApiKey?: string
  preferTavily?: boolean
  signal?: AbortSignal
}): Promise<{ results: WebSearchResult[]; provider: WebSearchProvider }> {
  const maxResults = Math.min(Math.max(opts.maxResults ?? 6, 1), 20)

  const tryTavily = async (): Promise<WebSearchResult[] | null> => {
    if (!opts.tavilyApiKey) return null
    try {
      const tavilyResults = await searchTavily(
        opts.query,
        opts.tavilyApiKey,
        maxResults,
        opts.signal
      )
      if (tavilyResults.length > 0) return tavilyResults
    } catch (err) {
      console.warn("[In-Flo Web] Tavily search failed:", err instanceof Error ? err.message : err)
    }
    return null
  }

  const tryDdg = async (): Promise<WebSearchResult[] | null> => {
    try {
      const ddgResults = await searchDuckDuckGo(opts.query, maxResults, opts.signal)
      if (ddgResults.length > 0) return ddgResults
    } catch (err) {
      console.warn("[In-Flo Web] DuckDuckGo search failed:", err instanceof Error ? err.message : err)
    }
    return null
  }

  if (opts.preferTavily && opts.tavilyApiKey) {
    const tavily = await tryTavily()
    if (tavily) {
      logWebSearchResult(opts.query, "tavily", tavily)
      return { results: tavily, provider: "tavily" }
    }
  }

  const ddg = await tryDdg()
  if (ddg) {
    logWebSearchResult(opts.query, "duckduckgo", ddg)
    return { results: ddg, provider: "duckduckgo" }
  }

  if (!opts.preferTavily) {
    const tavily = await tryTavily()
    if (tavily) {
      logWebSearchResult(opts.query, "tavily", tavily)
      return { results: tavily, provider: "tavily" }
    }
  }

  try {
    const wikiResults = await searchWikipedia(opts.query, maxResults, opts.signal)
    if (wikiResults.length > 0) {
      logWebSearchResult(opts.query, "wikipedia", wikiResults)
      return { results: wikiResults, provider: "wikipedia" }
    }
  } catch (err) {
    console.warn("[In-Flo Web] Wikipedia fallback failed:", err instanceof Error ? err.message : err)
  }

  logWebSearchResult(opts.query, "none", [])
  return { results: [], provider: "none" }
}

/** Select the main content container with a 200-char guard (matches legacy scraper `find_main_content`). */
function findMainContent($: cheerio.CheerioAPI): cheerio.Cheerio<any> {
  for (const selector of MAIN_CONTENT_SELECTORS) {
    const candidate = $(selector).first()
    if (candidate.length > 0 && candidate.text().trim().length > 200) {
      return candidate
    }
  }
  const body = $("body").first()
  return body.length > 0 ? body : $.root()
}

/** Remove non-content HTML noise within a container (1:1 port of legacy Python `clean_html`). */
function cleanHtmlForMarkdown($: cheerio.CheerioAPI, $root: cheerio.Cheerio<any>, baseUrl: string): void {
  // 1. Remove HTML comments
  $root
    .find("*")
    .addBack()
    .contents()
    .each((_, node) => {
      if (node.type === "comment") {
        $(node).remove()
      }
    })

  // 2. Remove structural noise tags
  $root.find(NOISE_TAGS.join(", ")).remove()

  // 3. Remove elements with noisy class/id patterns unless they look like main content
  $root.find("*").each((_, el) => {
    const $el = $(el)
    const classes = $el.attr("class") || ""
    const id = $el.attr("id") || ""
    if (!classes && !id) return
    if (NOISE_CLASS_ID_REGEX.test(classes) || NOISE_CLASS_ID_REGEX.test(id)) {
      if (!CONTENT_KEEP_REGEX.test(classes) && !CONTENT_KEEP_REGEX.test(id)) {
        $el.remove()
      }
    }
  })

  // 4. Remove link-heavy navigation lists (>70% short link items)
  $root.find("ul, ol").each((_, el) => {
    const items = $(el).children("li")
    if (items.length === 0) return
    let linkItems = 0
    items.each((__, li) => {
      const $li = $(li)
      if ($li.find("a").length > 0 && $li.text().trim().length < 100) {
        linkItems += 1
      }
    })
    if (linkItems / items.length > 0.7) {
      $(el).remove()
    }
  })

  // 5. Remove standalone nav-like anchor wrappers (>90% of parent text and <80 chars)
  $root.find("a").each((_, el) => {
    const $a = $(el)
    const $parent = $a.parent()
    const parentTag = ($parent.prop("tagName") || "").toLowerCase()
    if (parentTag !== "li" && parentTag !== "div" && parentTag !== "span") return
    const parentText = $parent.text().trim()
    const linkText = $a.text().trim()
    if (parentText && linkText && linkText.length < 80 && linkText.length / parentText.length > 0.9) {
      $a.remove()
    }
  })

  // 6. Remove divs that are primarily links (>80% of text inside <a> tags)
  $root.find("div").each((_, el) => {
    const $div = $(el)
    const text = $div.text().trim()
    if (!text) return
    const links = $div.find("a")
    if (links.length === 0) return
    let linkTextTotal = 0
    links.each((__, a) => {
      linkTextTotal += $(a).text().trim().length
    })
    if (linkTextTotal / text.length > 0.8) {
      $div.remove()
    }
  })

  // 7. Remove elements left empty after noise stripping
  $root.find("*").each((_, el) => {
    const $el = $(el)
    if (!$el.text().trim()) {
      $el.remove()
    }
  })

  // 8. Resolve relative link hrefs against the page's base URL
  if (baseUrl) {
    $root.find("a[href]").each((_, el) => {
      const $a = $(el)
      const href = ($a.attr("href") || "").trim()
      if (!href || /^(?:https?:\/\/|mailto:|tel:|#)/i.test(href)) return
      try {
        $a.attr("href", new URL(href, baseUrl).toString())
      } catch {
        // leave malformed hrefs untouched
      }
    })
  }
}

/** Fetch a URL and extract clean readable Markdown (capped to maxChars). */
export async function fetchWebPage(
  url: string,
  maxChars = 12_000,
  signal?: AbortSignal
): Promise<ScrapedPage> {
  const parsed = new URL(url)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported")
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 12_000)
  const combinedSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal

  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
      signal: combinedSignal,
    })

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`)
    }

    const contentType = res.headers.get("content-type") || ""
    const rawText = await res.text()

    if (!contentType.includes("html")) {
      return {
        title: parsed.hostname,
        url,
        markdown: rawText.slice(0, maxChars),
      }
    }

    const $ = cheerio.load(rawText)
    const title = ($("title").first().text() || parsed.hostname).trim()

    const $content = findMainContent($)
    cleanHtmlForMarkdown($, $content, res.url || url)

    const mainHtml = $content.html() || ""

    const turndown = new TurndownService({
      headingStyle: "atx",
      bulletListMarker: "-",
      codeBlockStyle: "fenced",
    })
    turndown.remove(["script", "style", "img"])

    let markdown = turndown
      .turndown(mainHtml)
      .replace(/\n{3,}/g, "\n\n")
      .replace(/ +/g, " ")
      .trim()

    if (markdown.length > maxChars) {
      markdown = `${markdown.slice(0, maxChars)}\n\n...[truncated at ${maxChars} chars]`
    }

    return { title, url, markdown }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Brute-force retry-until-target web search & scrape loop (ported from legacy Python `search_and_scrape`).
 * Repeatedly expands result count and falls back across providers until `targetCount` usable pages
 * are scraped or `maxAttempts` is reached.
 */
export async function searchAndScrapePages(opts: {
  query: string
  targetCount?: number
  maxAttempts?: number
  tavilyApiKey?: string
  maxCharsPerPage?: number
  signal?: AbortSignal
}): Promise<{ pages: ScrapedPage[]; searchResults: WebSearchResult[] }> {
  const targetCount = opts.targetCount ?? 5
  const maxAttempts = opts.maxAttempts ?? 5
  const maxCharsPerPage = opts.maxCharsPerPage ?? 4000

  const pages: ScrapedPage[] = []
  const allSearchResults: WebSearchResult[] = []
  const seenUrls = new Set<string>()
  let attempt = 0
  let offset = 0
  let lastProvider: WebSearchProvider = "none"

  while (pages.length < targetCount && attempt < maxAttempts) {
    if (opts.signal?.aborted) break
    attempt += 1
    const needed = targetCount - pages.length
    const fetchCount = Math.min(needed + 5 + offset, 20)

    // On retries after an initial DDG pass came up short, switch to Tavily if available to discover new URLs
    const preferTavily = attempt > 1 && Boolean(opts.tavilyApiKey) && lastProvider === "duckduckgo"

    const { results, provider } = await searchWeb({
      query: opts.query,
      maxResults: fetchCount,
      tavilyApiKey: opts.tavilyApiKey,
      preferTavily,
      signal: opts.signal,
    })
    lastProvider = provider

    const newCandidates = results.filter((r) => !seenUrls.has(r.url))
    for (const r of newCandidates) {
      seenUrls.add(r.url)
      allSearchResults.push(r)
    }

    if (newCandidates.length === 0) {
      // If DDG exhausted its unique results and Tavily wasn't tried yet, try Tavily once before stopping
      if (opts.tavilyApiKey && provider !== "tavily" && attempt < maxAttempts) {
        lastProvider = "duckduckgo"
        offset += fetchCount
        continue
      }
      break
    }

    const settled = await Promise.allSettled(
      newCandidates.map((r) =>
        fetchWebPage(r.url, maxCharsPerPage, opts.signal).then((page) => ({
          ...page,
          title: page.title || r.title,
        }))
      )
    )

    for (const s of settled) {
      if (s.status === "fulfilled" && s.value.markdown.length >= 150) {
        pages.push(s.value)
        if (pages.length >= targetCount) break
      }
    }

    console.log(
      `[In-Flo Web Scrape] attempt ${attempt}/${maxAttempts} | tried=${newCandidates.length} new url(s) | scraped=${pages.length}/${targetCount}`
    )

    offset += fetchCount
  }

  return {
    pages: pages.slice(0, targetCount),
    searchResults: allSearchResults,
  }
}
