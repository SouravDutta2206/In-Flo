import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { NextRequest, NextResponse } from "next/server"
import { ensureValidWorkspace, resolveWorkspacePath } from "@/server/tools/workspace-guard"

export const runtime = "nodejs"

export type EditorId =
  | "cursor"
  | "antigravity"
  | "vscode"
  | "vscode-insiders"
  | "windsurf"
  | "vscodium"
  | "zed"
  | "trae"
  | "kiro"
  | "idea"
  | "webstorm"
  | "pycharm"
  | "goland"
  | "rustrover"
  | "clion"
  | "rider"
  | "phpstorm"
  | "explorer"

export interface DetectedEditor {
  id: EditorId
  label: string
  command: string
}

interface EditorSpec {
  id: Exclude<EditorId, "explorer">
  label: string
  commands: readonly string[]
  launchStyle: "goto" | "direct-path" | "line-column"
  winInstallNames?: readonly string[]
  macAppNames?: readonly string[]
}

const EDITOR_SPECS: readonly EditorSpec[] = [
  {
    id: "cursor",
    label: "Cursor",
    commands: ["cursor"],
    launchStyle: "goto",
    winInstallNames: ["cursor", "Cursor"],
    macAppNames: ["Cursor"],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    commands: ["antigravity-ide", "agy-ide", "antigravity"],
    launchStyle: "goto",
    winInstallNames: ["Antigravity", "Antigravity IDE"],
    macAppNames: ["Antigravity IDE", "Antigravity"],
  },
  {
    id: "vscode",
    label: "VS Code",
    commands: ["code"],
    launchStyle: "goto",
    winInstallNames: ["Microsoft VS Code"],
    macAppNames: ["Visual Studio Code"],
  },
  {
    id: "vscode-insiders",
    label: "VS Code Insiders",
    commands: ["code-insiders"],
    launchStyle: "goto",
    winInstallNames: ["Microsoft VS Code Insiders"],
    macAppNames: ["Visual Studio Code - Insiders"],
  },
  {
    id: "windsurf",
    label: "Windsurf",
    commands: ["windsurf"],
    launchStyle: "goto",
    winInstallNames: ["Windsurf"],
    macAppNames: ["Windsurf"],
  },
  {
    id: "vscodium",
    label: "VSCodium",
    commands: ["codium"],
    launchStyle: "goto",
    winInstallNames: ["VSCodium"],
    macAppNames: ["VSCodium"],
  },
  {
    id: "zed",
    label: "Zed",
    commands: ["zed", "zeditor"],
    launchStyle: "direct-path",
    winInstallNames: ["Zed"],
    macAppNames: ["Zed"],
  },
  {
    id: "trae",
    label: "Trae",
    commands: ["trae"],
    launchStyle: "goto",
    winInstallNames: ["Trae"],
    macAppNames: ["Trae"],
  },
  {
    id: "kiro",
    label: "Kiro",
    commands: ["kiro"],
    launchStyle: "goto",
    winInstallNames: ["Kiro"],
    macAppNames: ["Kiro"],
  },
  {
    id: "idea",
    label: "IntelliJ IDEA",
    commands: ["idea"],
    launchStyle: "line-column",
    winInstallNames: ["IntelliJ IDEA", "IntelliJ IDEA Community Edition", "IntelliJ IDEA Ultimate"],
    macAppNames: ["IntelliJ IDEA", "IntelliJ IDEA CE", "IntelliJ IDEA Ultimate"],
  },
  {
    id: "webstorm",
    label: "WebStorm",
    commands: ["webstorm"],
    launchStyle: "line-column",
    winInstallNames: ["WebStorm"],
    macAppNames: ["WebStorm"],
  },
  {
    id: "pycharm",
    label: "PyCharm",
    commands: ["pycharm"],
    launchStyle: "line-column",
    winInstallNames: ["PyCharm", "PyCharm Community Edition"],
    macAppNames: ["PyCharm", "PyCharm CE"],
  },
  {
    id: "goland",
    label: "GoLand",
    commands: ["goland"],
    launchStyle: "line-column",
    winInstallNames: ["GoLand"],
    macAppNames: ["GoLand"],
  },
  {
    id: "rustrover",
    label: "RustRover",
    commands: ["rustrover"],
    launchStyle: "line-column",
    winInstallNames: ["RustRover"],
    macAppNames: ["RustRover"],
  },
  {
    id: "clion",
    label: "CLion",
    commands: ["clion"],
    launchStyle: "line-column",
    winInstallNames: ["CLion"],
    macAppNames: ["CLion"],
  },
  {
    id: "rider",
    label: "Rider",
    commands: ["rider"],
    launchStyle: "line-column",
    winInstallNames: ["JetBrains Rider", "Rider"],
    macAppNames: ["Rider", "JetBrains Rider"],
  },
  {
    id: "phpstorm",
    label: "PhpStorm",
    commands: ["phpstorm"],
    launchStyle: "line-column",
    winInstallNames: ["PhpStorm"],
    macAppNames: ["PhpStorm"],
  },
]

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function getPathEntries(): string[] {
  const raw = process.env.PATH || process.env.Path || process.env.path || ""
  const sep = process.platform === "win32" ? ";" : ":"
  return raw
    .split(sep)
    .map((p) => p.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean)
}

