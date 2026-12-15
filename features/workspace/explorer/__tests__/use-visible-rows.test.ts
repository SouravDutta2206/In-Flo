import test from "node:test"
import assert from "node:assert/strict"
import {
  expandDirectoryChainPaths,
  flattenVisibleRows,
  type TreeEntry,
} from "@/features/workspace/explorer/explorer-model"

const dir = (relativePath: string, ignored = false): TreeEntry => ({
  name: relativePath.split("/").pop() ?? relativePath,
  relativePath,
  type: "dir",
  ignored,
})

const file = (relativePath: string, ignored = false): TreeEntry => ({
  name: relativePath.split("/").pop() ?? relativePath,
  relativePath,
  type: "file",
  ignored,
})

test("flattens single-child non-ignored directory chains and reveals children when expanded", () => {
  const childrenByDir: Record<string, TreeEntry[]> = {
    "": [dir("src"), file("README.md")],
    src: [dir("src/app")],
    "src/app": [file("src/app/page.tsx")],
  }

  const collapsed = flattenVisibleRows({ childrenByDir, expandedDirs: {} })
  assert.deepEqual(
    collapsed.rows.map((r) => ({ path: r.path, label: r.label, depth: r.depth, chainPaths: r.chainPaths })),
    [
      { path: "src/app", label: "src/app", depth: 0, chainPaths: ["src", "src/app"] },
      { path: "README.md", label: "README.md", depth: 0, chainPaths: [] },
    ]
  )
  assert.deepEqual(collapsed.expandableDirPaths, ["src/app"])

  const expanded = flattenVisibleRows({ childrenByDir, expandedDirs: { "src/app": true } })
  assert.deepEqual(
    expanded.rows.map((r) => ({ path: r.path, depth: r.depth, parentPath: r.parentPath })),
    [
      { path: "src/app", depth: 0, parentPath: "" },
      { path: "src/app/page.tsx", depth: 1, parentPath: "src/app" },
      { path: "README.md", depth: 0, parentPath: "" },
    ]
  )
})

test("keeps ignored directories separate and excludes them from expandableDirPaths", () => {
  const childrenByDir: Record<string, TreeEntry[]> = {
    "": [dir("node_modules", true), dir("src")],
    node_modules: [dir("node_modules/pkg", true)],
    src: [file("src/index.ts")],
  }

  const result = flattenVisibleRows({ childrenByDir, expandedDirs: { node_modules: true } })
  assert.deepEqual(result.expandableDirPaths, ["src"])
  assert.deepEqual(
    result.rows.map((r) => ({ path: r.path, ignored: r.ignored, depth: r.depth })),
    [
      { path: "node_modules", ignored: true, depth: 0 },
      { path: "node_modules/pkg", ignored: true, depth: 1 },
      { path: "src", ignored: false, depth: 0 },
    ]
  )
})

test("expandDirectoryChainPaths expands compacted single-child directory chains", () => {
  const childrenByDir: Record<string, TreeEntry[]> = {
    "": [dir("foo"), dir("node_modules", true)],
    foo: [dir("foo/bar")],
    "foo/bar": [file("foo/bar/index.ts")],
    node_modules: [dir("node_modules/pkg", true)],
  }

  assert.deepEqual(expandDirectoryChainPaths("foo", childrenByDir), ["foo", "foo/bar"])
  assert.deepEqual(expandDirectoryChainPaths("foo/bar", childrenByDir), ["foo", "foo/bar"])
  assert.deepEqual(expandDirectoryChainPaths("node_modules", childrenByDir), ["node_modules"])
})
