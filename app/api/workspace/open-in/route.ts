import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { spawn, type SpawnOptions } from "node:child_process"
import { NextRequest, NextResponse } from "next/server"
import { runtimeHomedir, runtimePathJoin, runtimeTmpdir } from "@/server/agent/auth/env-hygiene"
import { jsonError } from "@/server/http/route-helpers"
import { ensureValidWorkspace, resolveWorkspacePath } from "@/server/tools/workspace-guard"

export const runtime = "nodejs"

export type EditorId =
  | "cursor" | "antigravity" | "vscode" | "vscode-insiders" | "windsurf" | "vscodium"
  | "zed" | "trae" | "kiro" | "idea" | "webstorm" | "pycharm" | "goland"
  | "rustrover" | "clion" | "rider" | "phpstorm" | "explorer"

export interface DetectedEditor { id: EditorId; label: string; command: string }

type LaunchStyle = "goto" | "direct-path" | "line-column"
type RawSpec = readonly [Exclude<EditorId, "explorer">, string, readonly string[], LaunchStyle, (readonly string[])?, (readonly string[])?]
interface EditorSpec {
  id: Exclude<EditorId, "explorer">
  label: string
  commands: readonly string[]
  launchStyle: LaunchStyle
  winInstallNames?: readonly string[]
  macAppNames?: readonly string[]
}

const RAW_SPECS: readonly RawSpec[] = [
  ["cursor", "Cursor", ["cursor"], "goto", ["cursor", "Cursor"]],
  ["antigravity", "Antigravity", ["antigravity-ide", "agy-ide", "antigravity"], "goto", ["Antigravity", "Antigravity IDE"], ["Antigravity IDE", "Antigravity"]],
  ["vscode", "VS Code", ["code"], "goto", ["Microsoft VS Code"], ["Visual Studio Code"]],
  ["vscode-insiders", "VS Code Insiders", ["code-insiders"], "goto", ["Microsoft VS Code Insiders"], ["Visual Studio Code - Insiders"]],
  ["windsurf", "Windsurf", ["windsurf"], "goto"],
  ["vscodium", "VSCodium", ["codium"], "goto"],
  ["zed", "Zed", ["zed", "zeditor"], "direct-path"],
  ["trae", "Trae", ["trae"], "goto"],
  ["kiro", "Kiro", ["kiro"], "goto"],
  ["idea", "IntelliJ IDEA", ["idea"], "line-column", ["IntelliJ IDEA", "IntelliJ IDEA Community Edition", "IntelliJ IDEA Ultimate"], ["IntelliJ IDEA", "IntelliJ IDEA CE", "IntelliJ IDEA Ultimate"]],
  ["webstorm", "WebStorm", ["webstorm"], "line-column"],
  ["pycharm", "PyCharm", ["pycharm"], "line-column", ["PyCharm", "PyCharm Community Edition"], ["PyCharm", "PyCharm CE"]],
  ["goland", "GoLand", ["goland"], "line-column"],
  ["rustrover", "RustRover", ["rustrover"], "line-column"],
  ["clion", "CLion", ["clion"], "line-column"],
  ["rider", "Rider", ["rider"], "line-column", ["JetBrains Rider", "Rider"], ["Rider", "JetBrains Rider"]],
  ["phpstorm", "PhpStorm", ["phpstorm"], "line-column"],
]

const EDITOR_SPECS: readonly EditorSpec[] = RAW_SPECS.map(([id, label, commands, launchStyle, winInstallNames, macAppNames]) => ({
  id, label, commands, launchStyle, winInstallNames, macAppNames,
}))
const EDITOR_SPEC_BY_ID = new Map(EDITOR_SPECS.map((s) => [s.id, s]))
const EDITOR_CACHE_TTL_MS = 5 * 60 * 1000
const IS_WIN = process.platform === "win32"

interface DiscoveryCache { editors: DetectedEditor[]; executables: Map<EditorId, string>; expiresAt: number }
interface DiscoveryContext { pathDirs: Array<{ dir: string; files: Set<string> }>; winPathExts: string[]; winRoots: string[]; winDirListings: Map<string, string[]> }

