"use client"

import { create } from "zustand"
import { persist, createJSONStorage } from "zustand/middleware"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export type RightPanelSurface =
  | { id: "files"; kind: "files"; folderTrail?: string }
  | {
      id: `file:${string}`
      kind: "file"
      relativePath: string
      revealLine?: number | null
      revealText?: string
      revealPage?: number | null
      revealRequestId?: number
      folderTrail?: string
      source?: "workspace" | "bank" | "indexed"
      bankId?: string
      filename?: string
      fileId?: string
      attachmentThreadId?: string
      attachmentDraftId?: string
    }
  | { id: "diff"; kind: "diff" }
  | { id: "document-banks"; kind: "document-banks" }
  | { id: `bank:${string}`; kind: "bank"; bankId: string; bankName: string }
  | { id: `html-preview:${string}`; kind: "html-preview"; title: string; html: string }

export interface ThreadPanelState {
  open: boolean
  surfaces: RightPanelSurface[]
  activeSurfaceId: string | null
}
export interface OpenFileOptions {
  line?: number | null
  text?: string
  page?: number | null
  source?: "workspace" | "bank" | "indexed"
  bankId?: string
  filename?: string
  fileId?: string
  attachmentThreadId?: string
  attachmentDraftId?: string
}

interface RightPanelStoreState {
  byThread: Record<string, ThreadPanelState>
  panelWidth: number
  diffFocused: boolean
  toggleDiffFocus: () => void
  refreshTick: number
  banksRefreshTick: number
  dirtySurfaceIds: Record<string, boolean>
  moveDraftPanelToThread: (space: WorkspaceSpace, threadId: string) => void
  promoteAttachmentPreviews: (threadId: string, fileIds: readonly string[]) => void
  removeThreadPanel: (threadId: string) => void
  openSurface: (threadKey: string, surface: RightPanelSurface) => void
  openFile: (threadKey: string, relativePath: string, options?: OpenFileOptions) => void
  retargetFileSurface: (threadKey: string, surfaceId: string, resolvedRelativePath: string) => void
  navigateFolder: (
    threadKey: string,
    surfaceId: string,
    relativePath: string,
    folderTrail: string,
    keepSource?: boolean
  ) => void
  toggleSurface: (threadKey: string, surface: RightPanelSurface) => void
  activateSurface: (threadKey: string, surfaceId: string) => void
  closeSurface: (threadKey: string, surfaceId: string) => void
  closeOtherSurfaces: (threadKey: string, surfaceId: string) => void
  closeSurfacesToRight: (threadKey: string, surfaceId: string) => void
  closeAllSurfaces: (threadKey: string) => void
  closeActiveSurface: (threadKey: string) => void
  reorderSurfaces: (threadKey: string, fromIndex: number, toIndex: number) => void
  updateBankTabTitle: (bankId: string, bankName: string) => void
  setSurfaceDirty: (surfaceId: string, dirty: boolean) => void
  setOpen: (threadKey: string, open: boolean) => void
  setPanelWidth: (width: number) => void
  bumpRefreshTick: () => void
  bumpBanksRefreshTick: () => void
}

const EMPTY_PANEL: ThreadPanelState = { open: false, surfaces: [], activeSurfaceId: null }
const DEFAULT_PANEL_KEY = "__default__"
let lastFileRevealRequestId = 1

export const getThreadPanelKey = (threadId?: string | null, space?: string) =>
  threadId || `${DEFAULT_PANEL_KEY}:${space || "chat"}`

const normalizeRevealLine = (line: number | null | undefined) =>
  line != null && Number.isFinite(line) ? Math.max(1, Math.trunc(line)) : null
const normalizeRelPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "") || p
const setThread = (state: RightPanelStoreState, key: string, panel: ThreadPanelState) => ({
  byThread: { ...state.byThread, [key]: panel },
})