function getWindowsPathExts(): string[] {
  const raw = process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD"
  const exts = raw
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
  for (const required of [".cmd", ".exe", ".bat"]) {
    if (!exts.includes(required)) exts.push(required)
  }
  return exts
}

function findOnPath(command: string): string | null {
  const dirs = getPathEntries()
  if (process.platform === "win32") {
    const exts = getWindowsPathExts()
    const hasExt = /\.[a-z0-9]+$/i.test(command)
    for (const dir of dirs) {
      if (hasExt) {
        const full = path.join(dir, command)
        if (isExecutableFile(full)) return full
      } else {
        for (const ext of exts) {
          const full = path.join(dir, `${command}${ext}`)
          if (isExecutableFile(full)) return full
        }
      }
    }
    return null
  }

  for (const dir of dirs) {
    const full = path.join(dir, command)
    if (isExecutableFile(full)) return full
  }
  return null
}

function findInStandardInstallDirs(spec: EditorSpec): string | null {
  const platform = process.platform
  const primaryCmd = spec.commands[0]
  const isJetBrains = spec.launchStyle === "line-column"

  if (platform === "win32") {
    const roots = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : null,
      process.env.ProgramFiles || null,
      process.env["ProgramFiles(x86)"] || null,
      process.env.ProgramW6432 || null,
    ].filter((v): v is string => Boolean(v))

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
        if (isExecutableFile(toolbox)) return toolbox
      }
      for (const root of roots) {
        for (const dir of [root, path.join(root, "JetBrains")]) {
          let entries: string[] = []
          try {
            entries = fs.readdirSync(dir)
          } catch {
            continue
          }
          for (const entry of entries) {
            if (names.some((n) => entry === n || entry.startsWith(`${n} `))) {
              for (const exe of [`${primaryCmd}64.exe`, `${primaryCmd}.exe`]) {
                const candidate = path.join(dir, entry, "bin", exe)
                if (isExecutableFile(candidate)) return candidate
              }
            }
          }
        }
      }
      return null
    }

    for (const root of roots) {
      for (const name of names) {
        for (const cmd of spec.commands) {
          const candidates = [
            path.join(root, name, "bin", `${cmd}.cmd`),
            path.join(root, name, "resources", "app", "bin", `${cmd}.cmd`),
            path.join(root, name, "bin", `${cmd}.exe`),
            path.join(root, name, `${cmd}.exe`),
          ]
          for (const candidate of candidates) {
            if (isExecutableFile(candidate)) return candidate
          }
        }
      }
    }
    return null
  }

  if (platform === "darwin") {
    const home = os.homedir()
    const appRoots = [path.join(home, "Applications"), "/Applications"]
    const names = spec.macAppNames ?? [spec.label]
    for (const appRoot of appRoots) {
      for (const name of names) {
        const contents = path.join(appRoot, `${name}.app`, "Contents")
        const candidates = isJetBrains
          ? [path.join(contents, "MacOS", primaryCmd)]
          : spec.id === "zed"
            ? [path.join(contents, "MacOS", "cli")]
            : [
                ...spec.commands.map((c) => path.join(contents, "Resources", "app", "bin", c)),
                path.join(contents, "Resources", "app", "bin", "code"),
              ]
        for (const candidate of candidates) {
          if (isExecutableFile(candidate)) return candidate
        }
      }
    }
    return null
  }

  // Linux fallback dirs
  const home = os.homedir()
  const linuxDirs = [path.join(home, ".local", "bin"), "/usr/local/bin", "/usr/bin", "/snap/bin"]
  for (const dir of linuxDirs) {
    for (const cmd of spec.commands) {
      const candidate = path.join(dir, cmd)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return null
}

function resolveEditorExecutable(spec: EditorSpec): string | null {
  for (const cmd of spec.commands) {
    const onPath = findOnPath(cmd)
    if (onPath) return onPath
  }
  return findInStandardInstallDirs(spec)
}

function explorerLabel(): string {
  if (process.platform === "win32") return "File Explorer"
  if (process.platform === "darwin") return "Finder"
  return "File Manager"
}

function cleanSpawnEnv(): NodeJS.ProcessEnv {
  // Match T3 Code: strip ELECTRON_RUN_AS_NODE so launched Electron IDEs don't run as Node and exit
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function awaitDetachedSpawn(createChild: () => ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = createChild()
    } catch (err) {
      reject(err)
      return
    }
    child.once("error", (err) => reject(err))
    child.once("spawn", () => {
      child.unref()
      resolve()
    })
  })
}

