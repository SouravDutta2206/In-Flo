import fsp from "node:fs/promises"
import path from "node:path"
import { Type } from "typebox"
import type { AgentTool } from "@/server/agent/engine"
import { readImageAttachmentBytes } from "@/server/attachments/attachment-sidecar"
import { isImageValidationError, normalizeUploadedImage } from "@/server/attachments/normalize-image"
import { getChatAttachmentMeta } from "@/server/db"
import { defineTool, textResult } from "@/server/tools/shared/helpers"
import { resolveWorkspacePath, toRelativePath } from "@/server/workspace/access/workspace-guard"
import { MAX_RAW_IMAGE_UPLOAD_BYTES } from "@/shared/contracts/attachments"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import { imageMimeTypeFromBytes, isSvgUpload } from "@/shared/documents/image-mime"

export interface CreateImageViewToolOptions {
  threadId: string
  ephemeral?: boolean
  ephemeralDraftId?: string | null
  space: WorkspaceSpace
  workspacePath: string | null
  modelSupportsImages: boolean
}

export function createImageViewTool(opts: CreateImageViewToolOptions): AgentTool {
  return defineTool({
    name: "view_image",
    label: "View Image",
    description:
      opts.space === "code"
        ? "Inspect a thread-attached image by file_id (e.g. an older omitted image from <attached_images>) or a raster image file inside the active workspace by path. Vision-capable models only."
        : "Inspect a thread-attached image by file_id (e.g. an older omitted image from <attached_images>). Vision-capable models only.",
    parameters: Type.Object({
      file_id: Type.Optional(
        Type.String({
          description: "Attachment file ID from <attached_images> or an omitted image placeholder.",
        })
      ),
      path: Type.Optional(
        Type.String({
          description: "Workspace-relative path to an image file (Code space only, e.g. public/logo.png).",
        })
      ),
    }),
    execute: async (_callId, params, signal) => {
      if (signal?.aborted) return textResult("Cancelled.", {}, true)
      if (!opts.modelSupportsImages) {
        return textResult(
          "The current model does not support image input. Switch to a vision-capable model to view images.",
          {},
          true
        )
      }

      const fileId = typeof params.file_id === "string" ? params.file_id.trim() : ""
      const rawPath = typeof params.path === "string" ? params.path.trim() : ""
      if (!fileId && !rawPath) {
        return textResult("Provide either file_id (thread attachment) or path (workspace image).", {}, true)
      }
      if (fileId && rawPath) {
        return textResult("Provide either file_id or path, not both.", {}, true)
      }

      if (fileId) {
        const meta = getChatAttachmentMeta(fileId)
        const owned = opts.ephemeral
          ? Boolean(
              meta &&
              meta.threadId === null &&
              (opts.ephemeralDraftId ? meta.draftId === opts.ephemeralDraftId : meta.draftId === null)
            )
          : Boolean(meta && meta.threadId === opts.threadId)
        if (!meta || !owned || meta.kind !== "image" || !meta.storageExt) {
          return textResult(`Image attachment "${fileId}" was not found in this thread.`, {}, true)
        }
        const bytes = readImageAttachmentBytes(meta.id, meta.storageExt)
        if (!bytes) {
          return textResult(`Image attachment "${meta.name}" is no longer available on disk.`, {}, true)
        }
        const mimeType = imageMimeTypeFromBytes(bytes)
        if (!mimeType) {
          return textResult(`Image attachment "${meta.name}" is corrupted or unreadable.`, {}, true)
        }
        const dims = meta.width && meta.height ? `${meta.width}x${meta.height}, ` : ""
        return {
          content: [
            { type: "text", text: `Loaded attached image "${meta.name}" (${dims}${mimeType}).` },
            { type: "image", mimeType, data: bytes.toString("base64") },
          ],
          details: { fileId: meta.id, name: meta.name, width: meta.width, height: meta.height, mimeType },
        }
      }

      if (opts.space !== "code" || !opts.workspacePath) {
        return textResult("Reading workspace image paths is only available in Code space.", {}, true)
      }
      let absPath: string
      try {
        absPath = resolveWorkspacePath(opts.workspacePath, rawPath)
      } catch (err) {
        return textResult(err instanceof Error ? err.message : "Invalid workspace path.", {}, true)
      }
      const relPath = toRelativePath(opts.workspacePath, absPath)
      const filename = path.basename(absPath)
      if (isSvgUpload({ name: filename })) {
        return textResult(
          `"${relPath}" is an SVG (text XML). Use read_file to inspect SVG source instead of view_image.`,
          {},
          true
        )
      }
      let stat
      try {
        stat = await fsp.stat(absPath)
      } catch {
        return textResult(`Workspace image not found: ${relPath}`, {}, true)
      }
      if (!stat.isFile()) {
        return textResult(`Path is not a file: ${relPath}`, {}, true)
      }
      if (stat.size > MAX_RAW_IMAGE_UPLOAD_BYTES) {
        return textResult(`Image "${relPath}" exceeds the 20 MB size limit.`, {}, true)
      }
      try {
        const rawBytes = await fsp.readFile(absPath)
        if (signal?.aborted) return textResult("Cancelled.", {}, true)
        const normalized = await normalizeUploadedImage(rawBytes, filename)
        return {
          content: [
            {
              type: "text",
              text: `Loaded workspace image "${relPath}" (${normalized.width}x${normalized.height}, ${normalized.mimeType}).`,
            },
            { type: "image", mimeType: normalized.mimeType, data: normalized.buffer.toString("base64") },
          ],
          details: {
            path: relPath,
            width: normalized.width,
            height: normalized.height,
            mimeType: normalized.mimeType,
          },
        }
      } catch (err) {
        const msg = isImageValidationError(err)
          ? err.message
          : err instanceof Error
            ? err.message
            : "Failed to read workspace image."
        return textResult(msg, {}, true)
      }
    },
  })
}
