import fs from "node:fs"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { v4 as uuidv4 } from "uuid"
import { getDefaultWorkspaceFallback, nowIso, runInTransaction, stmt } from "@/server/db/core/primitives"
import { seedPresetExternalAgents } from "@/server/db/schema/seeds/external-agents"
import { migrateLegacyData } from "@/server/db/schema/migrations/legacy-data"
import { recoverOrphanedRunsOnBoot } from "@/server/db/schema/recover-orphaned-runs"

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

function extractLegacyMessageText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((block) =>
      block && typeof block === "object" && (block as { type?: unknown }).type === "text"
        ? [String((block as { text?: unknown }).text ?? "")]
        : []
    )
    .join("\n")
}

function migrateLegacyBuiltinTranscripts(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(agent_sessions)").all() as Array<{ name: string }>).map((c) => c.name)
  )
  if (!cols.has("builtin_transcript_json")) return

  const dateCol = cols.has("builtin_system_date") ? "builtin_system_date" : "NULL AS builtin_system_date"
  const legacySessions = db
    .prepare(
      `SELECT id, thread_id, last_synced_run_ordinal, builtin_transcript_json, ${dateCol}
       FROM agent_sessions
       WHERE builtin_transcript_json IS NOT NULL
         AND TRIM(builtin_transcript_json) != ''
         AND NOT EXISTS (
           SELECT 1 FROM agent_transcript_entries e
           WHERE e.thread_id = agent_sessions.thread_id AND e.session_id = agent_sessions.id
         )`
    )
    .all() as Array<{
    id: string
    thread_id: string
    last_synced_run_ordinal: number
    builtin_transcript_json: string
    builtin_system_date: string | null
  }>
  if (legacySessions.length === 0) return

  const insertEntry = db.prepare(
    `INSERT INTO agent_transcript_entries
       (id, thread_id, session_id, run_id, run_ordinal, message_id, sequence, entry_type, role, content_json, created_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?)`
  )

  runInTransaction(db, () => {
    const now = nowIso()
    for (const session of legacySessions) {
      let parsed: unknown
      try {
        parsed = JSON.parse(session.builtin_transcript_json)
      } catch {
        continue
      }
      if (!Array.isArray(parsed) || parsed.length === 0) continue

      const dialogueOrdinal = Math.max(1, Number(session.last_synced_run_ordinal || 0))
      let sequence = 0
      let sawSystemBaseline = false

      for (const raw of parsed) {
        if (!raw || typeof raw !== "object") continue
        const msg = raw as Record<string, unknown>
        const role = msg.role
        if (role === "system") {
          sequence += 1
          const content = extractLegacyMessageText(msg.content)
          const sections = msg.sections && typeof msg.sections === "object" ? msg.sections : undefined
          const toolsAdded = Array.isArray(msg.toolsAdded) ? msg.toolsAdded : undefined
          const toolsRemoved = Array.isArray(msg.toolsRemoved) ? msg.toolsRemoved : undefined
          if (!sawSystemBaseline) {
            sawSystemBaseline = true
            const systemDate =
              typeof msg.systemDate === "string" && msg.systemDate
                ? msg.systemDate
                : session.builtin_system_date || now.slice(0, 10)
            insertEntry.run(
              uuidv4(),
              session.thread_id,
              session.id,
              0,
              sequence,
              "system_baseline",
              "system",
              JSON.stringify({
                content,
                ...(sections ? { sections } : {}),
                ...(toolsAdded ? { toolsAdded } : {}),
                ...(toolsRemoved ? { toolsRemoved } : {}),
                systemDate,
              }),
              now
            )
          } else {
            insertEntry.run(
              uuidv4(),
              session.thread_id,
              session.id,
              dialogueOrdinal,
              sequence,
              "system_patch",
              "system",
              JSON.stringify({
                ...(content ? { content } : {}),
                ...(sections ? { sections } : {}),
                ...(toolsAdded ? { toolsAdded } : {}),
                ...(toolsRemoved ? { toolsRemoved } : {}),
              }),
              now
            )
          }
        } else if (role === "user") {
          sequence += 1
          const text = extractLegacyMessageText(msg.content)
          insertEntry.run(
            uuidv4(),
            session.thread_id,
            session.id,
            dialogueOrdinal,
            sequence,
            "user_input",
            "user",
            JSON.stringify({ userText: text, renderedText: text }),
            now
          )
        } else if (role === "assistant") {
          sequence += 1
          insertEntry.run(
            uuidv4(),
            session.thread_id,
            session.id,
            dialogueOrdinal,
            sequence,
            "assistant_message",
            "assistant",
            JSON.stringify({ message: msg }),
            now
          )
        } else if (role === "toolResult") {
          sequence += 1
          insertEntry.run(
            uuidv4(),
            session.thread_id,
            session.id,
            dialogueOrdinal,
            sequence,
            "tool_result",
            "toolResult",
            JSON.stringify({ message: msg }),
            now
          )
        }
      }
    }
  })
}