export const useRightPanelStore = create<RightPanelStoreState>()(
  persist(
    (set, get) => ({
      byThread: {},
      panelWidth: 560,
      diffFocused: true,
      toggleDiffFocus: () => set((state) => ({ diffFocused: !state.diffFocused })),
      refreshTick: 0,
      banksRefreshTick: 0,
      dirtySurfaceIds: {},

      moveDraftPanelToThread: (space, threadId) =>
        set((state) => {
          const draftKey = getThreadPanelKey(null, space)
          const { [draftKey]: draft, ...byThread } = state.byThread
          // Creating the thread moves its tabs. The attachment owner changes when dispatch commits.
          return draft ? { byThread: { ...byThread, [getThreadPanelKey(threadId, space)]: draft } } : state
        }),

      promoteAttachmentPreviews: (threadId, fileIds) => {
        if (fileIds.length === 0) return
        const promotedIds = new Set(fileIds)
        set((state) => {
          let byThread = state.byThread
          for (const [key, panel] of Object.entries(state.byThread)) {
            const surfaces = panel.surfaces.map((surface) =>
              surface.kind === "file" &&
              surface.source === "indexed" &&
              surface.attachmentDraftId &&
              surface.fileId &&
              promotedIds.has(surface.fileId)
                ? { ...surface, attachmentThreadId: threadId, attachmentDraftId: undefined }
                : surface
            )
            if (surfaces.some((surface, index) => surface !== panel.surfaces[index])) {
              if (byThread === state.byThread) byThread = { ...byThread }
              byThread[key] = { ...panel, surfaces }
            }
          }
          return byThread === state.byThread ? state : { byThread }
        })
      },

      removeThreadPanel: (threadId) =>
        set((state) => {
          const { [getThreadPanelKey(threadId)]: panel, ...byThread } = state.byThread
          return panel ? { byThread } : state
        }),

      openSurface: (threadKey, surface) => {
        if (surface.kind === "file" && (surface.source ?? "workspace") === "workspace") {
          get().openFile(threadKey, surface.relativePath, {
            line: surface.revealLine,
            page: surface.revealPage,
            source: "workspace",
          })
          return
        }
        set((state) => {
          const cur = state.byThread[threadKey] ?? EMPTY_PANEL
          const idx = cur.surfaces.findIndex((s) => s.id === surface.id)
          const surfaces =
            idx >= 0
              ? cur.surfaces.map((s, i) => (i === idx ? { ...s, ...surface } : s))
              : [...cur.surfaces, surface]
          return setThread(state, threadKey, { open: true, surfaces, activeSurfaceId: surface.id })
        })
      },

      openFile: (threadKey, requestedPath, options = {}) => {
        const source = options.source ?? "workspace"
        if (source === "workspace" && (requestedPath === "." || requestedPath === "")) {
          set((state) => {
            const cur = state.byThread[threadKey] ?? EMPTY_PANEL
            const surfaces = cur.surfaces.some((s) => s.id === "files")
              ? cur.surfaces
              : [...cur.surfaces, { id: "files", kind: "files" } as const]
            return setThread(state, threadKey, { open: true, surfaces, activeSurfaceId: "files" })
          })
          return
        }

        const normalized = source === "workspace" ? normalizeRelPath(requestedPath) : requestedPath
        const surfaceId: `file:${string}` =
          source === "indexed" && options.fileId
            ? `file:indexed/${options.fileId}`
            : source === "bank" && options.bankId && options.filename
              ? `file:bank/${options.bankId}/${options.filename}`
              : `file:${normalized}`

        const nextSurface: RightPanelSurface = {
          id: surfaceId,
          kind: "file",
          relativePath: normalized,
          revealLine: normalizeRevealLine(options.line),
          ...(options.page != null
            ? { revealPage: normalizeRevealLine(options.page), revealText: options.text }
            : {}),
          revealRequestId: ++lastFileRevealRequestId,
          source,
          ...(options.bankId ? { bankId: options.bankId } : {}),
          ...(options.filename ? { filename: options.filename } : {}),
          ...(options.fileId ? { fileId: options.fileId } : {}),
          ...(options.attachmentThreadId ? { attachmentThreadId: options.attachmentThreadId } : {}),
          ...(options.attachmentDraftId ? { attachmentDraftId: options.attachmentDraftId } : {}),
        }

        set((state) => {
          const cur = state.byThread[threadKey] ?? EMPTY_PANEL
          const base = source === "workspace" ? cur.surfaces.filter((s) => s.kind !== "files") : cur.surfaces
          const idx = base.findIndex((s) => s.id === surfaceId)
          const surfaces =
            idx >= 0 ? base.map((s, i) => (i === idx ? nextSurface : s)) : [...base, nextSurface]
          return setThread(state, threadKey, { open: true, surfaces, activeSurfaceId: surfaceId })
        })
      },

      retargetFileSurface: (threadKey, surfaceId, resolvedRelativePath) => {
        const normalized = normalizeRelPath(resolvedRelativePath)
        const nextId: `file:${string}` = `file:${normalized}`
        if (nextId === surfaceId) return

        set((state) => {
          const cur = state.byThread[threadKey]
          if (!cur) return state
          const idx = cur.surfaces.findIndex((s) => s.id === surfaceId)
          if (idx < 0 || cur.surfaces[idx].kind !== "file") return state

          const updated: RightPanelSurface = {
            ...cur.surfaces[idx],
            id: nextId,
            relativePath: normalized,
            revealRequestId: ++lastFileRevealRequestId,
          }
          const hasTarget = cur.surfaces.some((s) => s.id === nextId)
          const surfaces = hasTarget
            ? cur.surfaces.filter((_, i) => i !== idx).map((s) => (s.id === nextId ? updated : s))
            : cur.surfaces.map((s, i) => (i === idx ? updated : s))

          return setThread(state, threadKey, {
            ...cur,
            surfaces,
            activeSurfaceId: cur.activeSurfaceId === surfaceId ? nextId : cur.activeSurfaceId,
          })
        })
      },

      navigateFolder: (threadKey, surfaceId, relativePath, folderTrail, keepSource = false) => {
        set((state) => {
          const cur = state.byThread[threadKey]
          if (!cur) return state
          const index = cur.surfaces.findIndex((s) => s.id === surfaceId)
          if (index < 0) return state

          const trail = folderTrail === relativePath ? {} : { folderTrail }
          const target: RightPanelSurface =
            relativePath === ""
              ? { id: "files", kind: "files", ...trail }
              : {
                  id: `file:${relativePath}`,
                  kind: "file",
                  relativePath,
                  revealLine: null,
                  revealRequestId: ++lastFileRevealRequestId,
                  source: "workspace",
                  ...trail,
                }

          const source = cur.surfaces[index]
          const existing = cur.surfaces.some((s, i) => i !== index && s.id === target.id)
          const surfaces = cur.surfaces.flatMap((s, i) => {
            if (i === index) {
              const kept = keepSource ? [source] : []
              return existing ? kept : [...kept, target]
            }
            if (s.id === target.id && existing) return [target]
            return !existing && target.kind === "file" && s.kind === "files" ? [] : [s]
          })
          return setThread(state, threadKey, { open: true, surfaces, activeSurfaceId: target.id })
        })
      },

      toggleSurface: (threadKey, surface) => {
        const cur = get().byThread[threadKey] ?? EMPTY_PANEL
        const active = cur.surfaces.find((s) => s.id === cur.activeSurfaceId)
        const isFilesActive =
          surface.kind === "files" &&
          cur.open &&
          (active?.kind === "files" ||
            (active?.kind === "file" && (active.source ?? "workspace") === "workspace"))
        if (isFilesActive || (cur.open && cur.activeSurfaceId === surface.id)) get().setOpen(threadKey, false)
        else get().openSurface(threadKey, surface)
      },

      activateSurface: (threadKey, surfaceId) =>
        set((state) => {
          const cur = state.byThread[threadKey] ?? EMPTY_PANEL
          if (!cur.surfaces.some((s) => s.id === surfaceId)) return state
          return setThread(state, threadKey, { ...cur, open: true, activeSurfaceId: surfaceId })
        }),

      closeSurface: (threadKey, surfaceId) =>
        set((state) => {
          const cur = state.byThread[threadKey]
          if (!cur) return state
          const idx = cur.surfaces.findIndex((s) => s.id === surfaceId)
          if (idx === -1) return state

          const surfaces = cur.surfaces.filter((s) => s.id !== surfaceId)
          const activeSurfaceId =
            cur.activeSurfaceId === surfaceId
              ? surfaces.length === 0
                ? null
                : surfaces[Math.min(idx, surfaces.length - 1)].id
              : cur.activeSurfaceId
          const nextDirty = { ...state.dirtySurfaceIds }
          delete nextDirty[surfaceId]

          return {
            dirtySurfaceIds: nextDirty,
            ...setThread(state, threadKey, {
              open: surfaces.length > 0 ? cur.open : false,
              surfaces,
              activeSurfaceId,
            }),
          }
        }),

      closeOtherSurfaces: (threadKey, surfaceId) =>
        set((state) => {
          const cur = state.byThread[threadKey]
          const keep = cur?.surfaces.find((s) => s.id === surfaceId)
          if (!cur || !keep) return state
          const nextDirty = { ...state.dirtySurfaceIds }
          for (const s of cur.surfaces) {
            if (s.id !== surfaceId) delete nextDirty[s.id]
          }
          return {
            dirtySurfaceIds: nextDirty,
            ...setThread(state, threadKey, { open: true, surfaces: [keep], activeSurfaceId: keep.id }),
          }
        }),

      closeSurfacesToRight: (threadKey, surfaceId) =>
        set((state) => {
          const cur = state.byThread[threadKey]
          if (!cur) return state
          const idx = cur.surfaces.findIndex((s) => s.id === surfaceId)
          if (idx === -1 || idx === cur.surfaces.length - 1) return state
          const surfaces = cur.surfaces.slice(0, idx + 1)
          const removed = cur.surfaces.slice(idx + 1)
          const nextDirty = { ...state.dirtySurfaceIds }
          for (const s of removed) delete nextDirty[s.id]
          const activeStillPresent = surfaces.some((s) => s.id === cur.activeSurfaceId)
          return {
            dirtySurfaceIds: nextDirty,
            ...setThread(state, threadKey, {
              ...cur,
              surfaces,
              activeSurfaceId: activeStillPresent
                ? cur.activeSurfaceId
                : (surfaces[surfaces.length - 1]?.id ?? null),
            }),
          }
        }),

      closeAllSurfaces: (threadKey) =>
        set((state) => {
          const cur = state.byThread[threadKey]
          if (!cur) return state
          const nextDirty = { ...state.dirtySurfaceIds }
          for (const s of cur.surfaces) delete nextDirty[s.id]
          return {
            dirtySurfaceIds: nextDirty,
            ...setThread(state, threadKey, { ...EMPTY_PANEL }),
          }
        }),

      closeActiveSurface: (threadKey) => {
        const cur = get().byThread[threadKey]
        if (cur?.open && cur.activeSurfaceId) get().closeSurface(threadKey, cur.activeSurfaceId)
      },

      reorderSurfaces: (threadKey, fromIndex, toIndex) => {
        if (fromIndex === toIndex) return
        set((state) => {
          const cur = state.byThread[threadKey]
          if (!cur) return state
          const list = [...cur.surfaces]
          if (fromIndex < 0 || fromIndex >= list.length || toIndex < 0 || toIndex >= list.length) return state
          const [moved] = list.splice(fromIndex, 1)
          list.splice(toIndex, 0, moved)
          return setThread(state, threadKey, { ...cur, surfaces: list })
        })
      },

      updateBankTabTitle: (bankId, bankName) =>
        set((state) => {
          const targetId = `bank:${bankId}`
          let changed = false
          const nextByThread: Record<string, ThreadPanelState> = {}
          for (const [k, panel] of Object.entries(state.byThread)) {
            if (panel.surfaces.some((s) => s.id === targetId)) {
              changed = true
              nextByThread[k] = {
                ...panel,
                surfaces: panel.surfaces.map((s) =>
                  s.kind === "bank" && s.bankId === bankId ? { ...s, bankName } : s
                ),
              }
            } else {
              nextByThread[k] = panel
            }
          }
          return changed ? { byThread: nextByThread } : state
        }),

      setSurfaceDirty: (surfaceId, dirty) =>
        set((state) => {
          if (Boolean(state.dirtySurfaceIds[surfaceId]) === dirty) return state
          const next = { ...state.dirtySurfaceIds }
          if (dirty) next[surfaceId] = true
          else delete next[surfaceId]
          return { dirtySurfaceIds: next }
        }),

      setOpen: (threadKey, open) =>
        set((state) => {
          const cur = state.byThread[threadKey] ?? EMPTY_PANEL
          return setThread(state, threadKey, { ...cur, open: open && cur.surfaces.length > 0 })
        }),

      setPanelWidth: (width) => set({ panelWidth: Math.min(Math.max(Math.round(width), 340), 1120) }),
      bumpRefreshTick: () => set((s) => ({ refreshTick: s.refreshTick + 1 })),
      bumpBanksRefreshTick: () => set((s) => ({ banksRefreshTick: s.banksRefreshTick + 1 })),
    }),
    {
      name: "inflo:right-panel:v1",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => {
        const byThread: Record<string, ThreadPanelState> = {}
        for (const [key, panel] of Object.entries(state.byThread)) {
          const surfaces = panel.surfaces.filter((s) => s.kind !== "html-preview")
          if (surfaces.length === panel.surfaces.length) {
            byThread[key] = panel
            continue
          }
          const activePresent =
            panel.activeSurfaceId !== null && surfaces.some((s) => s.id === panel.activeSurfaceId)
          byThread[key] = {
            open: surfaces.length > 0 ? panel.open : false,
            surfaces,
            activeSurfaceId: activePresent
              ? panel.activeSurfaceId
              : (surfaces[surfaces.length - 1]?.id ?? null),
          }
        }
        return { byThread, panelWidth: state.panelWidth }
      },
    }
  )
)

export function getSurfaceLabel(surface: RightPanelSurface): string {
  switch (surface.kind) {
    case "files":
      return "Files"
    case "diff":
      return "Diff"
    case "document-banks":
      return "Document Banks"
    case "bank":
      return surface.bankName || "Bank"
    case "html-preview":
      return surface.title || "HTML Preview"
    case "file": {
      const parts = surface.relativePath.split(/[\\/]/).filter(Boolean)
      return parts[parts.length - 1] || surface.relativePath
    }
  }
}
