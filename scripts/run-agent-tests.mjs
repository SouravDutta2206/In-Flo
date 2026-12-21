import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import esbuild from "esbuild"

const repoRoot = process.cwd()
const testFiles = process.argv.includes("--rag-benchmark")
  ? ["server/rag/__tests__/benchmark.ts"]
  : fs
      .globSync("{server,shared,features,lib,tests}/**/*.test.{ts,tsx}", {
        cwd: repoRoot,
        exclude: ["**/.venv/**"],
      })
      .sort()
if (!testFiles.length) throw new Error("No tests discovered")

const cacheRoot = path.join(repoRoot, "node_modules", ".cache")
fs.mkdirSync(cacheRoot, { recursive: true })
const tmpDir = fs.mkdtempSync(path.join(cacheRoot, "inflo-agent-tests-"))

try {
  const outFiles = []
  for (const rel of testFiles) {
    const abs = path.join(repoRoot, rel)
    const outFile = path.join(tmpDir, rel.replace(/[\\/]/g, "__").replace(/\.tsx?$/, ".mjs"))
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

  const env = { ...process.env, INFLO_DATA_DIR: path.join(tmpDir, "data") }
  delete env.INFLO_ATTACHMENTS_DIR
  const res = spawnSync(process.execPath, ["--test", ...outFiles], {
    env,
    stdio: "inherit",
    cwd: repoRoot,
  })
  process.exitCode = res.status ?? 1
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