function dropColumnsIfPresent(db: DatabaseSync, table: string, columns: ReadonlyArray<string>): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
  )
  for (const name of columns) {
    if (existing.has(name)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${name};`)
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
      context_cleared_after_ordinal INTEGER NOT NULL DEFAULT 0,
      context_clear_ordinals_json TEXT NOT NULL DEFAULT '[]', queue_held INTEGER NOT NULL DEFAULT 0,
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
    CREATE INDEX IF NOT EXISTS idx_chunks_file_page_pos ON document_chunks(file_id, page, chunk_index);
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
      agent_id TEXT NOT NULL, driver_kind TEXT NOT NULL, native_session_id TEXT, delivered_attachments_json TEXT, workspace_path TEXT,
      status TEXT NOT NULL DEFAULT 'idle', last_synced_message_id TEXT,
      last_synced_run_ordinal INTEGER NOT NULL DEFAULT 0, negotiated_capabilities_json TEXT,
      config_options_json TEXT, context_usage_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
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
      failed_before_output INTEGER NOT NULL DEFAULT 0, error_message TEXT, started_at TEXT, completed_at TEXT, created_at TEXT NOT NULL,
      UNIQUE(thread_id, ordinal)
    );
    CREATE INDEX IF NOT EXISTS idx_runs_thread_ordinal ON runs(thread_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

    CREATE TABLE IF NOT EXISTS agent_transcript_entries (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      run_id TEXT, run_ordinal INTEGER NOT NULL DEFAULT 0, message_id TEXT,
      sequence INTEGER NOT NULL, entry_type TEXT NOT NULL, role TEXT NOT NULL,
      content_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_transcript_session_sequence
      ON agent_transcript_entries(thread_id, session_id, sequence);
    CREATE INDEX IF NOT EXISTS idx_transcript_thread_ordinal ON agent_transcript_entries(thread_id, run_ordinal);
    CREATE INDEX IF NOT EXISTS idx_transcript_run ON agent_transcript_entries(run_id);

    CREATE TABLE IF NOT EXISTS agent_request_usage (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
      run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
      run_ordinal INTEGER NOT NULL DEFAULT 0, request_sequence INTEGER NOT NULL DEFAULT 0,
      purpose TEXT NOT NULL, provider TEXT NOT NULL, requested_model TEXT NOT NULL, served_model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0, cache_miss_rate_usd REAL, stop_reason TEXT, prefix_hash TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_request_usage_thread_created ON agent_request_usage(thread_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_request_usage_run_sequence ON agent_request_usage(run_id, request_sequence);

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
      target_provider TEXT, target_model TEXT, config_overrides_json TEXT, submission_options_json TEXT,
      position INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_queued_messages_thread ON queued_messages(thread_id, status, position);
    CREATE INDEX IF NOT EXISTS idx_queued_messages_status_thread ON queued_messages(status, thread_id);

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
      transcript_entry_id TEXT REFERENCES agent_transcript_entries(id) ON DELETE CASCADE,
      compacted_through_ordinal INTEGER NOT NULL, summary_text TEXT NOT NULL,
      estimated_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_compactions_thread ON thread_compactions(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_thread_compactions_thread_agent ON thread_compactions(thread_id, agent_id, created_at DESC);
  `)

  ensureColumns(db, "agent_request_usage", [["cache_miss_rate_usd", "REAL"]])
  ensureColumns(db, "runs", [["failed_before_output", "INTEGER NOT NULL DEFAULT 0"]])
  ensureColumns(db, "agent_sessions", [["delivered_attachments_json", "TEXT"]])
  migrateLegacyBuiltinTranscripts(db)
  dropColumnsIfPresent(db, "agent_sessions", ["builtin_transcript_json", "builtin_system_date"])
  db.exec("DROP TABLE IF EXISTS chat_images;")
  stmt(db, "DELETE FROM app_settings WHERE key = 'idle_compaction_enabled'").run()
  ensureColumns(db, "thread_compactions", [
    ["transcript_entry_id", "TEXT REFERENCES agent_transcript_entries(id) ON DELETE CASCADE"],
  ])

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
    ["context_clear_ordinals_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["queue_held", "INTEGER NOT NULL DEFAULT 0"],
  ])
  db.exec(`
    UPDATE threads
    SET context_clear_ordinals_json = '[' || context_cleared_after_ordinal || ']'
    WHERE COALESCE(context_cleared_after_ordinal, 0) > 0
      AND (context_clear_ordinals_json IS NULL OR context_clear_ordinals_json = '' OR context_clear_ordinals_json = '[]');
  `)
  ensureColumns(db, "queued_messages", [
    ["files_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["config_overrides_json", "TEXT"],
    ["submission_options_json", "TEXT"],
    ["deep_research", "INTEGER NOT NULL DEFAULT 0"],
    ["web_search", "INTEGER NOT NULL DEFAULT 0"],
  ])
  ensureColumns(db, "messages", [
    ["run_id", "TEXT"],
    ["agent_id", "TEXT"],
    ["rolled_back", "INTEGER NOT NULL DEFAULT 0"],
  ])
  ensureColumns(db, "document_files", [
    ["kind", "TEXT NOT NULL DEFAULT 'document'"],
    ["mime_type", "TEXT"],
    ["size_bytes", "INTEGER NOT NULL DEFAULT 0"],
    ["width", "INTEGER"],
    ["height", "INTEGER"],
    ["content_hash", "TEXT"],
    ["original_pdf", "BLOB"],
    ["original_document", "BLOB"],
    ["source_text", "TEXT"],
    ["draft_id", "TEXT"],
    ["index_version", "INTEGER NOT NULL DEFAULT 0"],
    ["embedding_model", "TEXT"],
    ["attachment_state", "TEXT NOT NULL DEFAULT 'staged'"],
    ["storage_ext", "TEXT"],
    ["page_count", "INTEGER NOT NULL DEFAULT 0"],
    ["outline_json", "TEXT"],
  ])

  db.exec(`
    UPDATE document_files
    SET attachment_state = 'released'
    WHERE bank_id IS NULL AND storage_ext IS NULL AND attachment_state != 'released';
  `)

  try {
    const chunkCount = (stmt(db, "SELECT COUNT(*) AS count FROM document_chunks").get() as { count: number })
      .count
    if (
      chunkCount > 0 &&
      !stmt(db, "SELECT value FROM app_settings WHERE key = 'document_chunks_fts_seeded'").get()
    ) {
      db.exec("INSERT INTO document_chunks_fts(document_chunks_fts) VALUES('rebuild');")
      stmt(
        db,
        "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('document_chunks_fts_seeded', '1')"
      ).run()
    }
  } catch (err) {
    console.warn("[In-Flo DB] document_chunks_fts backfill skipped:", err)
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_threads_space_updated ON threads(space, pinned DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);
    CREATE INDEX IF NOT EXISTS idx_messages_run ON messages(run_id);
    CREATE INDEX IF NOT EXISTS idx_doc_files_draft_name ON document_files(draft_id, name) WHERE draft_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_document_files_thread_active ON document_files(thread_id, attachment_state) WHERE bank_id IS NULL;
  `)

  const projectCount = (stmt(db, "SELECT COUNT(*) AS count FROM projects").get() as { count: number }).count
  if (projectCount === 0) {
    const defaultRow = stmt(db, "SELECT value FROM app_settings WHERE key = 'default_workspace'").get() as
      { value: string } | undefined
    const rootPath = path.resolve(defaultRow?.value || getDefaultWorkspaceFallback())
    if (fs.existsSync(rootPath)) {
      const now = nowIso()
      stmt(
        db,
        "INSERT OR IGNORE INTO projects (id, name, root_path, pinned, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)"
      ).run(uuidv4(), path.basename(rootPath) || rootPath, rootPath, now, now)
    }
  }

  seedPresetExternalAgents(db)
  migrateLegacyData(db)
  try {
    if (
      (stmt(db, "SELECT COUNT(*) AS count FROM messages_fts").get() as { count: number }).count === 0 &&
      (stmt(db, "SELECT COUNT(*) AS count FROM messages").get() as { count: number }).count > 0
    ) {
      db.exec(`
        INSERT INTO messages_fts (thread_id, message_id, thread_title, content)
        SELECT m.thread_id, m.id, t.title, m.content
        FROM messages m JOIN threads t ON t.id = m.thread_id
        WHERE m.content != '';
      `)
    }
  } catch (err) {
    console.warn("[In-Flo DB] FTS5 backfill skipped:", err)
  }
  recoverOrphanedRunsOnBoot(db)
}