let discoveryCache: DiscoveryCache | null = null
let discoveryInFlight: Promise<DiscoveryCache> | null = null

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    if (!(await fsp.stat(filePath)).isFile()) return false
    if (!IS_WIN) await fsp.access(filePath, fs.constants.X_OK)
    return true
  } catch { return false }
}

async function firstExecutable(candidates: Iterable<string>): Promise<string | null> {
  for (const c of candidates) if (await isExecutableFile(c)) return c
  return null
}

const readDirNamesSafe = (dir: string) => fsp.readdir(dir).catch(() => [] as string[])

async function createDiscoveryContext(): Promise<DiscoveryContext> {
  const seen = new Set<string>()
  const rawPathDirs: string[] = []
  for (const part of (process.env.PATH || process.env.Path || process.env.path || "").split(IS_WIN ? ";" : ":")) {
    const cleaned = part.trim().replace(/^"(.*)"$/, "$1")
    const key = IS_WIN ? cleaned.toLowerCase() : cleaned
    if (cleaned && !seen.has(key)) { seen.add(key); rawPathDirs.push(cleaned) }
  }

  const winPathExts = IS_WIN
    ? Array.from(new Set([...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim().toLowerCase()).filter(Boolean), ".cmd", ".exe", ".bat"]))
    : []
  const winRoots = IS_WIN
    ? [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"), process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramW6432].filter((v): v is string => Boolean(v))
    : []
  const winScanDirs = IS_WIN ? Array.from(new Set(winRoots.flatMap((r) => [r, path.join(r, "JetBrains")]))) : []

  const [pathListings, winListings] = await Promise.all([
    Promise.all(rawPathDirs.map(async (dir) => {
      const names = await readDirNamesSafe(dir)
      return { dir, files: new Set(IS_WIN ? names.map((n) => n.toLowerCase()) : names) }
    })),
    Promise.all(winScanDirs.map(async (dir) => [dir, await readDirNamesSafe(dir)] as const)),
  ])
  return { pathDirs: pathListings.filter((e) => e.files.size > 0), winPathExts, winRoots, winDirListings: new Map(winListings) }
}

async function findOnPath(command: string, ctx: DiscoveryContext): Promise<string | null> {
  const candidates = IS_WIN
    ? (/\.[a-z0-9]+$/i.test(command) ? [command.toLowerCase()] : ctx.winPathExts.map((ext) => `${command.toLowerCase()}${ext}`))
    : [command]
  for (const { dir, files } of ctx.pathDirs) {
    for (const c of candidates) {
      if (files.has(c) && (await isExecutableFile(path.join(dir, c)))) return path.join(dir, c)
    }
  }
  return null
}

