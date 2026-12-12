import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import esbuild from "esbuild"

const repoRoot = process.cwd()
const testFiles = process.argv.includes("--rag-benchmark") ? ["server/rag/__tests__/benchmark.ts"] : [
  "lib/__tests__/assistant-quote.test.ts",
  "lib/__tests__/filesystem-browse.test.ts",
  "lib/__tests__/provider-families.test.ts",
  "lib/__tests__/work-summary.test.ts",
  "server/agent/__tests__/env-hygiene.test.ts",
  "server/agent/__tests__/handoff.test.ts",
  "server/agent/__tests__/instructions.test.ts",
  "server/agent/__tests__/runtime-regressions.test.ts",
  "server/agent/acp/__tests__/inflo-mcp-bridge.test.ts",
  "server/agent/acp/__tests__/update-mapper.test.ts",
  "server/agent/engine/__tests__/agent-engine.test.ts",
  "server/llm/__tests__/cache-hardening.test.ts",
  "server/rag/__tests__/rag-pipeline.test.ts",
]

const cacheRoot = path.join(repoRoot, "node_modules", ".cache")
fs.mkdirSync(cacheRoot, { recursive: true })
const tmpDir = fs.mkdtempSync(path.join(cacheRoot, "inflo-agent-tests-"))

try {
  const outFiles = []
  for (const rel of testFiles) {
    const abs = path.join(repoRoot, rel)
    const outFile = path.join(tmpDir, path.basename(rel).replace(/\.ts$/, ".mjs"))
    await esbuild.build({
      entryPoints: [abs],
      outfile: outFile,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      packages: "external",
      alias: {
        "@": repoRoot,
      },
      sourcemap: "inline",
    })
    outFiles.push(outFile)
  }

  const res = spawnSync(process.execPath, ["--test", ...outFiles], {
    stdio: "inherit",
    cwd: repoRoot,
  })
  process.exit(res.status ?? 1)
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
