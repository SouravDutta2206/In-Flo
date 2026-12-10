import { execFile } from "node:child_process"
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

const PATH_SENTINEL_START = "__INFLO_PATH_START__"
const PATH_SENTINEL_END = "__INFLO_PATH_END__"
const SYSTEM_PATH_TTL_MS = 60_000

let cachedSystemPathDirs: string[] = []
let cachedSystemPathAt = 0
let inflightSystemPathRefresh: Promise<string[]> | null = null

function isExistingDirectory(dirPath: string): boolean {
  const existsFn: (p: string) => boolean = fs["existsSync"]
  const statFn: (p: string) => fs.Stats = fs["statSync"]
  try {
    return existsFn(dirPath) && statFn(dirPath).isDirectory()
  } catch {
    return false
  }
}

function dedupePathDirs(dirs: string[], caseInsensitive = process.platform === "win32"): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of dirs) {
    const trimmed = raw.trim().replace(/^"(.*)"$/, "$1")
    if (!trimmed) continue
    const key = caseInsensitive ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

/** Expand Windows `%VAR%` placeholders using case-insensitive env lookup. */
export function expandWindowsEnvVars(
  raw: string,
  env: Record<string, string | undefined> = process.env
): string {
  return raw.replace(/%([^%]+)%/g, (match, varName: string) => {
    const upper = varName.toUpperCase()
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && typeof v === "string") {
        return v
      }
    }
    return match
  })
}

/** Parse `reg.exe query ... /v Path` output into expanded directory entries. */
export function parseWindowsRegQueryPath(
  stdout: string,
  env: Record<string, string | undefined> = process.env
): string[] {
  const match = stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im)
  if (!match?.[1]) return []
  const expanded = expandWindowsEnvVars(match[1].trim(), env)
  return dedupePathDirs(expanded.split(";"), true)
}

/** Extract a PATH string enclosed in sentinel markers from login-shell stdout. */
export function parseSentinelPathOutput(stdout: string, delimiter = ":"): string[] {
  const startIdx = stdout.indexOf(PATH_SENTINEL_START)
  if (startIdx === -1) return []
  const afterStart = startIdx + PATH_SENTINEL_START.length
  const endIdx = stdout.indexOf(PATH_SENTINEL_END, afterStart)
  if (endIdx === -1) return []
  const raw = stdout.slice(afterStart, endIdx).trim()
  if (!raw) return []
  return dedupePathDirs(raw.split(delimiter), false)
}

function execFileStdout(
  file: string,
  args: string[],
  timeoutMs = 2_500
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 512 * 1024,
        },
        (err, stdout) => {
          if (err && !stdout) {
            resolve(null)
            return
          }
          resolve(typeof stdout === "string" ? stdout : null)
        }
      )
    } catch {
      resolve(null)
    }
  })
}

async function queryLiveWindowsRegistryPath(): Promise<string[]> {
  const [userOut, machineOut] = await Promise.all([
    execFileStdout("reg.exe", ["query", "HKCU\\Environment", "/v", "Path"]),
    execFileStdout("reg.exe", [
      "query",
      "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
      "/v",
      "Path",
    ]),
  ])
  const userDirs = userOut ? parseWindowsRegQueryPath(userOut, process.env) : []
  const machineDirs = machineOut ? parseWindowsRegQueryPath(machineOut, process.env) : []
  return dedupePathDirs([...userDirs, ...machineDirs], true).filter(isExistingDirectory)
}

async function queryLivePosixLoginShellPath(): Promise<string[]> {
  const shellPath = (process.env.SHELL || "").trim() || "/bin/bash"
  const cmd = `printf "${PATH_SENTINEL_START}%s${PATH_SENTINEL_END}" "$PATH"`
  // Try interactive login shell first (loads ~/.bashrc / ~/.zshrc / nvm / mise), then plain login shell
  const interactiveOut = await execFileStdout(shellPath, ["-ilc", cmd], 2_500)
  const parsedInteractive = interactiveOut ? parseSentinelPathOutput(interactiveOut, ":") : []
  if (parsedInteractive.length > 0) {
    return parsedInteractive.filter(isExistingDirectory)
  }
  const loginOut = await execFileStdout(shellPath, ["-lc", cmd], 2_500)
  const parsedLogin = loginOut ? parseSentinelPathOutput(loginOut, ":") : []
  return parsedLogin.filter(isExistingDirectory)
}

