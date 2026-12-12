import test from "node:test"
import assert from "node:assert/strict"
import { parsePatchLines, buildSplitRows } from "../diff-parser"

test("paired changes retain their hunk offsets without a phantom line at EOF", () => {
  const lines = parsePatchLines("--- a/sample\n+++ b/sample\n@@ -2,2 +4,2 @@\n context\n-old\n+new\n")
  assert.equal(lines.length, 4)
  const rows = buildSplitRows(lines)
  assert.equal(rows.length, 3)
  assert.equal(rows[2].left?.oldLine, 3)
  assert.equal(rows[2].right?.newLine, 5)
})
