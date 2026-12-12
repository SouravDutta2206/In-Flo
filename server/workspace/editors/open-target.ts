import fs from "node:fs"
import fsp from "node:fs/promises"
import { runtimePathJoin, runtimeTmpdir } from "@/server/agent/auth/credentials/env-hygiene"
import { ensureValidWorkspace, resolveWorkspacePath } from "@/server/workspace/access/workspace-guard"
import type { EditorSpec } from "@/server/workspace/editors/editor-registry"
import { EDITOR_SPEC_BY_ID } from "@/server/workspace/editors/editor-registry"
import { discoverEditors } from "@/server/workspace/editors/editor-discovery"
import {
  cleanSpawnEnv,
  launchExplorer,
  launchEditorExecutable,
  buildEditorArgs,
} from "@/server/workspace/editors/editor-launcher"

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
  const root = ensureValidWorkspace(rawRoot)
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
