/**
 * 云端 SQLite 建库、版本化迁移（v1–v15）与旧 JSON 一次性迁移逻辑。
 */

import { promises as fs } from 'fs'
import { createRequire } from 'module'
import * as path from 'path'
import type { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite'
import {
  CLOUD_DEFAULT_ROLE_ID,
  DEFAULT_CLOUD_ROLE_CAPABILITIES,
  type CloudTaskResult,
} from 'pi-bridge'
import { readJson } from './atomic.js'
import { parseJsonSafe, parseTaskNumericId } from './mappers.js'
import {
  CLOUD_DB_SCHEMA_VERSION,
  KV_ACCOUNT,
  KV_CLIENT_STATE,
  KV_CONFIG,
  KV_MIGRATED,
  KV_TASK_SEQ,
  type AccountsFile,
  type AuthorizationsFile,
  type ClientStateFile,
  type ConfigFile,
  type DeviceRecord,
  type DevicesFile,
  type PairingFile,
  type TasksFile,
  type UnitsFile,
} from './types.js'

const requireFromHere = createRequire(import.meta.url)

export function openSqliteDatabase(dbPath: string): SqliteDatabaseSync {
  const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite')
  return new DatabaseSync(dbPath)
}

export function readSchemaVersion(db: SqliteDatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  return Number(row?.user_version ?? 0)
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** 初始化数据库连接 PRAGMA，校验并依次执行 v1–v15 迁移及旧 JSON 一次性导入 */
export async function initializeCloudDatabase(
  db: SqliteDatabaseSync,
  dataDir: string
): Promise<void> {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA journal_size_limit = 16777216;
  `)

  const versionBefore = readSchemaVersion(db)
  if (versionBefore > CLOUD_DB_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported cloud.db schema version ${versionBefore} (supported <= ${CLOUD_DB_SCHEMA_VERSION}); upgrade Pi Cloud before opening this database.`
    )
  }
  if (versionBefore < 1) {
    applyMigrationV1(db)
  }

  await migrateLegacyJsonIfNeeded(db, dataDir)

  if (readSchemaVersion(db) < 2) applyMigrationV2(db)
  if (readSchemaVersion(db) < 3) applyMigrationV3(db)
  if (readSchemaVersion(db) < 4) applyMigrationV4(db)
  if (readSchemaVersion(db) < 5) applyMigrationV5(db)
  if (readSchemaVersion(db) < 6) applyMigrationV6(db)
  if (readSchemaVersion(db) < 7) applyMigrationV7(db)
  if (readSchemaVersion(db) < 8) applyMigrationV8(db)
  if (readSchemaVersion(db) < 9) applyMigrationV9(db)
  if (readSchemaVersion(db) < 10) applyMigrationV10(db)
  if (readSchemaVersion(db) < 11) applyMigrationV11(db)
  if (readSchemaVersion(db) < 12) applyMigrationV12(db)
  if (readSchemaVersion(db) < 13) applyMigrationV13(db)
  if (readSchemaVersion(db) < 14) applyMigrationV14(db)
  if (readSchemaVersion(db) < 15) applyMigrationV15(db)
}

