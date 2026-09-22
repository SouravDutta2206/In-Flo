import { Type } from "typebox"
import { v4 as uuidv4 } from "uuid"
import type { AgentTool } from "@earendil-works/pi-agent-core"

export function createHtmlRenderTool(opts: {
  onHtmlRender: (payload: { id: string; title: string; html: string; height?: number }) => void
}): AgentTool<any> {
  return {
    name: "html_render",
    label: "Render HTML Visual",
    description:
      "Render a self-contained HTML visual (chart, SVG diagram, comparison table, or interactive widget) directly inline in the chat inside a sandboxed iframe. Use inline CSS and JS/SVG; do not rely on local file paths.",
    parameters: Type.Object({
      title: Type.String({ description: "Short title shown in the visual frame header." }),
      html: Type.String({
        description: "Complete self-contained HTML document or fragment with inline CSS/JS.",
      }),
      height: Type.Optional(
        Type.Number({
          description: "Optional iframe height in pixels (200 to 720, default 360).",
        })
      ),
    }),
    async execute(_toolCallId, params) {
      const id = uuidv4()
      const title = String(params.title || "Visual Preview").slice(0, 120)
      const html = String(params.html || "")
      const rawHeight = typeof params.height === "number" ? params.height : 360
      const height = Math.min(Math.max(Math.round(rawHeight), 200), 720)

      if (!html.trim()) {
        return {
          content: [{ type: "text", text: "Cannot render empty HTML." }],
          details: {},
        }
      }

      opts.onHtmlRender({ id, title, html, height })
      return {
        content: [{ type: "text", text: `Rendered inline HTML visual "${title}" (${height}px).` }],
        details: { id, title, height },
      }
    },
  }
}