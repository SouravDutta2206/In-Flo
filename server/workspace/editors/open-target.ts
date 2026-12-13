import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { spawn, type SpawnOptions } from "node:child_process"
import { runtimePathJoin, runtimeTmpdir } from "@/server/agent/auth/credentials/env-hygiene"
import { ensureValidWorkspaceAsync, resolveWorkspacePath } from "@/server/workspace/access/workspace-guard"
import { EDITOR_SPEC_BY_ID, IS_WIN, type EditorSpec } from "@/server/workspace/editors/editor-registry"
import { discoverEditors } from "@/server/workspace/editors/editor-discovery"

const WINDOWS_CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g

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
      child.once("spawn", () => {
        child.unref()
        resolve()
      })
    } catch (err) {
      reject(err)
    }
  })
}

async function launchExplorer(
  targetAbs: string,
  isFile: boolean,
  reveal: boolean,
  env: NodeJS.ProcessEnv
): Promise<void> {
  if (IS_WIN) {
    const exe = path.join(process.env.SYSTEMROOT || process.env.windir || "C:\\Windows", "explorer.exe")
    const winTarget = targetAbs.replace(/\//g, "\\")
    if (reveal && isFile)
      return spawnDetached(exe, [`/select,"${winTarget}"`], { env, windowsVerbatimArguments: true })
    return spawnDetached(exe, [isFile ? path.dirname(winTarget) : winTarget], { env })
  }
  const folder = isFile ? path.dirname(targetAbs) : targetAbs
  return process.platform === "darwin"
    ? spawnDetached("open", reveal && isFile ? ["-R", targetAbs] : [folder], { env })
    : spawnDetached("xdg-open", [folder], { env })
}

function escapeWindowsCmdArg(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`
  return quoted.replace(WINDOWS_CMD_META_CHARS, "^$1")
}

async function launchEditorExecutable(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<void> {
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(executable)) {
    const cmdLine = [escapeWindowsCmdArg(executable), ...args.map(escapeWindowsCmdArg)].join(" ")
    return spawnDetached(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
      env,
      windowsHide: true,
      windowsVerbatimArguments: true,
    })
  }
  return spawnDetached(executable, args, { env, windowsHide: true })
}

export function buildEditorArgs(
  spec: EditorSpec,
  targetAbs: string,
  root: string,
  isFile: boolean,
  line: number | null
): string[] {
  const positioned = isFile && line !== null ? `${targetAbs}:${line}` : targetAbs
  if (spec.launchStyle === "direct-path") return [positioned]
  if (spec.launchStyle === "goto")
    return !isFile ? ["--new-window", targetAbs] : line !== null ? ["--goto", positioned] : [targetAbs]
  return isFile && line !== null ? [root, "--line", String(line), targetAbs] : [targetAbs]
}

export class EditorError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404
  ) {
    super(message)
  }
}

async function resolveEditorForLaunch(editorId: string) {
  const spec = EDITOR_SPEC_BY_ID.get(editorId as EditorSpec["id"])
  if (!spec) throw new EditorError("Unsupported editor: " + editorId, 400)
  const executable = (await discoverEditors()).executables.get(spec.id)
  if (!executable) throw new EditorError(spec.label + " is not installed or could not be found.", 404)
  return { spec, executable }
}

export async function openTarget({
  scratch,
  rawRoot,
  relPath,
  editorId,
  reveal,
  line,
}: {
  scratch: boolean
  rawRoot: string
  relPath: string
  editorId: string
  reveal: boolean
  line: number | null
}) {
  const env = cleanSpawnEnv()

  if (scratch) {
    if (editorId === "explorer") {
      const scratchDir = runtimePathJoin(runtimeTmpdir(), "in-flo-scratch")
      await fsp.mkdir(scratchDir, { recursive: true })
      await launchExplorer(scratchDir, false, false, env)
      return { status: "opened", editor: "explorer", scratch: true, target: scratchDir }
    }
    const resolved = await resolveEditorForLaunch(editorId)

    await launchEditorExecutable(
      resolved.executable,
      resolved.spec.launchStyle === "goto" ? ["--new-window"] : [],
      env
    )
    return { status: "opened", editor: resolved.spec.id, scratch: true }
  }

  if (!rawRoot) throw new EditorError("Workspace path is required", 400)
  const root = await ensureValidWorkspaceAsync(rawRoot)
  const targetAbs = relPath ? resolveWorkspacePath(root, relPath) : root
  let targetStat: fs.Stats
  try {
    targetStat = await fsp.stat(targetAbs)
  } catch {
    throw new EditorError(`Target does not exist: ${targetAbs}`, 404)
  }
  const isFile = targetStat.isFile()

  if (editorId === "explorer") {
    await launchExplorer(targetAbs, isFile, reveal, env)
    return { status: "opened", editor: "explorer", root, target: targetAbs }
  }
  const resolved = await resolveEditorForLaunch(editorId)

  await launchEditorExecutable(
    resolved.executable,
    buildEditorArgs(resolved.spec, targetAbs, root, isFile, line),
    env
  )
  return { status: "opened", editor: resolved.spec.id, root, target: targetAbs }
}