/** v0 → v1：基础业务表结构 */
function applyMigrationV1(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        revoked_at INTEGER,
        last_seen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        hash TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS authorizations (
        id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        confirmed_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_device_status
        ON tasks(device_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_idempotency
        ON tasks(idempotency_key);

      CREATE TABLE IF NOT EXISTS task_diffs (
        task_id TEXT PRIMARY KEY,
        diff_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS units (
        unit_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        closed_at INTEGER,
        created_at INTEGER NOT NULL,
        data_json TEXT NOT NULL
      );

      PRAGMA user_version = 1;
    `)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v1 → v2：规范化索引、设备 Token KID 索引列、memories/dreams 统一入库与单调 task_seq */
function applyMigrationV2(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const deviceCols = new Set(
      (db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string }>).map((c) => c.name)
    )
    if (!deviceCols.has('token_kid')) {
      db.exec('ALTER TABLE devices ADD COLUMN token_kid TEXT')
    }
    if (!deviceCols.has('client_token_kid')) {
      db.exec('ALTER TABLE devices ADD COLUMN client_token_kid TEXT')
    }

    const existingDevices = db
      .prepare('SELECT id, data_json FROM devices')
      .all() as Array<{ id: string; data_json: string }>
    const backfillDevice = db.prepare(
      'UPDATE devices SET token_kid = ?, client_token_kid = ? WHERE id = ?'
    )
    for (const row of existingDevices) {
      const parsed = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
      if (!parsed) continue
      const tokenKid = parsed.token?.kid ?? null
      const clientTokenKid = parsed.clientToken?.kid ?? null
      if (tokenKid !== null || clientTokenKid !== null) {
        backfillDevice.run(tokenKid, clientTokenKid, row.id)
      }
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_devices_token_kid
        ON devices(token_kid);
      CREATE INDEX IF NOT EXISTS idx_devices_client_token_kid
        ON devices(client_token_kid);
      CREATE INDEX IF NOT EXISTS idx_tasks_created
        ON tasks(created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_tasks_status_updated
        ON tasks(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_units_closed_created
        ON units(closed_at, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_auth_active
        ON authorizations(revoked_at, expires_at, confirmed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pairing_active
        ON pairing_codes(used_at, expires_at);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        source TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_pinned_updated
        ON memories(pinned DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_source_updated
        ON memories(source, updated_at ASC);

      CREATE TABLE IF NOT EXISTS dreams (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        trigger TEXT NOT NULL,
        summary TEXT NOT NULL,
        added INTEGER NOT NULL,
        merged INTEGER NOT NULL,
        removed INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dreams_at
        ON dreams(at DESC);
    `)

    const existingTaskIds = db
      .prepare('SELECT id FROM tasks')
      .all() as Array<{ id: string }>
    let maxSeq = 0
    for (const row of existingTaskIds) {
      const num = parseTaskNumericId(row.id)
      if (num > maxSeq) maxSeq = num
    }
    db.prepare('INSERT OR IGNORE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      KV_TASK_SEQ,
      JSON.stringify({ seq: maxSeq }),
      Date.now()
    )

    db.exec('PRAGMA user_version = 2')
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v2 → v3：云端 MCP 服务器加密配置表 */
function applyMigrationV3(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        transport TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_cipher TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_mcp_servers_updated
        ON mcp_servers(updated_at DESC);

      PRAGMA user_version = 3;
    `)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v3 → v4：定时任务与结构化提醒执行记录表 */
function applyMigrationV4(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        cron_expr TEXT,
        run_at INTEGER,
        timezone TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        next_run_at INTEGER,
        last_status TEXT,
        last_error TEXT,
        created_by TEXT NOT NULL DEFAULT 'user',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_schedules_enabled_next
        ON schedules(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        schedule_title TEXT NOT NULL,
        fired_at INTEGER NOT NULL,
        completed_at INTEGER,
        status TEXT NOT NULL,
        summary TEXT,
        error TEXT,
        FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule_fired
        ON schedule_runs(schedule_id, fired_at DESC);

      CREATE INDEX IF NOT EXISTS idx_schedule_runs_fired
        ON schedule_runs(fired_at DESC);

      PRAGMA user_version = 4;
    `)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v4 → v5：多模态附件表 + SQLite FTS5 个人知识库表 */
function applyMigrationV5(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        storage_name TEXT NOT NULL,
        extracted_text TEXT,
        created_at INTEGER NOT NULL,
        used_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_created
        ON attachments(created_at DESC);

      CREATE TABLE IF NOT EXISTS knowledge_docs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        chunk_count INTEGER NOT NULL DEFAULT 0,
        char_count INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'upload',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_knowledge_docs_updated
        ON knowledge_docs(updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_knowledge_docs_hash
        ON knowledge_docs(content_hash);

      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        heading TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        char_count INTEGER NOT NULL,
        FOREIGN KEY (doc_id) REFERENCES knowledge_docs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_doc_idx
        ON knowledge_chunks(doc_id, chunk_index);

      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(
        title,
        heading,
        content,
        tokenize='trigram'
      );

      PRAGMA user_version = 5;
    `)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v5 → v6：云端工具审批策略表 + 后台 Sub-Agent 任务表 + schedules.execution_mode 列 */
function applyMigrationV6(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const scheduleCols = new Set(
      (db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>).map((c) => c.name)
    )
    if (!scheduleCols.has('execution_mode')) {
      db.exec("ALTER TABLE schedules ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'main'")
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS tool_approval_policies (
        tool_name TEXT PRIMARY KEY,
        policy TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subagent_runs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        report TEXT,
        error TEXT,
        tool_calls_count INTEGER NOT NULL DEFAULT 0,
        knowledge_doc_id TEXT,
        schedule_id TEXT,
        save_to_knowledge INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_subagent_runs_created
        ON subagent_runs(created_at DESC);

      PRAGMA user_version = 6;
    `)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v6 → v7：后台 Sub-Agent 轮次计数（turns_count）与独立执行步骤轨迹（steps_json） */
function applyMigrationV7(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const subagentCols = new Set(
      (db.prepare('PRAGMA table_info(subagent_runs)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    )
    if (!subagentCols.has('turns_count')) {
      db.exec('ALTER TABLE subagent_runs ADD COLUMN turns_count INTEGER NOT NULL DEFAULT 0')
    }
    if (!subagentCols.has('steps_json')) {
      db.exec('ALTER TABLE subagent_runs ADD COLUMN steps_json TEXT')
    }
    db.exec('PRAGMA user_version = 7;')
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v7 → v8：自有客户端推送订阅表（Web Push + 预留原生 Mobile App APNs/FCM） */
function applyMigrationV8(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'web_push',
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT,
        auth TEXT,
        device_token TEXT,
        device_label TEXT NOT NULL DEFAULT '',
        user_agent TEXT,
        created_at INTEGER NOT NULL,
        last_ok_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_push_subscriptions_created
        ON push_subscriptions(created_at DESC);

      PRAGMA user_version = 8;
    `)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/**
 * v8 → v9：多角色 Personal Agent 底座（`roles` / `role_read_state` + 既有表增量 `role_id` 列）。
 * 全部新增列带默认值或允许 NULL，并自动写入内置 `default`（主管家）角色，确保现网数据 100% 无损升级。
 */
function applyMigrationV9(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS roles (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        avatar TEXT NOT NULL DEFAULT 'sparkles',
        description TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        session_id TEXT,
        model_id TEXT,
        thinking_level TEXT,
        capabilities_json TEXT NOT NULL,
        memory_policy TEXT NOT NULL DEFAULT 'global_plus_role',
        knowledge_tags_json TEXT NOT NULL DEFAULT '[]',
        is_default INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_roles_archived_sort
        ON roles(archived ASC, is_default DESC, sort_order ASC, created_at ASC);

      CREATE TABLE IF NOT EXISTS role_read_state (
        role_id TEXT PRIMARY KEY,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        last_read_at INTEGER NOT NULL DEFAULT 0
      );
    `)

    const hasCol = (table: string, col: string): boolean => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
      return cols.some((c) => c.name === col)
    }

    if (!hasCol('memories', 'role_id')) {
      db.exec('ALTER TABLE memories ADD COLUMN role_id TEXT')
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_memories_role_pinned ON memories(role_id, pinned DESC, updated_at DESC)'
    )

    if (!hasCol('schedules', 'role_id')) {
      db.exec("ALTER TABLE schedules ADD COLUMN role_id TEXT NOT NULL DEFAULT 'default'")
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_schedules_role ON schedules(role_id, enabled DESC)')

    if (!hasCol('subagent_runs', 'caller_role_id')) {
      db.exec("ALTER TABLE subagent_runs ADD COLUMN caller_role_id TEXT NOT NULL DEFAULT 'default'")
    }
    if (!hasCol('subagent_runs', 'target_role_id')) {
      db.exec('ALTER TABLE subagent_runs ADD COLUMN target_role_id TEXT')
    }

    if (!hasCol('tasks', 'role_id')) {
      db.exec("ALTER TABLE tasks ADD COLUMN role_id TEXT NOT NULL DEFAULT 'default'")
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_role ON tasks(role_id, created_at DESC)')

    const now = Date.now()
    db.prepare(
      `INSERT OR IGNORE INTO roles (
        id, slug, name, avatar, description, system_prompt, session_id, model_id, thinking_level,
        capabilities_json, memory_policy, knowledge_tags_json, is_default, archived, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      CLOUD_DEFAULT_ROLE_ID,
      'chief',
      '主管家',
      'sparkles',
      '全能云端个人总管家，统筹日常对话、定时提醒、知识沉淀与专家委派。',
      '',
      null,
      null,
      null,
      JSON.stringify(DEFAULT_CLOUD_ROLE_CAPABILITIES),
      'global_plus_role',
      '[]',
      1,
      0,
      0,
      now,
      now
    )

    const clientStateRow = db.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(KV_CLIENT_STATE) as
      | { value_json?: string }
      | undefined
    const clientState = parseJsonSafe<ClientStateFile>(clientStateRow?.value_json, {
      lastClientLeftAt: null,
    })
    const initialLastReadSeq =
      typeof clientState.lastReadSeq === 'number' && Number.isFinite(clientState.lastReadSeq)
        ? Math.max(0, Math.floor(clientState.lastReadSeq))
        : 0
    const initialLastReadAt =
      typeof clientState.lastReadAt === 'number' && Number.isFinite(clientState.lastReadAt)
        ? clientState.lastReadAt
        : 0
    db.prepare(
      'INSERT OR IGNORE INTO role_read_state (role_id, last_read_seq, last_read_at) VALUES (?, ?, ?)'
    ).run(CLOUD_DEFAULT_ROLE_ID, initialLastReadSeq, initialLastReadAt)

    db.exec('PRAGMA user_version = 9;')
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v9 → v10：知识库新增 `raw_content` 无损原文列，消除长文档阅读/编辑的分块截断与标题丢失 */
function applyMigrationV10(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const cols = db.prepare('PRAGMA table_info(knowledge_docs)').all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === 'raw_content')) {
      db.exec('ALTER TABLE knowledge_docs ADD COLUMN raw_content TEXT')
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_status_created ON tasks(status, created_at);')
    db.exec('PRAGMA user_version = 10;')
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v10 → v11：authorizations 增加 role_id 实现跨角色隔离；roles 增加 last_message_preview/last_message_at 持久化侧栏预览 */
function applyMigrationV11(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const hasCol = (table: string, col: string): boolean => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
      return cols.some((c) => c.name === col)
    }
    if (!hasCol('authorizations', 'role_id')) {
      db.exec("ALTER TABLE authorizations ADD COLUMN role_id TEXT NOT NULL DEFAULT 'default'")
      db.exec(
        "UPDATE authorizations SET role_id = COALESCE(NULLIF(TRIM(json_extract(data_json, '$.roleId')), ''), 'default')"
      )
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_authorizations_role ON authorizations(role_id, revoked_at, expires_at);'
    )

    if (!hasCol('roles', 'last_message_preview')) {
      db.exec('ALTER TABLE roles ADD COLUMN last_message_preview TEXT')
    }
    if (!hasCol('roles', 'last_message_at')) {
      db.exec('ALTER TABLE roles ADD COLUMN last_message_at INTEGER')
    }

    db.exec('PRAGMA user_version = 11;')
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/**
 * v11 → v12：陪伴型 AI 底座（角色级持久化 companionConfig、情景/时效记忆扩展列、
 * 本地量化向量表 `memory_embeddings`、近期状态 `role_living_state`、角色日记 `role_diary_entries` 与主动关怀日志 `proactive_logs`）。
 */
function applyMigrationV12(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const hasCol = (table: string, col: string): boolean => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
      return cols.some((c) => c.name === col)
    }

    if (!hasCol('roles', 'companion_config_json')) {
      db.exec('ALTER TABLE roles ADD COLUMN companion_config_json TEXT')
    }

    if (!hasCol('memories', 'event_at')) {
      db.exec('ALTER TABLE memories ADD COLUMN event_at INTEGER')
    }
    if (!hasCol('memories', 'expires_at')) {
      db.exec('ALTER TABLE memories ADD COLUMN expires_at INTEGER')
    }
    if (!hasCol('memories', 'salience')) {
      db.exec('ALTER TABLE memories ADD COLUMN salience REAL NOT NULL DEFAULT 1.0')
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_event_at ON memories(event_at)')
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_expires_at ON memories(expires_at)')

    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_embeddings (
        memory_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model ON memory_embeddings(model);

      CREATE TABLE IF NOT EXISTS role_living_state (
        role_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL DEFAULT '',
        mood_hint TEXT NOT NULL DEFAULT '',
        open_threads_json TEXT NOT NULL DEFAULT '[]',
        last_extracted_entry_id TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS role_diary_entries (
        id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        date_key TEXT NOT NULL,
        content TEXT NOT NULL,
        mood TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(role_id, date_key)
      );
      CREATE INDEX IF NOT EXISTS idx_role_diary_role_date
        ON role_diary_entries(role_id, date_key DESC);

      CREATE TABLE IF NOT EXISTS proactive_logs (
        id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        status TEXT NOT NULL,
        trigger TEXT,
        reason TEXT NOT NULL DEFAULT '',
        preview TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_proactive_logs_role_at
        ON proactive_logs(role_id, at DESC);
    `)

    db.exec('PRAGMA user_version = 12;')
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v12 → v13：消息轻量反应持久化（Companion Phase 4） */
function applyMigrationV13(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_reactions (
        role_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        reaction_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (role_id, message_id, reaction_key)
      );
      CREATE INDEX IF NOT EXISTS idx_message_reactions_role
        ON message_reactions(role_id, message_id);

      PRAGMA user_version = 13;
    `)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v13 → v14：角色级全局用户档案继承开关（use_global_user_profile，默认 1 开启） */
function applyMigrationV14(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const cols = db.prepare('PRAGMA table_info(roles)').all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === 'use_global_user_profile')) {
      db.exec('ALTER TABLE roles ADD COLUMN use_global_user_profile INTEGER NOT NULL DEFAULT 1')
    }
    db.exec('PRAGMA user_version = 14;')
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/** v14 → v15：索引化 tasks.work_unit_id/dispatched_at、attachments.role_id、schedules.consecutive_failures、tool_approval_policies.server_id 与热路径索引 */
function applyMigrationV15(db: SqliteDatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>
    if (!taskCols.some((c) => c.name === 'work_unit_id')) {
      db.exec('ALTER TABLE tasks ADD COLUMN work_unit_id TEXT')
    }
    if (!taskCols.some((c) => c.name === 'dispatched_at')) {
      db.exec('ALTER TABLE tasks ADD COLUMN dispatched_at INTEGER')
    }
    db.exec(`
      UPDATE tasks
         SET work_unit_id = COALESCE(work_unit_id, json_extract(data_json, '$.spec.workUnitId')),
             dispatched_at = COALESCE(dispatched_at, CAST(json_extract(data_json, '$.dispatchedAt') AS INTEGER))
       WHERE work_unit_id IS NULL OR dispatched_at IS NULL;
    `)

    const attachmentCols = db
      .prepare('PRAGMA table_info(attachments)')
      .all() as Array<{ name: string }>
    if (!attachmentCols.some((c) => c.name === 'role_id')) {
      db.exec('ALTER TABLE attachments ADD COLUMN role_id TEXT')
    }

    const policyCols = db
      .prepare('PRAGMA table_info(tool_approval_policies)')
      .all() as Array<{ name: string }>
    if (!policyCols.some((c) => c.name === 'server_id')) {
      db.exec('ALTER TABLE tool_approval_policies ADD COLUMN server_id TEXT')
    }

    const scheduleCols = db
      .prepare('PRAGMA table_info(schedules)')
      .all() as Array<{ name: string }>
    if (!scheduleCols.some((c) => c.name === 'consecutive_failures')) {
      db.exec('ALTER TABLE schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0')
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_work_unit_status
        ON tasks(work_unit_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_dispatched_status
        ON tasks(status, dispatched_at);
      CREATE INDEX IF NOT EXISTS idx_attachments_role
        ON attachments(role_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_unused_created
        ON attachments(created_at) WHERE used_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_attachments_used_at
        ON attachments(used_at) WHERE used_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_memories_updated
        ON memories(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_role_pinned_updated
        ON memories(role_id, pinned DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_proactive_logs_role_status_at
        ON proactive_logs(role_id, status, at DESC);
      DROP INDEX IF EXISTS idx_message_reactions_role;
      CREATE INDEX IF NOT EXISTS idx_message_reactions_role_created
        ON message_reactions(role_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_tool_approval_policies_server
        ON tool_approval_policies(server_id);

      PRAGMA user_version = 15;
    `)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  }
}

/**
 * 首次升级自动把旧 `*.json` 与 `task-diffs/*.json` 一次性导入 SQLite，保留原文件作回滚备份。
 * 必须用 INSERT OR IGNORE，确保不覆盖库内已存在的新数据。
 */
async function migrateLegacyJsonIfNeeded(
  db: SqliteDatabaseSync,
  dataDir: string
): Promise<void> {
  const marker = db.prepare('SELECT 1 FROM kv_state WHERE key = ?').get(KV_MIGRATED)
  if (marker) return

  const file = (name: string) => path.join(dataDir, name)
  const legacyPaths = [
    file('accounts.json'),
    file('devices.json'),
    file('pairing.json'),
    file('tasks.json'),
    file('units.json'),
    file('config.json'),
    file('authorizations.json'),
    file('client-state.json'),
  ]
  const diffsDir = file('task-diffs')

  const checks = await Promise.all([...legacyPaths.map(fileExists), fileExists(diffsDir)])
  const hasAnyLegacy = checks.some(Boolean)

  if (!hasAnyLegacy) {
    db.prepare('INSERT OR IGNORE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      KV_MIGRATED,
      JSON.stringify({ migratedAt: Date.now(), hadLegacyFiles: false }),
      Date.now()
    )
    return
  }

  const [
    accountsDoc,
    devicesDoc,
    pairingDoc,
    tasksDoc,
    unitsDoc,
    configDoc,
    authsDoc,
    clientStateDoc,
  ] = await Promise.all([
    readJson<AccountsFile>(file('accounts.json'), { account: null }),
    readJson<DevicesFile>(file('devices.json'), { devices: [] }),
    readJson<PairingFile>(file('pairing.json'), { codes: [] }),
    readJson<TasksFile>(file('tasks.json'), { tasks: [] }),
    readJson<UnitsFile>(file('units.json'), { units: [] }),
    readJson<ConfigFile>(file('config.json'), { config: null }),
    readJson<AuthorizationsFile>(file('authorizations.json'), { items: [] }),
    readJson<ClientStateFile>(file('client-state.json'), { lastClientLeftAt: null }),
  ])

  const legacyDiffs: Array<{ taskId: string; diff: NonNullable<CloudTaskResult['diff']> }> = []
  if (checks[checks.length - 1]) {
    try {
      const entries = await fs.readdir(diffsDir)
      for (const entry of entries) {
        if (!entry.endsWith('.json')) continue
        const taskId = entry.slice(0, -5)
        if (!/^[A-Za-z0-9._-]+$/.test(taskId)) continue
        const diff = await readJson<NonNullable<CloudTaskResult['diff']> | null>(
          path.join(diffsDir, entry),
          null
        )
        if (diff && typeof diff.excerpt === 'string' && typeof diff.bytes === 'number') {
          legacyDiffs.push({ taskId, diff })
        }
      }
    } catch {
      // ignore unreadable legacy diff directory
    }
  }

  const now = Date.now()
  db.exec('BEGIN IMMEDIATE')
  try {
    const insertKv = db.prepare(
      'INSERT OR IGNORE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)'
    )
    if (accountsDoc?.account) {
      insertKv.run(KV_ACCOUNT, JSON.stringify(accountsDoc.account), now)
    }
    if (configDoc?.config !== undefined && configDoc?.config !== null) {
      insertKv.run(KV_CONFIG, JSON.stringify(configDoc.config), now)
    }
    if (clientStateDoc && typeof clientStateDoc === 'object') {
      insertKv.run(KV_CLIENT_STATE, JSON.stringify(clientStateDoc), now)
    }

    const insertDevice = db.prepare(
      'INSERT OR IGNORE INTO devices (id, data_json, revoked_at, last_seen_at) VALUES (?, ?, ?, ?)'
    )
    for (const device of devicesDoc?.devices ?? []) {
      if (!device?.id) continue
      insertDevice.run(
        device.id,
        JSON.stringify(device),
        device.revokedAt ?? null,
        device.lastSeenAt ?? now
      )
    }

    const insertPairing = db.prepare(
      'INSERT OR IGNORE INTO pairing_codes (hash, data_json, expires_at, used_at) VALUES (?, ?, ?, ?)'
    )
    for (const code of pairingDoc?.codes ?? []) {
      if (!code?.hash) continue
      insertPairing.run(
        code.hash,
        JSON.stringify(code),
        code.expiresAt ?? now,
        code.usedAt ?? null
      )
    }

    const insertAuth = db.prepare(
      'INSERT OR IGNORE INTO authorizations (id, data_json, confirmed_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)'
    )
    for (const auth of authsDoc?.items ?? []) {
      if (!auth?.id) continue
      insertAuth.run(
        auth.id,
        JSON.stringify(auth),
        auth.confirmedAt ?? now,
        auth.expiresAt ?? now,
        auth.revokedAt ?? null
      )
    }

    const insertTask = db.prepare(
      'INSERT OR IGNORE INTO tasks (id, device_id, status, idempotency_key, created_at, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    const insertDiff = db.prepare(
      'INSERT OR IGNORE INTO task_diffs (task_id, diff_json, updated_at) VALUES (?, ?, ?)'
    )
    for (const rawTask of tasksDoc?.tasks ?? []) {
      if (!rawTask?.id) continue
      let task = rawTask
      if (rawTask.progress?.diff) {
        insertDiff.run(rawTask.id, JSON.stringify(rawTask.progress.diff), now)
        const { diff: _stripped, ...restProgress } = rawTask.progress
        task = { ...rawTask, progress: restProgress }
      }
      insertTask.run(
        task.id,
        task.spec?.deviceId ?? '',
        task.status ?? 'queued',
        task.idempotencyKey ?? null,
        task.createdAt ?? now,
        task.updatedAt ?? now,
        JSON.stringify(task)
      )
    }

    for (const item of legacyDiffs) {
      insertDiff.run(item.taskId, JSON.stringify(item.diff), now)
    }

    const insertUnit = db.prepare(
      'INSERT OR IGNORE INTO units (unit_id, device_id, closed_at, created_at, data_json) VALUES (?, ?, ?, ?, ?)'
    )
    for (const unit of unitsDoc?.units ?? []) {
      if (!unit?.unitId) continue
      insertUnit.run(
        unit.unitId,
        unit.deviceId ?? '',
        unit.closedAt ?? null,
        unit.createdAt ?? now,
        JSON.stringify(unit)
      )
    }

    insertKv.run(
      KV_MIGRATED,
      JSON.stringify({ migratedAt: now, hadLegacyFiles: true }),
      now
    )
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore rollback error
    }
    throw error
  }
}
