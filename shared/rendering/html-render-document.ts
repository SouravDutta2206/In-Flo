const THEME = `
  color-scheme: dark;
  --radius: 6px;
  --font-sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace;
  --background: #111111; --foreground: #f0f0f0;
  --card: #181818; --card-foreground: #f0f0f0;
  --popover: #1c1c1c; --popover-foreground: #f0f0f0;
  --primary: #ededed; --primary-foreground: #121212;
  --secondary: #212121; --secondary-foreground: #f0f0f0;
  --muted: #1f1f1f; --muted-foreground: #a3a3a3;
  --accent: #262626; --accent-foreground: #fafafa; --accent-surface: #ffffff0d;
  --border: #2a2a2a; --ring: #adadad;
  --code-background: #161616; --code-foreground: #f0f0f0;
  --destructive: #e16a68; --destructive-foreground: #eeb0ae; --destructive-surface: #e16a681a;
  --warning: #d7b47e; --warning-foreground: #e3c496; --warning-surface: #d7b47e1a;
  --success: #82bda4; --success-foreground: #9bcdb6;
  --info: #7fbdda; --info-foreground: #a0d2e9;
  --chart-1: #91bce4; --chart-2: #87c5af; --chart-3: #dfbc86;
  --chart-4: #b9a5dd; --chart-5: #df999b; --chart-6: #86cbd2;
  --chart-neutral: #85888e; --chart-grid: #2b2b2b; --chart-track: #212121;
`

function buildBaseStyleTag(gutterPx: number): string {
  return `<style data-inflo-base>
:root {${THEME}}
*, *::before, *::after { box-sizing: border-box; }
html { margin: 0; padding: ${gutterPx}px; background: transparent; color: var(--foreground); font-family: var(--font-sans); font-size: 14px; line-height: 1.5; -webkit-font-smoothing: antialiased; }
body { margin: 0; padding: 0; background: transparent; color: var(--foreground); font-family: var(--font-sans); font-variant-numeric: tabular-nums; }
svg { display: block; max-width: 100%; }
table { border-collapse: collapse; width: 100%; }
/* Opt-in chart components. Keep author CSS in control of custom widgets. */
:where(.if-metrics) {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 136px), 1fr));
  gap: 16px; padding-block: 4px 16px; margin-bottom: 16px; border-bottom: 1px solid var(--border);
}
:where(.if-metrics > *) { min-width: 0; overflow-wrap: anywhere; color: var(--muted-foreground); font-size: 12px; }
:where(.if-metrics strong) {
  display: block; margin-block: 3px; color: var(--foreground); font-size: 22px;
  line-height: 1.25; letter-spacing: -0.035em; font-weight: 550;
}
:where(.if-chart) { margin: 0; display: grid; gap: 12px; min-width: 0; font-size: 13px; }
:where(.if-chart > header, .if-legend) { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; }
:where(.if-chart > header) { justify-content: space-between; font-size: 14px; font-weight: 550; }
:where(.if-legend, .if-note) { margin: 0; color: var(--muted-foreground); font-size: 12px; }
:where(.if-chart svg text:not([fill])) { fill: var(--muted-foreground); }
:where(.if-chart svg text:not([font-size])) { font-size: 12px; }
:where(.if-bar) {
  display: grid; grid-template-columns: minmax(0, 27%) minmax(0, 1fr) 5em;
  align-items: center; gap: 12px; overflow-wrap: anywhere;
}
:where(.if-bar > i) { height: 10px; background: var(--chart-track); border-radius: 3px; overflow: hidden; }
:where(.if-bar > i)::before {
  content: ""; display: block; height: 100%; width: clamp(0%, var(--value, 0%), 100%);
  background: var(--series, var(--chart-1)); border-radius: inherit;
}
:where(.if-bar > :last-child) { text-align: right; font-weight: 500; }
:where(.if-controls) { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border-radius: var(--radius); background: var(--muted); }
:where(.if-controls button) {
  border: 0; border-radius: 4px; background: transparent; color: var(--muted-foreground);
  font: 500 12px/1.5 var(--font-sans); padding: 4px 10px; cursor: pointer;
}
:where(.if-controls button:hover) { color: var(--foreground); }
:where(.if-controls button[aria-pressed="true"]) { background: #333; color: var(--foreground); }
:where(.if-controls button:focus-visible) { outline: 2px solid var(--ring); }
:where(.if-chart, .if-metrics, .if-controls, .if-legend, .if-bar)[hidden] { display: none; }
@media (min-width: 304px) and (max-width: 607px) {
  :where(.if-metrics:has(> :nth-child(4))) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 480px) {
  :where(.if-bar) { grid-template-columns: minmax(0, 1fr) auto; gap: 5px 12px; }
  :where(.if-bar > i) { grid-area: 2 / 1 / 3 / -1; }
}
</style>`
}

