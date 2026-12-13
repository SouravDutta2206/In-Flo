import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { getAgentSecretEnvValue } from "@/server/agent/auth/credentials/secret-store"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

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

export function deleteEnvKey(env: NodeJS.ProcessEnv, key: string): void {
  if (process.platform === "win32") {
    const upper = key.toUpperCase()
    for (const existing of Object.keys(env)) if (existing.toUpperCase() === upper) delete env[existing]
  } else {
    delete env[key]
  }
}

export function setEnvKey(env: NodeJS.ProcessEnv, key: string, value: string): void {
  deleteEnvKey(env, key)
  env[process.platform === "win32" && key.toUpperCase() === "PATH" ? "Path" : key] = value
}

export function getEnvKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (process.platform !== "win32") return env[key]
  const upper = key.toUpperCase()
  for (const existing of Object.keys(env)) if (existing.toUpperCase() === upper) return env[existing]
  return undefined
}

// Keep host paths out of Next.js standalone file tracing.
export function runtimeHomedir(): string {
  const homedir = os["homedir"]
  return homedir()
}

export function runtimeTmpdir(): string {
  const tmpdir = os["tmpdir"]
  return tmpdir()
}

export function runtimePathJoin(...segments: string[]): string {
  const join = path["join"]
  return join(...segments)
}

const PATH_SENTINEL_START = "__INFLO_PATH_START__"
const PATH_SENTINEL_END = "__INFLO_PATH_END__"
const SYSTEM_PATH_TTL_MS = 60_000

let cachedSystemPathDirs: string[] = []
let cachedSystemPathAt = 0
let inflightSystemPathRefresh: Promise<string[]> | null = null
let cachedVendorBinDirs: string[] | null = null
let cachedVendorBinDirsAt = 0
const execPathCache = new Map<string, { resolved: string | null; at: number }>()
const EXEC_PATH_TTL_MS = 15_000

const fsStatCheck = (p: string, kind: "dir" | "file"): boolean => {
  const statFn: (p: string) => fs.Stats = fs["statSync"]
  try {
    const stat = statFn(p)
    return kind === "dir" ? stat.isDirectory() : stat.isFile()
  } catch {
    return false
  }
}

function dedupePathDirs(dirs: string[], caseInsensitive = process.platform === "win32"): string[] {
  const out: string[] = [],
    seen = new Set<string>()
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

export function expandWindowsEnvVars(
  raw: string,
  env: Record<string, string | undefined> = process.env
): string {
  return raw.replace(/%([^%]+)%/g, (match, varName: string) => {
    const upper = varName.toUpperCase()
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && typeof v === "string") return v
    }
    return match
  })
}

export function parseWindowsRegQueryPath(
  stdout: string,
  env: Record<string, string | undefined> = process.env
): string[] {
  const match = stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im)
  return match?.[1] ? dedupePathDirs(expandWindowsEnvVars(match[1].trim(), env).split(";"), true) : []
}

export function parseSentinelPathOutput(stdout: string, delimiter = ":"): string[] {
  const startIdx = stdout.indexOf(PATH_SENTINEL_START)
  if (startIdx === -1) return []
  const after = startIdx + PATH_SENTINEL_START.length
  const endIdx = stdout.indexOf(PATH_SENTINEL_END, after)
  if (endIdx === -1) return []
  const raw = stdout.slice(after, endIdx).trim()
  return raw ? dedupePathDirs(raw.split(delimiter), false) : []
}

function execFileStdout(file: string, args: string[], timeoutMs = 2_500): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout) =>
        resolve(err && !stdout ? null : typeof stdout === "string" ? stdout : null)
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
  return dedupePathDirs(
    [
      ...(userOut ? parseWindowsRegQueryPath(userOut, process.env) : []),
      ...(machineOut ? parseWindowsRegQueryPath(machineOut, process.env) : []),
    ],
    true
  ).filter((d) => fsStatCheck(d, "dir"))
}

async function queryLivePosixLoginShellPath(): Promise<string[]> {
  const shellPath = (process.env.SHELL || "").trim() || "/bin/bash"
  const cmd = `printf "${PATH_SENTINEL_START}%s${PATH_SENTINEL_END}" "$PATH"`
  for (const flag of ["-ilc", "-lc"]) {
    const out = await execFileStdout(shellPath, [flag, cmd], 2_500)
    const parsed = out ? parseSentinelPathOutput(out, ":") : []
    if (parsed.length > 0) return parsed.filter((d) => fsStatCheck(d, "dir"))
  }
  return []
}

export async function refreshSystemPathCache(opts?: { force?: boolean }): Promise<string[]> {
  if (!opts?.force && cachedSystemPathAt > 0 && Date.now() - cachedSystemPathAt < SYSTEM_PATH_TTL_MS) {
    return cachedSystemPathDirs
  }
  if (inflightSystemPathRefresh) return inflightSystemPathRefresh

  inflightSystemPathRefresh = (async () => {
    try {
      cachedSystemPathDirs =
        process.platform === "win32"
          ? await queryLiveWindowsRegistryPath()
          : await queryLivePosixLoginShellPath()
    } catch {
      /* retain cached */
    } finally {
      cachedSystemPathAt = Date.now()
      cachedVendorBinDirsAt = 0
      execPathCache.clear()
      inflightSystemPathRefresh = null
    }
    return cachedSystemPathDirs
  })()
  return inflightSystemPathRefresh
}

export const getCachedSystemPathDirs = (): string[] => cachedSystemPathDirs

