import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { getDataDir } from "@/server/db"
import { runtimeHomedir, runtimePathJoin } from "@/server/agent/auth/env-hygiene"
import type { ExternalAgentConfig } from "@/types/agent"

const SHARED_CODEX_DIRS = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const

const PRIVATE_CODEX_FILES = ["auth.json", "auth.lock"] as const

export function resolveCodexHomeDir(agent: ExternalAgentConfig): {
  codexHome: string
  extraArgs: string[]
} {
  const customShadow = agent.authConfig?.shadowHomePath?.trim()
  const customHome = agent.authConfig?.homePath?.trim()

  if (!customShadow && !customHome) {
    const defaultHome = process.env.CODEX_HOME?.trim() || runtimePathJoin(runtimeHomedir(), ".codex")
    return { codexHome: path.resolve(defaultHome), extraArgs: [] }
  }

  if (customHome && !customShadow) {
    const resolved = path.resolve(customHome)
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 })
    return { codexHome: resolved, extraArgs: [] }
  }

  const hash = crypto.createHash("sha256").update(agent.id).digest("hex").slice(0, 20)
  const shadowDir = path.resolve(
    customShadow || runtimePathJoin(getDataDir(), "providers", "codex", hash, "shadow")
  )
  fs.mkdirSync(shadowDir, { recursive: true, mode: 0o700 })

  const baseCodexDir = path.resolve(
    process.env.CODEX_HOME?.trim() || runtimePathJoin(runtimeHomedir(), ".codex")
  )
  const existsFn: (p: string) => boolean = fs["existsSync"]

  // Ensure auth.json / auth.lock / models_cache*.json are strictly private real files, never symlinks
  for (const priv of PRIVATE_CODEX_FILES) {
    const target = runtimePathJoin(shadowDir, priv)
    try {
      const stat = fs.lstatSync(target)
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(target)
      }
    } catch {
      // does not exist yet
    }
  }

  if (existsFn(baseCodexDir)) {
    for (const dirName of SHARED_CODEX_DIRS) {
      const src = runtimePathJoin(baseCodexDir, dirName)
      const dst = runtimePathJoin(shadowDir, dirName)
      if (!existsFn(src) || existsFn(dst)) continue
      try {
        fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir")
      } catch {
        // ignore if symlink/junction fails
      }
    }
  }

  const bundledMarketplaces = path.join(
    shadowDir,
    ".tmp",
    "bundled-marketplaces",
    "openai-bundled"
  )
  return {
    codexHome: shadowDir,
    extraArgs: ["-c", `marketplaces.openai-bundled.source=${JSON.stringify(bundledMarketplaces)}`],
  }
}