/**
 * Refresh the in-memory live OS/shell PATH cache so CLIs installed after app startup
 * (or on GUI launches with a minimal inherited PATH) are discovered without restarting.
 */
export async function refreshSystemPathCache(opts?: { force?: boolean }): Promise<string[]> {
  if (
    !opts?.force &&
    cachedSystemPathAt > 0 &&
    Date.now() - cachedSystemPathAt < SYSTEM_PATH_TTL_MS
  ) {
    return cachedSystemPathDirs
  }
  if (inflightSystemPathRefresh) {
    return inflightSystemPathRefresh
  }

  inflightSystemPathRefresh = (async () => {
    try {
      const dirs =
        process.platform === "win32"
          ? await queryLiveWindowsRegistryPath()
          : await queryLivePosixLoginShellPath()
      cachedSystemPathDirs = dirs
      cachedSystemPathAt = Date.now()
      return dirs
    } catch {
      cachedSystemPathAt = Date.now()
      return cachedSystemPathDirs
    } finally {
      inflightSystemPathRefresh = null
    }
  })()

  return inflightSystemPathRefresh
}

export function getCachedSystemPathDirs(): string[] {
  return cachedSystemPathDirs
}

export function getVendorCliBinDirs(): string[] {
  const home = runtimeHomedir()
  const dirs: string[] = [
    runtimePathJoin(home, ".local", "bin"),
    runtimePathJoin(home, ".opencode", "bin"),
    runtimePathJoin(home, ".cargo", "bin"),
    runtimePathJoin(home, ".bun", "bin"),
    runtimePathJoin(home, ".volta", "bin"),
    runtimePathJoin(home, ".local", "share", "mise", "shims"),
    runtimePathJoin(home, ".asdf", "shims"),
    runtimePathJoin(home, ".npm-global", "bin"),
  ]
  if (process.platform === "win32") {
    const localAppData =
      getEnvKey(process.env, "LOCALAPPDATA") || runtimePathJoin(home, "AppData", "Local")
    const appData =
      getEnvKey(process.env, "APPDATA") || runtimePathJoin(home, "AppData", "Roaming")
    dirs.push(
      runtimePathJoin(localAppData, "Programs", "OpenAI", "Codex", "bin"),
      runtimePathJoin(localAppData, "agy", "bin"),
      runtimePathJoin(localAppData, "Programs", "Antigravity", "bin"),
      runtimePathJoin(localAppData, "Programs", "Antigravity IDE", "bin"),
      runtimePathJoin(appData, "npm"),
      runtimePathJoin(localAppData, "pnpm"),
      runtimePathJoin(localAppData, "Volta", "bin"),
      runtimePathJoin(localAppData, "Programs", "nodejs"),
      runtimePathJoin(home, "scoop", "shims"),
      runtimePathJoin(localAppData, "Microsoft", "WindowsApps")
    )
  } else {
    dirs.push(
      "/usr/local/bin",
      "/home/linuxbrew/.linuxbrew/bin",
      "/snap/bin",
      runtimePathJoin(home, ".local", "share", "pnpm")
    )
  }
  return dedupePathDirs(dirs).filter(isExistingDirectory)
}

export function appendVendorPathDirs(env: NodeJS.ProcessEnv): void {
  const current = getEnvKey(env, "PATH") || ""
  const sep = path.delimiter
  const parts = dedupePathDirs([
    ...current.split(sep).filter(Boolean),
    ...getCachedSystemPathDirs(),
    ...getVendorCliBinDirs(),
  ])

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
  const searchDirs = [
    ...rawPath.split(path.delimiter).filter(Boolean),
    ...getCachedSystemPathDirs(),
    ...getVendorCliBinDirs(),
  ]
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
