import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { v4 as uuidv4 } from "uuid"
import type {
  AcpConfigOption,
  AgentAuthDriverKind,
  AgentAuthStatus,
  AgentCapabilities,
  AgentKind,
  AgentMessage,
  ApprovalPolicy,
  AppSettingsClient,
  CacheRetention,
  CheckpointSummary,
  DocumentBank,
  ExternalAgentConfig,
  MessagePart,
  Project,
  ProviderConfigClient,
  QueuedTurn,
  RunStatus,
  RunSummary,
  SourceItem,
  ThinkingLevel,
  Thread,
  ThreadSearchResult,
  ThreadUsageTelemetry,
  ToolGroup,
  UploadedFileContext,
  WorkspaceSpace,
} from "@/types/agent"

const DATA_DIR = process.env.INFLO_DATA_DIR
  ? path.resolve(process.env.INFLO_DATA_DIR)
  : path.join(process.cwd(), "data")
const DB_PATH = path.join(DATA_DIR, "inflo.db")

export function getDataDir(): string {
  return DATA_DIR
}

function getDefaultWorkspaceFallback(): string {
  return process.env.INFLO_DEFAULT_WORKSPACE
    ? path.resolve(process.env.INFLO_DEFAULT_WORKSPACE)
    : process.cwd()
}

const globalForDb = globalThis as unknown as {
  __infloDb?: DatabaseSync
  __infloMigrated?: boolean
  __infloRecovered?: boolean
}

export function getDb(): DatabaseSync {
  if (!globalForDb.__infloDb) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const db = new DatabaseSync(DB_PATH)
    db.exec("PRAGMA journal_mode = WAL;")
    db.exec("PRAGMA foreign_keys = ON;")
    initSchema(db)
    globalForDb.__infloDb = db
  }
  if (!globalForDb.__infloMigrated) {
    globalForDb.__infloMigrated = true
    migrateLegacyData(globalForDb.__infloDb)
  }
  if (!globalForDb.__infloRecovered) {
    globalForDb.__infloRecovered = true
    recoverOrphanedRunsOnBoot(globalForDb.__infloDb)
  }
  return globalForDb.__infloDb
}

function initSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS providers (
      provider TEXT PRIMARY KEY,
      api_key TEXT NOT NULL DEFAULT '',
      models_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root_path TEXT NOT NULL UNIQUE,
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      space TEXT NOT NULL DEFAULT 'chat',
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      workspace_path TEXT,
      selected_bank_ids_json TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      provider TEXT,
      last_edited_branch TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      parts_json TEXT NOT NULL DEFAULT '[]',
      sources_json TEXT,
      model TEXT,
      provider TEXT,
      duration_ms INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_thread_created
      ON messages(thread_id, created_at);

    CREATE TABLE IF NOT EXISTS document_banks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS document_files (
      id TEXT PRIMARY KEY,
      bank_id TEXT REFERENCES document_banks(id) ON DELETE CASCADE,
      thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0,
      chunks INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT,
      uploaded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS document_chunks (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL REFERENCES document_files(id) ON DELETE CASCADE,
      bank_id TEXT,
      thread_id TEXT,
      filename TEXT NOT NULL,
      page INTEGER NOT NULL DEFAULT 1,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      embedding BLOB NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chunks_bank ON document_chunks(bank_id);
    CREATE INDEX IF NOT EXISTS idx_chunks_thread ON document_chunks(thread_id);
    CREATE INDEX IF NOT EXISTS idx_chunks_file ON document_chunks(file_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5(
      content,
      filename,
      content='document_chunks',
      content_rowid='rowid',
      tokenize='porter unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS trg_document_chunks_ai AFTER INSERT ON document_chunks BEGIN
      INSERT INTO document_chunks_fts(rowid, content, filename)
      VALUES (new.rowid, new.content, new.filename);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_document_chunks_ad AFTER DELETE ON document_chunks BEGIN
      INSERT INTO document_chunks_fts(document_chunks_fts, rowid, content, filename)
      VALUES ('delete', old.rowid, old.content, old.filename);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_document_chunks_au AFTER UPDATE ON document_chunks BEGIN
      INSERT INTO document_chunks_fts(document_chunks_fts, rowid, content, filename)
      VALUES ('delete', old.rowid, old.content, old.filename);
      INSERT INTO document_chunks_fts(rowid, content, filename)
      VALUES (new.rowid, new.content, new.filename);
    END;

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      thread_id UNINDEXED,
      message_id UNINDEXED,
      thread_title,
      content
    );

    -- 1. Registered external agent definitions (seeded 4 presets)
    CREATE TABLE IF NOT EXISTS external_agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'acp',
      command TEXT NOT NULL,
      args_json TEXT NOT NULL DEFAULT '[]',
      env_json TEXT NOT NULL DEFAULT '{}',
      secret_env_keys_json TEXT NOT NULL DEFAULT '[]',
      auth_driver TEXT NOT NULL DEFAULT 'opencode',
      auth_method_id TEXT,
      auth_config_json TEXT NOT NULL DEFAULT '{}',
      auth_status_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      is_preset INTEGER NOT NULL DEFAULT 0,
      icon TEXT,
      default_model TEXT,
      capabilities_cache_json TEXT,
      last_probed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 2. Per-(thread, agent) persistent native session mapping
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      driver_kind TEXT NOT NULL,
      native_session_id TEXT,
      workspace_path TEXT,
      status TEXT NOT NULL DEFAULT 'idle',
      last_synced_message_id TEXT,
      last_synced_run_ordinal INTEGER NOT NULL DEFAULT 0,
      negotiated_capabilities_json TEXT,
      config_options_json TEXT,
      context_usage_json TEXT,
      builtin_transcript_json TEXT,
      builtin_system_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(thread_id, agent_id)
    );

    CREATE INDEX IF NOT EXISTS idx_agent_sessions_thread ON agent_sessions(thread_id);

    -- 3. Durable turn/run lifecycle records
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      parent_run_id TEXT,
      agent_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL,
      user_message_id TEXT,
      assistant_message_id TEXT,
      agent_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(thread_id, ordinal)
    );

    CREATE INDEX IF NOT EXISTS idx_runs_thread_ordinal ON runs(thread_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

    -- 4. Portable context handoff records & delivery tracking
    CREATE TABLE IF NOT EXISTS context_handoffs (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      target_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      from_agent_ids_json TEXT NOT NULL DEFAULT '[]',
      to_agent_session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      strategy TEXT NOT NULL,
      covered_from_ordinal INTEGER NOT NULL,
      covered_to_ordinal INTEGER NOT NULL,
      selected_message_ids_json TEXT NOT NULL DEFAULT '[]',
      omitted_message_ids_json TEXT NOT NULL DEFAULT '[]',
      rendered_text TEXT NOT NULL,
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      delivery_native_session_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_handoffs_thread_session
      ON context_handoffs(thread_id, to_agent_session_id);

    -- 5. Post-turn follow-up message queue
    CREATE TABLE IF NOT EXISTS queued_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      files_json TEXT NOT NULL DEFAULT '[]',
      target_agent_id TEXT,
      target_provider TEXT,
      target_model TEXT,
      config_overrides_json TEXT,
      position INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_queued_messages_thread
      ON queued_messages(thread_id, status, position);

    -- 6. Hidden Git ref workspace checkpoints per run
    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      run_ordinal INTEGER NOT NULL,
      workspace_path TEXT NOT NULL,
      git_ref_before TEXT,
      git_ref_after TEXT,
      files_changed_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_checkpoints_thread_ordinal
      ON checkpoints(thread_id, run_ordinal);

    -- 7. Built-in agent cross-turn compaction summary
    CREATE TABLE IF NOT EXISTS thread_compactions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL DEFAULT 'builtin',
      compacted_through_message_id TEXT NOT NULL,
      compacted_through_ordinal INTEGER NOT NULL,
      summary_text TEXT NOT NULL,
      estimated_tokens INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_thread_compactions_thread
      ON thread_compactions(thread_id, created_at DESC);
  `)

  migrateSchemaColumns(db)
  seedPresetExternalAgents(db)
  ensureFtsBackfilled(db)
}

function ensureFtsBackfilled(db: DatabaseSync) {
  try {
    const ftsCount = db.prepare("SELECT COUNT(*) as count FROM messages_fts").get() as { count: number }
    if (ftsCount.count > 0) return
    const msgCount = db.prepare("SELECT COUNT(*) as count FROM messages").get() as { count: number }
    if (msgCount.count === 0) return

    db.exec(`
      INSERT INTO messages_fts (thread_id, message_id, thread_title, content)
      SELECT m.thread_id, m.id, t.title, m.content
      FROM messages m
      JOIN threads t ON t.id = m.thread_id
      WHERE m.content != '';
    `)
  } catch (err) {
    console.warn("[In-Flo DB] FTS5 backfill skipped:", err)
  }
}

function migrateSchemaColumns(db: DatabaseSync) {
  const cols = db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>
  const existing = new Set(cols.map((c) => c.name))

  if (!existing.has("space")) {
    db.exec("ALTER TABLE threads ADD COLUMN space TEXT NOT NULL DEFAULT 'chat';")
  }
  if (!existing.has("project_id")) {
    db.exec("ALTER TABLE threads ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;")
  }
  if (!existing.has("selected_bank_ids_json")) {
    db.exec("ALTER TABLE threads ADD COLUMN selected_bank_ids_json TEXT NOT NULL DEFAULT '[]';")
  }
  if (!existing.has("pinned")) {
    db.exec("ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;")
  }
  if (!existing.has("archived")) {
    db.exec("ALTER TABLE threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;")
  }
  if (!existing.has("last_edited_branch")) {
    db.exec("ALTER TABLE threads ADD COLUMN last_edited_branch TEXT;")
  }
  if (!existing.has("active_agent_id")) {
    db.exec("ALTER TABLE threads ADD COLUMN active_agent_id TEXT NOT NULL DEFAULT 'builtin';")
  }
  if (!existing.has("parent_thread_id")) {
    db.exec("ALTER TABLE threads ADD COLUMN parent_thread_id TEXT;")
  }
  if (!existing.has("context_cleared_after_ordinal")) {
    db.exec("ALTER TABLE threads ADD COLUMN context_cleared_after_ordinal INTEGER NOT NULL DEFAULT 0;")
  }
  if (!existing.has("queue_held")) {
    db.exec("ALTER TABLE threads ADD COLUMN queue_held INTEGER NOT NULL DEFAULT 0;")
  }

  const queuedCols = db.prepare("PRAGMA table_info(queued_messages)").all() as Array<{ name: string }>
  if (!queuedCols.some((c) => c.name === "config_overrides_json")) {
    db.exec("ALTER TABLE queued_messages ADD COLUMN config_overrides_json TEXT;")
  }

  const msgCols = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>
  const existingMsgCols = new Set(msgCols.map((c) => c.name))
  if (!existingMsgCols.has("run_id")) {
    db.exec("ALTER TABLE messages ADD COLUMN run_id TEXT;")
  }
  if (!existingMsgCols.has("agent_id")) {
    db.exec("ALTER TABLE messages ADD COLUMN agent_id TEXT;")
  }
  if (!existingMsgCols.has("rolled_back")) {
    db.exec("ALTER TABLE messages ADD COLUMN rolled_back INTEGER NOT NULL DEFAULT 0;")
  }

  const docFileCols = db.prepare("PRAGMA table_info(document_files)").all() as Array<{ name: string }>
  if (!docFileCols.some((c) => c.name === "content_hash")) {
    db.exec("ALTER TABLE document_files ADD COLUMN content_hash TEXT;")
  }

  // One-time backfill for document_chunks_fts if chunks existed prior to FTS5 triggers
  try {
    const chunkCount = db.prepare("SELECT COUNT(*) as count FROM document_chunks").get() as {
      count: number
    }
    if (chunkCount.count > 0) {
      const ftsDone = db
        .prepare("SELECT value FROM app_settings WHERE key = 'document_chunks_fts_seeded'")
        .get() as { value: string } | undefined
      if (!ftsDone) {
        db.exec("INSERT INTO document_chunks_fts(document_chunks_fts) VALUES('rebuild');")
        db.prepare(
          "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('document_chunks_fts_seeded', '1')"
        ).run()
      }
    }
  } catch (err) {
    console.warn("[In-Flo DB] document_chunks_fts backfill skipped:", err)
  }

  db.exec("CREATE INDEX IF NOT EXISTS idx_threads_space_updated ON threads(space, pinned DESC, updated_at DESC);")
  db.exec("CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);")
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_run ON messages(run_id);")

  // Ensure at least one default project exists for Code space
  const projectCount = db.prepare("SELECT COUNT(*) as count FROM projects").get() as { count: number }
  if (projectCount.count === 0) {
    const defaultRow = db
      .prepare("SELECT value FROM app_settings WHERE key = 'default_workspace'")
      .get() as { value: string } | undefined
    const rootPath = path.resolve(defaultRow?.value || getDefaultWorkspaceFallback())
    if (fs.existsSync(rootPath)) {
      const now = new Date().toISOString()
      const name = path.basename(rootPath) || rootPath
      db.prepare(`
        INSERT OR IGNORE INTO projects (id, name, root_path, pinned, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?)
      `).run(uuidv4(), name, rootPath, now, now)
    }
  }
}

function normalizeProviderId(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (lower === "google gemini" || lower === "google") return "gemini"
  if (lower === "huggingface" || lower === "hugging face") return "huggingface"
  if (lower === "openrouter") return "openrouter"
  if (lower === "groq") return "groq"
  if (lower === "ollama") return "ollama"
  if (lower === "openai") return "openai"
  if (lower === "anthropic") return "anthropic"
  if (lower === "nvidia" || lower === "nvidia nim" || lower === "nim") return "nvidia"
  if (lower === "tavily") return "tavily"
  return lower
}

/**
 * Auto-migrate legacy /data/app_config.json and /data/chats/*.json into SQLite once.
 */
function migrateLegacyData(db: DatabaseSync) {
  const alreadyMigrated = db
    .prepare("SELECT value FROM app_settings WHERE key = 'legacy_migrated'")
    .get() as { value: string } | undefined

  if (alreadyMigrated) return

  const now = new Date().toISOString()

  // 1. Migrate legacy app_config.json
  const legacyConfigPath = path.join(DATA_DIR, "app_config.json")
  if (fs.existsSync(legacyConfigPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(legacyConfigPath, "utf-8"))
      if (Array.isArray(raw)) {
        const upsert = db.prepare(`
          INSERT INTO providers (provider, api_key, models_json, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(provider) DO UPDATE SET
            api_key = CASE WHEN excluded.api_key != '' THEN excluded.api_key ELSE providers.api_key END,
            models_json = excluded.models_json,
            updated_at = excluded.updated_at
        `)
        for (const item of raw) {
          if (!item?.Provider) continue
          const id = normalizeProviderId(String(item.Provider))
          const key = typeof item.Key === "string" ? item.Key.trim() : ""
          const models =
            typeof item.Models === "string"
              ? item.Models.split(",")
                  .map((m: string) => m.trim())
                  .filter(Boolean)
              : []
          upsert.run(id, key, JSON.stringify(models), now)
        }
      }
    } catch (err) {
      console.error("[In-Flo DB] Legacy config migration warning:", err)
    }
  }

  // 2. Migrate legacy data/chats/*.json
  const legacyChatsDir = path.join(DATA_DIR, "chats")
  if (fs.existsSync(legacyChatsDir)) {
    try {
      const files = fs.readdirSync(legacyChatsDir).filter((f) => f.endsWith(".json"))
      const insertThread = db.prepare(`
        INSERT OR IGNORE INTO threads (id, title, workspace_path, model, provider, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      const insertMsg = db.prepare(`
        INSERT OR IGNORE INTO messages (id, thread_id, role, content, parts_json, sources_json, model, provider, duration_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)

      for (const file of files) {
        try {
          const chat = JSON.parse(fs.readFileSync(path.join(legacyChatsDir, file), "utf-8"))
          if (!chat?.id) continue
          insertThread.run(
            String(chat.id),
            String(chat.title || "Imported Chat"),
            getDefaultWorkspaceFallback(),
            chat.model ? String(chat.model) : null,
            null,
            String(chat.createdAt || now),
            String(chat.updatedAt || now)
          )

          if (Array.isArray(chat.messages)) {
            for (const m of chat.messages) {
              const parts: MessagePart[] = []
              if (m.thinking) {
                parts.push({
                  type: "thinking",
                  text: String(m.thinking),
                  durationMs: typeof m.thinkingDuration === "number" ? m.thinkingDuration : undefined,
                })
              }
              if (m.isResearch) {
                parts.push({
                  type: "research",
                  phase: m.researchStatus || "complete",
                  planMd: m.researchPlan || undefined,
                  notesMd: m.researchNotes || undefined,
                })
              }
              const textContent = String(m.researchReport || m.content || "")
              if (textContent) {
                parts.push({ type: "text", text: textContent })
              }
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

  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('legacy_migrated', ?)").run(now)
}

// ── Settings & Provider Keys ──────────────────────────────────────────────

export const KNOWN_PROVIDERS = [
  "openrouter",
  "gemini",
  "groq",
  "nvidia",
  "anthropic",
  "openai",
  "ollama",
  "huggingface",
  "tavily",
] as const

function maskKey(key: string): string {
  if (!key) return ""
  if (key.length <= 8) return "••••••••"
  return `${key.slice(0, 4)}••••${key.slice(-4)}`
}

export function getSettingValue(key: string, fallback: string): string {
  const db = getDb()
  const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined
  return row ? row.value : fallback
}

export function setSettingValue(key: string, value: string): void {
  const db = getDb()
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").run(key, value)
}

export function getProviderApiKey(provider: string): string {
  const db = getDb()
  const norm = normalizeProviderId(provider)
  const row = db.prepare("SELECT api_key FROM providers WHERE provider = ?").get(norm) as
    | { api_key: string }
    | undefined
  return row?.api_key || ""
}

export function getAllProvidersRaw(): Array<{ provider: string; apiKey: string; models: string[] }> {
  const db = getDb()
  const rows = db.prepare("SELECT provider, api_key, models_json FROM providers").all() as Array<{
    provider: string
    api_key: string
    models_json: string
  }>
  const map = new Map<string, { apiKey: string; models: string[] }>()
  for (const row of rows) {
    let models: string[] = []
    try {
      models = JSON.parse(row.models_json || "[]")
    } catch {
      models = []
    }
    map.set(row.provider, { apiKey: row.api_key || "", models })
  }

  return KNOWN_PROVIDERS.map((p) => ({
    provider: p,
    apiKey: map.get(p)?.apiKey || "",
    models: map.get(p)?.models || [],
  }))
}

export function getClientSettings(): AppSettingsClient {
  const rawProviders = getAllProvidersRaw()
  const providers: ProviderConfigClient[] = rawProviders.map((p) => ({
    provider: p.provider,
    hasKey: Boolean(p.apiKey),
    keyPreview: maskKey(p.apiKey),
    models: p.models,
  }))

  let enabledToolGroups: ToolGroup[] = ["web", "documents", "coding"]
  try {
    const parsed = JSON.parse(getSettingValue("enabled_tool_groups", '["web","documents","coding"]'))
    if (Array.isArray(parsed)) enabledToolGroups = parsed
  } catch {
    // default
  }

  const approvalPolicy = getSettingValue("approval_policy", "ask") as ApprovalPolicy
  const thinkingLevel = getSettingValue("thinking_level", "medium") as ThinkingLevel
  const geminiFreeTier = getSettingValue("gemini_free_tier", "false") === "true"
  const nvidiaRateLimit = getSettingValue("nvidia_rate_limit", "false") === "true"
  const rawRetention = getSettingValue("cache_retention", "short")
  const cacheRetention: CacheRetention =
    rawRetention === "long" || rawRetention === "none" ? rawRetention : "short"
  const idleCompactionEnabled = getSettingValue("idle_compaction_enabled", "false") === "true"

  return {
    providers,
    activeModel: getSettingValue("active_model", ""),
    activeProvider: getSettingValue("active_provider", ""),
    thinkingLevel,
    geminiFreeTier,
    nvidiaRateLimit,
    defaultWorkspace: getSettingValue("default_workspace", getDefaultWorkspaceFallback()),
    approvalPolicy,
    enabledToolGroups,
    cacheRetention,
    idleCompactionEnabled,
  }
}

export function updateProviderSettings(input: {
  provider: string
  apiKey?: string
  clearKey?: boolean
  models?: string[]
}): void {
  const db = getDb()
  const norm = normalizeProviderId(input.provider)
  const existing = db
    .prepare("SELECT api_key, models_json FROM providers WHERE provider = ?")
    .get(norm) as { api_key: string; models_json: string } | undefined

  const nextKey = input.clearKey
    ? ""
    : input.apiKey !== undefined
      ? input.apiKey.trim()
      : existing?.api_key || ""

  const nextModels =
    input.models !== undefined
      ? JSON.stringify(input.models.map((m) => m.trim()).filter(Boolean))
      : existing?.models_json || "[]"

  db.prepare(`
    INSERT INTO providers (provider, api_key, models_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      api_key = excluded.api_key,
      models_json = excluded.models_json,
      updated_at = excluded.updated_at
  `).run(norm, nextKey, nextModels, new Date().toISOString())
}

export function updateAppPreferences(prefs: {
  activeModel?: string
  activeProvider?: string
  thinkingLevel?: ThinkingLevel
  geminiFreeTier?: boolean
  nvidiaRateLimit?: boolean
  defaultWorkspace?: string
  approvalPolicy?: ApprovalPolicy
  enabledToolGroups?: ToolGroup[]
  cacheRetention?: CacheRetention
  idleCompactionEnabled?: boolean
}): void {
  if (prefs.activeModel !== undefined) setSettingValue("active_model", prefs.activeModel)
  if (prefs.activeProvider !== undefined)
    setSettingValue("active_provider", normalizeProviderId(prefs.activeProvider))
  if (prefs.thinkingLevel !== undefined) setSettingValue("thinking_level", prefs.thinkingLevel)
  if (prefs.geminiFreeTier !== undefined)
    setSettingValue("gemini_free_tier", prefs.geminiFreeTier ? "true" : "false")
  if (prefs.nvidiaRateLimit !== undefined)
    setSettingValue("nvidia_rate_limit", prefs.nvidiaRateLimit ? "true" : "false")
  if (prefs.defaultWorkspace !== undefined)
    setSettingValue("default_workspace", prefs.defaultWorkspace)
  if (prefs.approvalPolicy !== undefined) setSettingValue("approval_policy", prefs.approvalPolicy)
  if (prefs.enabledToolGroups !== undefined)
    setSettingValue("enabled_tool_groups", JSON.stringify(prefs.enabledToolGroups))
  if (prefs.cacheRetention !== undefined)
    setSettingValue("cache_retention", prefs.cacheRetention)
  if (prefs.idleCompactionEnabled !== undefined)
    setSettingValue("idle_compaction_enabled", prefs.idleCompactionEnabled ? "true" : "false")
}

// ── Projects (Code Space Folders) ─────────────────────────────────────────

interface ProjectRow {
  id: string
  name: string
  root_path: string
  pinned: number
  created_at: string
  updated_at: string
}

function mapProjectRow(r: ProjectRow): Project {
  return {
    id: r.id,
    name: r.name,
    rootPath: r.root_path,
    pinned: Boolean(r.pinned),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listProjects(): Project[] {
  const db = getDb()
  const rows = db
    .prepare("SELECT * FROM projects ORDER BY pinned DESC, updated_at DESC")
    .all() as unknown as ProjectRow[]
  return rows.map(mapProjectRow)
}

export function getProject(projectId: string): Project | null {
  const db = getDb()
  const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
    | ProjectRow
    | undefined
  return row ? mapProjectRow(row) : null
}

export function getProjectByPath(rootPath: string): Project | null {
  const db = getDb()
  const resolved = path.resolve(rootPath)
  const row = db.prepare("SELECT * FROM projects WHERE root_path = ?").get(resolved) as
    | ProjectRow
    | undefined
  return row ? mapProjectRow(row) : null
}

export function createProject(opts: { rootPath: string; name?: string }): Project {
  const db = getDb()
  const resolved = path.resolve(opts.rootPath)
  const existing = getProjectByPath(resolved)
  if (existing) {
    return existing
  }
  const id = uuidv4()
  const now = new Date().toISOString()
  const name = opts.name?.trim() || path.basename(resolved) || resolved
  db.prepare(`
    INSERT INTO projects (id, name, root_path, pinned, created_at, updated_at)
    VALUES (?, ?, ?, 0, ?, ?)
  `).run(id, name, resolved, now, now)
  return {
    id,
    name,
    rootPath: resolved,
    pinned: false,
    createdAt: now,
    updatedAt: now,
  }
}

export function updateProject(
  projectId: string,
  updates: { name?: string; pinned?: boolean }
): Project | null {
  const db = getDb()
  const existing = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
    | ProjectRow
    | undefined
  if (!existing) return null
  const now = new Date().toISOString()
  const nextName = updates.name !== undefined ? updates.name.trim() || existing.name : existing.name
  const nextPinned = updates.pinned !== undefined ? (updates.pinned ? 1 : 0) : existing.pinned
  db.prepare(`
    UPDATE projects SET name = ?, pinned = ?, updated_at = ? WHERE id = ?
  `).run(nextName, nextPinned, now, projectId)
  return getProject(projectId)
}

export function deleteProject(projectId: string): boolean {
  const db = getDb()
  const res = db.prepare("DELETE FROM projects WHERE id = ?").run(projectId)
  return Number(res.changes) > 0
}

// ── Threads & Messages ────────────────────────────────────────────────────

interface ThreadRow {
  id: string
  title: string
  space: string | null
  project_id: string | null
  workspace_path: string | null
  selected_bank_ids_json: string | null
  pinned: number | null
  archived: number | null
  model: string | null
  provider: string | null
  active_agent_id: string | null
  parent_thread_id: string | null
  context_cleared_after_ordinal: number | null
  queue_held: number | null
  last_edited_branch: string | null
  last_message_at?: string | null
  created_at: string
  updated_at: string
}

function mapThreadRow(r: ThreadRow): Thread {
  let selectedBankIds: string[] = []
  try {
    const parsed = JSON.parse(r.selected_bank_ids_json || "[]")
    if (Array.isArray(parsed)) selectedBankIds = parsed.map(String)
  } catch {
    selectedBankIds = []
  }
  const space: WorkspaceSpace = r.space === "code" ? "code" : "chat"
  return {
    id: r.id,
    title: r.title,
    space,
    projectId: r.project_id ?? null,
    workspacePath: r.workspace_path,
    selectedBankIds,
    pinned: Boolean(r.pinned),
    archived: Boolean(r.archived),
    model: r.model,
    provider: r.provider,
    activeAgentId: r.active_agent_id || "builtin",
    parentThreadId: r.parent_thread_id ?? null,
    contextClearedAfterOrdinal: Number(r.context_cleared_after_ordinal || 0),
    queueHeld: Boolean(r.queue_held),
    lastEditedBranch: r.last_edited_branch ?? null,
    lastMessageAt: r.last_message_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listThreads(opts?: {
  space?: WorkspaceSpace
  includeArchived?: boolean
}): Thread[] {
  const db = getDb()
  const conditions: string[] = []
  const params: Array<string | number> = []

  if (opts?.space) {
    conditions.push("t.space = ?")
    params.push(opts.space)
  }
  if (!opts?.includeArchived) {
    conditions.push("COALESCE(t.archived, 0) = 0")
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
  const rows = db
    .prepare(`
      SELECT
        t.*,
        (SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id) AS last_message_at
      FROM threads t
      ${where}
      ORDER BY COALESCE(t.pinned, 0) DESC, COALESCE(last_message_at, t.updated_at) DESC
    `)
    .all(...params) as unknown as ThreadRow[]

  return rows.map(mapThreadRow)
}

export function getThreadWithMessages(threadId: string): Thread | null {
  const db = getDb()
  const row = db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as
    | ThreadRow
    | undefined
  if (!row) return null

  const msgRows = db
    .prepare(
      `SELECT m.*, r.ordinal AS run_ordinal
       FROM messages m
       LEFT JOIN runs r ON r.id = m.run_id
       WHERE m.thread_id = ? AND COALESCE(m.rolled_back, 0) = 0
       ORDER BY m.created_at ASC, m.rowid ASC`
    )
    .all(threadId) as Array<{
    id: string
    thread_id: string
    role: string
    content: string
    parts_json: string
    sources_json: string | null
    model: string | null
    provider: string | null
    run_id: string | null
    agent_id: string | null
    run_ordinal: number | null
    duration_ms: number | null
    created_at: string
  }>

  const messages: AgentMessage[] = msgRows.map((m) => {
    let parts: MessagePart[] = []
    let sources: Record<string, SourceItem> | undefined
    try {
      parts = JSON.parse(m.parts_json || "[]")
    } catch {
      parts = m.content ? [{ type: "text", text: m.content }] : []
    }
    try {
      sources = m.sources_json ? JSON.parse(m.sources_json) : undefined
    } catch {
      sources = undefined
    }
    return {
      id: m.id,
      threadId: m.thread_id,
      role: m.role as AgentMessage["role"],
      content: m.content,
      parts,
      sources,
      model: m.model || undefined,
      provider: m.provider || undefined,
      runId: m.run_id || undefined,
      agentId: m.agent_id || undefined,
      runOrdinal: m.run_ordinal ?? undefined,
      durationMs: m.duration_ms ?? undefined,
      createdAt: m.created_at,
    }
  })

  return {
    ...mapThreadRow(row),
    messages,
    queuedMessages: listQueuedMessages(threadId),
    checkpoints: listCheckpointsForThread(threadId),
    runs: listRunsForThread(threadId),
    usageTelemetry: getThreadUsageTelemetry(threadId),
  }
}

export function createThread(opts?: {
  title?: string
  space?: WorkspaceSpace
  projectId?: string | null
  workspacePath?: string | null
  selectedBankIds?: string[]
  model?: string | null
  provider?: string | null
}): Thread {
  const db = getDb()
  const id = uuidv4()
  const now = new Date().toISOString()
  const space: WorkspaceSpace = opts?.space === "code" ? "code" : "chat"

  let projectId: string | null = opts?.projectId ?? null
  let workspacePath: string | null = null

  if (space === "code") {
    if (projectId) {
      const proj = getProject(projectId)
      if (proj) {
        workspacePath = proj.rootPath
      }
    }
    if (!workspacePath && opts?.workspacePath) {
      workspacePath = path.resolve(opts.workspacePath)
      const proj = getProjectByPath(workspacePath)
      if (proj) projectId = proj.id
    }
    if (!workspacePath) {
      const projects = listProjects()
      if (projects[0]) {
        projectId = projects[0].id
        workspacePath = projects[0].rootPath
      } else {
        workspacePath = getSettingValue("default_workspace", getDefaultWorkspaceFallback())
      }
    }
  } else {
    // Chat space has no workspace binding
    projectId = null
    workspacePath = null
  }

  const title = opts?.title || (space === "code" ? "New Thread" : "New Chat")
  const selectedBankIds = Array.isArray(opts?.selectedBankIds) ? opts.selectedBankIds : []

  db.prepare(`
    INSERT INTO threads (id, title, space, project_id, workspace_path, selected_bank_ids_json, pinned, archived, model, provider, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
  `).run(
    id,
    title,
    space,
    projectId,
    workspacePath,
    JSON.stringify(selectedBankIds),
    opts?.model ?? null,
    opts?.provider ?? null,
    now,
    now
  )

  return {
    id,
    title,
    space,
    projectId,
    workspacePath,
    selectedBankIds,
    pinned: false,
    archived: false,
    model: opts?.model ?? null,
    provider: opts?.provider ?? null,
    lastEditedBranch: null,
    lastMessageAt: null,
    messages: [],
    createdAt: now,
    updatedAt: now,
  }
}

export function updateThread(
  threadId: string,
  updates: {
    title?: string
    space?: WorkspaceSpace
    projectId?: string | null
    workspacePath?: string | null
    selectedBankIds?: string[]
    pinned?: boolean
    archived?: boolean
    model?: string
    provider?: string
    activeAgentId?: string
    contextClearedAfterOrdinal?: number
    queueHeld?: boolean
    lastEditedBranch?: string | null
  }
): Thread | null {
  const db = getDb()
  const existing = db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as
    | ThreadRow
    | undefined
  if (!existing) return null

  const now = new Date().toISOString()
  const nextTitle = updates.title !== undefined ? updates.title : existing.title
  const nextSpace = updates.space !== undefined ? updates.space : existing.space || "chat"
  const nextProjectId =
    updates.projectId !== undefined ? updates.projectId : existing.project_id
  const nextWorkspace =
    updates.workspacePath !== undefined ? updates.workspacePath : existing.workspace_path
  const nextBanksJson =
    updates.selectedBankIds !== undefined
      ? JSON.stringify(updates.selectedBankIds)
      : existing.selected_bank_ids_json || "[]"
  const nextPinned =
    updates.pinned !== undefined ? (updates.pinned ? 1 : 0) : Number(existing.pinned || 0)
  const nextArchived =
    updates.archived !== undefined ? (updates.archived ? 1 : 0) : Number(existing.archived || 0)
  const nextModel = updates.model !== undefined ? updates.model : existing.model
  const nextProvider = updates.provider !== undefined ? updates.provider : existing.provider
  const nextActiveAgentId =
    updates.activeAgentId !== undefined
      ? updates.activeAgentId
      : existing.active_agent_id || "builtin"
  const nextClearedOrdinal =
    updates.contextClearedAfterOrdinal !== undefined
      ? updates.contextClearedAfterOrdinal
      : Number(existing.context_cleared_after_ordinal || 0)
  const nextQueueHeld =
    updates.queueHeld !== undefined
      ? updates.queueHeld
        ? 1
        : 0
      : Number(existing.queue_held || 0)
  const nextLastEditedBranch =
    updates.lastEditedBranch !== undefined ? updates.lastEditedBranch : existing.last_edited_branch

  db.prepare(`
    UPDATE threads
    SET title = ?, space = ?, project_id = ?, workspace_path = ?, selected_bank_ids_json = ?, pinned = ?, archived = ?, model = ?, provider = ?, active_agent_id = ?, context_cleared_after_ordinal = ?, queue_held = ?, last_edited_branch = ?, updated_at = ?
    WHERE id = ?
  `).run(
    nextTitle,
    nextSpace,
    nextProjectId,
    nextWorkspace,
    nextBanksJson,
    nextPinned,
    nextArchived,
    nextModel,
    nextProvider,
    nextActiveAgentId,
    nextClearedOrdinal,
    nextQueueHeld,
    nextLastEditedBranch,
    now,
    threadId
  )

  if (updates.title !== undefined && updates.title !== existing.title) {
    try {
      db.prepare("UPDATE messages_fts SET thread_title = ? WHERE thread_id = ?").run(
        nextTitle,
        threadId
      )
    } catch {
      // ignore FTS sync errors
    }
  }

  return getThreadWithMessages(threadId)
}

export function deleteThread(threadId: string): boolean {
  const db = getDb()
  try {
    db.prepare("DELETE FROM messages_fts WHERE thread_id = ?").run(threadId)
  } catch {
    // ignore
  }
  const res = db.prepare("DELETE FROM threads WHERE id = ?").run(threadId)
  return Number(res.changes) > 0
}

export function searchThreadsFts(query: string, limit = 20): ThreadSearchResult[] {
  const db = getDb()
  const trimmed = query.trim()
  if (!trimmed) return []

  const safeLimit = Math.min(Math.max(limit, 1), 50)
  // Build safe FTS5 prefix query from whitespace tokens
  const tokens = trimmed
    .replace(/["'*():^~-]/g, " ")
    .split(/\s+/)
    .filter(Boolean)

  if (tokens.length > 0) {
    const ftsQuery = tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" ")
    try {
      const rows = db
        .prepare(
          `SELECT
             f.thread_id,
             f.message_id,
             t.title AS thread_title,
             COALESCE(t.space, 'chat') AS space,
             t.updated_at,
             snippet(messages_fts, 3, '', '', '…', 20) AS snippet
           FROM messages_fts f
           JOIN threads t ON t.id = f.thread_id
           WHERE messages_fts MATCH ? AND COALESCE(t.archived, 0) = 0
           ORDER BY bm25(messages_fts), t.updated_at DESC
           LIMIT ?`
        )
        .all(ftsQuery, safeLimit * 2) as unknown as Array<{
        thread_id: string
        message_id: string
        thread_title: string
        space: string
        updated_at: string
        snippet: string
      }>

      const seen = new Set<string>()
      const deduped: ThreadSearchResult[] = []
      for (const r of rows) {
        if (seen.has(r.thread_id)) continue
        seen.add(r.thread_id)
        deduped.push({
          threadId: r.thread_id,
          threadTitle: r.thread_title,
          space: r.space === "code" ? "code" : "chat",
          snippet: r.snippet || "",
          updatedAt: r.updated_at,
          messageId: r.message_id,
        })
        if (deduped.length >= safeLimit) break
      }

      // Also include title-only matches for empty threads not yet in messages_fts
      if (deduped.length < safeLimit) {
        const likePattern = `%${trimmed}%`
        const titleRows = db
          .prepare(
            `SELECT id, title, COALESCE(space, 'chat') AS space, updated_at
             FROM threads
             WHERE title LIKE ? AND COALESCE(archived, 0) = 0
             ORDER BY updated_at DESC
             LIMIT ?`
          )
          .all(likePattern, safeLimit) as unknown as Array<{
          id: string
          title: string
          space: string
          updated_at: string
        }>
        for (const t of titleRows) {
          if (seen.has(t.id)) continue
          seen.add(t.id)
          deduped.push({
            threadId: t.id,
            threadTitle: t.title,
            space: t.space === "code" ? "code" : "chat",
            snippet: "",
            updatedAt: t.updated_at,
          })
          if (deduped.length >= safeLimit) break
        }
      }

      return deduped
    } catch {
      // Fallback to LIKE below
    }
  }

  const likePattern = `%${trimmed}%`
  const fallback = db
    .prepare(
      `SELECT id, title, COALESCE(space, 'chat') AS space, updated_at
       FROM threads
       WHERE title LIKE ? AND COALESCE(archived, 0) = 0
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .all(likePattern, safeLimit) as unknown as Array<{
    id: string
    title: string
    space: string
    updated_at: string
  }>

  return fallback.map((t) => ({
    threadId: t.id,
    threadTitle: t.title,
    space: t.space === "code" ? "code" : "chat",
    snippet: "",
    updatedAt: t.updated_at,
  }))
}

export function addMessage(
  threadId: string,
  msg: Omit<AgentMessage, "id" | "threadId" | "createdAt"> & { id?: string; createdAt?: string }
): AgentMessage {
  const db = getDb()
  const id = msg.id || uuidv4()
  const now = msg.createdAt || new Date().toISOString()

  db.prepare(`
    INSERT INTO messages (id, thread_id, role, content, parts_json, sources_json, model, provider, run_id, agent_id, duration_ms, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    threadId,
    msg.role,
    msg.content,
    JSON.stringify(msg.parts || []),
    msg.sources ? JSON.stringify(msg.sources) : null,
    msg.model ?? null,
    msg.provider ?? null,
    msg.runId ?? null,
    msg.agentId ?? null,
    msg.durationMs ?? null,
    now
  )

  // Auto-title thread from first user message
  const thread = db.prepare("SELECT title FROM threads WHERE id = ?").get(threadId) as
    | { title: string }
    | undefined
  let resolvedTitle = thread?.title || "New Chat"
  if (
    thread &&
    (thread.title === "New Chat" || thread.title === "New Thread") &&
    msg.role === "user" &&
    msg.content.trim()
  ) {
    const trimmed = msg.content.trim()
    resolvedTitle = trimmed.slice(0, 50) + (trimmed.length > 50 ? "..." : "")
    db.prepare("UPDATE threads SET title = ?, updated_at = ? WHERE id = ?").run(
      resolvedTitle,
      now,
      threadId
    )
  } else if (msg.role === "assistant" && (msg.model || msg.provider)) {
    db.prepare(
      "UPDATE threads SET model = COALESCE(?, model), provider = COALESCE(?, provider), updated_at = ? WHERE id = ?"
    ).run(msg.model ?? null, msg.provider ?? null, now, threadId)
  } else {
    db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
  }

  if (msg.content.trim()) {
    try {
      db.prepare(
        "INSERT INTO messages_fts (thread_id, message_id, thread_title, content) VALUES (?, ?, ?, ?)"
      ).run(threadId, id, resolvedTitle, msg.content)
    } catch {
      // ignore FTS sync errors
    }
  }

  return {
    id,
    threadId,
    role: msg.role,
    content: msg.content,
    parts: msg.parts || [],
    sources: msg.sources,
    model: msg.model,
    provider: msg.provider,
    runId: msg.runId,
    agentId: msg.agentId,
    runOrdinal: msg.runOrdinal,
    durationMs: msg.durationMs,
    createdAt: now,
  }
}

export function updateMessage(
  messageId: string,
  updates: Partial<Pick<AgentMessage, "content" | "parts" | "sources" | "durationMs">>
): void {
  const db = getDb()
  const existing = db.prepare("SELECT * FROM messages WHERE id = ?").get(messageId) as
    | {
        thread_id: string
        content: string
        parts_json: string
        sources_json: string | null
        duration_ms: number | null
      }
    | undefined
  if (!existing) return

  const nextContent = updates.content !== undefined ? updates.content : existing.content
  db.prepare(`
    UPDATE messages
    SET content = ?, parts_json = ?, sources_json = ?, duration_ms = ?
    WHERE id = ?
  `).run(
    nextContent,
    updates.parts !== undefined ? JSON.stringify(updates.parts) : existing.parts_json,
    updates.sources !== undefined ? JSON.stringify(updates.sources) : existing.sources_json,
    updates.durationMs !== undefined ? updates.durationMs : existing.duration_ms,
    messageId
  )
  db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    existing.thread_id
  )

  if (updates.content !== undefined && nextContent.trim()) {
    try {
      const threadRow = db
        .prepare("SELECT title FROM threads WHERE id = ?")
        .get(existing.thread_id) as { title: string } | undefined
      db.prepare("DELETE FROM messages_fts WHERE message_id = ?").run(messageId)
      db.prepare(
        "INSERT INTO messages_fts (thread_id, message_id, thread_title, content) VALUES (?, ?, ?, ?)"
      ).run(existing.thread_id, messageId, threadRow?.title || "", nextContent)
    } catch {
      // ignore FTS sync errors
    }
  }
}

export function deleteMessageById(messageId: string): void {
  const db = getDb()
  db.prepare("DELETE FROM messages WHERE id = ?").run(messageId)
  try {
    db.prepare("DELETE FROM messages_fts WHERE message_id = ?").run(messageId)
  } catch {
    // ignore FTS sync errors
  }
}

export function truncateThreadFromMessage(threadId: string, messageId: string): Thread | null {
  const db = getDb()
  const thread = getThreadWithMessages(threadId)
  if (!thread || !thread.messages) return null

  const idx = thread.messages.findIndex((m) => m.id === messageId)
  if (idx === -1) return thread

  const idsToDelete = thread.messages.slice(idx).map((m) => m.id)
  const del = db.prepare("DELETE FROM messages WHERE id = ?")
  for (const id of idsToDelete) {
    del.run(id)
  }
  db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    threadId
  )
  return getThreadWithMessages(threadId)
}

export function deleteMessagePair(threadId: string, messageId: string): Thread | null {
  const db = getDb()
  const thread = getThreadWithMessages(threadId)
  if (!thread || !thread.messages) return null

  const msgs = thread.messages
  const idx = msgs.findIndex((m) => m.id === messageId)
  if (idx === -1) return thread

  const toDelete = new Set<string>([msgs[idx].id])
  if (msgs[idx].role === "user" && idx + 1 < msgs.length && msgs[idx + 1].role === "assistant") {
    toDelete.add(msgs[idx + 1].id)
  } else if (msgs[idx].role === "assistant" && idx - 1 >= 0 && msgs[idx - 1].role === "user") {
    toDelete.add(msgs[idx - 1].id)
  }

  const del = db.prepare("DELETE FROM messages WHERE id = ?")
  for (const id of toDelete) {
    del.run(id)
  }
  db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    threadId
  )
  return getThreadWithMessages(threadId)
}

// ── Document Banks ────────────────────────────────────────────────────────

export function listDocumentBanks(): DocumentBank[] {
  const db = getDb()
  const banks = db.prepare("SELECT * FROM document_banks ORDER BY created_at DESC").all() as Array<{
    id: string
    name: string
    created_at: string
    updated_at: string
  }>

  const files = db
    .prepare("SELECT * FROM document_files WHERE bank_id IS NOT NULL ORDER BY uploaded_at DESC")
    .all() as Array<{
    id: string
    bank_id: string
    name: string
    tokens: number
    chunks: number
    uploaded_at: string
  }>

  const filesByBank = new Map<string, DocumentBank["files"]>()
  for (const f of files) {
    const arr = filesByBank.get(f.bank_id) || []
    arr.push({
      id: f.id,
      name: f.name,
      tokens: f.tokens,
      chunks: f.chunks,
      uploadedAt: f.uploaded_at,
    })
    filesByBank.set(f.bank_id, arr)
  }

  return banks.map((b) => ({
    id: b.id,
    name: b.name,
    files: filesByBank.get(b.id) || [],
    createdAt: b.created_at,
    updatedAt: b.updated_at,
  }))
}

export function getDocumentBank(bankId: string): DocumentBank | null {
  return listDocumentBanks().find((b) => b.id === bankId) || null
}

export function createDocumentBank(name: string): DocumentBank {
  const db = getDb()
  const id = uuidv4()
  const now = new Date().toISOString()
  db.prepare("INSERT INTO document_banks (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    id,
    name,
    now,
    now
  )
  return { id, name, files: [], createdAt: now, updatedAt: now }
}

export function renameDocumentBank(bankId: string, name: string): DocumentBank | null {
  const db = getDb()
  const now = new Date().toISOString()
  const res = db
    .prepare("UPDATE document_banks SET name = ?, updated_at = ? WHERE id = ?")
    .run(name, now, bankId)
  if (Number(res.changes) === 0) return null
  return getDocumentBank(bankId)
}

export function deleteDocumentBank(bankId: string): boolean {
  const db = getDb()
  const res = db.prepare("DELETE FROM document_banks WHERE id = ?").run(bankId)
  return Number(res.changes) > 0
}


// ── Startup Crash Recovery & Preset External Agents ───────────────────────

function recoverOrphanedRunsOnBoot(db: DatabaseSync): void {
  const now = new Date().toISOString()
  try {
    db.prepare(`
      UPDATE runs
      SET status = 'interrupted',
          completed_at = COALESCE(completed_at, ?),
          error_message = COALESCE(error_message, 'Interrupted by app restart')
      WHERE status IN ('starting', 'running', 'waiting_input')
    `).run(now)

    db.prepare(`
      UPDATE agent_sessions
      SET status = 'idle', updated_at = ?
      WHERE status = 'active'
    `).run(now)

    db.prepare(`
      UPDATE queued_messages
      SET status = 'queued'
      WHERE status = 'dispatching'
    `).run()

    db.prepare(`
      UPDATE threads
      SET queue_held = 1
      WHERE id IN (
        SELECT DISTINCT thread_id FROM queued_messages WHERE status = 'queued'
      )
    `).run()

    // Sanitize any lingering open tool calls or unanswered prompts left in persisted
    // assistant messages by a previous crash or forced restart (no runs are live at boot).
    const staleRows = db
      .prepare(`
        SELECT id, parts_json
        FROM messages
        WHERE role = 'assistant'
          AND (
            parts_json LIKE '%"running"%'
            OR parts_json LIKE '%"awaiting_approval"%'
            OR parts_json LIKE '%"pending"%'
          )
      `)
      .all() as Array<{ id: string; parts_json: string }>

    if (staleRows.length > 0) {
      const updatePartsStmt = db.prepare("UPDATE messages SET parts_json = ? WHERE id = ?")
      for (const row of staleRows) {
        try {
          const parsed = JSON.parse(row.parts_json || "[]")
          if (!Array.isArray(parsed)) continue
          let changed = false
          const cleaned = parsed.map((part: Record<string, unknown>) => {
            if (
              part &&
              part.type === "tool_call" &&
              (part.status === "running" || part.status === "awaiting_approval")
            ) {
              changed = true
              const next: Record<string, unknown> = { ...part, status: "error" }
              delete next.approvalId
              return next
            }
            if (part && part.type === "ask_user" && part.status === "pending") {
              changed = true
              return { ...part, status: "answered", answers: Array.isArray(part.answers) ? part.answers : [] }
            }
            return part
          })
          if (changed) {
            updatePartsStmt.run(JSON.stringify(cleaned), row.id)
          }
        } catch {
          // Ignore malformed parts_json rows
        }
      }
    }
  } catch (err) {
    console.warn("[In-Flo DB] Startup crash recovery warning:", err)
  }
}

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
  {
    id: "acp:antigravity",
    name: "Antigravity",
    kind: "acp",
    command: "agy",
    args: ["acp"],
    authDriver: "antigravity",
    authMethodId: "oauth-personal",
    icon: "google",
  },
  {
    id: "acp:codex",
    name: "Codex",
    kind: "acp",
    command: "npx",
    args: ["-y", "@agentclientprotocol/codex-acp"],
    authDriver: "codex_cli",
    authMethodId: "chatgpt",
    icon: "openai",
  },
  {
    id: "acp:claude",
    name: "Claude Code",
    kind: "acp",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
    authDriver: "claude",
    authMethodId: "claudeai",
    icon: "anthropic",
  },
  {
    id: "acp:opencode",
    name: "OpenCode",
    kind: "acp",
    command: "opencode",
    args: ["acp"],
    authDriver: "opencode",
    authMethodId: null,
    icon: "generic",
  },
]

function seedPresetExternalAgents(db: DatabaseSync): void {
  const now = new Date().toISOString()
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO external_agents (
      id, name, kind, command, args_json, env_json, secret_env_keys_json,
      auth_driver, auth_method_id, auth_config_json, auth_status_json,
      enabled, is_preset, icon, default_model, capabilities_cache_json,
      last_probed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '{}', '[]', ?, ?, '{}', NULL, 0, 1, ?, NULL, NULL, NULL, ?, ?)
  `)
  for (const preset of PRESET_EXTERNAL_AGENTS) {
    stmt.run(
      preset.id,
      preset.name,
      preset.kind,
      preset.command,
      JSON.stringify(preset.args),
      preset.authDriver,
      preset.authMethodId,
      preset.icon,
      now,
      now
    )
  }
}

// ── External Agents CRUD ──────────────────────────────────────────────────

interface ExternalAgentRow {
  id: string
  name: string
  kind: string
  command: string
  args_json: string
  env_json: string
  secret_env_keys_json: string
  auth_driver: string
  auth_method_id: string | null
  auth_config_json: string
  auth_status_json: string | null
  enabled: number
  is_preset: number
  icon: string | null
  default_model: string | null
  capabilities_cache_json: string | null
  last_probed_at: string | null
  created_at: string
  updated_at: string
}

interface CapabilitiesCacheBlob {
  capabilities?: AgentCapabilities | null
  advertisedConfigOptions?: AcpConfigOption[]
  binaryDetected?: boolean
  binaryVersion?: string | null
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function mapExternalAgentRow(r: ExternalAgentRow): ExternalAgentConfig {
  const cache = safeJsonParse<CapabilitiesCacheBlob>(r.capabilities_cache_json, {})
  const authStatus = safeJsonParse<AgentAuthStatus | null>(r.auth_status_json, null)
  return {
    id: r.id,
    name: r.name,
    kind: (r.kind === "native_claude" || r.kind === "native_codex" ? r.kind : "acp") as Exclude<
      AgentKind,
      "builtin"
    >,
    command: r.command,
    args: safeJsonParse<string[]>(r.args_json, []),
    env: safeJsonParse<Record<string, string>>(r.env_json, {}),
    secretEnvKeys: safeJsonParse<string[]>(r.secret_env_keys_json, []),
    authDriver: (r.auth_driver || "opencode") as AgentAuthDriverKind,
    authMethodId: r.auth_method_id ?? null,
    authConfig: safeJsonParse<Record<string, string>>(r.auth_config_json, {}),
    authStatus,
    enabled: Boolean(r.enabled),
    isPreset: Boolean(r.is_preset),
    icon: r.icon ?? null,
    defaultModel: r.default_model ?? null,
    capabilities: cache.capabilities ?? null,
    advertisedConfigOptions: Array.isArray(cache.advertisedConfigOptions)
      ? cache.advertisedConfigOptions
      : [],
    lastProbedAt: r.last_probed_at ?? null,
    binaryDetected: cache.binaryDetected,
    binaryVersion: cache.binaryVersion ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listExternalAgents(): ExternalAgentConfig[] {
  const db = getDb()
  const rows = db
    .prepare("SELECT * FROM external_agents ORDER BY is_preset DESC, created_at ASC")
    .all() as unknown as ExternalAgentRow[]
  return rows.map(mapExternalAgentRow)
}

export function getExternalAgent(agentId: string): ExternalAgentConfig | null {
  const db = getDb()
  const row = db
    .prepare("SELECT * FROM external_agents WHERE id = ?")
    .get(agentId) as ExternalAgentRow | undefined
  return row ? mapExternalAgentRow(row) : null
}

export function updateExternalAgent(
  agentId: string,
  updates: {
    name?: string
    command?: string
    args?: string[]
    env?: Record<string, string>
    secretEnvKeys?: string[]
    authDriver?: AgentAuthDriverKind
    authMethodId?: string | null
    authConfig?: Record<string, string>
    authStatus?: AgentAuthStatus | null
    enabled?: boolean
    defaultModel?: string | null
    capabilities?: AgentCapabilities | null
    advertisedConfigOptions?: AcpConfigOption[]
    binaryDetected?: boolean
    binaryVersion?: string | null
    lastProbedAt?: string | null
  }
): ExternalAgentConfig | null {
  const db = getDb()
  const existing = db
    .prepare("SELECT * FROM external_agents WHERE id = ?")
    .get(agentId) as ExternalAgentRow | undefined
  if (!existing) return null

  const now = new Date().toISOString()
  const prevCache = safeJsonParse<CapabilitiesCacheBlob>(existing.capabilities_cache_json, {})
  const nextCache: CapabilitiesCacheBlob = {
    capabilities:
      updates.capabilities !== undefined ? updates.capabilities : prevCache.capabilities ?? null,
    advertisedConfigOptions:
      updates.advertisedConfigOptions !== undefined
        ? updates.advertisedConfigOptions
        : prevCache.advertisedConfigOptions ?? [],
    binaryDetected:
      updates.binaryDetected !== undefined ? updates.binaryDetected : prevCache.binaryDetected,
    binaryVersion:
      updates.binaryVersion !== undefined ? updates.binaryVersion : prevCache.binaryVersion ?? null,
  }

  db.prepare(`
    UPDATE external_agents SET
      name = ?,
      command = ?,
      args_json = ?,
      env_json = ?,
      secret_env_keys_json = ?,
      auth_driver = ?,
      auth_method_id = ?,
      auth_config_json = ?,
      auth_status_json = ?,
      enabled = ?,
      default_model = ?,
      capabilities_cache_json = ?,
      last_probed_at = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    updates.name !== undefined ? updates.name : existing.name,
    updates.command !== undefined ? updates.command : existing.command,
    updates.args !== undefined ? JSON.stringify(updates.args) : existing.args_json,
    updates.env !== undefined ? JSON.stringify(updates.env) : existing.env_json,
    updates.secretEnvKeys !== undefined
      ? JSON.stringify(Array.from(new Set(updates.secretEnvKeys)))
      : existing.secret_env_keys_json,
    updates.authDriver !== undefined ? updates.authDriver : existing.auth_driver,
    updates.authMethodId !== undefined ? updates.authMethodId : existing.auth_method_id,
    updates.authConfig !== undefined
      ? JSON.stringify(updates.authConfig)
      : existing.auth_config_json,
    updates.authStatus !== undefined
      ? updates.authStatus
        ? JSON.stringify(updates.authStatus)
        : null
      : existing.auth_status_json,
    updates.enabled !== undefined ? (updates.enabled ? 1 : 0) : existing.enabled,
    updates.defaultModel !== undefined ? updates.defaultModel : existing.default_model,
    JSON.stringify(nextCache),
    updates.lastProbedAt !== undefined ? updates.lastProbedAt : existing.last_probed_at,
    now,
    agentId
  )

  return getExternalAgent(agentId)
}

// ── Agent Sessions CRUD ───────────────────────────────────────────────────

export interface AgentSessionRecord {
  id: string
  threadId: string
  agentId: string
  driverKind: AgentKind
  nativeSessionId: string | null
  workspacePath: string | null
  status: "idle" | "active" | "broken" | "closed"
  lastSyncedMessageId: string | null
  lastSyncedRunOrdinal: number
  negotiatedCapabilities: AgentCapabilities | null
  configOptions: AcpConfigOption[]
  contextUsage: { usedTokens?: number; maxTokens?: number; cacheHitRatio?: number } | null
  builtinTranscriptJson: string | null
  builtinSystemDate: string | null
  createdAt: string
  updatedAt: string
}

interface AgentSessionRow {
  id: string
  thread_id: string
  agent_id: string
  driver_kind: string
  native_session_id: string | null
  workspace_path: string | null
  status: string
  last_synced_message_id: string | null
  last_synced_run_ordinal: number
  negotiated_capabilities_json: string | null
  config_options_json: string | null
  context_usage_json: string | null
  builtin_transcript_json: string | null
  builtin_system_date: string | null
  created_at: string
  updated_at: string
}

function mapAgentSessionRow(r: AgentSessionRow): AgentSessionRecord {
  return {
    id: r.id,
    threadId: r.thread_id,
    agentId: r.agent_id,
    driverKind: (r.driver_kind || "builtin") as AgentKind,
    nativeSessionId: r.native_session_id ?? null,
    workspacePath: r.workspace_path ?? null,
    status: (r.status || "idle") as AgentSessionRecord["status"],
    lastSyncedMessageId: r.last_synced_message_id ?? null,
    lastSyncedRunOrdinal: Number(r.last_synced_run_ordinal || 0),
    negotiatedCapabilities: safeJsonParse<AgentCapabilities | null>(
      r.negotiated_capabilities_json,
      null
    ),
    configOptions: safeJsonParse<AcpConfigOption[]>(r.config_options_json, []),
    contextUsage: safeJsonParse<{ usedTokens?: number; maxTokens?: number; cacheHitRatio?: number } | null>(
      r.context_usage_json,
      null
    ),
    builtinTranscriptJson: r.builtin_transcript_json ?? null,
    builtinSystemDate: r.builtin_system_date ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function getAgentSession(threadId: string, agentId: string): AgentSessionRecord | null {
  const db = getDb()
  const row = db
    .prepare("SELECT * FROM agent_sessions WHERE thread_id = ? AND agent_id = ?")
    .get(threadId, agentId) as AgentSessionRow | undefined
  return row ? mapAgentSessionRow(row) : null
}

export function listAgentSessionsForThread(threadId: string): AgentSessionRecord[] {
  const db = getDb()
  const rows = db
    .prepare("SELECT * FROM agent_sessions WHERE thread_id = ?")
    .all(threadId) as unknown as AgentSessionRow[]
  return rows.map(mapAgentSessionRow)
}

export function getOrCreateAgentSession(opts: {
  threadId: string
  agentId: string
  driverKind: AgentKind
  workspacePath: string | null
}): AgentSessionRecord {
  const existing = getAgentSession(opts.threadId, opts.agentId)
  if (existing) return existing

  const db = getDb()
  const id = uuidv4()
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO agent_sessions (
      id, thread_id, agent_id, driver_kind, native_session_id, workspace_path,
      status, last_synced_message_id, last_synced_run_ordinal, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'idle', NULL, 0, ?, ?)
  `).run(id, opts.threadId, opts.agentId, opts.driverKind, opts.workspacePath, now, now)

  return getAgentSession(opts.threadId, opts.agentId)!
}

export function updateAgentSession(
  sessionId: string,
  updates: {
    nativeSessionId?: string | null
    workspacePath?: string | null
    status?: "idle" | "active" | "broken" | "closed"
    lastSyncedMessageId?: string | null
    lastSyncedRunOrdinal?: number
    negotiatedCapabilities?: AgentCapabilities | null
    configOptions?: AcpConfigOption[]
    contextUsage?: { usedTokens?: number; maxTokens?: number; cacheHitRatio?: number } | null
    builtinTranscriptJson?: string | null
    builtinSystemDate?: string | null
  }
): AgentSessionRecord | null {
  const db = getDb()
  const existing = db
    .prepare("SELECT * FROM agent_sessions WHERE id = ?")
    .get(sessionId) as AgentSessionRow | undefined
  if (!existing) return null

  const now = new Date().toISOString()
  db.prepare(`
    UPDATE agent_sessions SET
      native_session_id = ?,
      workspace_path = ?,
      status = ?,
      last_synced_message_id = ?,
      last_synced_run_ordinal = ?,
      negotiated_capabilities_json = ?,
      config_options_json = ?,
      context_usage_json = ?,
      builtin_transcript_json = ?,
      builtin_system_date = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    updates.nativeSessionId !== undefined ? updates.nativeSessionId : existing.native_session_id,
    updates.workspacePath !== undefined ? updates.workspacePath : existing.workspace_path,
    updates.status !== undefined ? updates.status : existing.status,
    updates.lastSyncedMessageId !== undefined
      ? updates.lastSyncedMessageId
      : existing.last_synced_message_id,
    updates.lastSyncedRunOrdinal !== undefined
      ? updates.lastSyncedRunOrdinal
      : existing.last_synced_run_ordinal,
    updates.negotiatedCapabilities !== undefined
      ? updates.negotiatedCapabilities
        ? JSON.stringify(updates.negotiatedCapabilities)
        : null
      : existing.negotiated_capabilities_json,
    updates.configOptions !== undefined
      ? JSON.stringify(updates.configOptions)
      : existing.config_options_json,
    updates.contextUsage !== undefined
      ? updates.contextUsage
        ? JSON.stringify(updates.contextUsage)
        : null
      : existing.context_usage_json,
    updates.builtinTranscriptJson !== undefined
      ? updates.builtinTranscriptJson
      : existing.builtin_transcript_json,
    updates.builtinSystemDate !== undefined
      ? updates.builtinSystemDate
      : existing.builtin_system_date,
    now,
    sessionId
  )

  const updated = db
    .prepare("SELECT * FROM agent_sessions WHERE id = ?")
    .get(sessionId) as AgentSessionRow | undefined
  return updated ? mapAgentSessionRow(updated) : null
}

export function resetAgentSessionsForThread(threadId: string): void {
  const db = getDb()
  const now = new Date().toISOString()
  db.prepare(`
    UPDATE agent_sessions SET
      native_session_id = NULL,
      status = 'idle',
      last_synced_message_id = NULL,
      last_synced_run_ordinal = 0,
      builtin_transcript_json = NULL,
      builtin_system_date = NULL,
      updated_at = ?
    WHERE thread_id = ?
  `).run(now, threadId)
}

// ── Runs CRUD ─────────────────────────────────────────────────────────────

interface RunRow {
  id: string
  thread_id: string
  ordinal: number
  parent_run_id: string | null
  agent_id: string
  provider: string
  model: string
  status: string
  user_message_id: string | null
  assistant_message_id: string | null
  agent_session_id: string | null
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  error_message: string | null
  started_at: string | null
  completed_at: string | null
  created_at: string
}

function mapRunRow(r: RunRow): RunSummary {
  return {
    id: r.id,
    threadId: r.thread_id,
    ordinal: Number(r.ordinal),
    agentId: r.agent_id,
    provider: r.provider,
    model: r.model,
    status: r.status as RunStatus,
    userMessageId: r.user_message_id ?? null,
    assistantMessageId: r.assistant_message_id ?? null,
    inputTokens: Number(r.input_tokens || 0),
    outputTokens: Number(r.output_tokens || 0),
    cacheReadTokens: Number(r.cache_read_tokens || 0),
    cacheWriteTokens: Number(r.cache_write_tokens || 0),
    errorMessage: r.error_message ?? null,
    startedAt: r.started_at ?? null,
    completedAt: r.completed_at ?? null,
    createdAt: r.created_at,
  }
}

export function getNextRunOrdinal(threadId: string): number {
  const db = getDb()
  const row = db
    .prepare("SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM runs WHERE thread_id = ?")
    .get(threadId) as { max_ord: number } | undefined
  return Number(row?.max_ord || 0) + 1
}

export function getCurrentActiveMaxOrdinal(threadId: string): number {
  const db = getDb()
  const row = db
    .prepare(
      "SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM runs WHERE thread_id = ? AND status != 'rolled_back'"
    )
    .get(threadId) as { max_ord: number } | undefined
  return Number(row?.max_ord || 0)
}

export function createRun(opts: {
  id?: string
  threadId: string
  ordinal?: number
  parentRunId?: string | null
  agentId: string
  provider: string
  model: string
  status?: RunStatus
  userMessageId?: string | null
  assistantMessageId?: string | null
  agentSessionId?: string | null
}): RunSummary {
  const db = getDb()
  const id = opts.id || uuidv4()
  const ordinal = opts.ordinal ?? getNextRunOrdinal(opts.threadId)
  const now = new Date().toISOString()

  db.prepare(`
    INSERT INTO runs (
      id, thread_id, ordinal, parent_run_id, agent_id, provider, model, status,
      user_message_id, assistant_message_id, agent_session_id,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      error_message, started_at, completed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, NULL, ?, NULL, ?)
  `).run(
    id,
    opts.threadId,
    ordinal,
    opts.parentRunId ?? null,
    opts.agentId,
    opts.provider,
    opts.model,
    opts.status ?? "starting",
    opts.userMessageId ?? null,
    opts.assistantMessageId ?? null,
    opts.agentSessionId ?? null,
    now,
    now
  )

  return getRun(id)!
}

export function getRun(runId: string): RunSummary | null {
  const db = getDb()
  const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(runId) as RunRow | undefined
  return row ? mapRunRow(row) : null
}

export function getLatestRunForThread(threadId: string): RunSummary | null {
  const db = getDb()
  const row = db
    .prepare(
      "SELECT * FROM runs WHERE thread_id = ? AND status != 'rolled_back' ORDER BY ordinal DESC LIMIT 1"
    )
    .get(threadId) as RunRow | undefined
  return row ? mapRunRow(row) : null
}

export function listRunsForThread(threadId: string): RunSummary[] {
  const db = getDb()
  const rows = db
    .prepare(
      "SELECT * FROM runs WHERE thread_id = ? AND status != 'rolled_back' ORDER BY ordinal ASC"
    )
    .all(threadId) as unknown as RunRow[]
  return rows.map(mapRunRow)
}

export function updateRun(
  runId: string,
  updates: {
    status?: RunStatus
    userMessageId?: string | null
    assistantMessageId?: string | null
    agentSessionId?: string | null
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    errorMessage?: string | null
    completedAt?: string | null
  }
): RunSummary | null {
  const db = getDb()
  const existing = db.prepare("SELECT * FROM runs WHERE id = ?").get(runId) as RunRow | undefined
  if (!existing) return null

  db.prepare(`
    UPDATE runs SET
      status = ?,
      user_message_id = ?,
      assistant_message_id = ?,
      agent_session_id = ?,
      input_tokens = ?,
      output_tokens = ?,
      cache_read_tokens = ?,
      cache_write_tokens = ?,
      error_message = ?,
      completed_at = ?
    WHERE id = ?
  `).run(
    updates.status !== undefined ? updates.status : existing.status,
    updates.userMessageId !== undefined ? updates.userMessageId : existing.user_message_id,
    updates.assistantMessageId !== undefined
      ? updates.assistantMessageId
      : existing.assistant_message_id,
    updates.agentSessionId !== undefined ? updates.agentSessionId : existing.agent_session_id,
    updates.inputTokens !== undefined ? updates.inputTokens : existing.input_tokens,
    updates.outputTokens !== undefined ? updates.outputTokens : existing.output_tokens,
    updates.cacheReadTokens !== undefined ? updates.cacheReadTokens : existing.cache_read_tokens,
    updates.cacheWriteTokens !== undefined ? updates.cacheWriteTokens : existing.cache_write_tokens,
    updates.errorMessage !== undefined ? updates.errorMessage : existing.error_message,
    updates.completedAt !== undefined ? updates.completedAt : existing.completed_at,
    runId
  )

  return getRun(runId)
}

export function getThreadUsageTelemetry(threadId: string): ThreadUsageTelemetry {
  const db = getDb()
  const agg = db
    .prepare(`
      SELECT
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens
      FROM runs
      WHERE thread_id = ? AND status != 'rolled_back'
    `)
    .get(threadId) as {
    input_tokens: number
    output_tokens: number
    cache_read_tokens: number
    cache_write_tokens: number
  }

  const inputTokens = Number(agg?.input_tokens || 0)
  const outputTokens = Number(agg?.output_tokens || 0)
  const cacheReadTokens = Number(agg?.cache_read_tokens || 0)
  const cacheWriteTokens = Number(agg?.cache_write_tokens || 0)
  const denom = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRatio = denom > 0 ? cacheReadTokens / denom : null

  const threadRow = db
    .prepare("SELECT active_agent_id FROM threads WHERE id = ?")
    .get(threadId) as { active_agent_id: string | null } | undefined
  const activeAgentId = threadRow?.active_agent_id || "builtin"
  const session = getAgentSession(threadId, activeAgentId)

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRatio,
    usedTokens: session?.contextUsage?.usedTokens,
    maxTokens: session?.contextUsage?.maxTokens,
  }
}

// ── Context Handoffs CRUD ─────────────────────────────────────────────────

export interface ContextHandoffRecord {
  id: string
  threadId: string
  targetRunId: string
  fromAgentIds: string[]
  toAgentSessionId: string
  strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
  coveredFromOrdinal: number
  coveredToOrdinal: number
  selectedMessageIds: string[]
  omittedMessageIds: string[]
  renderedText: string
  deliveryStatus: "pending" | "inline" | "injected" | "superseded"
  deliveryNativeSessionId: string | null
  createdAt: string
  updatedAt: string
}

interface ContextHandoffRow {
  id: string
  thread_id: string
  target_run_id: string
  from_agent_ids_json: string
  to_agent_session_id: string
  strategy: string
  covered_from_ordinal: number
  covered_to_ordinal: number
  selected_message_ids_json: string
  omitted_message_ids_json: string
  rendered_text: string
  delivery_status: string
  delivery_native_session_id: string | null
  created_at: string
  updated_at: string
}

function mapHandoffRow(r: ContextHandoffRow): ContextHandoffRecord {
  return {
    id: r.id,
    threadId: r.thread_id,
    targetRunId: r.target_run_id,
    fromAgentIds: safeJsonParse<string[]>(r.from_agent_ids_json, []),
    toAgentSessionId: r.to_agent_session_id,
    strategy: r.strategy as ContextHandoffRecord["strategy"],
    coveredFromOrdinal: Number(r.covered_from_ordinal),
    coveredToOrdinal: Number(r.covered_to_ordinal),
    selectedMessageIds: safeJsonParse<string[]>(r.selected_message_ids_json, []),
    omittedMessageIds: safeJsonParse<string[]>(r.omitted_message_ids_json, []),
    renderedText: r.rendered_text,
    deliveryStatus: r.delivery_status as ContextHandoffRecord["deliveryStatus"],
    deliveryNativeSessionId: r.delivery_native_session_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function createContextHandoff(opts: {
  threadId: string
  targetRunId: string
  fromAgentIds: string[]
  toAgentSessionId: string
  strategy: ContextHandoffRecord["strategy"]
  coveredFromOrdinal: number
  coveredToOrdinal: number
  selectedMessageIds: string[]
  omittedMessageIds: string[]
  renderedText: string
  deliveryStatus?: ContextHandoffRecord["deliveryStatus"]
  deliveryNativeSessionId?: string | null
}): ContextHandoffRecord {
  const db = getDb()
  const id = uuidv4()
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO context_handoffs (
      id, thread_id, target_run_id, from_agent_ids_json, to_agent_session_id,
      strategy, covered_from_ordinal, covered_to_ordinal,
      selected_message_ids_json, omitted_message_ids_json, rendered_text,
      delivery_status, delivery_native_session_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    opts.threadId,
    opts.targetRunId,
    JSON.stringify(opts.fromAgentIds),
    opts.toAgentSessionId,
    opts.strategy,
    opts.coveredFromOrdinal,
    opts.coveredToOrdinal,
    JSON.stringify(opts.selectedMessageIds),
    JSON.stringify(opts.omittedMessageIds),
    opts.renderedText,
    opts.deliveryStatus ?? "pending",
    opts.deliveryNativeSessionId ?? null,
    now,
    now
  )
  const row = db
    .prepare("SELECT * FROM context_handoffs WHERE id = ?")
    .get(id) as unknown as ContextHandoffRow
  return mapHandoffRow(row)
}

export function updateContextHandoff(
  handoffId: string,
  updates: {
    deliveryStatus?: ContextHandoffRecord["deliveryStatus"]
    deliveryNativeSessionId?: string | null
  }
): void {
  const db = getDb()
  const existing = db
    .prepare("SELECT * FROM context_handoffs WHERE id = ?")
    .get(handoffId) as ContextHandoffRow | undefined
  if (!existing) return
  const now = new Date().toISOString()
  db.prepare(`
    UPDATE context_handoffs
    SET delivery_status = ?, delivery_native_session_id = ?, updated_at = ?
    WHERE id = ?
  `).run(
    updates.deliveryStatus !== undefined ? updates.deliveryStatus : existing.delivery_status,
    updates.deliveryNativeSessionId !== undefined
      ? updates.deliveryNativeSessionId
      : existing.delivery_native_session_id,
    now,
    handoffId
  )
}

export function getPendingHandoffForSession(
  threadId: string,
  agentSessionId: string
): ContextHandoffRecord | null {
  const db = getDb()
  const row = db
    .prepare(`
      SELECT * FROM context_handoffs
      WHERE thread_id = ? AND to_agent_session_id = ? AND delivery_status = 'pending'
      ORDER BY created_at DESC LIMIT 1
    `)
    .get(threadId, agentSessionId) as ContextHandoffRow | undefined
  return row ? mapHandoffRow(row) : null
}

export function supersedePendingHandoffs(threadId: string, agentSessionId?: string): void {
  const db = getDb()
  const now = new Date().toISOString()
  if (agentSessionId) {
    db.prepare(`
      UPDATE context_handoffs
      SET delivery_status = 'superseded', updated_at = ?
      WHERE thread_id = ? AND to_agent_session_id = ? AND delivery_status = 'pending'
    `).run(now, threadId, agentSessionId)
  } else {
    db.prepare(`
      UPDATE context_handoffs
      SET delivery_status = 'superseded', updated_at = ?
      WHERE thread_id = ? AND delivery_status = 'pending'
    `).run(now, threadId)
  }
}

// ── Queued Messages CRUD ──────────────────────────────────────────────────

interface QueuedMessageRow {
  id: string
  thread_id: string
  content: string
  files_json: string
  target_agent_id: string | null
  target_provider: string | null
  target_model: string | null
  config_overrides_json?: string | null
  position: number
  status: string
  created_at: string
}

function mapQueuedRow(r: QueuedMessageRow): QueuedTurn {
  return {
    id: r.id,
    threadId: r.thread_id,
    content: r.content,
    files: safeJsonParse<UploadedFileContext[]>(r.files_json, []),
    targetAgentId: r.target_agent_id ?? null,
    targetProvider: r.target_provider ?? null,
    targetModel: r.target_model ?? null,
    configOverrides: r.config_overrides_json
      ? safeJsonParse<Record<string, string> | undefined>(r.config_overrides_json, undefined)
      : undefined,
    position: Number(r.position),
    createdAt: r.created_at,
  }
}

export function listQueuedMessages(threadId: string): QueuedTurn[] {
  const db = getDb()
  const rows = db
    .prepare(
      "SELECT * FROM queued_messages WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC"
    )
    .all(threadId) as unknown as QueuedMessageRow[]
  return rows.map(mapQueuedRow)
}

export function enqueueMessage(opts: {
  threadId: string
  content: string
  files?: UploadedFileContext[]
  targetAgentId?: string | null
  targetProvider?: string | null
  targetModel?: string | null
  configOverrides?: Record<string, string>
}): QueuedTurn {
  const db = getDb()
  const id = uuidv4()
  const now = new Date().toISOString()
  const posRow = db
    .prepare("SELECT COALESCE(MAX(position), 0) AS max_pos FROM queued_messages WHERE thread_id = ?")
    .get(opts.threadId) as { max_pos: number } | undefined
  const position = Number(posRow?.max_pos || 0) + 1
  const overridesJson =
    opts.configOverrides && Object.keys(opts.configOverrides).length > 0
      ? JSON.stringify(opts.configOverrides)
      : null

  db.prepare(`
    INSERT INTO queued_messages (
      id, thread_id, content, files_json, target_agent_id, target_provider, target_model, config_overrides_json, position, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)
  `).run(
    id,
    opts.threadId,
    opts.content,
    JSON.stringify(opts.files || []),
    opts.targetAgentId ?? null,
    opts.targetProvider ?? null,
    opts.targetModel ?? null,
    overridesJson,
    position,
    now
  )

  return {
    id,
    threadId: opts.threadId,
    content: opts.content,
    files: opts.files || [],
    targetAgentId: opts.targetAgentId ?? null,
    targetProvider: opts.targetProvider ?? null,
    targetModel: opts.targetModel ?? null,
    configOverrides: opts.configOverrides,
    position,
    createdAt: now,
  }
}

export function updateQueuedMessage(
  threadId: string,
  queuedId: string,
  content: string
): QueuedTurn | null {
  const db = getDb()
  const res = db
    .prepare(
      "UPDATE queued_messages SET content = ? WHERE id = ? AND thread_id = ? AND status = 'queued'"
    )
    .run(content, queuedId, threadId)
  if (Number(res.changes) === 0) return null
  const row = db
    .prepare("SELECT * FROM queued_messages WHERE id = ?")
    .get(queuedId) as QueuedMessageRow | undefined
  return row ? mapQueuedRow(row) : null
}

export function removeQueuedMessage(threadId: string, queuedId: string): boolean {
  const db = getDb()
  const res = db
    .prepare(
      "UPDATE queued_messages SET status = 'cancelled' WHERE id = ? AND thread_id = ? AND status = 'queued'"
    )
    .run(queuedId, threadId)
  return Number(res.changes) > 0
}

export function popNextQueuedMessage(threadId: string): QueuedTurn | null {
  const db = getDb()
  db.exec("BEGIN IMMEDIATE;")
  try {
    const row = db
      .prepare(
        "SELECT * FROM queued_messages WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC LIMIT 1"
      )
      .get(threadId) as QueuedMessageRow | undefined
    if (!row) {
      db.exec("COMMIT;")
      return null
    }
    db.prepare("UPDATE queued_messages SET status = 'dispatching' WHERE id = ?").run(row.id)
    db.exec("COMMIT;")
    return mapQueuedRow(row)
  } catch (err) {
    try {
      db.exec("ROLLBACK;")
    } catch {
      // ignore
    }
    throw err
  }
}

export function markQueuedMessageDispatched(queuedId: string): void {
  const db = getDb()
  db.prepare("DELETE FROM queued_messages WHERE id = ?").run(queuedId)
}

export function requeueDispatchingMessage(queuedId: string): void {
  const db = getDb()
  db.prepare("UPDATE queued_messages SET status = 'queued' WHERE id = ?").run(queuedId)
}

export function setThreadQueueHeld(threadId: string, held: boolean): void {
  const db = getDb()
  db.prepare("UPDATE threads SET queue_held = ? WHERE id = ?").run(held ? 1 : 0, threadId)
}

export function isThreadQueueHeld(threadId: string): boolean {
  const db = getDb()
  const row = db.prepare("SELECT queue_held FROM threads WHERE id = ?").get(threadId) as
    | { queue_held: number | null }
    | undefined
  return Boolean(row?.queue_held)
}

export function countQueuedMessages(threadId: string): number {
  const db = getDb()
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM queued_messages WHERE thread_id = ? AND status = 'queued'")
    .get(threadId) as { cnt: number } | undefined
  return Number(row?.cnt || 0)
}

export function listThreadsWithQueuedMessages(): Array<{
  threadId: string
  queuedCount: number
  queueHeld: boolean
  activeAgentId: string
}> {
  const db = getDb()
  const rows = db
    .prepare(`
      SELECT
        q.thread_id AS thread_id,
        COUNT(*) AS queued_count,
        COALESCE(t.queue_held, 0) AS queue_held,
        COALESCE(t.active_agent_id, 'builtin') AS active_agent_id
      FROM queued_messages q
      JOIN threads t ON t.id = q.thread_id
      WHERE q.status = 'queued'
      GROUP BY q.thread_id
    `)
    .all() as Array<{
    thread_id: string
    queued_count: number
    queue_held: number
    active_agent_id: string
  }>
  return rows.map((r) => ({
    threadId: r.thread_id,
    queuedCount: Number(r.queued_count),
    queueHeld: Boolean(r.queue_held),
    activeAgentId: r.active_agent_id || "builtin",
  }))
}

// ── Checkpoints CRUD ──────────────────────────────────────────────────────

export interface CheckpointRecord extends CheckpointSummary {
  workspacePath: string
  gitRefBefore: string | null
  gitRefAfter: string | null
}

interface CheckpointRow {
  id: string
  thread_id: string
  run_id: string
  run_ordinal: number
  workspace_path: string
  git_ref_before: string | null
  git_ref_after: string | null
  files_changed_json: string
  status: string
  created_at: string
}

function mapCheckpointRow(r: CheckpointRow): CheckpointRecord {
  return {
    id: r.id,
    threadId: r.thread_id,
    runId: r.run_id,
    runOrdinal: Number(r.run_ordinal),
    workspacePath: r.workspace_path,
    gitRefBefore: r.git_ref_before ?? null,
    gitRefAfter: r.git_ref_after ?? null,
    filesChanged: safeJsonParse<string[]>(r.files_changed_json, []),
    status: r.status as CheckpointSummary["status"],
    createdAt: r.created_at,
  }
}

export function createCheckpoint(opts: {
  threadId: string
  runId: string
  runOrdinal: number
  workspacePath: string
  gitRefBefore?: string | null
  status?: CheckpointSummary["status"]
}): CheckpointRecord {
  const db = getDb()
  const id = uuidv4()
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO checkpoints (
      id, thread_id, run_id, run_ordinal, workspace_path,
      git_ref_before, git_ref_after, files_changed_json, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?)
  `).run(
    id,
    opts.threadId,
    opts.runId,
    opts.runOrdinal,
    opts.workspacePath,
    opts.gitRefBefore ?? null,
    opts.status ?? "pending",
    now
  )
  const row = db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(id) as unknown as CheckpointRow
  return mapCheckpointRow(row)
}

export function updateCheckpoint(
  checkpointId: string,
  updates: {
    gitRefBefore?: string | null
    gitRefAfter?: string | null
    filesChanged?: string[]
    status?: CheckpointSummary["status"]
  }
): CheckpointRecord | null {
  const db = getDb()
  const existing = db
    .prepare("SELECT * FROM checkpoints WHERE id = ?")
    .get(checkpointId) as CheckpointRow | undefined
  if (!existing) return null

  db.prepare(`
    UPDATE checkpoints SET
      git_ref_before = ?,
      git_ref_after = ?,
      files_changed_json = ?,
      status = ?
    WHERE id = ?
  `).run(
    updates.gitRefBefore !== undefined ? updates.gitRefBefore : existing.git_ref_before,
    updates.gitRefAfter !== undefined ? updates.gitRefAfter : existing.git_ref_after,
    updates.filesChanged !== undefined
      ? JSON.stringify(updates.filesChanged)
      : existing.files_changed_json,
    updates.status !== undefined ? updates.status : existing.status,
    checkpointId
  )

  const row = db
    .prepare("SELECT * FROM checkpoints WHERE id = ?")
    .get(checkpointId) as CheckpointRow | undefined
  return row ? mapCheckpointRow(row) : null
}

export function listCheckpointsForThread(threadId: string): CheckpointSummary[] {
  const db = getDb()
  const rows = db
    .prepare(
      "SELECT * FROM checkpoints WHERE thread_id = ? AND status != 'rolled_back' ORDER BY run_ordinal ASC"
    )
    .all(threadId) as unknown as CheckpointRow[]
  return rows.map((r) => {
    const rec = mapCheckpointRow(r)
    return {
      id: rec.id,
      threadId: rec.threadId,
      runId: rec.runId,
      runOrdinal: rec.runOrdinal,
      filesChanged: rec.filesChanged,
      status: rec.status,
      createdAt: rec.createdAt,
    }
  })
}

export function listFullCheckpointsForThread(threadId: string): CheckpointRecord[] {
  const db = getDb()
  const rows = db
    .prepare("SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY run_ordinal ASC")
    .all(threadId) as unknown as CheckpointRow[]
  return rows.map(mapCheckpointRow)
}

export function getCheckpointForOrdinal(
  threadId: string,
  runOrdinal: number
): CheckpointRecord | null {
  const db = getDb()
  const row = db
    .prepare(
      "SELECT * FROM checkpoints WHERE thread_id = ? AND run_ordinal = ? AND status != 'rolled_back' ORDER BY created_at DESC LIMIT 1"
    )
    .get(threadId, runOrdinal) as CheckpointRow | undefined
  return row ? mapCheckpointRow(row) : null
}

// ── Thread Compactions CRUD ───────────────────────────────────────────────

export interface ThreadCompactionRecord {
  id: string
  threadId: string
  agentId: string
  compactedThroughMessageId: string
  compactedThroughOrdinal: number
  summaryText: string
  estimatedTokens: number
  createdAt: string
}

export function getLatestCompaction(
  threadId: string,
  agentId = "builtin"
): ThreadCompactionRecord | null {
  const db = getDb()
  const row = db
    .prepare(
      "SELECT * FROM thread_compactions WHERE thread_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT 1"
    )
    .get(threadId, agentId) as
    | {
        id: string
        thread_id: string
        agent_id: string
        compacted_through_message_id: string
        compacted_through_ordinal: number
        summary_text: string
        estimated_tokens: number
        created_at: string
      }
    | undefined
  if (!row) return null
  return {
    id: row.id,
    threadId: row.thread_id,
    agentId: row.agent_id,
    compactedThroughMessageId: row.compacted_through_message_id,
    compactedThroughOrdinal: Number(row.compacted_through_ordinal),
    summaryText: row.summary_text,
    estimatedTokens: Number(row.estimated_tokens || 0),
    createdAt: row.created_at,
  }
}

export function saveThreadCompaction(opts: {
  threadId: string
  agentId?: string
  compactedThroughMessageId: string
  compactedThroughOrdinal: number
  summaryText: string
  estimatedTokens: number
}): ThreadCompactionRecord {
  const db = getDb()
  const id = uuidv4()
  const now = new Date().toISOString()
  const agentId = opts.agentId || "builtin"
  db.prepare(`
    INSERT INTO thread_compactions (
      id, thread_id, agent_id, compacted_through_message_id,
      compacted_through_ordinal, summary_text, estimated_tokens, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    opts.threadId,
    agentId,
    opts.compactedThroughMessageId,
    opts.compactedThroughOrdinal,
    opts.summaryText,
    opts.estimatedTokens,
    now
  )
  return {
    id,
    threadId: opts.threadId,
    agentId,
    compactedThroughMessageId: opts.compactedThroughMessageId,
    compactedThroughOrdinal: opts.compactedThroughOrdinal,
    summaryText: opts.summaryText,
    estimatedTokens: opts.estimatedTokens,
    createdAt: now,
  }
}

export function commitRollbackTransaction(threadId: string, targetRunOrdinal: number): void {
  const db = getDb()
  const now = new Date().toISOString()
  db.exec("BEGIN IMMEDIATE;")
  try {
    const rolledBackRuns = db
      .prepare("SELECT id FROM runs WHERE thread_id = ? AND ordinal > ? AND status != 'rolled_back'")
      .all(threadId, targetRunOrdinal) as Array<{ id: string }>

    db.prepare(`
      UPDATE runs SET status = 'rolled_back'
      WHERE thread_id = ? AND ordinal > ?
    `).run(threadId, targetRunOrdinal)

    if (rolledBackRuns.length > 0) {
      const markMsg = db.prepare("UPDATE messages SET rolled_back = 1 WHERE thread_id = ? AND run_id = ?")
      const delFts = db.prepare(
        "DELETE FROM messages_fts WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ? AND run_id = ?)"
      )
      for (const r of rolledBackRuns) {
        markMsg.run(threadId, r.id)
        try {
          delFts.run(threadId, r.id)
        } catch {
          // ignore FTS errors
        }
      }
    } else if (targetRunOrdinal === 0) {
      db.prepare("UPDATE messages SET rolled_back = 1 WHERE thread_id = ?").run(threadId)
      try {
        db.prepare("DELETE FROM messages_fts WHERE thread_id = ?").run(threadId)
      } catch {
        // ignore
      }
    }

    db.prepare(`
      UPDATE checkpoints SET status = 'rolled_back'
      WHERE thread_id = ? AND run_ordinal > ?
    `).run(threadId, targetRunOrdinal)

    db.prepare(`
      DELETE FROM thread_compactions
      WHERE thread_id = ? AND compacted_through_ordinal > ?
    `).run(threadId, targetRunOrdinal)

    // Invalidate builtin transcript so it rebuilds cleanly from non-rolled-back messages
    db.prepare(`
      UPDATE agent_sessions
      SET builtin_transcript_json = NULL,
          builtin_system_date = NULL,
          updated_at = ?
      WHERE thread_id = ? AND agent_id = 'builtin'
    `).run(now, threadId)

    db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
    db.exec("COMMIT;")
  } catch (err) {
    try {
      db.exec("ROLLBACK;")
    } catch {
      // ignore
    }
    throw err
  }
}
