import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Safely deletes a directory tree without EVER traversing into symlinks or Windows junctions.
 * Works around Next.js 15's `.next` cleaner following Windows symlinks inside
 * `.next/standalone/node_modules/*` back into `node_modules/.pnpm/*`.
 */
export function removeTreeWithoutFollowingLinks(targetPath) {
  let lstat
  try {
    lstat = fs.lstatSync(targetPath)
  } catch {
    return
  }

  if (lstat.isSymbolicLink()) {
    try {
      fs.unlinkSync(targetPath)
    } catch {
      fs.rmdirSync(targetPath)
    }
    return
  }

  if (lstat.isDirectory()) {
    for (const entry of fs.readdirSync(targetPath)) {
      removeTreeWithoutFollowingLinks(path.join(targetPath, entry))
    }
    fs.rmdirSync(targetPath)
    return
  }

  fs.unlinkSync(targetPath)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const standaloneDir = path.join(process.cwd(), ".next", "standalone")
  if (fs.existsSync(standaloneDir)) {
    removeTreeWithoutFollowingLinks(standaloneDir)
    console.log("[clean-standalone-links] Safely removed .next/standalone symlinks before build")
  }
}