function buildAutoHeightScript(frameId: string): string {
  return `<script data-inflo-resize>
(function () {
  var frameId = ${JSON.stringify(frameId)}, last = 0;
  function measure() {
    var html = document.documentElement, body = document.body;
    if (!html || !body) return;
    var hcs = getComputedStyle(html);
    var bcs = getComputedStyle(body);
    var padBottom = parseFloat(hcs.paddingBottom) || 0;
    var bodyPadB = parseFloat(bcs.paddingBottom) || 0;
    var bodyMarginB = parseFloat(bcs.marginBottom) || 0;
    var htmlTop = html.getBoundingClientRect().top;
    var contentBottom = 0;
    var children = body.children;
    for (var i = 0; i < children.length; i++) {
      var el = children[i];
      var tag = el.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || tag === "META" || tag === "TEMPLATE") continue;
      var r = el.getBoundingClientRect();
      if (r.height === 0 && r.width === 0) continue;
      var ecs = getComputedStyle(el);
      var mb = parseFloat(ecs.marginBottom) || 0;
      var bottom = r.bottom - htmlTop + mb;
      if (bottom > contentBottom) contentBottom = bottom;
    }
    var h = contentBottom > 0
      ? Math.ceil(contentBottom + bodyPadB + bodyMarginB + padBottom)
      : Math.ceil(body.getBoundingClientRect().bottom - htmlTop + bodyMarginB + padBottom);
    if (h > 0 && Math.abs(h - last) >= 2) {
      last = h;
      try { window.parent.postMessage({ type: "inflo:html-render-height", frameId: frameId, height: h }, "*"); } catch (e) {}
    }
  }
  if (typeof ResizeObserver !== "undefined") {
    var ro = new ResizeObserver(measure);
    if (document.body) ro.observe(document.body);
    ro.observe(document.documentElement);
  }
  window.addEventListener("load", measure);
  window.addEventListener("resize", measure);
  setTimeout(measure, 0); setTimeout(measure, 80); setTimeout(measure, 250);
})();
</script>`
}

export function buildThemedHtmlSrcDoc(
  html: string,
  opts: { frameId?: string; autoHeight?: boolean; gutterPx?: number } = {}
): string {
  const baseStyle = buildBaseStyleTag(opts.gutterPx ?? 8)
  const resizeScript = opts.autoHeight && opts.frameId ? buildAutoHeightScript(opts.frameId) : ""
  const trimmed = (html || "").trim()

  if (!/<html[\s>]|<head[\s>]|<!doctype/i.test(trimmed)) {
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

  let doc = /<head[\s>]/i.test(trimmed)
    ? trimmed.replace(/<head([^>]*)>/i, `<head$1>\n${baseStyle}`)
    : /<html[^>]*>/i.test(trimmed)
      ? trimmed.replace(/<html([^>]*)>/i, `<html$1>\n<head>${baseStyle}</head>`)
      : `${baseStyle}\n${trimmed}`

  if (resizeScript) {
    doc = /<\/body>/i.test(doc)
      ? doc.replace(/<\/body>/i, `${resizeScript}\n</body>`)
      : `${doc}\n${resizeScript}`
  }
  return doc
}
