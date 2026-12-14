import assert from "node:assert/strict"
import test from "node:test"
import {
  computeWorkspaceMatchIndices,
  scoreWorkspaceEntryMatch,
  type WorkspaceSearchCandidate,
} from "@/shared/workspace/workspace-file-search"

function file(relativePath: string): WorkspaceSearchCandidate {
  const name = relativePath.slice(relativePath.lastIndexOf("/") + 1)
  const lowerName = name.toLowerCase()
  const lastDot = lowerName.lastIndexOf(".")
  const ext = lastDot > 0 ? lowerName.slice(lastDot + 1) : ""
  return {
    lowerName,
    lowerPath: relativePath.toLowerCase(),
    type: "file",
    ext,
  }
}

function dir(relativePath: string): WorkspaceSearchCandidate {
  const name = relativePath.slice(relativePath.lastIndexOf("/") + 1)
  return {
    lowerName: name.toLowerCase(),
    lowerPath: relativePath.toLowerCase(),
    type: "dir",
  }
}

function rank(candidates: WorkspaceSearchCandidate[], query: string): string[] {
  return candidates
    .map((c) => ({ c, s: scoreWorkspaceEntryMatch(c, query) }))
    .filter((entry): entry is { c: WorkspaceSearchCandidate; s: number } => entry.s !== null)
    .sort((a, b) => a.s - b.s || a.c.lowerPath.localeCompare(b.c.lowerPath))
    .map((entry) => entry.c.lowerPath)
}

test("dot-prefixed extension queries rank exact extensions first and reject fuzzy noise", () => {
  const pool = [
    file("components/ui/tabs.tsx"),
    file("app/api/workspace/tree/route.ts"),
    file("shared/files/file-preview-formats.ts"),
    file("tests/e2e/file-viewers.spec.ts"),
    file("docs/sample.cts"),
    file("docs/sample.mts"),
    file("docs/sample.tsv"),
    file("a.b/tests/readme.md"),
    file("docs/sample.py"),
    file("docs/sample.ipynb"),
    file("docs/sample.xml"),
    file("docs/sample.drawio.xml"),
    file(".env"),
    file(".env.example"),
    file(".gitignore"),
    dir(".github"),
  ]

  const dotTs = rank(pool, ".ts")
  // All exact .ts files come strictly before extension-prefix .tsx/.tsv files
  assert.deepEqual(dotTs.slice(0, 3), [
    "app/api/workspace/tree/route.ts",
    "tests/e2e/file-viewers.spec.ts",
    "shared/files/file-preview-formats.ts",
  ])
  assert.ok(dotTs.includes("components/ui/tabs.tsx"))
  assert.ok(dotTs.includes("docs/sample.tsv"))
  // Fuzzy subsequence noise is excluded
  assert.equal(dotTs.includes("docs/sample.cts"), false)
  assert.equal(dotTs.includes("docs/sample.mts"), false)
  assert.equal(dotTs.includes("a.b/tests/readme.md"), false)

  // .py does not match .ipynb via fuzzy subsequence
  assert.deepEqual(rank(pool, ".py"), ["docs/sample.py"])

  // .xml matches .xml and .drawio.xml, but not .env.example
  assert.deepEqual(rank(pool, ".xml"), ["docs/sample.xml", "docs/sample.drawio.xml"])

  // Compound extensions match directly
  assert.deepEqual(rank(pool, ".spec.ts"), ["tests/e2e/file-viewers.spec.ts"])
  assert.deepEqual(rank(pool, ".drawio.xml"), ["docs/sample.drawio.xml"])
  assert.deepEqual(rank(pool, ".drawio"), ["docs/sample.drawio.xml"])

  // Dotfiles still match exact and prefix queries
  assert.deepEqual(rank(pool, ".env"), [".env", ".env.example"])
  assert.deepEqual(rank(pool, ".git"), [".github", ".gitignore"])
})

