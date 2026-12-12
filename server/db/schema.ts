import fs from "node:fs"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { v4 as uuidv4 } from "uuid"
import type { AgentAuthDriverKind, AgentKind, MessagePart } from "@/types/agent"
import {
  getDataDir,
  getDefaultWorkspaceFallback,
  normalizeProviderId,
  nowIso,
  runInTransaction,
  safeJsonParse,
  stmt,
} from "./connection"

export const PRESET_EXTERNAL_AGENTS: Array<{
  id: string
  name: string
  kind: Exclude<AgentKind, "builtin">
  command: string
  args: string[]
  authDriver: AgentAuthDriverKind
  authMethodId: string | null
  icon: string
}> = [
  { id: "acp:antigravity", name: "Antigravity", kind: "acp", command: "agy", args: ["acp"], authDriver: "antigravity", authMethodId: "oauth-personal", icon: "google" },
  { id: "acp:codex", name: "Codex", kind: "acp", command: "npx", args: ["-y", "@agentclientprotocol/codex-acp"], authDriver: "codex_cli", authMethodId: "chatgpt", icon: "openai" },
  { id: "acp:claude", name: "Claude Code", kind: "acp", command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp"], authDriver: "claude", authMethodId: "claudeai", icon: "anthropic" },
  { id: "acp:opencode", name: "OpenCode", kind: "acp", command: "opencode", args: ["acp"], authDriver: "opencode", authMethodId: null, icon: "generic" },
]

function ensureColumns(
  db: DatabaseSync,
  table: string,
  columns: ReadonlyArray<readonly [name: string, definition: string]>
): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
  )
  for (const [name, definition] of columns) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition};`)
  }
}

export function initializeDatabase(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS providers (
      provider TEXT PRIMARY KEY, api_key TEXT NOT NULL DEFAULT '',
      models_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE,
      pinned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, space TEXT NOT NULL DEFAULT 'chat',
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL, workspace_path TEXT,
      selected_bank_ids_json TEXT NOT NULL DEFAULT '[]', pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0, model TEXT, provider TEXT,
      active_agent_id TEXT NOT NULL DEFAULT 'builtin', parent_thread_id TEXT,
      context_cleared_after_ordinal INTEGER NOT NULL DEFAULT 0, queue_held INTEGER NOT NULL DEFAULT 0,
      last_edited_branch TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, parts_json TEXT NOT NULL DEFAULT '[]',
      sources_json TEXT, model TEXT, provider TEXT, run_id TEXT, agent_id TEXT,
      rolled_back INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_thread_created ON messages(thread_id, created_at);

    CREATE TABLE IF NOT EXISTS document_banks (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS document_files (
      id TEXT PRIMARY KEY, bank_id TEXT REFERENCES document_banks(id) ON DELETE CASCADE,
      thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE, name TEXT NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0, chunks INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT, original_pdf BLOB, uploaded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_doc_files_bank_name ON document_files(bank_id, name);
    CREATE INDEX IF NOT EXISTS idx_doc_files_thread_name ON document_files(thread_id, name);

    CREATE TABLE IF NOT EXISTS document_chunks (
      id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES document_files(id) ON DELETE CASCADE,
      bank_id TEXT, thread_id TEXT, filename TEXT NOT NULL, page INTEGER NOT NULL DEFAULT 1,
      chunk_index INTEGER NOT NULL, content TEXT NOT NULL, embedding BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_bank ON document_chunks(bank_id);
    CREATE INDEX IF NOT EXISTS idx_chunks_thread ON document_chunks(thread_id);
    CREATE INDEX IF NOT EXISTS idx_chunks_file_position ON document_chunks(file_id, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_chunks_bank_filename ON document_chunks(bank_id, filename);

    CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5(
      content, filename, content='document_chunks', content_rowid='rowid', tokenize='porter unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS trg_document_chunks_ai AFTER INSERT ON document_chunks BEGIN
      INSERT INTO document_chunks_fts(rowid, content, filename) VALUES (new.rowid, new.content, new.filename);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_document_chunks_ad AFTER DELETE ON document_chunks BEGIN
      INSERT INTO document_chunks_fts(document_chunks_fts, rowid, content, filename)
      VALUES ('delete', old.rowid, old.content, old.filename);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_document_chunks_au AFTER UPDATE ON document_chunks BEGIN
      INSERT INTO document_chunks_fts(document_chunks_fts, rowid, content, filename)
      VALUES ('delete', old.rowid, old.content, old.filename);
      INSERT INTO document_chunks_fts(rowid, content, filename) VALUES (new.rowid, new.content, new.filename);
    END;

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      thread_id UNINDEXED, message_id UNINDEXED, thread_title, content
    );

    CREATE TABLE IF NOT EXISTS external_agents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'acp',
      command TEXT NOT NULL, args_json TEXT NOT NULL DEFAULT '[]', env_json TEXT NOT NULL DEFAULT '{}',
      secret_env_keys_json TEXT NOT NULL DEFAULT '[]', auth_driver TEXT NOT NULL DEFAULT 'opencode',
      auth_method_id TEXT, auth_config_json TEXT NOT NULL DEFAULT '{}', auth_status_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, is_preset INTEGER NOT NULL DEFAULT 0, icon TEXT,
      default_model TEXT, capabilities_cache_json TEXT, last_probed_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL, driver_kind TEXT NOT NULL, native_session_id TEXT, workspace_path TEXT,
      status TEXT NOT NULL DEFAULT 'idle', last_synced_message_id TEXT,
      last_synced_run_ordinal INTEGER NOT NULL DEFAULT 0, negotiated_capabilities_json TEXT,
      config_options_json TEXT, context_usage_json TEXT, builtin_transcript_json TEXT,
      builtin_system_date TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(thread_id, agent_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_thread ON agent_sessions(thread_id);

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, parent_run_id TEXT, agent_id TEXT NOT NULL, provider TEXT NOT NULL,
      model TEXT NOT NULL, status TEXT NOT NULL, user_message_id TEXT, assistant_message_id TEXT,
      agent_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      error_message TEXT, started_at TEXT, completed_at TEXT, created_at TEXT NOT NULL,
      UNIQUE(thread_id, ordinal)
    );
    CREATE INDEX IF NOT EXISTS idx_runs_thread_ordinal ON runs(thread_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

    CREATE TABLE IF NOT EXISTS context_handoffs (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      target_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      from_agent_ids_json TEXT NOT NULL DEFAULT '[]',
      to_agent_session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      strategy TEXT NOT NULL, covered_from_ordinal INTEGER NOT NULL, covered_to_ordinal INTEGER NOT NULL,
      selected_message_ids_json TEXT NOT NULL DEFAULT '[]', omitted_message_ids_json TEXT NOT NULL DEFAULT '[]',
      rendered_text TEXT NOT NULL, delivery_status TEXT NOT NULL DEFAULT 'pending',
      delivery_native_session_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_handoffs_thread_session ON context_handoffs(thread_id, to_agent_session_id);

    CREATE TABLE IF NOT EXISTS queued_messages (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      content TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]', target_agent_id TEXT,
      target_provider TEXT, target_model TEXT, config_overrides_json TEXT,
      position INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_queued_messages_thread ON queued_messages(thread_id, status, position);

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, run_ordinal INTEGER NOT NULL,
      workspace_path TEXT NOT NULL, git_ref_before TEXT, git_ref_after TEXT,
      files_changed_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_checkpoints_thread_ordinal ON checkpoints(thread_id, run_ordinal);

    CREATE TABLE IF NOT EXISTS thread_compactions (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL DEFAULT 'builtin', compacted_through_message_id TEXT NOT NULL,
      compacted_through_ordinal INTEGER NOT NULL, summary_text TEXT NOT NULL,
      estimated_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_compactions_thread ON thread_compactions(thread_id, created_at DESC);
  `)

  ensureColumns(db, "threads", [
    ["space", "TEXT NOT NULL DEFAULT 'chat'"],
    ["project_id", "TEXT REFERENCES projects(id) ON DELETE SET NULL"],
    ["selected_bank_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["pinned", "INTEGER NOT NULL DEFAULT 0"],
    ["archived", "INTEGER NOT NULL DEFAULT 0"],
    ["last_edited_branch", "TEXT"],
    ["active_agent_id", "TEXT NOT NULL DEFAULT 'builtin'"],
    ["parent_thread_id", "TEXT"],
    ["context_cleared_after_ordinal", "INTEGER NOT NULL DEFAULT 0"],
    ["queue_held", "INTEGER NOT NULL DEFAULT 0"],
  ])
  ensureColumns(db, "queued_messages", [
    ["config_overrides_json", "TEXT"],
    ["deep_research", "INTEGER NOT NULL DEFAULT 0"],
    ["web_search", "INTEGER NOT NULL DEFAULT 0"],
  ])
  ensureColumns(db, "messages", [
    ["run_id", "TEXT"],
    ["agent_id", "TEXT"],
    ["rolled_back", "INTEGER NOT NULL DEFAULT 0"],
  ])
  ensureColumns(db, "document_files", [
    ["content_hash", "TEXT"], ["original_pdf", "BLOB"], ["source_text", "TEXT"], ["draft_id", "TEXT"],
    ["index_version", "INTEGER NOT NULL DEFAULT 0"], ["embedding_model", "TEXT"],
  ])

  try {
    const chunkCount = (stmt(db, "SELECT COUNT(*) AS count FROM document_chunks").get() as { count: number }).count
    if (chunkCount > 0 && !stmt(db, "SELECT value FROM app_settings WHERE key = 'document_chunks_fts_seeded'").get()) {
      db.exec("INSERT INTO document_chunks_fts(document_chunks_fts) VALUES('rebuild');")
      stmt(db, "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('document_chunks_fts_seeded', '1')").run()
    }
  } catch (err) {
    console.warn("[In-Flo DB] document_chunks_fts backfill skipped:", err)
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_threads_space_updated ON threads(space, pinned DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);
    CREATE INDEX IF NOT EXISTS idx_messages_run ON messages(run_id);
  `)

  const projectCount = (stmt(db, "SELECT COUNT(*) AS count FROM projects").get() as { count: number }).count
  if (projectCount === 0) {
    const defaultRow = stmt(db, "SELECT value FROM app_settings WHERE key = 'default_workspace'").get() as { value: string } | undefined
    const rootPath = path.resolve(defaultRow?.value || getDefaultWorkspaceFallback())
    if (fs.existsSync(rootPath)) {
      const now = nowIso()
      stmt(db, "INSERT OR IGNORE INTO projects (id, name, root_path, pinned, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(
        uuidv4(), path.basename(rootPath) || rootPath, rootPath, now, now
      )
    }
  }

  seedPresetExternalAgents(db)
  migrateLegacyData(db)
  ensureFtsBackfilled(db)
  recoverOrphanedRunsOnBoot(db)
}

function ensureFtsBackfilled(db: DatabaseSync): void {
  try {
    if ((stmt(db, "SELECT COUNT(*) AS count FROM messages_fts").get() as { count: number }).count > 0) return
    if ((stmt(db, "SELECT COUNT(*) AS count FROM messages").get() as { count: number }).count === 0) return
    db.exec(`
      INSERT INTO messages_fts (thread_id, message_id, thread_title, content)
      SELECT m.thread_id, m.id, t.title, m.content
      FROM messages m JOIN threads t ON t.id = m.thread_id
      WHERE m.content != '';
    `)
  } catch (err) {
    console.warn("[In-Flo DB] FTS5 backfill skipped:", err)
  }
}

function seedPresetExternalAgents(db: DatabaseSync): void {
  const now = nowIso()
  const insert = stmt(
    db,
    `INSERT OR IGNORE INTO external_agents (
      id, name, kind, command, args_json, env_json, secret_env_keys_json,
      auth_driver, auth_method_id, auth_config_json, auth_status_json,
      enabled, is_preset, icon, default_model, capabilities_cache_json,
      last_probed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '{}', '[]', ?, ?, '{}', NULL, 0, 1, ?, NULL, NULL, NULL, ?, ?)`
  )
  for (const p of PRESET_EXTERNAL_AGENTS) {
    insert.run(p.id, p.name, p.kind, p.command, JSON.stringify(p.args), p.authDriver, p.authMethodId, p.icon, now, now)
  }
}

function migrateLegacyData(db: DatabaseSync): void {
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
            const models = typeof item.Models === "string"
              ? item.Models.split(",").map((m: string) => m.trim()).filter(Boolean)
              : []
            upsert.run(normalizeProviderId(String(item.Provider)), typeof item.Key === "string" ? item.Key.trim() : "", JSON.stringify(models), now)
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
        const insertThread = stmt(db, "INSERT OR IGNORE INTO threads (id, title, workspace_path, model, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        const insertMsg = stmt(db, "INSERT OR IGNORE INTO messages (id, thread_id, role, content, parts_json, sources_json, model, provider, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        const fallbackWorkspace = getDefaultWorkspaceFallback()

        for (const file of files) {
          try {
            const chat = JSON.parse(fs.readFileSync(path.join(legacyChatsDir, file), "utf-8"))
            if (!chat?.id) continue
            insertThread.run(String(chat.id), String(chat.title || "Imported Chat"), fallbackWorkspace, chat.model ? String(chat.model) : null, null, String(chat.createdAt || now), String(chat.updatedAt || now))
            if (Array.isArray(chat.messages)) {
              for (const m of chat.messages) {
                const parts: MessagePart[] = []
                if (m.thinking) parts.push({ type: "thinking", text: String(m.thinking), durationMs: typeof m.thinkingDuration === "number" ? m.thinkingDuration : undefined })
                if (m.isResearch) parts.push({ type: "research", phase: m.researchStatus || "complete", planMd: m.researchPlan || undefined, notesMd: m.researchNotes || undefined })
                const textContent = String(m.researchReport || m.content || "")
                if (textContent) parts.push({ type: "text", text: textContent })
                insertMsg.run(
                  String(m.id || uuidv4()), String(chat.id), String(m.role || "user"), textContent,
                  JSON.stringify(parts), m.sources ? JSON.stringify(m.sources) : null,
                  m.model ? String(m.model) : null, m.provider ? normalizeProviderId(String(m.provider)) : null,
                  typeof m.duration === "number" ? m.duration : null, String(m.createdAt || now)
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

function recoverOrphanedRunsOnBoot(db: DatabaseSync): void {
  const now = nowIso()
  try {
    runInTransaction(db, () => {
      stmt(
        db,
        `UPDATE runs SET status = 'interrupted', completed_at = COALESCE(completed_at, ?),
           error_message = COALESCE(error_message, 'Interrupted by app restart')
         WHERE status IN ('starting', 'running', 'waiting_input')`
      ).run(now)

      stmt(db, "UPDATE agent_sessions SET status = 'idle', updated_at = ? WHERE status = 'active'").run(now)
      stmt(db, "UPDATE queued_messages SET status = 'queued' WHERE status = 'dispatching'").run()
      stmt(db, "UPDATE threads SET queue_held = 1 WHERE id IN (SELECT DISTINCT thread_id FROM queued_messages WHERE status = 'queued')").run()

      const staleRows = stmt(
        db,
        `SELECT id, parts_json FROM messages WHERE role = 'assistant'
         AND (parts_json LIKE '%"running"%' OR parts_json LIKE '%"awaiting_approval"%' OR parts_json LIKE '%"pending"%')`
      ).all() as Array<{ id: string; parts_json: string }>

      if (staleRows.length > 0) {
        const updateParts = stmt(db, "UPDATE messages SET parts_json = ? WHERE id = ?")
        for (const row of staleRows) {
          const parsed = safeJsonParse<unknown>(row.parts_json, null)
          if (!Array.isArray(parsed)) continue
          let changed = false
          const cleaned = parsed.map((part: Record<string, unknown>) => {
            if (part?.type === "tool_call" && (part.status === "running" || part.status === "awaiting_approval")) {
              changed = true
              const next: Record<string, unknown> = { ...part, status: "error" }
              delete next.approvalId
              return next
            }
            if (part?.type === "ask_user" && part.status === "pending") {
              changed = true
              return { ...part, status: "answered", answers: Array.isArray(part.answers) ? part.answers : [] }
            }
            return part
          })
          if (changed) updateParts.run(JSON.stringify(cleaned), row.id)
        }
      }
    })
  } catch (err) {
    console.warn("[In-Flo DB] Startup crash recovery warning:", err)
  }
}
