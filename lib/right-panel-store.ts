"use client"

import { create } from "zustand"
import { persist, createJSONStorage } from "zustand/middleware"

export type RightPanelSurface =
  | {
      id: "files"
      kind: "files"
      /** Retained descendant path when navigating up to workspace root via breadcrumbs. */
      folderTrail?: string
    }
  | {
      id: `file:${string}`
      kind: "file"
      relativePath: string
      revealLine?: number | null
      revealRequestId?: number
      /** Retained descendant path for breadcrumb navigation. */
      folderTrail?: string
      source?: "workspace" | "bank"
      bankId?: string
      filename?: string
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

const EMPTY_THREAD_PANEL: ThreadPanelState = {
  open: false,
  surfaces: [],
  activeSurfaceId: null,
}

let lastFileRevealRequestId = 1

export interface OpenFileOptions {
  line?: number | null
  source?: "workspace" | "bank"
  bankId?: string
  filename?: string
}

interface RightPanelStoreState {
  byThread: Record<string, ThreadPanelState>
  panelWidth: number
  refreshTick: number
  /** Ephemeral dirty state per file surface ID (unsaved inline edits). */
  dirtySurfaceIds: Record<string, boolean>
  getThreadPanel: (threadKey: string) => ThreadPanelState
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
}

export const DEFAULT_PANEL_KEY = "__default__"

export function getThreadPanelKey(threadId?: string | null, space?: string): string {
  return threadId ? threadId : `${DEFAULT_PANEL_KEY}:${space || "chat"}`
}

function normalizeRevealLine(line: number | null | undefined): number | null {
  if (line == null || !Number.isFinite(line)) return null
  return Math.max(1, Math.trunc(line))
}

export const useRightPanelStore = create<RightPanelStoreState>()(
  persist(
    (set, get) => ({
      byThread: {},
      panelWidth: 560,
      refreshTick: 0,
      dirtySurfaceIds: {},

      getThreadPanel: (threadKey) => {
        return get().byThread[threadKey] ?? EMPTY_THREAD_PANEL
      },

      openSurface: (threadKey, surface) => {
        // Opening a workspace file via openSurface also consumes any standalone "files" tab (T3 Code parity)
        if (surface.kind === "file" && (surface.source ?? "workspace") === "workspace") {
          get().openFile(threadKey, surface.relativePath, {
            line: surface.revealLine,
            source: "workspace",
          })
          return
        }
        set((state) => {
          const current = state.byThread[threadKey] ?? EMPTY_THREAD_PANEL
          const existingIdx = current.surfaces.findIndex((s) => s.id === surface.id)
          const nextSurfaces =
            existingIdx >= 0
              ? current.surfaces.map((s, i) => (i === existingIdx ? { ...s, ...surface } : s))
              : [...current.surfaces, surface]
          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                open: true,
                surfaces: nextSurfaces,
                activeSurfaceId: surface.id,
              },
            },
          }
        })
      },

      openFile: (threadKey, requestedPath, options = {}) => {
        const source = options.source ?? "workspace"
        if (source === "workspace" && (requestedPath === "." || requestedPath === "")) {
          set((state) => {
            const current = state.byThread[threadKey] ?? EMPTY_THREAD_PANEL
            const existing = current.surfaces.find((s) => s.id === "files")
            const surfaces = existing
              ? current.surfaces
              : [...current.surfaces, { id: "files", kind: "files" } as const]
            return {
              byThread: {
                ...state.byThread,
                [threadKey]: {
                  open: true,
                  surfaces,
                  activeSurfaceId: "files",
                },
              },
            }
          })
          return
        }

        const normalized = requestedPath.replace(/\\/g, "/").replace(/\/+$/, "") || requestedPath
        const surfaceId: `file:${string}` =
          source === "bank" && options.bankId && options.filename
            ? `file:bank/${options.bankId}/${options.filename}`
            : `file:${normalized}`

        const nextSurface: RightPanelSurface = {
          id: surfaceId,
          kind: "file",
          relativePath: normalized,
          revealLine: normalizeRevealLine(options.line),
          revealRequestId: ++lastFileRevealRequestId,
          source,
          ...(options.bankId ? { bankId: options.bankId } : {}),
          ...(options.filename ? { filename: options.filename } : {}),
        }

        set((state) => {
          const current = state.byThread[threadKey] ?? EMPTY_THREAD_PANEL
          // Replace standalone "files" explorer tab when opening a workspace file (explorer stays docked inside FilePreviewPanel)
          const baseSurfaces =
            source === "workspace"
              ? current.surfaces.filter((s) => s.kind !== "files")
              : current.surfaces
          const existingIdx = baseSurfaces.findIndex((s) => s.id === surfaceId)
          const nextSurfaces =
            existingIdx >= 0
              ? baseSurfaces.map((s, i) => (i === existingIdx ? nextSurface : s))
              : [...baseSurfaces, nextSurface]

          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                open: true,
                surfaces: nextSurfaces,
                activeSurfaceId: surfaceId,
              },
            },
          }
        })
      },

      retargetFileSurface: (threadKey, surfaceId, resolvedRelativePath) => {
        const normalized =
          resolvedRelativePath.replace(/\\/g, "/").replace(/\/+$/, "") || resolvedRelativePath
        const nextId: `file:${string}` = `file:${normalized}`
        if (nextId === surfaceId) return

        set((state) => {
          const current = state.byThread[threadKey]
          if (!current) return state
          const idx = current.surfaces.findIndex((s) => s.id === surfaceId)
          if (idx < 0) return state
          const sourceSurface = current.surfaces[idx]
          if (sourceSurface.kind !== "file") return state

          const existingTargetIdx = current.surfaces.findIndex((s) => s.id === nextId)
          const updatedSurface: RightPanelSurface = {
            ...sourceSurface,
            id: nextId,
            relativePath: normalized,
            revealRequestId: ++lastFileRevealRequestId,
          }

          const nextSurfaces =
            existingTargetIdx >= 0
              ? current.surfaces
                  .filter((_, i) => i !== idx)
                  .map((s) => (s.id === nextId ? updatedSurface : s))
              : current.surfaces.map((s, i) => (i === idx ? updatedSurface : s))

          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                ...current,
                surfaces: nextSurfaces,
                activeSurfaceId:
                  current.activeSurfaceId === surfaceId ? nextId : current.activeSurfaceId,
              },
            },
          }
        })
      },

      navigateFolder: (threadKey, surfaceId, relativePath, folderTrail, keepSource = false) => {
        set((state) => {
          const current = state.byThread[threadKey]
          if (!current) return state
          const index = current.surfaces.findIndex((s) => s.id === surfaceId)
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

          const source = current.surfaces[index]
          const existing = current.surfaces.some((s, i) => i !== index && s.id === target.id)
          const surfaces = current.surfaces.flatMap((s, i) => {
            if (i === index) {
              const kept = keepSource ? [source] : []
              return existing ? kept : [...kept, target]
            }
            if (s.id === target.id && existing) {
              return [target]
            }
            return !existing && target.kind === "file" && s.kind === "files" ? [] : [s]
          })

          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                open: true,
                surfaces,
                activeSurfaceId: target.id,
              },
            },
          }
        })
      },

      toggleSurface: (threadKey, surface) => {
        const current = get().byThread[threadKey] ?? EMPTY_THREAD_PANEL
        const active = current.surfaces.find((s) => s.id === current.activeSurfaceId)
        const isFilesToggleActive =
          surface.kind === "files" &&
          current.open &&
          (active?.kind === "files" ||
            (active?.kind === "file" && (active.source ?? "workspace") === "workspace"))

        if (isFilesToggleActive || (current.open && current.activeSurfaceId === surface.id)) {
          get().setOpen(threadKey, false)
        } else {
          get().openSurface(threadKey, surface)
        }
      },

      activateSurface: (threadKey, surfaceId) => {
        set((state) => {
          const current = state.byThread[threadKey] ?? EMPTY_THREAD_PANEL
          if (!current.surfaces.some((s) => s.id === surfaceId)) return state
          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                ...current,
                open: true,
                activeSurfaceId: surfaceId,
              },
            },
          }
        })
      },

      closeSurface: (threadKey, surfaceId) => {
        set((state) => {
          const current = state.byThread[threadKey]
          if (!current) return state
          const idx = current.surfaces.findIndex((s) => s.id === surfaceId)
          if (idx === -1) return state

          const nextSurfaces = current.surfaces.filter((s) => s.id !== surfaceId)
          let nextActive = current.activeSurfaceId
          if (current.activeSurfaceId === surfaceId) {
            if (nextSurfaces.length === 0) {
              nextActive = null
            } else {
              const fallbackIdx = Math.min(idx, nextSurfaces.length - 1)
              nextActive = nextSurfaces[fallbackIdx].id
            }
          }

          const nextDirty = { ...state.dirtySurfaceIds }
          delete nextDirty[surfaceId]

          return {
            dirtySurfaceIds: nextDirty,
            byThread: {
              ...state.byThread,
              [threadKey]: {
                open: nextSurfaces.length > 0 ? current.open : false,
                surfaces: nextSurfaces,
                activeSurfaceId: nextActive,
              },
            },
          }
        })
      },

      closeOtherSurfaces: (threadKey, surfaceId) => {
        set((state) => {
          const current = state.byThread[threadKey]
          if (!current) return state
          const keep = current.surfaces.find((s) => s.id === surfaceId)
          if (!keep) return state
          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                open: true,
                surfaces: [keep],
                activeSurfaceId: keep.id,
              },
            },
          }
        })
      },

      closeSurfacesToRight: (threadKey, surfaceId) => {
        set((state) => {
          const current = state.byThread[threadKey]
          if (!current) return state
          const idx = current.surfaces.findIndex((s) => s.id === surfaceId)
          if (idx === -1 || idx === current.surfaces.length - 1) return state
          const nextSurfaces = current.surfaces.slice(0, idx + 1)
          const activeStillPresent = nextSurfaces.some((s) => s.id === current.activeSurfaceId)
          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                ...current,
                surfaces: nextSurfaces,
                activeSurfaceId: activeStillPresent
                  ? current.activeSurfaceId
                  : nextSurfaces[nextSurfaces.length - 1]?.id ?? null,
              },
            },
          }
        })
      },

      closeAllSurfaces: (threadKey) => {
        set((state) => {
          if (!state.byThread[threadKey]) return state
          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                open: false,
                surfaces: [],
                activeSurfaceId: null,
              },
            },
          }
        })
      },

      closeActiveSurface: (threadKey) => {
        const current = get().byThread[threadKey]
        if (!current || !current.open || !current.activeSurfaceId) return
        get().closeSurface(threadKey, current.activeSurfaceId)
      },

      reorderSurfaces: (threadKey, fromIndex, toIndex) => {
        if (fromIndex === toIndex) return
        set((state) => {
          const current = state.byThread[threadKey]
          if (!current) return state
          const list = [...current.surfaces]
          if (
            fromIndex < 0 ||
            fromIndex >= list.length ||
            toIndex < 0 ||
            toIndex >= list.length
          ) {
            return state
          }
          const [moved] = list.splice(fromIndex, 1)
          list.splice(toIndex, 0, moved)
          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                ...current,
                surfaces: list,
              },
            },
          }
        })
      },

      updateBankTabTitle: (bankId, bankName) => {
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
        })
      },

      setSurfaceDirty: (surfaceId, dirty) => {
        set((state) => {
          if (Boolean(state.dirtySurfaceIds[surfaceId]) === dirty) return state
          const next = { ...state.dirtySurfaceIds }
          if (dirty) next[surfaceId] = true
          else delete next[surfaceId]
          return { dirtySurfaceIds: next }
        })
      },

      setOpen: (threadKey, open) => {
        set((state) => {
          const current = state.byThread[threadKey] ?? EMPTY_THREAD_PANEL
          return {
            byThread: {
              ...state.byThread,
              [threadKey]: {
                ...current,
                open: open && current.surfaces.length > 0,
              },
            },
          }
        })
      },

      setPanelWidth: (width) => {
        const clamped = Math.min(Math.max(Math.round(width), 340), 1120)
        set({ panelWidth: clamped })
      },

      bumpRefreshTick: () => {
        set((state) => ({ refreshTick: state.refreshTick + 1 }))
      },
    }),
    {
      name: "inflo:right-panel:v1",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        byThread: state.byThread,
        panelWidth: state.panelWidth,
      }),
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
    case "file": {
      const parts = surface.relativePath.split(/[\\/]/).filter(Boolean)
      return parts[parts.length - 1] || surface.relativePath
    }
    case "html-preview":
      return surface.title || "HTML Preview"
  }
}