test("wildcard globs and ext: filters match exact extensions and compound patterns", () => {
  const pool = [
    file("app/page.tsx"),
    file("app/api/workspace/tree/route.ts"),
    file("tests/e2e/file-viewers.spec.ts"),
    file("docs/sample.drawio.xml"),
    file("docs/sample.xml"),
    file("package.json"),
    file("tsconfig.json"),
    dir("folder.ts"),
  ]

  assert.deepEqual(rank(pool, "*.ts"), ["app/api/workspace/tree/route.ts", "tests/e2e/file-viewers.spec.ts"])
  assert.deepEqual(rank(pool, "*.TS"), ["app/api/workspace/tree/route.ts", "tests/e2e/file-viewers.spec.ts"])
  assert.deepEqual(rank(pool, "*.spec.ts"), ["tests/e2e/file-viewers.spec.ts"])
  assert.deepEqual(rank(pool, "*.drawio.xml"), ["docs/sample.drawio.xml"])
  assert.deepEqual(rank(pool, "*.{ts,tsx}"), [
    "app/page.tsx",
    "app/api/workspace/tree/route.ts",
    "tests/e2e/file-viewers.spec.ts",
  ])
  assert.deepEqual(rank(pool, "app/**/*.ts"), ["app/api/workspace/tree/route.ts"])
  assert.deepEqual(rank(pool, "ext:json"), ["package.json", "tsconfig.json"])
  assert.deepEqual(rank(pool, "ext:.spec.ts"), ["tests/e2e/file-viewers.spec.ts"])
  assert.deepEqual(rank(pool, "ext:ts"), [
    "app/api/workspace/tree/route.ts",
    "tests/e2e/file-viewers.spec.ts",
  ])
})

test("bare extension queries boost exact extension matches above boundary and fuzzy hits", () => {
  const pool = [
    file("tsconfig.json"),
    file("package.json"),
    file("src/my-ts-helper.js"),
    file("components/ui/tabs.tsx"),
    file("shared/files/file-preview-formats.ts"),
    file("docs/inventory.xlsx"),
    file("features/workspace/preview/viewers/xlsx-viewer.tsx"),
  ]

  const tsRanked = rank(pool, "ts")
  assert.equal(tsRanked[0], "tsconfig.json")
  assert.equal(tsRanked[1], "shared/files/file-preview-formats.ts")
  assert.ok(
    tsRanked.indexOf("shared/files/file-preview-formats.ts") < tsRanked.indexOf("src/my-ts-helper.js")
  )
  assert.ok(
    tsRanked.indexOf("shared/files/file-preview-formats.ts") < tsRanked.indexOf("components/ui/tabs.tsx")
  )

  const xlsxRanked = rank(pool, "xlsx")
  assert.deepEqual(xlsxRanked, ["features/workspace/preview/viewers/xlsx-viewer.tsx", "docs/inventory.xlsx"])
})

test("multi-term queries combine filename, path, and extension filters", () => {
  const pool = [
    file("features/workspace/preview/viewers/pdf-file-viewer.tsx"),
    file("features/workspace/preview/viewers/code-file-viewer.tsx"),
    file("features/workspace/preview/file-viewer-registry.tsx"),
    file("features/workspace/preview/__tests__/file-viewers.test.ts"),
    file("app/api/workspace/tree/route.ts"),
  ]

  assert.deepEqual(rank(pool, "viewer .tsx"), [
    "features/workspace/preview/viewers/pdf-file-viewer.tsx",
    "features/workspace/preview/file-viewer-registry.tsx",
    "features/workspace/preview/viewers/code-file-viewer.tsx",
  ])
  assert.deepEqual(rank(pool, "viewer *.ts"), ["features/workspace/preview/__tests__/file-viewers.test.ts"])
  assert.equal(rank(pool, "api ext:ts")[0], "app/api/workspace/tree/route.ts")
  assert.deepEqual(rank(pool, "route ext:ts"), ["app/api/workspace/tree/route.ts"])
  assert.deepEqual(rank(pool, "./app\\api\\workspace\\tree\\route.ts"), ["app/api/workspace/tree/route.ts"])
})

test("highlight indices cover extensions, globs, ext: filters, and multi-term queries", () => {
  assert.deepEqual(computeWorkspaceMatchIndices("route.ts", ".ts"), [5, 6, 7])
  assert.deepEqual(computeWorkspaceMatchIndices("route.ts", "*.ts"), [5, 6, 7])
  assert.deepEqual(computeWorkspaceMatchIndices("route.ts", "ext:ts"), [5, 6, 7])
  assert.deepEqual(computeWorkspaceMatchIndices("route.ts", "ts"), [6, 7])
  assert.deepEqual(computeWorkspaceMatchIndices("pdf-file-viewer.tsx", "pdf .tsx"), [0, 1, 2, 15, 16, 17, 18])
  // Pathological wildcard patterns stay linear and do not hang
  assert.equal(scoreWorkspaceEntryMatch(file("a".repeat(80) + ".ts"), "*".repeat(40) + "z"), null)
})
