import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import * as cheerio from "cheerio"
import TurndownService from "turndown"
import { killChildProcessTree } from "@/server/agent/acp/processes/process-utils"
import { mapConcurrent } from "@/server/infrastructure/async-lock"

export interface ScrapedPage {
  title: string
  url: string
  markdown: string
}
export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}
export type WebSearchProvider = "duckduckgo" | "tavily" | "wikipedia" | "none"

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024,
  SCRAPE_CONCURRENCY = 5
const EXCLUDED_HOSTS = ["quora.com", "youtube.com", "duckduckgo.com"]
const BINARY_TYPES = [
  "application/pdf",
  "image/",
  "video/",
  "audio/",
  "application/octet-stream",
  "application/zip",
  "application/gzip",
  "font/",
]
const NOISE_TAGS =
  "script, style, noscript, iframe, svg, nav, header, footer, aside, form, button, input, select, textarea, advertisement, ads, social-share, figure, figcaption, picture, source, img, video, audio, canvas, map, object, embed, [role='navigation'], [aria-hidden='true']"
const NOISE_ATTR_RE =
  /nav|menu|sidebar|footer|header|comment|social|share|advertisement|\bads\b|cookie|popup|modal|banner|promo|related|recommended|subscribe|newsletter|breadcrumb|pagination|widget|byline|timestamp|\btoc\b|table-of-contents|call-to-action|\bcta\b|read-more|see-also|also-read|(?:^|[-_\s])(tag|tags|category|categories|author|meta|date|jump|skip|link|btn|button|more)(?:$|[-_\s])/i
