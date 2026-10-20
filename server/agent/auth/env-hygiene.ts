import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { getAgentSecretEnvValue } from "@/server/agent/auth/secret-store"
import type { ExternalAgentConfig } from "@/types/agent"

export const ELECTRON_AND_HOST_STRIP_VARS = [
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
  "INFLO_SECRET_KEY",
  "APPDIR",
  "APPIMAGE",
  "OWD",
] as const

export const CLAUDE_HOST_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
] as const

export const ANTIGRAVITY_AMBIENT_STRIP_VARS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
] as const

/** Delete env key(s) case-insensitively on Windows, exact on POSIX. */
export function deleteEnvKey(env: NodeJS.ProcessEnv, key: string): void {
  if (process.platform === "win32") {
    const upper = key.toUpperCase()
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === upper) {
        delete env[existing]
      }
    }
  } else {
    delete env[key]
  }
}

/** Set an env key cleanly without Windows case-insensitive duplicates. */
export function setEnvKey(env: NodeJS.ProcessEnv, key: string, value: string): void {
  deleteEnvKey(env, key)
  const finalKey = process.platform === "win32" && key.toUpperCase() === "PATH" ? "Path" : key
  env[finalKey] = value
}

export function getEnvKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (process.platform !== "win32") return env[key]
  const upper = key.toUpperCase()
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper) {
      return env[existing]
    }
  }
  return undefined
}

/**
 * Runtime-only env/home helpers opaque to `@vercel/nft` static file tracing so
 * `next build` (output: "standalone") never attempts to glob user home or AppData folders.
 */
export function runtimeHomedir(): string {
  const fn: () => string = os["homedir"]
  return fn()
}

export function runtimeTmpdir(): string {
  const fn: () => string = os["tmpdir"]
  return fn()
}

export function runtimePathJoin(...segments: string[]): string {
  const joinFn: (...p: string[]) => string = path["join"]
  return joinFn(...segments)
}

export function getVendorCliBinDirs(): string[] {
  const home = runtimeHomedir()
  const dirs: string[] = [
    runtimePathJoin(home, ".local", "bin"),
    runtimePathJoin(home, ".opencode", "bin"),
    runtimePathJoin(home, ".cargo", "bin"),
  ]
  if (process.platform === "win32") {
    const localAppData =
      getEnvKey(process.env, "LOCALAPPDATA") || runtimePathJoin(home, "AppData", "Local")
    const appData =
      getEnvKey(process.env, "APPDATA") || runtimePathJoin(home, "AppData", "Roaming")
    dirs.push(
      runtimePathJoin(localAppData, "agy", "bin"),
      runtimePathJoin(localAppData, "Programs", "Antigravity", "bin"),
      runtimePathJoin(appData, "npm"),
      runtimePathJoin(home, ".bun", "bin")
    )
  } else if (process.platform === "darwin") {
    dirs.push("/opt/homebrew/bin", "/usr/local/bin", runtimePathJoin(home, ".bun", "bin"))
  } else {
    dirs.push("/usr/local/bin", runtimePathJoin(home, ".bun", "bin"))
  }
  const existsFn: (p: string) => boolean = fs["existsSync"]
  const statFn: (p: string) => fs.Stats = fs["statSync"]
  return dirs.filter((d) => {
    try {
      return existsFn(d) && statFn(d).isDirectory()
    } catch {
      return false
    }
  })
}

export function appendVendorPathDirs(env: NodeJS.ProcessEnv): void {
  const current = getEnvKey(env, "PATH") || ""
  const sep = path.delimiter
  const parts = current.split(sep).filter(Boolean)
  const seen = new Set(parts.map((p) => (process.platform === "win32" ? p.toLowerCase() : p)))

  for (const dir of getVendorCliBinDirs()) {
    const cmp = process.platform === "win32" ? dir.toLowerCase() : dir
    if (!seen.has(cmp)) {
      seen.add(cmp)
      parts.push(dir)
    }
  }

  setEnvKey(env, "PATH", parts.join(sep))
}

/**
 * Resolve an executable path cleanly across Windows (.cmd, .exe, PATHEXT) and POSIX,
 * including vendor CLI install directories.
 */
