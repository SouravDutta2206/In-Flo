import assert from "node:assert/strict"
import test from "node:test"
import { EditorError, openTarget } from "../open-target"
import { buildEditorArgs } from "../editor-launcher"
import { EDITOR_SPEC_BY_ID } from "../editor-registry"

test("invalid open requests surface typed errors before platform launch", async () => {
  const defaults = {
    editorId: "unknown",
    scratch: false,
    rawRoot: "",
    relPath: "",
    reveal: false,
    line: null,
  }
  for (const scratch of [true, false]) {
    await assert.rejects(
      openTarget({ ...defaults, scratch }),
      (error) => error instanceof EditorError && error.status === 400
    )
  }
})
test("editor arguments place goto and JetBrains line numbers correctly", () => {
  const vscode = EDITOR_SPEC_BY_ID.get("vscode")
  const idea = EDITOR_SPEC_BY_ID.get("idea")
  assert.ok(vscode && idea)
  assert.deepEqual(buildEditorArgs(vscode, "/root/a", "/root", true, 3), ["--goto", "/root/a:3"])
  assert.deepEqual(buildEditorArgs(idea, "/root/a", "/root", true, 3), ["/root", "--line", "3", "/root/a"])
})
