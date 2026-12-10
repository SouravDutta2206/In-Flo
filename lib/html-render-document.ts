export type HtmlRenderTheme = "dark" | "light"

const LIGHT_VARS = `
  color-scheme: light;
  --background: hsl(0 0% 99%);
  --foreground: hsl(240 6% 10%);
  --card: hsl(0 0% 100%);
  --card-foreground: hsl(240 6% 10%);
  --popover: hsl(0 0% 100%);
  --popover-foreground: hsl(240 6% 10%);
  --primary: hsl(221 83% 53%);
  --primary-foreground: hsl(0 0% 100%);
  --secondary: hsl(240 5% 96%);
  --secondary-foreground: hsl(240 6% 16%);
  --muted: hsl(240 5% 96%);
  --muted-foreground: hsl(240 4% 46%);
  --accent: hsl(240 5% 94%);
  --accent-foreground: hsl(240 6% 10%);
  --accent-surface: hsl(221 83% 53% / 0.10);
  --destructive: hsl(0 72% 51%);
  --destructive-foreground: hsl(0 0% 100%);
  --destructive-surface: hsl(0 72% 51% / 0.10);
  --warning: hsl(38 92% 50%);
  --warning-foreground: hsl(32 95% 36%);
  --warning-surface: hsl(38 92% 50% / 0.12);
  --success: hsl(160 84% 39%);
  --success-foreground: hsl(161 94% 30%);
  --info: hsl(217 91% 60%);
  --info-foreground: hsl(224 76% 48%);
  --border: hsl(240 6% 90%);
  --ring: hsl(221 83% 53%);
  --code-background: hsl(240 5% 97%);
  --code-foreground: hsl(240 6% 10%);
  --chart-1: hsl(221 83% 53%);
  --chart-2: hsl(160 72% 40%);
  --chart-3: hsl(36 92% 50%);
  --chart-4: hsl(262 80% 58%);
  --chart-5: hsl(346 77% 52%);
  --chart-6: hsl(192 82% 42%);
  --radius: 0.5rem;
  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
`

const DARK_VARS = `
  color-scheme: dark;
  --background: hsl(0 0% 0%);
  --foreground: hsl(220 20% 95%);
  --card: hsl(240 5% 6%);
  --card-foreground: hsl(220 20% 95%);
  --popover: hsl(240 5% 7%);
  --popover-foreground: hsl(220 20% 95%);
  --primary: hsl(221 83% 60%);
  --primary-foreground: hsl(0 0% 100%);
  --secondary: hsl(0 0% 8%);
  --secondary-foreground: hsl(220 20% 95%);
  --muted: hsl(0 0% 7%);
  --muted-foreground: hsl(0 0% 62%);
  --accent: hsl(225 7% 11%);
  --accent-foreground: hsl(220 30% 98%);
  --accent-surface: hsl(221 83% 60% / 0.14);
  --destructive: hsl(0 72% 56%);
  --destructive-foreground: hsl(0 0% 98%);
  --destructive-surface: hsl(0 72% 56% / 0.14);
  --warning: hsl(43 96% 56%);
  --warning-foreground: hsl(43 96% 64%);
  --warning-surface: hsl(43 96% 56% / 0.14);
  --success: hsl(158 64% 52%);
  --success-foreground: hsl(156 72% 67%);
  --info: hsl(213 94% 68%);
  --info-foreground: hsl(213 94% 68%);
  --border: hsl(0 0% 13%);
  --ring: hsl(221 83% 60%);
  --code-background: hsl(240 5% 6%);
  --code-foreground: hsl(220 20% 95%);
  --chart-1: hsl(217 91% 65%);
  --chart-2: hsl(158 64% 52%);
  --chart-3: hsl(43 96% 58%);
  --chart-4: hsl(265 84% 70%);
  --chart-5: hsl(346 82% 64%);
  --chart-6: hsl(190 85% 56%);
  --radius: 0.5rem;
  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
`

function buildBaseStyleTag(theme: HtmlRenderTheme, gutterPx: number): string {
  const vars = theme === "dark" ? DARK_VARS : LIGHT_VARS
  return `<style data-inflo-base>
:root {${vars}}
*, *::before, *::after { box-sizing: border-box; }
html {
  margin: 0;
  padding: ${gutterPx}px;
  background: transparent;
  color: var(--foreground);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--foreground);
  font-family: var(--font-sans);
}
svg { display: block; max-width: 100%; }
table { border-collapse: collapse; width: 100%; }
</style>`
}

function buildAutoHeightScript(frameId: string): string {
  const safeId = JSON.stringify(frameId)
  return `<script data-inflo-resize>
(function () {
  var frameId = ${safeId};
  var last = 0;
  function measure() {
    var html = document.documentElement;
    var body = document.body;
    if (!html || !body) return;
    var rect = body.getBoundingClientRect();
    var h = Math.ceil(Math.max(rect.height + 16, body.scrollHeight + 16, html.scrollHeight));
    if (h > 0 && Math.abs(h - last) >= 2) {
      last = h;
      try {
        window.parent.postMessage({ type: "inflo:html-render-height", frameId: frameId, height: h }, "*");
      } catch (e) {}
    }
  }
  if (typeof ResizeObserver !== "undefined") {
    var ro = new ResizeObserver(measure);
    if (document.body) ro.observe(document.body);
    ro.observe(document.documentElement);
  }
  window.addEventListener("load", measure);
  setTimeout(measure, 0);
  setTimeout(measure, 80);
  setTimeout(measure, 250);
})();
</script>`
}

/**
 * Wraps or augments an agent-generated HTML visual with In-Flo's live theme CSS variables,
 * clean transparent base sheet, and optional ResizeObserver height reporting.
 */
export function buildThemedHtmlSrcDoc(
  html: string,
  opts: {
    theme: HtmlRenderTheme
    frameId?: string
    autoHeight?: boolean
    gutterPx?: number
  }
): string {
  const baseStyle = buildBaseStyleTag(opts.theme, opts.gutterPx ?? 8)
  const resizeScript =
    opts.autoHeight && opts.frameId ? buildAutoHeightScript(opts.frameId) : ""

  const trimmed = (html || "").trim()
  const hasHtmlOrHead = /<html[\s>]|<head[\s>]|<!doctype/i.test(trimmed)

  if (!hasHtmlOrHead) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
${baseStyle}
</head>
<body>
${trimmed}
${resizeScript}
</body>
</html>`
  }

  let doc = trimmed
  // Inject baseStyle right after <head ...> (or before first <style>/<html>) so author styles still win
  if (/<head[\s>]/i.test(doc)) {
    doc = doc.replace(/<head([^>]*)>/i, `<head$1>\n${baseStyle}`)
  } else if (/<html[^>]*>/i.test(doc)) {
    doc = doc.replace(/<html([^>]*)>/i, `<html$1>\n<head>${baseStyle}</head>`)
  } else {
    doc = `${baseStyle}\n${doc}`
  }

  if (resizeScript) {
    if (/<\/body>/i.test(doc)) {
      doc = doc.replace(/<\/body>/i, `${resizeScript}\n</body>`)
    } else {
      doc = `${doc}\n${resizeScript}`
    }
  }

  return doc
}