async function findInStandardInstallDirs(spec: EditorSpec, ctx: DiscoveryContext): Promise<string | null> {
  const primaryCmd = spec.commands[0]!
  const isJetBrains = spec.launchStyle === "line-column"

  if (IS_WIN) {
    const names = spec.winInstallNames ?? [spec.label]
    if (isJetBrains) {
      if (process.env.LOCALAPPDATA) {
        const toolbox = path.join(process.env.LOCALAPPDATA, "JetBrains", "Toolbox", "scripts", `${primaryCmd}.cmd`)
        if (await isExecutableFile(toolbox)) return toolbox
      }
      const candidates: string[] = []
      for (const root of ctx.winRoots) {
        for (const dir of [root, path.join(root, "JetBrains")]) {
          for (const entry of ctx.winDirListings.get(dir) ?? []) {
            if (names.some((n) => entry === n || entry.startsWith(`${n} `))) {
              candidates.push(path.join(dir, entry, "bin", `${primaryCmd}64.exe`), path.join(dir, entry, "bin", `${primaryCmd}.exe`))
            }
          }
        }
      }
      return firstExecutable(candidates)
    }
    return firstExecutable(
      ctx.winRoots.flatMap((root) =>
        names.flatMap((name) =>
          spec.commands.flatMap((cmd) => [
            path.join(root, name, "bin", `${cmd}.cmd`),
            path.join(root, name, "resources", "app", "bin", `${cmd}.cmd`),
            path.join(root, name, "bin", `${cmd}.exe`),
            path.join(root, name, `${cmd}.exe`),
          ])
        )
      )
    )
  }

  if (process.platform === "darwin") {
    const names = spec.macAppNames ?? [spec.label]
    return firstExecutable(
      [runtimePathJoin(runtimeHomedir(), "Applications"), "/Applications"].flatMap((appRoot) =>
        names.flatMap((name) => {
          const c = path.join(appRoot, `${name}.app`, "Contents")
          if (isJetBrains) return [path.join(c, "MacOS", primaryCmd)]
          if (spec.id === "zed") return [path.join(c, "MacOS", "cli")]
          return [...spec.commands.map((cmd) => path.join(c, "Resources", "app", "bin", cmd)), path.join(c, "Resources", "app", "bin", "code")]
        })
      )
    )
  }

  const linuxDirs = [runtimePathJoin(runtimeHomedir(), ".local", "bin"), "/usr/local/bin", "/usr/bin", "/snap/bin"]
  return firstExecutable(linuxDirs.flatMap((dir) => spec.commands.map((cmd) => path.join(dir, cmd))))
}

async function discoverEditors(forceRefresh = false): Promise<DiscoveryCache> {
  if (!forceRefresh && discoveryCache && Date.now() < discoveryCache.expiresAt) return discoveryCache
  if (!forceRefresh && discoveryInFlight) return discoveryInFlight

  const run = (async (): Promise<DiscoveryCache> => {
    const ctx = await createDiscoveryContext()
    const resolved = await Promise.all(
      EDITOR_SPECS.map(async (spec) => {
        for (const cmd of spec.commands) {
          const onPath = await findOnPath(cmd, ctx)
          if (onPath) return { spec, executable: onPath }
        }
        return { spec, executable: await findInStandardInstallDirs(spec, ctx) }
      })
    )
    const editors: DetectedEditor[] = []
    const executables = new Map<EditorId, string>()
    for (const { spec, executable } of resolved) {
      if (executable) { editors.push({ id: spec.id, label: spec.label, command: executable }); executables.set(spec.id, executable) }
    }
    const expCmd = IS_WIN ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open"
    const expLabel = IS_WIN ? "File Explorer" : process.platform === "darwin" ? "Finder" : "File Manager"
    editors.push({ id: "explorer", label: expLabel, command: expCmd })
    executables.set("explorer", expCmd)
    return (discoveryCache = { editors, executables, expiresAt: Date.now() + EDITOR_CACHE_TTL_MS })
  })()

  discoveryInFlight = run
  try { return await run } finally { if (discoveryInFlight === run) discoveryInFlight = null }
}

function cleanSpawnEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function spawnDetached(command: string, args: string[], opts: SpawnOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore", ...opts })
      child.once("error", reject)
      child.once("spawn", () => { child.unref(); resolve() })
    } catch (err) { reject(err) }
  })
}

async function launchExplorer(targetAbs: string, isFile: boolean, reveal: boolean, env: NodeJS.ProcessEnv): Promise<void> {
  if (IS_WIN) {
    const exe = path.join(process.env.SYSTEMROOT || process.env.windir || "C:\\Windows", "explorer.exe")
    const winTarget = targetAbs.replace(/\//g, "\\")
    if (reveal && isFile) return spawnDetached(exe, [`/select,"${winTarget}"`], { env, windowsVerbatimArguments: true })
    return spawnDetached(exe, [isFile ? path.dirname(winTarget) : winTarget], { env })
  }
  const folder = isFile ? path.dirname(targetAbs) : targetAbs
  return process.platform === "darwin"
    ? spawnDetached("open", reveal && isFile ? ["-R", targetAbs] : [folder], { env })
    : spawnDetached("xdg-open", [folder], { env })
}

async function launchEditorExecutable(executable: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(executable)) {
    const quote = (a: string) => `"${a.replace(/"/g, '""')}"`
    const cmdLine = `"${[quote(executable), ...args.map(quote)].join(" ")}"`
    return spawnDetached(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], { env, windowsHide: true, windowsVerbatimArguments: true })
  }
  return spawnDetached(executable, args, { env, windowsHide: true })
}