export function resolveExecutablePath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null

  const rawPathext =
    process.platform === "win32"
      ? (getEnvKey(env, "PATHEXT") || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""]

  // On Windows, only match directly executable/batch extensions (.exe, .cmd, .bat, .com)
  // and NEVER return extensionless POSIX npm shims (e.g. `D:\Programs\Node\opencode`)
  // or non-spawnable scripts (.ps1, .vbs) which fail CreateProcess / cmd.exe.
  const spawnableWinExts = new Set([".exe", ".cmd", ".bat", ".com"])
  const exts =
    process.platform === "win32"
      ? Array.from(
          new Set([
            ".exe",
            ".cmd",
            ".bat",
            ".com",
            ...rawPathext.map((e) => e.toLowerCase()).filter((e) => spawnableWinExts.has(e)),
          ])
        )
      : [""]

  const existsFn: (p: string) => boolean = fs["existsSync"]
  const statFn: (p: string) => fs.Stats = fs["statSync"]

  const isRegularFile = (p: string): boolean => {
    try {
      return existsFn(p) && statFn(p).isFile()
    } catch {
      return false
    }
  }

  const checkCandidate = (basePath: string): string | null => {
    if (process.platform === "win32") {
      const lower = basePath.toLowerCase()
      const hasKnownExt = exts.some((ext) => lower.endsWith(ext))
      if (hasKnownExt) {
        return isRegularFile(basePath) ? basePath : null
      }
      for (const ext of exts) {
        const withExt = `${basePath}${ext}`
        if (isRegularFile(withExt)) {
          return withExt
        }
      }
      return null
    }

    return isRegularFile(basePath) ? basePath : null
  }

  if (path.isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    return checkCandidate(path.resolve(trimmed))
  }

  const rawPath = getEnvKey(env, "PATH") || ""
  const searchDirs = [...rawPath.split(path.delimiter).filter(Boolean), ...getVendorCliBinDirs()]
  const seen = new Set<string>()

  for (const dir of searchDirs) {
    const key = process.platform === "win32" ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    const found = checkCandidate(path.join(dir, trimmed))
    if (found) return found
  }

  return null
}

/**
 * Build a sanitized, collision-safe environment for spawning an external agent process.
 */
export function buildAgentProcessEnv(
  agent: ExternalAgentConfig,
  extraOverrides?: Record<string, string | null>,
  stripAdditional?: readonly string[]
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }

  // 1. Strip Electron, secret master key, AppImage, and parent Claude session vars
  for (const key of ELECTRON_AND_HOST_STRIP_VARS) {
    deleteEnvKey(env, key)
  }
  for (const key of CLAUDE_HOST_SESSION_VARIABLES) {
    deleteEnvKey(env, key)
  }
  if (process.platform === "linux" && process.env.APPDIR) {
    const ldPath = getEnvKey(env, "LD_LIBRARY_PATH")
    if (ldPath && ldPath.includes(process.env.APPDIR)) {
      deleteEnvKey(env, "LD_LIBRARY_PATH")
    }
  }
  if (stripAdditional) {
    for (const key of stripAdditional) {
      deleteEnvKey(env, key)
    }
  }

  // 2. Apply non-secret agent env overrides
  for (const [k, v] of Object.entries(agent.env || {})) {
    if (!k.trim()) continue
    setEnvKey(env, k.trim(), String(v))
  }

  // 3. Resolve secret-backed env vars from SecretStore (if missing, delete any ambient inherited var!)
  for (const secretKey of agent.secretEnvKeys || []) {
    const trimmed = secretKey.trim()
    if (!trimmed) continue
    const val = getAgentSecretEnvValue(agent.id, trimmed)
    if (val !== null && val.length > 0) {
      setEnvKey(env, trimmed, val)
    } else {
      deleteEnvKey(env, trimmed)
    }
  }

  // 4. Apply caller-supplied driver overrides (e.g. GEMINI_HOME, CLAUDE_CONFIG_DIR, CODEX_HOME)
  if (extraOverrides) {
    for (const [k, v] of Object.entries(extraOverrides)) {
      if (v === null) {
        deleteEnvKey(env, k)
      } else {
        setEnvKey(env, k, v)
      }
    }
  }

  // 5. Append vendor CLI bin directories to PATH without shadowing user-installed tools
  appendVendorPathDirs(env)

  return env
}

/**
 * Strictly validate an external authorization or elicitation URL before sending to the renderer.
 */
export function validateSafeAuthUrl(rawUrl: string, allowedHostRegex?: RegExp): string | null {
  if (typeof rawUrl !== "string") return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 16_384 || /\s/.test(trimmed)) return null
  if (!/^https?:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    if (parsed.username || parsed.password) return null
    if (allowedHostRegex && !allowedHostRegex.test(parsed.hostname)) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Strip VT/ANSI escape codes (CSI, OSC, and 2-byte escapes) from CLI output.
 */
export function stripAnsiCodes(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
}

/**
 * Strip VT/ANSI escape codes and carriage-return redraws, keeping the last N printable lines.
 */
export function stripAnsiAndTail(raw: string, maxLines = 5): string {
  const withoutAnsi = stripAnsiCodes(raw)
  const lines = withoutAnsi
    .split("\n")
    .map((line) => {
      const parts = line.split("\r")
      return parts[parts.length - 1].trimEnd()
    })
    .filter((l) => l.trim().length > 0)
  return lines.slice(-maxLines).join("\n")
}