const CONTENT_KEEP_RE = /main|content|article|post|body|text/i
const REL_HREF_SKIP_RE = /^(?:https?:\/\/|mailto:|tel:|#)/i
const MAIN_SELECTORS = [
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
const PROMPT_STOPWORDS = new Set(
  "a an the and or but in on at to for of with by from about into as is are was were be been being it its this that these those me my you your i we our please can could would should make write writeup give tell explain describe create generate summarize summary topic article essay report words word more less not no just only add include also too some any detail details detailed short brief concise long".split(
    " "
  )
)
const turndown = new TurndownService({ headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced" })
turndown.remove(["script", "style", "img"])

const timeoutSignal = (ms: number, signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
const normSpace = (s: string) => s.replace(/\s+/g, " ").trim()
const isExcludedUrl = (url: string): boolean => {
  try {
    const { protocol, hostname } = new URL(url),
      host = hostname.toLowerCase()
    return (
      (protocol !== "http:" && protocol !== "https:") ||
      EXCLUDED_HOSTS.some((ex) => host === ex || host.endsWith(`.${ex}`))
    )
  } catch {
    return true
  }
}

type DomNode = { type?: string; name?: string; data?: string; parent?: DomNode | null; children?: DomNode[] }

async function readResponseTextCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes)
  const reader = res.body.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: false })
  let received = 0,
    text = ""
  try {
    for (let c = await reader.read(); !c.done; c = await reader.read()) {
      if (!c.value) continue
      const rem = maxBytes - received
      if (c.value.byteLength >= rem) {
        text += decoder.decode(c.value.subarray(0, rem))
        received = maxBytes
        await reader.cancel().catch(() => {})
        break
      }
      text += decoder.decode(c.value, { stream: true })
      received += c.value.byteLength
    }
    return received < maxBytes ? text + decoder.decode() : text
  } finally {
    reader.releaseLock()
  }
}

function pruneDom($: cheerio.CheerioAPI, node: DomNode, inA: boolean, isRoot: boolean): [number, number] {
  if (node.type === "comment") {
    $(node as never).remove()
    return [0, 0]
  }
  if (node.type === "text") {
    const n = (node.data || "").trim().length
    return [n, inA ? n : 0]
  }
  if (!node.children?.length) {
    if (!isRoot && node.type === "tag") $(node as never).remove()
    return [0, 0]
  }
  const tag = node.type === "tag" ? (node.name || "").toLowerCase() : ""
  let total = 0,
    link = 0
  for (const c of node.children.slice()) {
    const [t, l] = pruneDom($, c, inA || tag === "a", false)
    total += t
    link += l
  }
  if (!isRoot && node.type === "tag" && (total === 0 || (tag === "div" && link > 0 && link / total > 0.8))) {
    $(node as never).remove()
    return [0, 0]
  }
  return [total, link]
}

export async function fetchWebPage(
  url: string,
  maxChars = 12_000,
  signal?: AbortSignal
): Promise<ScrapedPage> {
  const parsed = new URL(url)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error("Only http:// and https:// URLs are supported")
  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
    redirect: "follow",
    signal: timeoutSignal(12_000, signal),
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${res.status} ${res.statusText}`)
  }
  const ct = res.headers.get("content-type") || "",
    lowerCt = ct.toLowerCase()
  if (BINARY_TYPES.some((p) => lowerCt.includes(p))) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`Unsupported binary content-type: ${ct}`)
  }
  const rawText = await readResponseTextCapped(res, MAX_RESPONSE_BYTES)
  if (!lowerCt.includes("html")) return { title: parsed.hostname, url, markdown: rawText.slice(0, maxChars) }
  const $ = cheerio.load(rawText),
    title = ($("title").first().text() || parsed.hostname).trim()
  $("script, style, noscript").remove()
  const mainSel = MAIN_SELECTORS.find((sel) => $(sel).first().text().trim().length > 200)
  const $content = mainSel ? $(mainSel).first() : $("body").first().length ? $("body").first() : $.root()
  $content.find(NOISE_TAGS).remove()
  $content.find("*").each((_, el) => {
    const attribs = (el as unknown as { attribs?: Record<string, string> }).attribs
    if (!attribs) return
    const cls = attribs.class || "",
      id = attribs.id || ""
    if (
      (cls || id) &&
      (NOISE_ATTR_RE.test(cls) || NOISE_ATTR_RE.test(id)) &&
      !CONTENT_KEEP_RE.test(cls) &&
      !CONTENT_KEEP_RE.test(id)
    )
      $(el).remove()
  })
  $content.find("ul, ol").each((_, el) => {
    const items = $(el).children("li")
    let links = 0
    items.each((__, li) => {
      if ($(li).find("a").length && $(li).text().trim().length < 100) links++
    })
    if (items.length && links / items.length > 0.7) $(el).remove()
  })
  const baseUrl = res.url || url
  const parentTextLen = new WeakMap<DomNode, number>()
  $content.find("a").each((_, el) => {
    const $a = $(el),
      p = (el as unknown as DomNode).parent,
      pTag = p?.type === "tag" ? (p.name || "").toLowerCase() : ""
    if (p && (pTag === "li" || pTag === "div" || pTag === "span")) {
      const txt = $a.text().trim()
      if (txt && txt.length < 80) {
        let pLen = parentTextLen.get(p)
        if (pLen === undefined) {
          pLen = $(p as never)
            .text()
            .trim().length
          parentTextLen.set(p, pLen)
        }
        if (pLen > 0 && txt.length / pLen > 0.9) {
          $a.remove()
          return
        }
      }
    }
    const href = ($a.attr("href") || "").trim()
    if (href && !REL_HREF_SKIP_RE.test(href)) {
      try {
        $a.attr("href", new URL(href, baseUrl).toString())
      } catch {}
    }
  })
  const rootNode = $content.get(0) as unknown as DomNode | undefined
  if (rootNode) pruneDom($, rootNode, false, true)

  let markdown = turndown
    .turndown($content.html() || "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/ +/g, " ")
    .trim()
  if (markdown.length > maxChars)
    markdown = `${markdown.slice(0, maxChars)}\n\n...[truncated at ${maxChars} chars]`
  return { title, url, markdown }
}

type ResolvedDdgsCmd = { cmd: string; args: string[]; cwd: string }
let cachedDdgsCmd: { key: string; value: ResolvedDdgsCmd } | null = null
function resolveDdgsCommand(): ResolvedDdgsCmd {
  const resDir = process.env.INFLO_RESOURCES_DIR ?? "",
    cwd = process.cwd(),
    key = `${resDir}\0${cwd}`
  if (cachedDdgsCmd?.key === key) return cachedDdgsCmd.value
  const bases = [resDir, cwd].filter(Boolean),
    isWin = process.platform === "win32"
  const foundBase = bases.find((b) => fs.existsSync(path.join(b, "server", "web", "ddgs_search.py"))) ?? cwd
  const script = path.join(foundBase, "server", "web", "ddgs_search.py")
  const venvRel = path.join(
    "server",
    "web",
    ".venv",
    isWin ? "Scripts" : "bin",
    isWin ? "python.exe" : "python"
  )
  const venvBase = bases.find((b) => fs.existsSync(path.join(b, venvRel)))
  const value: ResolvedDdgsCmd = venvBase
    ? { cmd: path.join(venvBase, venvRel), args: [script], cwd: foundBase }
    : { cmd: "uv", args: ["run", "--with", "ddgs", "python", script], cwd: foundBase }
  return (cachedDdgsCmd = { key, value }).value
}

async function searchDuckDuckGo(
  query: string,
  maxResults: number,
  signal?: AbortSignal
): Promise<WebSearchResult[]> {
  if (signal?.aborted) throw new Error("Search aborted")
  const { cmd, args, cwd } = resolveDdgsCommand()
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      windowsHide: true,
    })
    let out = "",
      err = "",
      settled = false
    const done = (fn: () => void) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        fn()
      }
    }
    const killWith = (msg: string) => {
      void killChildProcessTree(child, 500)
      done(() => reject(new Error(msg)))
    }
    const onAbort = () => killWith("DDGS search aborted")
    const timer = setTimeout(() => killWith("DDGS search timed out after 20s"), 20_000)
    signal?.addEventListener("abort", onAbort, { once: true })
    child.stdin.on("error", () => {})
    child.stdout.on("data", (c: Buffer) => {
      out += c.toString("utf-8")
    })
    child.stderr.on("data", (c: Buffer) => {
      err += c.toString("utf-8")
    })
    child.on("error", (e) => done(() => reject(new Error(`Failed to launch Python ddgs: ${e.message}`))))
    child.on("close", (code) =>
      done(() =>
        code
          ? reject(new Error(`Python ddgs failed: ${err.trim().split(/\r?\n/).pop() || `exit code ${code}`}`))
          : resolve(out)
      )
    )
    child.stdin.end(JSON.stringify({ query, max_results: Math.min(maxResults + 4, 24), timeout: 10 }))
  })
  const parsed = JSON.parse(stdout.trim() || "[]") as unknown
  if (!Array.isArray(parsed)) return []
  const results: WebSearchResult[] = [],
    seen = new Set<string>()
  for (const rec of parsed as Array<{ title?: unknown; url?: unknown; snippet?: unknown } | null>) {
    const url = typeof rec?.url === "string" ? rec.url.trim() : ""
    if (!url || seen.has(url) || isExcludedUrl(url)) continue
    seen.add(url)
    results.push({
      title: typeof rec?.title === "string" && rec.title.trim() ? rec.title.trim() : url,
      url,
      snippet: typeof rec?.snippet === "string" ? normSpace(rec.snippet) : "",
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
    signal: timeoutSignal(15_000, signal),
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
      include_answer: false,
      exclude_domains: ["quora.com", "youtube.com"],
    }),
  })
  if (!res.ok) throw new Error(`Tavily returned HTTP ${res.status}`)
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> }
  return (data.results || [])
    .filter((r) => Boolean(r.url) && !isExcludedUrl(r.url!))
    .slice(0, maxResults)
    .map((r) => ({
      title: r.title || r.url!,
      url: r.url!,
      snippet: normSpace(r.content || "").slice(0, 400),
    }))
}
async function searchWikipedia(
  query: string,
  maxResults: number,
  signal?: AbortSignal
): Promise<WebSearchResult[]> {
  const queryApi = async (q: string): Promise<WebSearchResult[]> => {
    const res = await fetch(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${Math.min(maxResults, 10)}&format=json`,
      {
        headers: { "User-Agent": "In-Flo/1.0 (local assistant)" },
        signal: timeoutSignal(8_000, signal),
      }
    )
    if (!res.ok) throw new Error(`Wikipedia API returned HTTP ${res.status}`)
    const data = (await res.json()) as { query?: { search?: Array<{ title?: string; snippet?: string }> } }
    return (data.query?.search || [])
      .filter((h) => Boolean(h.title))
      .map((h) => ({
        title: h.title!.trim(),
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(h.title!.trim().replace(/ /g, "_"))}`,
        snippet: normSpace(
          (h.snippet || "")
            .replace(/<[^>]+>/g, "")
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, "&")
            .replace(/&#039;/g, "'")
        ),
      }))
  }
  const direct = await queryApi(query)
  if (direct.length) return direct
  const quoted = Array.from(query.matchAll(/"([^"]{3,80})"/g))
    .map((m) => m[1].trim())
    .filter(Boolean)
  const simplified = quoted.length
    ? quoted.join(" ")
    : query
        .replace(/[^\w\s-]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 2 && !/^\d+$/.test(w) && !PROMPT_STOPWORDS.has(w.toLowerCase()))
        .slice(0, 8)
        .join(" ")
  return simplified && simplified.toLowerCase() !== query.trim().toLowerCase() ? queryApi(simplified) : []
}
function logSearch(query: string, provider: WebSearchProvider, results: WebSearchResult[]): void {
  const fmt = (s: string) => {
    const w = normSpace(s).split(" ").filter(Boolean)
    return !w.length ? "(no snippet)" : w.length <= 10 ? w.join(" ") : `${w.slice(0, 10).join(" ")}...`
  }
  console.log(
    [
      `[In-Flo Web Search] method=${provider === "duckduckgo" ? "ddgs" : provider} | query="${query}" | retrieved=${results.length} site(s)`,
      ...results.map((r, i) => `  ${i + 1}. ${r.url} — "${fmt(r.snippet || r.title)}"`),
    ].join("\n")
  )
}
export async function searchWeb(opts: {
  query: string
  maxResults?: number
  tavilyApiKey?: string
  preferTavily?: boolean
  signal?: AbortSignal
}): Promise<{ results: WebSearchResult[]; provider: WebSearchProvider }> {
  const max = Math.min(Math.max(opts.maxResults ?? 6, 1), 20)
  const tavily: [WebSearchProvider, () => Promise<WebSearchResult[]>] = [
    "tavily",
    () => searchTavily(opts.query, opts.tavilyApiKey!, max, opts.signal),
  ]
  const order: Array<[WebSearchProvider, () => Promise<WebSearchResult[]>]> = [
    ...(opts.preferTavily && opts.tavilyApiKey ? [tavily] : []),
    ["duckduckgo", () => searchDuckDuckGo(opts.query, max, opts.signal)],
    ...(!opts.preferTavily && opts.tavilyApiKey ? [tavily] : []),
    ["wikipedia", () => searchWikipedia(opts.query, max, opts.signal)],
  ]
  for (const [provider, run] of order) {
    try {
      const results = await run()
      if (results.length) {
        logSearch(opts.query, provider, results)
        return { results, provider }
      }
    } catch (err) {
      console.warn(`[In-Flo Web] ${provider} search failed:`, err instanceof Error ? err.message : err)
    }
  }
  logSearch(opts.query, "none", [])
  return { results: [], provider: "none" }
}

export async function searchAndScrapePages(opts: {
  query: string
  targetCount?: number
  maxAttempts?: number
  tavilyApiKey?: string
  maxCharsPerPage?: number
  signal?: AbortSignal
}): Promise<{ pages: ScrapedPage[]; searchResults: WebSearchResult[] }> {
  const target = opts.targetCount ?? 5,
    maxAttempts = opts.maxAttempts ?? 5,
    maxChars = opts.maxCharsPerPage ?? 4000
  const pages: ScrapedPage[] = [],
    searchResults: WebSearchResult[] = [],
    seen = new Set<string>()
  let attempt = 0,
    offset = 0,
    lastProvider: WebSearchProvider = "none"

  while (pages.length < target && attempt < maxAttempts && !opts.signal?.aborted) {
    attempt += 1
    const fetchCount = Math.min(target - pages.length + 5 + offset, 20)
    const { results, provider } = await searchWeb({
      query: opts.query,
      maxResults: fetchCount,
      tavilyApiKey: opts.tavilyApiKey,
      preferTavily: attempt > 1 && Boolean(opts.tavilyApiKey) && lastProvider === "duckduckgo",
      signal: opts.signal,
    })
    lastProvider = provider
    const cands = results.filter((r) => !seen.has(r.url))
    for (const r of cands) {
      seen.add(r.url)
      searchResults.push(r)
    }
    if (!cands.length) {
      if (opts.tavilyApiKey && provider !== "tavily" && attempt < maxAttempts) {
        lastProvider = "duckduckgo"
        offset += fetchCount
        continue
      }
      break
    }
    const ctrl = new AbortController(),
      scrapeSignal = opts.signal ? AbortSignal.any([opts.signal, ctrl.signal]) : ctrl.signal
    await mapConcurrent(cands, SCRAPE_CONCURRENCY, async (c) => {
      if (pages.length >= target || scrapeSignal.aborted) return
      try {
        const page = await fetchWebPage(c.url, maxChars, scrapeSignal)
        if (page.markdown.length >= 150 && pages.length < target) {
          pages.push({ ...page, title: page.title || c.title })
          if (pages.length >= target) ctrl.abort()
        }
      } catch {}
    })
    console.log(
      `[In-Flo Web Scrape] attempt ${attempt}/${maxAttempts} | tried=${cands.length} new url(s) | scraped=${pages.length}/${target}`
    )
    offset += fetchCount
  }
  return { pages: pages.slice(0, target), searchResults }
}
