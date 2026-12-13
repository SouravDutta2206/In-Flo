import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createCodingTools } from "../coding-tools"

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-coding-tools-test-"))
fs.writeFileSync(path.join(workspace, "inside.txt"), "hello workspace\n", "utf8")

test.after(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

test("glob_files and grep_search reject traversal patterns outside the workspace", async () => {
  const tools = createCodingTools(workspace)
  const globTool = tools.find((t) => t.name === "glob_files")!
  const grepTool = tools.find((t) => t.name === "grep_search")!

  await assert.rejects(
    () => globTool.execute("1", { pattern: "../*" }),
    /must stay within the workspace root/
  )
  await assert.rejects(
    () => grepTool.execute("2", { pattern: "hello", glob: "../**/*.txt" }),
    /must stay within the workspace root/
  )
})

test("run_command strips INFLO_SECRET_KEY from child environment", async () => {
  const prev = process.env.INFLO_SECRET_KEY
  process.env.INFLO_SECRET_KEY = "super-secret-master-key-test"
  try {
    const tools = createCodingTools(workspace)
    const runCmd = tools.find((t) => t.name === "run_command")!
    const cmd =
      process.platform === "win32"
        ? 'if ($env:INFLO_SECRET_KEY) { Write-Output "LEAKED" } else { Write-Output "CLEAN" }'
        : 'if [ -n "$INFLO_SECRET_KEY" ]; then echo LEAKED; else echo CLEAN; fi'
    const res = await runCmd.execute("3", { command: cmd })
    const text = res.content.map((c) => ("text" in c ? c.text : "")).join("\n")
    assert.match(text, /CLEAN/)
    assert.doesNotMatch(text, /LEAKED|super-secret-master-key-test/)
  } finally {
    if (prev === undefined) delete process.env.INFLO_SECRET_KEY
    else process.env.INFLO_SECRET_KEY = prev
  }
})