function quoteCmdArg(arg: string): string {
  // Quote for cmd.exe /s /c ""exe" "arg1" "arg2""
  return `"${arg.replace(/"/g, '""')}"`
}

function buildEditorArgs(
  spec: EditorSpec,
  targetAbs: string,
  root: string,
  isFile: boolean,
  line: number | null
): string[] {
  const positioned = isFile && line !== null ? `${targetAbs}:${line}` : targetAbs
  switch (spec.launchStyle) {
    case "direct-path":
      return [positioned]
    case "goto":
      if (!isFile) return ["--new-window", targetAbs]
      return line !== null ? ["--goto", positioned] : [targetAbs]
    case "line-column":
      if (isFile && line !== null) {
        return [root, "--line", String(line), targetAbs]
      }
      return [targetAbs]
  }
}

export async function GET() {
  const editors: DetectedEditor[] = []

  for (const spec of EDITOR_SPECS) {
    const resolved = resolveEditorExecutable(spec)
    if (resolved) {
      editors.push({
        id: spec.id,
        label: spec.label,
        command: resolved,
      })
    }
  }

  editors.push({
    id: "explorer",
    label: explorerLabel(),
    command:
      process.platform === "win32"
        ? "explorer.exe"
        : process.platform === "darwin"
          ? "open"
          : "xdg-open",
  })

  return NextResponse.json({ editors })
}

function ensureScratchDirectory(): string {
  const scratchDir = path.join(os.tmpdir(), "in-flo-scratch")
  fs.mkdirSync(scratchDir, { recursive: true })
  return scratchDir
}

