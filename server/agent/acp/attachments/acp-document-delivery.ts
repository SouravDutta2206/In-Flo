import fs from "node:fs"
import path from "node:path"
import { getAttachmentDiskPaths, hasAttachmentMarkdownSidecar } from "@/server/attachments/attachment-sidecar"
import type { ChatDocumentMetaRecord, PersistedSessionAttachments } from "@/server/db"
import { listActiveThreadAttachments } from "@/server/db"
import type { PooledAcpSession } from "@/server/agent/acp/sessions/session-pool"

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export function resolveAllowedThreadAttachmentPath(threadId: string, targetPath: string): string | null {
  if (!threadId || !targetPath) return null
  let realTarget: string
  try {
    realTarget = fs.realpathSync(path.resolve(targetPath))
  } catch {
    return null
  }
  const cmpTarget = normalizePathForCompare(realTarget)
  const activeDocs = listActiveThreadAttachments(threadId)

  for (const doc of activeDocs) {
    if (doc.storageExt === null) continue
    let paths: { originalPath: string; markdownPath: string | null }
    try {
      const hasSidecar = hasAttachmentMarkdownSidecar(doc.id)
      paths = getAttachmentDiskPaths(doc.id, doc.storageExt, hasSidecar)
    } catch {
      continue
    }

    for (const candidate of [paths.originalPath, paths.markdownPath]) {
      if (!candidate) continue
      try {
        const realCandidate = fs.realpathSync(candidate)
        if (normalizePathForCompare(realCandidate) === cmpTarget) {
          return realCandidate
        }
      } catch {
        continue
      }
    }
  }
  return null
}

export function formatAcpDocumentEntry(doc: ChatDocumentMetaRecord): string | null {
  if (doc.storageExt === null) return null
  const hasSidecar = hasAttachmentMarkdownSidecar(doc.id)
  const { originalPath, markdownPath } = getAttachmentDiskPaths(doc.id, doc.storageExt, hasSidecar)
  const attrs = [
    `name="${escapeXmlAttr(doc.name)}"`,
    `pages="${doc.pageCount}"`,
    `path="${escapeXmlAttr(originalPath)}"`,
    ...(markdownPath ? [`markdown="${escapeXmlAttr(markdownPath)}"`] : []),
  ].join(" ")

  const outlinePreview = doc.outline
    .slice(0, 8)
    .map((e) => e.title.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" | ")

  return outlinePreview
    ? `  <document ${attrs}>\n    Outline: ${outlinePreview}\n  </document>`
    : `  <document ${attrs} />`
}

export type AcpAttachmentSessionState = Pick<
  PooledAcpSession,
  | "nativeSessionId"
  | "trackedNativeSessionId"
  | "deliveredAttachmentIds"
  | "knownActiveAttachmentIds"
  | "knownActiveAttachmentNames"
>

export function syncAcpAttachmentSessionState(session: AcpAttachmentSessionState): void {
  if (session.trackedNativeSessionId !== session.nativeSessionId) {
    session.deliveredAttachmentIds.clear()
    session.knownActiveAttachmentIds.clear()
    session.knownActiveAttachmentNames.clear()
    session.trackedNativeSessionId = session.nativeSessionId
  }
}

export function hydrateAcpAttachmentSessionState(
  session: AcpAttachmentSessionState,
  persisted: PersistedSessionAttachments | null | undefined
): void {
  if (
    !session.nativeSessionId ||
    session.trackedNativeSessionId === session.nativeSessionId ||
    persisted?.nativeSessionId !== session.nativeSessionId
  )
    return
  syncAcpAttachmentSessionState(session)
  for (const { id, name } of persisted.attachments) {
    session.deliveredAttachmentIds.add(id)
    session.knownActiveAttachmentIds.add(id)
    session.knownActiveAttachmentNames.set(id, name)
  }
}

export function snapshotAcpAttachmentSessionState(
  session: AcpAttachmentSessionState
): PersistedSessionAttachments | null {
  if (!session.nativeSessionId) return null
  return {
    nativeSessionId: session.nativeSessionId,
    attachments: Array.from(session.knownActiveAttachmentIds, (id) => ({
      id,
      name: session.knownActiveAttachmentNames.get(id) ?? id,
    })),
  }
}

