import assert from "node:assert/strict"
import test from "node:test"
import {
  appendBrowsePathSegment,
  filterFilesystemBrowseEntries,
  getAddProjectInitialQuery,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
  resolvePastedPath,
  resolveProjectPathForDispatch,
  type FilesystemBrowseEntry,
} from "@/lib/filesystem-browse"

const entry = (name: string, root = "D:\\Projects\\"): FilesystemBrowseEntry => ({
  name,
  fullPath: `${root}${name}`,
})

test("getFilesystemBrowsePath live-splits directoryPath and filterQuery on Windows and POSIX", () => {
  const winDir = getFilesystemBrowsePath("D:\\Projects\\", "Win32", true)
  assert.equal(winDir.isBrowsing, true)
  assert.equal(winDir.directoryPath, "D:\\Projects\\")
  assert.equal(winDir.filterQuery, "")
  assert.equal(winDir.parentPath, "D:\\")
  assert.equal(winDir.canBrowseUp, true)

  const winTyping = getFilesystemBrowsePath("D:\\Projects\\In-", "Win32", true)
  assert.equal(winTyping.isBrowsing, true)
  assert.equal(winTyping.directoryPath, "D:\\Projects\\")
  assert.equal(winTyping.filterQuery, "In-")
  assert.equal(winTyping.parentPath, "D:\\")
  assert.equal(winTyping.canBrowseUp, true)

  const bareDrive = getFilesystemBrowsePath("D:", "Win32", true)
  assert.equal(bareDrive.isBrowsing, true)
  assert.equal(bareDrive.directoryPath, "D:\\")
  assert.equal(bareDrive.filterQuery, "")
  assert.equal(bareDrive.parentPath, null)
  assert.equal(bareDrive.canBrowseUp, false)

  const posixHome = getFilesystemBrowsePath("~/dev/app", "MacIntel", true)
  assert.equal(posixHome.isBrowsing, true)
  assert.equal(posixHome.directoryPath, "~/dev/")
  assert.equal(posixHome.filterQuery, "app")
  assert.equal(posixHome.parentPath, "~/")
  assert.equal(posixHome.canBrowseUp, true)
})

test("filterFilesystemBrowseEntries hides dotfiles until dot typed and ranks matches", () => {
  const entries = [
    entry(".git"),
    entry(".vscode"),
    entry("my-in-flo"),
    entry("In-Flo"),
    entry("inflo-docs"),
    entry("t3code"),
  ]

  const emptyFilter = filterFilesystemBrowseEntries(entries, "")
  assert.deepEqual(
    emptyFilter.visibleEntries.map((e) => e.name),
    ["my-in-flo", "In-Flo", "inflo-docs", "t3code"]
  )
  assert.equal(emptyFilter.exactEntry, null)

  const dotFilter = filterFilesystemBrowseEntries(entries, ".")
  assert.deepEqual(
    dotFilter.visibleEntries.map((e) => e.name),
    [".git", ".vscode"]
  )

  const ranked = filterFilesystemBrowseEntries(entries, "In-Flo")
  assert.equal(ranked.visibleEntries[0]?.name, "In-Flo")
  assert.equal(ranked.exactEntry?.name, "In-Flo")
})

test("getFilesystemBrowseTabCompletion completes single match or shared prefix", () => {
  assert.deepEqual(getFilesystemBrowseTabCompletion([entry("In-Flo"), entry("t3code")], "in"), {
    name: "In-Flo",
    isComplete: true,
  })

  assert.deepEqual(
    getFilesystemBrowseTabCompletion([entry("OpenSourced"), entry("OpenAI")], "op"),
    { name: "Open", isComplete: false }
  )

  assert.equal(
    getFilesystemBrowseTabCompletion([entry("Open"), entry("Opal")], "Op"),
    null
  )

  assert.equal(getFilesystemBrowseTabCompletion([entry("t3code")], "tcd"), null)
})

test("appendBrowsePathSegment and getAddProjectInitialQuery preserve trailing separators", () => {
  assert.equal(appendBrowsePathSegment("D:\\Projects\\", "In-Flo"), "D:\\Projects\\In-Flo\\")
  assert.equal(appendBrowsePathSegment("D:\\Projects\\In", "In-Flo"), "D:\\Projects\\In-Flo\\")
  assert.equal(appendBrowsePathSegment("~/", "dev"), "~/dev/")

  assert.equal(getAddProjectInitialQuery(""), "~/")
  assert.equal(getAddProjectInitialQuery("D:\\Projects"), "D:\\Projects\\")
  assert.equal(getAddProjectInitialQuery("D:\\Projects\\"), "D:\\Projects\\")
})

test("resolvePastedPath replaces existing path when pasting full or quoted path", () => {
  assert.equal(
    resolvePastedPath("D:\\Projects\\", 'D:\\Projects\\"C:\\Work\\My App"'),
    "C:\\Work\\My App"
  )
  assert.equal(
    resolvePastedPath("~/", "~/D:\\Projects\\In-Flo"),
    "D:\\Projects\\In-Flo"
  )
  assert.equal(
    resolvePastedPath("~/", "~/'/Users/dev/my app'"),
    "/Users/dev/my app"
  )
  // Normal single-character typing passes through untouched
  assert.equal(resolvePastedPath("D:\\Projects\\", "D:\\Projects\\t"), "D:\\Projects\\t")
})

test("resolveProjectPathForDispatch normalizes trailing slashes and relative paths", () => {
  assert.equal(
    resolveProjectPathForDispatch("D:\\Projects\\In-Flo\\", null, "Win32"),
    "D:\\Projects\\In-Flo"
  )
  assert.equal(
    resolveProjectPathForDispatch("./sub", "D:\\Projects\\In-Flo", "Win32"),
    "D:\\Projects\\In-Flo\\sub"
  )
  assert.equal(
    resolveProjectPathForDispatch("../t3code", "D:\\Projects\\In-Flo", "Win32"),
    "D:\\Projects\\t3code"
  )
})