function buildEmptyEditorArgs(spec: EditorSpec): string[] {
  if (spec.launchStyle === "goto") {
    return ["--new-window"]
  }
  return []
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const scratch = body.scratch === true
    const rawRoot = typeof body.root === "string" ? body.root : ""
    const relPath = typeof body.path === "string" ? body.path.trim() : ""
    const editorId = typeof body.editor === "string" ? body.editor : "explorer"
    const reveal = body.reveal === true
    const line =
      typeof body.line === "number" && Number.isFinite(body.line) && body.line > 0
        ? Math.trunc(body.line)
        : null

    const env = cleanSpawnEnv()

    if (scratch) {
      if (editorId === "explorer") {
        const scratchDir = ensureScratchDirectory()
        if (process.platform === "win32") {
          const systemRoot = process.env.SYSTEMROOT || process.env.windir || "C:\\Windows"
          const explorerExe = path.join(systemRoot, "explorer.exe")
          const winTarget = scratchDir.replace(/\//g, "\\")
          await awaitDetachedSpawn(() =>
            spawn(explorerExe, [winTarget], {
              detached: true,
              stdio: "ignore",
              env,
            })
          )
        } else if (process.platform === "darwin") {
          await awaitDetachedSpawn(() =>
            spawn("open", [scratchDir], { detached: true, stdio: "ignore", env })
          )
        } else {
          await awaitDetachedSpawn(() =>
            spawn("xdg-open", [scratchDir], { detached: true, stdio: "ignore", env })
          )
        }
        return NextResponse.json({ status: "opened", editor: "explorer", scratch: true, target: scratchDir })
      }

      const spec = EDITOR_SPECS.find((e) => e.id === editorId)
      if (!spec) {
        return NextResponse.json({ error: `Unsupported editor: ${editorId}` }, { status: 400 })
      }
      const executable = resolveEditorExecutable(spec)
      if (!executable) {
        return NextResponse.json(
          { error: `${spec.label} is not installed or could not be found.` },
          { status: 404 }
        )
      }
      const args = buildEmptyEditorArgs(spec)
      if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable)) {
        const comspec = process.env.ComSpec || "cmd.exe"
        const cmdLine = `"${[quoteCmdArg(executable), ...args.map(quoteCmdArg)].join(" ")}"`
        await awaitDetachedSpawn(() =>
          spawn(comspec, ["/d", "/s", "/c", cmdLine], {
            detached: true,
            stdio: "ignore",
            env,
            windowsHide: true,
            windowsVerbatimArguments: true,
          })
        )
      } else {
        await awaitDetachedSpawn(() =>
          spawn(executable, args, {
            detached: true,
            stdio: "ignore",
            env,
            windowsHide: true,
          })
        )
      }
      return NextResponse.json({ status: "opened", editor: spec.id, scratch: true })
    }

    if (!rawRoot) {
      return NextResponse.json({ error: "Workspace path is required" }, { status: 400 })
    }
    const root = ensureValidWorkspace(rawRoot)
    const targetAbs = relPath ? resolveWorkspacePath(root, relPath) : root
    if (!fs.existsSync(targetAbs)) {
      return NextResponse.json({ error: `Target does not exist: ${targetAbs}` }, { status: 404 })
    }

    const isFile = fs.statSync(targetAbs).isFile()

    if (editorId === "explorer") {
      if (process.platform === "win32") {
        const systemRoot = process.env.SYSTEMROOT || process.env.windir || "C:\\Windows"
        const explorerExe = path.join(systemRoot, "explorer.exe")
        const winTarget = targetAbs.replace(/\//g, "\\")
        if (reveal && isFile) {
          // Match T3 Code revealWindowsItem: verbatim /select,"<path>" so Node doesn't break Explorer parsing
          await awaitDetachedSpawn(() =>
            spawn(explorerExe, [`/select,"${winTarget}"`], {
              detached: true,
              stdio: "ignore",
              env,
              windowsVerbatimArguments: true,
            })
          )
        } else {
          const folderTarget = isFile ? path.dirname(winTarget) : winTarget
          await awaitDetachedSpawn(() =>
            spawn(explorerExe, [folderTarget], {
              detached: true,
              stdio: "ignore",
              env,
            })
          )
        }
      } else if (process.platform === "darwin") {
        const args = reveal && isFile ? ["-R", targetAbs] : [isFile ? path.dirname(targetAbs) : targetAbs]
        await awaitDetachedSpawn(() =>
          spawn("open", args, { detached: true, stdio: "ignore", env })
        )
      } else {
        const folderTarget = isFile ? path.dirname(targetAbs) : targetAbs
        await awaitDetachedSpawn(() =>
          spawn("xdg-open", [folderTarget], { detached: true, stdio: "ignore", env })
        )
      }

      return NextResponse.json({ status: "opened", editor: "explorer", root, target: targetAbs })
    }

    const spec = EDITOR_SPECS.find((e) => e.id === editorId)
    if (!spec) {
      return NextResponse.json({ error: `Unsupported editor: ${editorId}` }, { status: 400 })
    }

    const executable = resolveEditorExecutable(spec)
    if (!executable) {
      return NextResponse.json(
        { error: `${spec.label} is not installed or could not be found.` },
        { status: 404 }
      )
    }

    const args = buildEditorArgs(spec, targetAbs, root, isFile, line)

    if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable)) {
      // Safe cmd.exe invocation for .cmd/.bat shims: handles spaces in both exe path & target path!
      const comspec = process.env.ComSpec || "cmd.exe"
      const cmdLine = `"${[quoteCmdArg(executable), ...args.map(quoteCmdArg)].join(" ")}"`
      await awaitDetachedSpawn(() =>
        spawn(comspec, ["/d", "/s", "/c", cmdLine], {
          detached: true,
          stdio: "ignore",
          env,
          windowsHide: true,
          windowsVerbatimArguments: true,
        })
      )
    } else {
      await awaitDetachedSpawn(() =>
        spawn(executable, args, {
          detached: true,
          stdio: "ignore",
          env,
          windowsHide: true,
        })
      )
    }

    return NextResponse.json({ status: "opened", editor: spec.id, root, target: targetAbs })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to open in editor" },
      { status: 500 }
    )
  }
}
