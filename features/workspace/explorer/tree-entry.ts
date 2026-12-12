export interface TreeEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
  size?: number
  ext?: string
  ignored?: boolean
}

export interface FlattenedRow {
  /** Path key of the node (for flattened chains, the deepest directory path). */
  path: string
  /** All directory paths collapsed into this chain (top-down). */
  chainPaths: string[]
  /** Display name (e.g., "app/api/workspace" for single-child dir chains). */
  label: string
  type: "dir" | "file"
  depth: number
  ignored: boolean
  size?: number
  parentPath: string
}

export interface ContextMenuState {
  x: number
  y: number
  path: string
  type: "dir" | "file"
}