function buildEditorArgs(spec: EditorSpec, targetAbs: string, root: string, isFile: boolean, line: number | null): string[] {
  const positioned = isFile && line !== null ? `${targetAbs}:${line}` : targetAbs
  if (spec.launchStyle === "direct-path") return [positioned]
  if (spec.launchStyle === "goto") return !isFile ? ["--new-window", targetAbs] : line !== null ? ["--goto", positioned] : [targetAbs]
  return isFile && line !== null ? [root, "--line", String(line), targetAbs] : [targetAbs]
}

async function resolveEditorForLaunch(editorId: string): Promise<{ spec: EditorSpec; executable: string } | { response: NextResponse }> {
  const spec = EDITOR_SPEC_BY_ID.get(editorId as EditorSpec["id"])
  if (!spec) return { response: NextResponse.json({ error: `Unsupported editor: ${editorId}` }, { status: 400 }) }
  const executable = (await discoverEditors()).executables.get(spec.id)
  if (!executable) {
    return { response: NextResponse.json({ error: `${spec.label} is not installed or could not be found.` }, { status: 404 }) }
  }
  return { spec, executable }
}

export async function GET(req: NextRequest) {
  return NextResponse.json({ editors: (await discoverEditors(req.nextUrl.searchParams.get("refresh") === "1")).editors })
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const scratch = body.scratch === true
    const rawRoot = typeof body.root === "string" ? body.root : ""
    const relPath = typeof body.path === "string" ? body.path.trim() : ""
    const editorId = typeof body.editor === "string" ? body.editor : "explorer"
    const reveal = body.reveal === true
    const line = typeof body.line === "number" && Number.isFinite(body.line) && body.line > 0 ? Math.trunc(body.line) : null
    const env = cleanSpawnEnv()

    if (scratch) {
      if (editorId === "explorer") {
        const scratchDir = runtimePathJoin(runtimeTmpdir(), "in-flo-scratch")
        await fsp.mkdir(scratchDir, { recursive: true })
        await launchExplorer(scratchDir, false, false, env)
        return NextResponse.json({ status: "opened", editor: "explorer", scratch: true, target: scratchDir })
      }
      const resolved = await resolveEditorForLaunch(editorId)
      if ("response" in resolved) return resolved.response
      await launchEditorExecutable(resolved.executable, resolved.spec.launchStyle === "goto" ? ["--new-window"] : [], env)
      return NextResponse.json({ status: "opened", editor: resolved.spec.id, scratch: true })
    }

    if (!rawRoot) return NextResponse.json({ error: "Workspace path is required" }, { status: 400 })
    const root = ensureValidWorkspace(rawRoot)
    const targetAbs = relPath ? resolveWorkspacePath(root, relPath) : root
    let targetStat: fs.Stats
    try { targetStat = await fsp.stat(targetAbs) } catch {
      return NextResponse.json({ error: `Target does not exist: ${targetAbs}` }, { status: 404 })
    }
    const isFile = targetStat.isFile()

    if (editorId === "explorer") {
      await launchExplorer(targetAbs, isFile, reveal, env)
      return NextResponse.json({ status: "opened", editor: "explorer", root, target: targetAbs })
    }
    const resolved = await resolveEditorForLaunch(editorId)
    if ("response" in resolved) return resolved.response
    await launchEditorExecutable(resolved.executable, buildEditorArgs(resolved.spec, targetAbs, root, isFile, line), env)
    return NextResponse.json({ status: "opened", editor: resolved.spec.id, root, target: targetAbs })
  } catch (err) {
    return jsonError(err, "Failed to open in editor", 500)
  }
}