export function getVendorCliBinDirs(): string[] {
  const now = Date.now()
  if (cachedVendorBinDirs && cachedVendorBinDirsAt > 0 && now - cachedVendorBinDirsAt < SYSTEM_PATH_TTL_MS) {
    return cachedVendorBinDirs
  }
  const home = runtimeHomedir()
  const dirs = [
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
    const localAppData = getEnvKey(process.env, "LOCALAPPDATA") || runtimePathJoin(home, "AppData", "Local")
    const appData = getEnvKey(process.env, "APPDATA") || runtimePathJoin(home, "AppData", "Roaming")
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
  cachedVendorBinDirs = dedupePathDirs(dirs).filter((d) => fsStatCheck(d, "dir"))
  cachedVendorBinDirsAt = now
  return cachedVendorBinDirs
}

export function resolveExecutablePath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  const isWin = process.platform === "win32"
  const envPath = getEnvKey(env, "PATH") || ""
  const cacheKey = `${trimmed}\0${envPath}`
  const cached = execPathCache.get(cacheKey)
  if (cached && Date.now() - cached.at < EXEC_PATH_TTL_MS) return cached.resolved

  const spawnable = new Set([".exe", ".cmd", ".bat", ".com"])
  const exts = isWin
    ? Array.from(
        new Set([
          ".exe",
          ".cmd",
          ".bat",
          ".com",
          ...(getEnvKey(env, "PATHEXT") || "")
            .split(";")
            .map((e) => e.trim().toLowerCase())
            .filter((e) => spawnable.has(e)),
        ])
      )
    : [""]

  const checkCandidate = (basePath: string): string | null => {
    if (!isWin) return fsStatCheck(basePath, "file") ? basePath : null
    if (exts.some((ext) => basePath.toLowerCase().endsWith(ext)))
      return fsStatCheck(basePath, "file") ? basePath : null
    for (const ext of exts) {
      const p = `${basePath}${ext}`
      if (fsStatCheck(p, "file")) return p
    }
    return null
  }

  const remember = (resolved: string | null): string | null => {
    if (execPathCache.size > 128) execPathCache.clear()
    execPathCache.set(cacheKey, { resolved, at: Date.now() })
    return resolved
  }

  if (path.isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\"))
    return remember(checkCandidate(path.resolve(trimmed)))

  const searchDirs = dedupePathDirs([
    ...envPath.split(path.delimiter).filter(Boolean),
    ...getCachedSystemPathDirs(),
    ...getVendorCliBinDirs(),
  ])
  for (const dir of searchDirs) {
    const found = checkCandidate(path.join(dir, trimmed))
    if (found) return remember(found)
  }
  return remember(null)
}

export function buildAgentProcessEnv(
  agent: ExternalAgentConfig,
  extraOverrides?: Record<string, string | null>,
  stripAdditional?: readonly string[]
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  const keyIndex = process.platform === "win32" ? new Map<string, string>() : null
  if (keyIndex) {
    for (const k of Object.keys(env)) {
      const upper = k.toUpperCase(),
        prev = keyIndex.get(upper)
      if (prev && prev !== k) delete env[prev]
      keyIndex.set(upper, k)
    }
  }

  const del = (key: string) => {
    if (!keyIndex) {
      delete env[key]
      return
    }
    const upper = key.toUpperCase(),
      existing = keyIndex.get(upper)
    if (existing !== undefined) {
      delete env[existing]
      keyIndex.delete(upper)
    }
  }
  const set = (key: string, value: string) => {
    if (!keyIndex) {
      env[key] = value
      return
    }
    const upper = key.toUpperCase(),
      existing = keyIndex.get(upper)
    if (existing !== undefined) delete env[existing]
    const finalKey = upper === "PATH" ? "Path" : key
    env[finalKey] = value
    keyIndex.set(upper, finalKey)
  }
  const get = (key: string) =>
    keyIndex
      ? keyIndex.get(key.toUpperCase()) !== undefined
        ? env[keyIndex.get(key.toUpperCase())!]
        : undefined
      : env[key]

  for (const key of [
    ...ELECTRON_AND_HOST_STRIP_VARS,
    ...CLAUDE_HOST_SESSION_VARIABLES,
    ...(stripAdditional || []),
  ])
    del(key)
  if (
    process.platform === "linux" &&
    process.env.APPDIR &&
    get("LD_LIBRARY_PATH")?.includes(process.env.APPDIR)
  )
    del("LD_LIBRARY_PATH")

  for (const [k, v] of Object.entries(agent.env || {})) if (k.trim()) set(k.trim(), String(v))
  for (const secretKey of agent.secretEnvKeys || []) {
    const trimmed = secretKey.trim()
    if (!trimmed) continue
    const val = getAgentSecretEnvValue(agent.id, trimmed)
    if (val) set(trimmed, val)
    else del(trimmed)
  }
  for (const [k, v] of Object.entries(extraOverrides || {})) {
    if (v === null) del(k)
    else set(k, v)
  }

  const sep = path.delimiter
  set(
    "PATH",
    dedupePathDirs([
      ...(get("PATH") || "").split(sep).filter(Boolean),
      ...getCachedSystemPathDirs(),
      ...getVendorCliBinDirs(),
    ]).join(sep)
  )
  return env
}

export function validateSafeAuthUrl(rawUrl: string, allowedHostRegex?: RegExp): string | null {
  if (typeof rawUrl !== "string") return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 16_384 || /\s/.test(trimmed) || !/^https?:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password)
      return null
    if (allowedHostRegex && !allowedHostRegex.test(parsed.hostname)) return null
    return parsed.toString()
  } catch {
    return null
  }
}

export const stripAnsiCodes = (raw: string): string =>
  raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")

export function stripAnsiAndTail(raw: string, maxLines = 5): string {
  return stripAnsiCodes(raw)
    .split("\n")
    .map((line) => {
      const parts = line.split("\r")
      return parts[parts.length - 1].trimEnd()
    })
    .filter((l) => l.trim().length > 0)
    .slice(-maxLines)
    .join("\n")
}
