import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { runtimeHomedir, runtimePathJoin } from "@/server/agent/auth/credentials/env-hygiene"
import type { EditorId, DetectedEditor } from "@/shared/contracts/editors"

import type { EditorSpec, DiscoveryCache, DiscoveryContext } from "@/server/workspace/editors/editor-registry"
import { EDITOR_SPECS, IS_WIN } from "@/server/workspace/editors/editor-registry"

let discoveryCache: DiscoveryCache | null = null
let discoveryInFlight: Promise<DiscoveryCache> | null = null

const EDITOR_CACHE_TTL_MS = 5 * 60 * 1000

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    if (!(await fsp.stat(filePath)).isFile()) return false
    if (!IS_WIN) await fsp.access(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function firstExecutable(candidates: Iterable<string>): Promise<string | null> {
  for (const c of candidates) if (await isExecutableFile(c)) return c
  return null
}

const readDirNamesSafe = (dir: string) => fsp.readdir(dir).catch(() => [] as string[])

async function createDiscoveryContext(): Promise<DiscoveryContext> {
  const seen = new Set<string>()
  const rawPathDirs: string[] = []
  for (const part of (process.env.PATH || process.env.Path || process.env.path || "").split(
    IS_WIN ? ";" : ":"
  )) {
    const cleaned = part.trim().replace(/^"(.*)"$/, "$1")
    const key = IS_WIN ? cleaned.toLowerCase() : cleaned
    if (cleaned && !seen.has(key)) {
      seen.add(key)
      rawPathDirs.push(cleaned)
    }
  }

  const winPathExts = IS_WIN
    ? Array.from(
        new Set([
          ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
            .split(";")
            .map((e) => e.trim().toLowerCase())
            .filter(Boolean),
          ".cmd",
          ".exe",
          ".bat",
        ])
      )
    : []
  const winRoots = IS_WIN
    ? [
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"),
        process.env.ProgramFiles,
        process.env["ProgramFiles(x86)"],
        process.env.ProgramW6432,
      ].filter((v): v is string => Boolean(v))
    : []
  const winScanDirs = IS_WIN
    ? Array.from(new Set(winRoots.flatMap((r) => [r, path.join(r, "JetBrains")])))
    : []

  const [pathListings, winListings] = await Promise.all([
    Promise.all(
      rawPathDirs.map(async (dir) => {
        const names = await readDirNamesSafe(dir)
        return { dir, files: new Set(IS_WIN ? names.map((n) => n.toLowerCase()) : names) }
      })
    ),
    Promise.all(winScanDirs.map(async (dir) => [dir, await readDirNamesSafe(dir)] as const)),
  ])
  return {
    pathDirs: pathListings.filter((e) => e.files.size > 0),
    winPathExts,
    winRoots,
    winDirListings: new Map(winListings),
  }
}

async function findOnPath(command: string, ctx: DiscoveryContext): Promise<string | null> {
  const candidates = IS_WIN
    ? /\.[a-z0-9]+$/i.test(command)
      ? [command.toLowerCase()]
      : ctx.winPathExts.map((ext) => `${command.toLowerCase()}${ext}`)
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
        const toolbox = path.join(
          process.env.LOCALAPPDATA,
          "JetBrains",
          "Toolbox",
          "scripts",
          `${primaryCmd}.cmd`
        )
        if (await isExecutableFile(toolbox)) return toolbox
      }
      const candidates: string[] = []
      for (const root of ctx.winRoots) {
        for (const dir of [root, path.join(root, "JetBrains")]) {
          for (const entry of ctx.winDirListings.get(dir) ?? []) {
            if (names.some((n) => entry === n || entry.startsWith(`${n} `))) {
              candidates.push(
                path.join(dir, entry, "bin", `${primaryCmd}64.exe`),
                path.join(dir, entry, "bin", `${primaryCmd}.exe`)
              )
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
          return [
            ...spec.commands.map((cmd) => path.join(c, "Resources", "app", "bin", cmd)),
            path.join(c, "Resources", "app", "bin", "code"),
          ]
        })
      )
    )
  }

  const linuxDirs = [
    runtimePathJoin(runtimeHomedir(), ".local", "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/snap/bin",
  ]
  return firstExecutable(linuxDirs.flatMap((dir) => spec.commands.map((cmd) => path.join(dir, cmd))))
}

export async function discoverEditors(forceRefresh = false): Promise<DiscoveryCache> {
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
      if (executable) {
        editors.push({ id: spec.id, label: spec.label, command: executable })
        executables.set(spec.id, executable)
      }
    }
    const expCmd = IS_WIN ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open"
    const expLabel = IS_WIN ? "File Explorer" : process.platform === "darwin" ? "Finder" : "File Manager"
    editors.push({ id: "explorer", label: expLabel, command: expCmd })
    executables.set("explorer", expCmd)
    return (discoveryCache = { editors, executables, expiresAt: Date.now() + EDITOR_CACHE_TTL_MS })
  })()

  discoveryInFlight = run
  try {
    return await run
  } finally {
    if (discoveryInFlight === run) discoveryInFlight = null
  }
}
