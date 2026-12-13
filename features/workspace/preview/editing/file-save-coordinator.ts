"use client"

import { toast } from "sonner"
import { useWorkspaceGitStore } from "@/features/workspace/git/workspace-git-store"

export interface FileSaveTarget {
  readonly workspaceRoot: string
  readonly relativePath: string
}

export type FilePendingListener = (pending: boolean) => void
export type FileConfirmedListener = (contents: string, meta?: { size?: number; mtimeMs?: number }) => void

interface SaveResult {
  ok: boolean
  conflict?: boolean
  error?: string
  size?: number
  mtimeMs?: number
}

interface CoordinatorOptions {
  readonly debounceMs: number
  readonly persist: (contents: string, keepalive?: boolean, force?: boolean) => Promise<SaveResult>
  readonly onPendingChange: (pending: boolean) => void
  readonly onConfirmed: (contents: string, meta?: { size?: number; mtimeMs?: number }) => void
  readonly onFailed: (error: string, conflict?: boolean, revision?: number) => void
  readonly onSettled: () => void
}

class FileSaveCoordinator {
  private timer: ReturnType<typeof setTimeout> | null = null
  private latestContents = ""
  private latestRevision = 0
  private confirmedRevision = 0
  private lastChangeAt = 0
  private saving = false
  private flushing = false
  private retryFailedWrite = false

  constructor(private readonly options: CoordinatorOptions) {}

  change(contents: string): void {
    this.latestContents = contents
    this.latestRevision += 1
    this.lastChangeAt = Date.now()
    this.options.onPendingChange(true)
    this.schedule(this.options.debounceMs)
  }

  seedUnconfirmed(contents: string): void {
    this.latestContents = contents
    this.latestRevision += 1
    this.lastChangeAt = Date.now()
  }

  get unconfirmedContents(): string | null {
    return this.latestRevision === this.confirmedRevision ? null : this.latestContents
  }

  flush(keepalive = false, force = false): void {
    this.clearTimer()
    this.flushing = true
    this.retryFailedWrite = this.saving
    void this.persistLatest(keepalive, force)
  }

  forceFlushIfRevision(expectedRevision: number): boolean {
    if (this.latestRevision !== expectedRevision || this.confirmedRevision >= expectedRevision) return false
    this.flush(false, true)
    return true
  }

  private schedule(delay: number): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.persistLatest(false)
    }, delay)
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async persistLatest(keepalive: boolean, force = false): Promise<void> {
    if (this.saving) return
    if (this.latestRevision === this.confirmedRevision) {
      this.settle()
      return
    }

    this.saving = true
    const contents = this.latestContents
    const revision = this.latestRevision
    const result = await this.options.persist(contents, keepalive, force)

    if (result.ok) {
      this.confirmedRevision = revision
      this.options.onConfirmed(contents, { size: result.size, mtimeMs: result.mtimeMs })
    } else {
      this.options.onFailed(result.error || "Failed to save file", result.conflict, revision)
    }

    this.saving = false
    const wroteLatest = revision === this.latestRevision
    const retry = this.retryFailedWrite && !result.ok && !result.conflict && wroteLatest
    if (wroteLatest) this.retryFailedWrite = false

    if (wroteLatest && !retry) {
      if (result.ok) this.options.onPendingChange(false)
      this.settle()
      return
    }

    if (result.conflict) {
      this.settle()
      return
    }

    if (this.flushing) void this.persistLatest(keepalive)
    else this.schedule(Math.max(0, this.options.debounceMs - (Date.now() - this.lastChangeAt)))
  }

  private settle(): void {
    this.flushing = false
    this.retryFailedWrite = false
    this.options.onSettled()
  }
}

interface FileSaveSession {
  readonly coordinator: FileSaveCoordinator
  readonly pendingListeners: Set<FilePendingListener>
  readonly releasePendingListeners: Set<FilePendingListener>
  readonly confirmedListeners: Set<FileConfirmedListener>
  leases: number
  flushingOnRelease: boolean
  errorShown: boolean
  baseMtimeMs: number | null
}

const DEBOUNCE_MS = 500
const sessions = new Map<string, FileSaveSession>()
const unconfirmedDrafts = new Map<string, string>()
const baseMtimes = new Map<string, number>()
const conflictToastIds = new Map<string, string | number>()
const saveKey = (target: FileSaveTarget) => `${target.workspaceRoot}\u0000${target.relativePath}`

function dismissConflictToast(key: string): void {
  const id = conflictToastIds.get(key)
  if (id !== undefined) {
    toast.dismiss(id)
    conflictToastIds.delete(key)
  }
}

async function persistWorkspaceFile(
  target: FileSaveTarget,
  content: string,
  expectedMtimeMs: number | null,
  keepalive = false,
  force = false
): Promise<SaveResult> {
  try {
    const res = await fetch("/api/workspace/file", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        root: target.workspaceRoot,
        path: target.relativePath,
        content,
        expectedMtimeMs: !force && expectedMtimeMs !== null ? expectedMtimeMs : undefined,
        force: force || undefined,
      }),
      keepalive,
    })
    const data = await res.json().catch(() => ({}))
    return res.ok
      ? { ok: true, size: data.size, mtimeMs: data.mtimeMs }
      : {
          ok: false,
          conflict: res.status === 409 || data.conflict === true,
          error: data.error || `HTTP ${res.status}`,
        }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Network error" }
  }
}