export function prepareAcpDocumentDelivery(
  session: AcpAttachmentSessionState,
  activeDocs: ChatDocumentMetaRecord[]
): {
  prefixText: string
  toDeliverIds: string[]
  newlyReleasedIds: string[]
  commitDelivery: () => void
} {
  syncAcpAttachmentSessionState(session)

  const diskDocs = activeDocs.filter((d) => d.storageExt !== null)
  const activeSet = new Set(diskDocs.map((d) => d.id))

  const newlyReleasedIds: string[] = []
  const newlyReleasedNames: string[] = []
  for (const prevId of session.knownActiveAttachmentIds) {
    if (!activeSet.has(prevId)) {
      newlyReleasedIds.push(prevId)
      newlyReleasedNames.push(session.knownActiveAttachmentNames.get(prevId) ?? prevId)
    }
  }

  const toDeliver = diskDocs.filter((d) => !session.deliveredAttachmentIds.has(d.id))
  const parts: string[] = []

  if (toDeliver.length > 0) {
    const entries = toDeliver.map(formatAcpDocumentEntry).filter((entry): entry is string => Boolean(entry))
    if (entries.length > 0) {
      parts.push(
        `<attached_documents note="Active documents currently attached to this thread. Read the markdown path (or path if no markdown attr) when answering questions about them.">\n${entries.join("\n")}\n</attached_documents>`
      )
    }
  }

  if (newlyReleasedNames.length > 0) {
    parts.push(`[Note: Previously attached document(s) released by user: ${newlyReleasedNames.join(", ")}.]`)
  }

  const prefixText = parts.join("\n\n")
  const toDeliverIds = toDeliver.map((d) => d.id)

  return {
    prefixText,
    toDeliverIds,
    newlyReleasedIds,
    commitDelivery: () => {
      for (const releasedId of newlyReleasedIds) {
        session.deliveredAttachmentIds.delete(releasedId)
        session.knownActiveAttachmentIds.delete(releasedId)
        session.knownActiveAttachmentNames.delete(releasedId)
      }
      for (const doc of toDeliver) {
        session.deliveredAttachmentIds.add(doc.id)
      }
      session.knownActiveAttachmentIds.clear()
      session.knownActiveAttachmentNames.clear()
      for (const doc of diskDocs) {
        session.knownActiveAttachmentIds.add(doc.id)
        session.knownActiveAttachmentNames.set(doc.id, doc.name)
      }
    },
  }
}

const HANDOFF_USER_MESSAGE_MARKER = "\n\nUser message:\n"

/**
 * Place `<attached_documents>` (or release notices) immediately above the current user message:
 * - On handoff turns (`inlineContextLength > 0`), inserts after the historical handoff block and right
 *   before `User message:\n...` so the active documents stay adjacent to the user's current request.
 * - On ordinary turns, prepends directly before the user prompt.
 */
export function injectAcpDocumentDelivery(
  promptText: string,
  deliveryPrefix: string,
  inlineContextLength = 0
): string {
  if (!deliveryPrefix) return promptText
  if (inlineContextLength > 0 && inlineContextLength <= promptText.length) {
    const contextPrefix = promptText.slice(0, inlineContextLength)
    const userPart = promptText.slice(inlineContextLength)
    if (contextPrefix.endsWith(HANDOFF_USER_MESSAGE_MARKER)) {
      const handoffOnly = contextPrefix.slice(0, -HANDOFF_USER_MESSAGE_MARKER.length)
      return `${handoffOnly}\n\n${deliveryPrefix}${HANDOFF_USER_MESSAGE_MARKER}${userPart}`
    }
    return `${contextPrefix}${deliveryPrefix}\n\n${userPart}`
  }
  return `${deliveryPrefix}\n\n${promptText}`
}

export function prepareAcpPromptDocuments(
  session: AcpAttachmentSessionState,
  threadId: string,
  prompt: string,
  inlineContextLength: number,
  hasSteers: boolean
) {
  if (!inlineContextLength && !hasSteers && prompt.trimStart().startsWith("/")) {
    return { prompt, delivery: null }
  }
  const delivery = prepareAcpDocumentDelivery(session, listActiveThreadAttachments(threadId))
  return { prompt: injectAcpDocumentDelivery(prompt, delivery.prefixText, inlineContextLength), delivery }
}
