import assert from "node:assert/strict"
import test from "node:test"
import { buildThemedHtmlSrcDoc } from "@/shared/rendering/html-render-document"

test("buildThemedHtmlSrcDoc measures child content bounds instead of viewport-locked html.scrollHeight", () => {
  const doc = buildThemedHtmlSrcDoc("<div class='wrap'>Chart</div>", {
    frameId: "frame-1",
    autoHeight: true,
    gutterPx: 8,
  })
  assert.match(doc, /data-inflo-resize/)
  assert.doesNotMatch(doc, /html\.scrollHeight/)
  assert.doesNotMatch(doc, /body\.scrollHeight/)
  assert.match(doc, /window\.addEventListener\("resize", measure\)/)
})

test("buildThemedHtmlSrcDoc omits auto-height resize script when autoHeight is false", () => {
  const doc = buildThemedHtmlSrcDoc("<div>Chart</div>", {
    frameId: "frame-2",
    autoHeight: false,
    gutterPx: 16,
  })
  assert.doesNotMatch(doc, /data-inflo-resize/)
})