function getOrCreateSession(key: string, target: FileSaveTarget): FileSaveSession {
  const existing = sessions.get(key)
  if (existing) return existing

  const pendingListeners = new Set<FilePendingListener>()
  const releasePendingListeners = new Set<FilePendingListener>()
  const confirmedListeners = new Set<FileConfirmedListener>()
  let session!: FileSaveSession

  const coordinator = new FileSaveCoordinator({
    debounceMs: DEBOUNCE_MS,
    persist: (contents, keepalive, force) =>
      persistWorkspaceFile(target, contents, session.baseMtimeMs, keepalive, force),
    onPendingChange: (pending) => {
      for (const fn of pendingListeners) fn(pending)
      for (const fn of releasePendingListeners) fn(pending)
    },
    onConfirmed: (contents, meta) => {
      session.errorShown = false
      dismissConflictToast(key)
      if (typeof meta?.mtimeMs === "number") {
        session.baseMtimeMs = meta.mtimeMs
        baseMtimes.set(key, meta.mtimeMs)
      }
      if (unconfirmedDrafts.get(key) === contents) unconfirmedDrafts.delete(key)
      for (const fn of confirmedListeners) fn(contents, meta)
      void useWorkspaceGitStore.getState().fetchSummary(target.workspaceRoot, true)
    },
    onFailed: (error, conflict, failedRevision) => {
      if (session.errorShown && !conflict) return
      session.errorShown = true
      const name = target.relativePath.split("/").pop() || target.relativePath
      if (conflict) dismissConflictToast(key)
      const toastId = toast.error(conflict ? `${name} changed externally` : `Could not save ${name}`, {
        description: conflict
          ? "Your edits are kept locally so external changes were not overwritten."
          : error,
        action:
          conflict && failedRevision !== undefined
            ? {
                label: "Overwrite",
                onClick: () => {
                  if (sessions.get(key) !== session) return
                  session.errorShown = false
                  if (session.coordinator.forceFlushIfRevision(failedRevision)) {
                    dismissConflictToast(key)
                  }
                },
              }
            : undefined,
      })
      if (conflict) conflictToastIds.set(key, toastId)
    },
    onSettled: () => {
      releasePendingListeners.clear()
      if (!session.flushingOnRelease) return
      session.flushingOnRelease = false
      if (session.leases === 0 && sessions.get(key) === session) {
        dismissConflictToast(key)
        sessions.delete(key)
      }
    },
  })

  const priorDraft = unconfirmedDrafts.get(key)
  if (priorDraft !== undefined) {
    coordinator.seedUnconfirmed(priorDraft)
  }

  session = {
    coordinator,
    pendingListeners,
    releasePendingListeners,
    confirmedListeners,
    leases: 0,
    flushingOnRelease: false,
    errorShown: false,
    baseMtimeMs: baseMtimes.get(key) ?? null,
  }
  sessions.set(key, session)
  return session
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    for (const s of sessions.values()) {
      if (s.coordinator.unconfirmedContents !== null) s.coordinator.flush(true)
    }
  })
}

export function acquireFileSaveSession(
  target: FileSaveTarget,
  callbacks: { onPendingChange: FilePendingListener; onConfirmed?: FileConfirmedListener }
): () => void {
  const session = getOrCreateSession(saveKey(target), target)
  session.leases += 1
  session.pendingListeners.add(callbacks.onPendingChange)
  session.releasePendingListeners.delete(callbacks.onPendingChange)
  if (callbacks.onConfirmed) session.confirmedListeners.add(callbacks.onConfirmed)
  callbacks.onPendingChange(session.coordinator.unconfirmedContents !== null)

  let released = false
  return () => {
    if (released) return
    released = true
    session.pendingListeners.delete(callbacks.onPendingChange)
    if (callbacks.onConfirmed) session.confirmedListeners.delete(callbacks.onConfirmed)
    if (--session.leases > 0) return
    if (session.coordinator.unconfirmedContents !== null) {
      session.releasePendingListeners.add(callbacks.onPendingChange)
    }
    session.flushingOnRelease = true
    session.coordinator.flush(false)
  }
}

export function queueFileSave(target: FileSaveTarget, contents: string): void {
  const key = saveKey(target)
  dismissConflictToast(key)
  unconfirmedDrafts.set(key, contents)
  const session = sessions.get(key)
  if (session && session.leases > 0) session.coordinator.change(contents)
}

export function flushFileSave(target: FileSaveTarget): void {
  const session = sessions.get(saveKey(target))
  if (session && session.coordinator.unconfirmedContents !== null) session.coordinator.flush(false)
}

export function syncFileBaseMtime(target: FileSaveTarget, mtimeMs: number | undefined): void {
  if (typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs)) return
  const key = saveKey(target)
  baseMtimes.set(key, mtimeMs)
  const session = sessions.get(key)
  if (session) session.baseMtimeMs = mtimeMs
}

export function getUnconfirmedFileDraft(target: FileSaveTarget): string | null {
  const key = saveKey(target)
  return sessions.get(key)?.coordinator.unconfirmedContents ?? unconfirmedDrafts.get(key) ?? null
}
