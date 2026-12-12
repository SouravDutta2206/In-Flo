import fs from "node:fs"
import path from "node:path"
import { removeTreeWithoutFollowingLinks } from "./clean-standalone-links.mjs"

const output = path.resolve(".next/standalone")
if (fs.realpathSync(output) !== path.join(fs.realpathSync("."), ".next", "standalone")) {
  throw new Error("Unexpected standalone build location")
}

// Next 15 may retain excluded Windows paths in the trace. Only prune generated copies.
// A runtime database belongs outside the replaceable build tree.
for (const relative of [
  "data",
  "dist-standalone",
  "dist-electron",
  "release",
  "server/web/.venv",
  "test-results",
  "playwright-report",
]) {
  const target = path.join(output, relative)
  if (!fs.existsSync(target)) continue
  if (!fs.realpathSync(target).startsWith(output + path.sep))
    throw new Error("Unexpected standalone link: " + relative)
  removeTreeWithoutFollowingLinks(target)
  if (fs.existsSync(target)) throw new Error("Unexpected standalone content: " + relative)
}
for (const relative of ["server/web/ddgs_search.py", "server/agent/acp/inflo-mcp-stdio.mjs"]) {
  const target = path.join(output, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (!fs.existsSync(target)) fs.copyFileSync(relative, target)
  if (!fs.readFileSync(relative).equals(fs.readFileSync(target)))
    throw new Error("Standalone helper mismatch: " + relative)
}
for (const dir of ["public", ".next/static"]) {
  fs.cpSync(dir, path.join(output, dir), { recursive: true, force: false })
}
console.log("Standalone runtime helpers and public assets verified")
