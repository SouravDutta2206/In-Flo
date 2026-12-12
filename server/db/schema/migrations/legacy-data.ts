import fs from "node:fs"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { v4 as uuidv4 } from "uuid"
import type { MessagePart } from "@/shared/contracts/chat/messages"
import { getDataDir, getDefaultWorkspaceFallback } from "@/server/db/core/database-paths"
import { normalizeProviderId, nowIso } from "@/server/db/core/serialization"
import { runInTransaction } from "@/server/db/core/transactions"
import { stmt } from "@/server/db/core/statements"
export function migrateLegacyData(db: DatabaseSync): void {
  if (stmt(db, "SELECT value FROM app_settings WHERE key = 'legacy_migrated'").get()) return
  const dataDir = getDataDir()
  const now = nowIso()

  runInTransaction(db, () => {
    const legacyConfigPath = path.join(dataDir, "app_config.json")
    if (fs.existsSync(legacyConfigPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(legacyConfigPath, "utf-8"))
        if (Array.isArray(raw)) {
          const upsert = stmt(
            db,
            `INSERT INTO providers (provider, api_key, models_json, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(provider) DO UPDATE SET
               api_key = CASE WHEN excluded.api_key != '' THEN excluded.api_key ELSE providers.api_key END,
               models_json = excluded.models_json, updated_at = excluded.updated_at`
          )
          for (const item of raw) {
            if (!item?.Provider) continue
            const models =
              typeof item.Models === "string"
                ? item.Models.split(",")
                    .map((m: string) => m.trim())
                    .filter(Boolean)
                : []
            upsert.run(
              normalizeProviderId(String(item.Provider)),
              typeof item.Key === "string" ? item.Key.trim() : "",
              JSON.stringify(models),
              now
            )
          }
        }
      } catch (err) {
        console.error("[In-Flo DB] Legacy config migration warning:", err)
      }
    }

    const legacyChatsDir = path.join(dataDir, "chats")
    if (fs.existsSync(legacyChatsDir)) {
      try {
        const files = fs.readdirSync(legacyChatsDir).filter((f) => f.endsWith(".json"))
        const insertThread = stmt(
          db,
          "INSERT OR IGNORE INTO threads (id, title, workspace_path, model, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        )
        const insertMsg = stmt(
          db,
          "INSERT OR IGNORE INTO messages (id, thread_id, role, content, parts_json, sources_json, model, provider, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        const fallbackWorkspace = getDefaultWorkspaceFallback()

        for (const file of files) {
          try {
            const chat = JSON.parse(fs.readFileSync(path.join(legacyChatsDir, file), "utf-8"))
            if (!chat?.id) continue
            insertThread.run(
              String(chat.id),
              String(chat.title || "Imported Chat"),
              fallbackWorkspace,
              chat.model ? String(chat.model) : null,
              null,
              String(chat.createdAt || now),
              String(chat.updatedAt || now)
            )
            if (Array.isArray(chat.messages)) {
              for (const m of chat.messages) {
                const parts: MessagePart[] = []
                if (m.thinking)
                  parts.push({
                    type: "thinking",
                    text: String(m.thinking),
                    durationMs: typeof m.thinkingDuration === "number" ? m.thinkingDuration : undefined,
                  })
                if (m.isResearch)
                  parts.push({
                    type: "research",
                    phase: m.researchStatus || "complete",
                    planMd: m.researchPlan || undefined,
                    notesMd: m.researchNotes || undefined,
                  })
                const textContent = String(m.researchReport || m.content || "")
                if (textContent) parts.push({ type: "text", text: textContent })
                insertMsg.run(
                  String(m.id || uuidv4()),
                  String(chat.id),
                  String(m.role || "user"),
                  textContent,
                  JSON.stringify(parts),
                  m.sources ? JSON.stringify(m.sources) : null,
                  m.model ? String(m.model) : null,
                  m.provider ? normalizeProviderId(String(m.provider)) : null,
                  typeof m.duration === "number" ? m.duration : null,
                  String(m.createdAt || now)
                )
              }
            }
          } catch (err) {
            console.error(`[In-Flo DB] Failed migrating chat ${file}:`, err)
          }
        }
      } catch (err) {
        console.error("[In-Flo DB] Legacy chats migration warning:", err)
      }
    }

    stmt(db, "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('legacy_migrated', ?)").run(now)
  })
}
