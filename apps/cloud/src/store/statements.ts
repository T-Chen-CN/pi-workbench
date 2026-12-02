/**
 * 云端 SQLite 预编译语句缓存集合。
 */

import type {
  DatabaseSync as SqliteDatabaseSync,
  StatementSync as SqliteStatementSync,
} from 'node:sqlite'

export interface PreparedStatements {
  getKv: SqliteStatementSync
  upsertKv: SqliteStatementSync
  insertKvIfAbsent: SqliteStatementSync

  listDevicesAll: SqliteStatementSync
  listDevicesActive: SqliteStatementSync
  getDevice: SqliteStatementSync
  findDevicesByTokenKid: SqliteStatementSync
  findDevicesWithoutTokenKid: SqliteStatementSync
  findDevicesByClientTokenKid: SqliteStatementSync
  findDevicesWithoutClientTokenKid: SqliteStatementSync
  upsertDevice: SqliteStatementSync
  updateDevice: SqliteStatementSync

  deleteStalePairingCodes: SqliteStatementSync
  upsertPairingCode: SqliteStatementSync
  listActivePairingCodes: SqliteStatementSync
  deletePairingCodeByHash: SqliteStatementSync
  consumePairingCodeCas: SqliteStatementSync

  listTasks: SqliteStatementSync
  getTask: SqliteStatementSync
  findTaskByIdempotencyKey: SqliteStatementSync
  findOpenTaskByIdempotencyKey: SqliteStatementSync
  listQueuedTasksForDevice: SqliteStatementSync
  listQueuedTasksAll: SqliteStatementSync
  listNonTerminalTasks: SqliteStatementSync
  listOpenTasksForDevice: SqliteStatementSync
  listActiveTaskIds: SqliteStatementSync
  hasActiveTasks: SqliteStatementSync
  listTaskActivityMeta: SqliteStatementSync
  listRunningTaskIdsForDevice: SqliteStatementSync
  countTasksInUnit: SqliteStatementSync
  hasOpenTaskInUnit: SqliteStatementSync
  countTasks: SqliteStatementSync
  selectEvictableTerminalTasks: SqliteStatementSync
  upsertTask: SqliteStatementSync
  deleteTask: SqliteStatementSync
  upsertTaskDiff: SqliteStatementSync
  getTaskDiff: SqliteStatementSync
  deleteTaskDiff: SqliteStatementSync

  listUnits: SqliteStatementSync
  getUnit: SqliteStatementSync
  upsertUnit: SqliteStatementSync
  updateUnit: SqliteStatementSync
  pruneClosedUnits: SqliteStatementSync

  listAuthorizations: SqliteStatementSync
  getAuthorization: SqliteStatementSync
  listActiveAuthorizations: SqliteStatementSync
  upsertAuthorization: SqliteStatementSync
  revokeAuthorization: SqliteStatementSync
  pruneExpiredAuthorizations: SqliteStatementSync

  listMemories: SqliteStatementSync
  listMemoriesGlobal: SqliteStatementSync
  listMemoriesByRole: SqliteStatementSync
  listMemoriesGlobalAndRole: SqliteStatementSync
  getMemory: SqliteStatementSync
  countMemories: SqliteStatementSync
  countProtectedMemoriesGlobal: SqliteStatementSync
  countProtectedMemoriesByRole: SqliteStatementSync
  countProtectedMemoriesAll: SqliteStatementSync
  pruneOverflowMemoriesGlobal: SqliteStatementSync
  pruneOverflowMemoriesByRole: SqliteStatementSync
  pruneOverflowMemoriesAll: SqliteStatementSync
  hasAutoMemoryUpdatedAfter: SqliteStatementSync
  upsertMemory: SqliteStatementSync
  deleteMemory: SqliteStatementSync
  deleteMemoriesByRole: SqliteStatementSync
  migrateMemoriesByRoleToGlobal: SqliteStatementSync
  clearMemories: SqliteStatementSync

  listDreams: SqliteStatementSync
  countDreams: SqliteStatementSync
  maxDreamAt: SqliteStatementSync
  insertDream: SqliteStatementSync
  pruneDreams: SqliteStatementSync

  listMcpServers: SqliteStatementSync
  getMcpServer: SqliteStatementSync
  upsertMcpServer: SqliteStatementSync
  deleteMcpServer: SqliteStatementSync

  listSchedules: SqliteStatementSync
  getSchedule: SqliteStatementSync
  countEnabledSchedules: SqliteStatementSync
  upsertSchedule: SqliteStatementSync
  deleteSchedule: SqliteStatementSync
  pauseSchedulesByRole: SqliteStatementSync

  listScheduleRunsBySchedule: SqliteStatementSync
  listRecentScheduleRuns: SqliteStatementSync
  insertScheduleRun: SqliteStatementSync
  updateScheduleRun: SqliteStatementSync
  pruneScheduleRunsForSchedule: SqliteStatementSync

  insertAttachment: SqliteStatementSync
  getAttachment: SqliteStatementSync
  markAttachmentUsed: SqliteStatementSync
  deleteAttachment: SqliteStatementSync
  deleteAttachmentIfUnused: SqliteStatementSync
  listStaleUnusedAttachments: SqliteStatementSync
  listExpiredUsedAttachments: SqliteStatementSync
  listAttachmentsByRole: SqliteStatementSync
  deleteAttachmentsByRole: SqliteStatementSync
  listAllAttachmentStorageNames: SqliteStatementSync

  listKnowledgeDocs: SqliteStatementSync
  getKnowledgeDoc: SqliteStatementSync
  getKnowledgeDocRawContent: SqliteStatementSync
  findKnowledgeDocByHash: SqliteStatementSync
  findKnowledgeDocByHashAndSource: SqliteStatementSync
  getKnowledgeStats: SqliteStatementSync
  upsertKnowledgeDoc: SqliteStatementSync
  updateKnowledgeDocMetadata: SqliteStatementSync
  deleteKnowledgeDoc: SqliteStatementSync
  insertKnowledgeChunk: SqliteStatementSync
  insertKnowledgeFts: SqliteStatementSync
  rebuildKnowledgeFtsTitleByDoc: SqliteStatementSync
  deleteKnowledgeFtsByDoc: SqliteStatementSync
  deleteKnowledgeChunksByDoc: SqliteStatementSync
  listKnowledgeChunksRange: SqliteStatementSync
  listAllKnowledgeChunks: SqliteStatementSync

  listToolApprovalPolicies: SqliteStatementSync
  getToolApprovalPolicy: SqliteStatementSync
  upsertToolApprovalPolicy: SqliteStatementSync
  deleteToolApprovalPolicy: SqliteStatementSync
  deleteToolApprovalPoliciesByPrefix: SqliteStatementSync
  deleteToolApprovalPoliciesByServerId: SqliteStatementSync

  listSubagentRuns: SqliteStatementSync
  listSubagentRunSummaries: SqliteStatementSync
  getSubagentRun: SqliteStatementSync
  upsertSubagentRun: SqliteStatementSync
  markRunningSubagentRunsInterrupted: SqliteStatementSync
  pruneSubagentRuns: SqliteStatementSync

  listPushSubscriptions: SqliteStatementSync
  getPushSubscription: SqliteStatementSync
  getPushSubscriptionByEndpoint: SqliteStatementSync
  upsertPushSubscription: SqliteStatementSync
  prunePushSubscriptions: SqliteStatementSync
  markPushSubscriptionDelivered: SqliteStatementSync
  deletePushSubscription: SqliteStatementSync
  deletePushSubscriptionByEndpoint: SqliteStatementSync

  listRolesActive: SqliteStatementSync
  listRolesAll: SqliteStatementSync
  getRole: SqliteStatementSync
  findRoleBySlug: SqliteStatementSync
  countActiveRoles: SqliteStatementSync
  upsertRole: SqliteStatementSync
  updateRoleSessionId: SqliteStatementSync
  updateRoleSystemPrompt: SqliteStatementSync
  updateRoleLastMessage: SqliteStatementSync
  deleteRole: SqliteStatementSync

  listRoleReadStates: SqliteStatementSync
  getRoleReadState: SqliteStatementSync
  upsertRoleReadState: SqliteStatementSync
  deleteRoleReadState: SqliteStatementSync

  getRoleLivingState: SqliteStatementSync
  upsertRoleLivingState: SqliteStatementSync
  deleteRoleLivingState: SqliteStatementSync

  listRoleDiaryEntries: SqliteStatementSync
  getRoleDiaryByDate: SqliteStatementSync
  upsertRoleDiaryEntry: SqliteStatementSync
  deleteRoleDiaryEntry: SqliteStatementSync
  deleteRoleDiaryEntryForRole: SqliteStatementSync
  deleteRoleDiaryEntriesByRole: SqliteStatementSync

  listProactiveLogs: SqliteStatementSync
  insertProactiveLog: SqliteStatementSync
  pruneProactiveSentLogs: SqliteStatementSync
  pruneProactiveOtherLogs: SqliteStatementSync
  countProactiveSentSince: SqliteStatementSync
  listRecentProactiveSent: SqliteStatementSync
  deleteProactiveLogsByRole: SqliteStatementSync

  listMemoryEmbeddingsByModel: SqliteStatementSync
  countMemoryEmbeddingsByModel: SqliteStatementSync
  upsertMemoryEmbedding: SqliteStatementSync
  deleteMemoryEmbedding: SqliteStatementSync
  pruneOrphanMemoryEmbeddings: SqliteStatementSync
  listMemoryIdsMissingEmbedding: SqliteStatementSync

  updateAttachmentExtractedText: SqliteStatementSync
  listReactionsByRole: SqliteStatementSync
  listReactionsForMessage: SqliteStatementSync
  insertMessageReaction: SqliteStatementSync
  deleteMessageReaction: SqliteStatementSync
  deleteMessageReactionsByRole: SqliteStatementSync
}

export function prepareAllStatements(db: SqliteDatabaseSync): PreparedStatements {
  return {
    getKv: db.prepare('SELECT value_json FROM kv_state WHERE key = ?'),
    upsertKv: db.prepare(
      'INSERT INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
    ),
    insertKvIfAbsent: db.prepare(
      'INSERT OR IGNORE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)'
    ),

    listDevicesAll: db.prepare('SELECT data_json FROM devices'),
    listDevicesActive: db.prepare('SELECT data_json FROM devices WHERE revoked_at IS NULL'),
    getDevice: db.prepare('SELECT data_json FROM devices WHERE id = ?'),
    findDevicesByTokenKid: db.prepare(
      'SELECT data_json FROM devices WHERE revoked_at IS NULL AND token_kid = ?'
    ),
    findDevicesWithoutTokenKid: db.prepare(
      'SELECT data_json FROM devices WHERE revoked_at IS NULL AND token_kid IS NULL'
    ),
    findDevicesByClientTokenKid: db.prepare(
      'SELECT data_json FROM devices WHERE revoked_at IS NULL AND client_token_kid = ?'
    ),
    findDevicesWithoutClientTokenKid: db.prepare(
      'SELECT data_json FROM devices WHERE revoked_at IS NULL AND client_token_kid IS NULL'
    ),
    upsertDevice: db.prepare(
      'INSERT INTO devices (id, data_json, revoked_at, last_seen_at, token_kid, client_token_kid) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, revoked_at = excluded.revoked_at, last_seen_at = excluded.last_seen_at, token_kid = excluded.token_kid, client_token_kid = excluded.client_token_kid'
    ),
    updateDevice: db.prepare(
      'UPDATE devices SET data_json = ?, revoked_at = ?, last_seen_at = ?, token_kid = ?, client_token_kid = ? WHERE id = ?'
    ),

    deleteStalePairingCodes: db.prepare(
      'DELETE FROM pairing_codes WHERE used_at IS NOT NULL OR expires_at <= ?'
    ),
    upsertPairingCode: db.prepare(
      'INSERT OR REPLACE INTO pairing_codes (hash, data_json, expires_at, used_at) VALUES (?, ?, ?, ?)'
    ),
    listActivePairingCodes: db.prepare(
      'SELECT hash, data_json FROM pairing_codes WHERE used_at IS NULL AND expires_at > ? ORDER BY expires_at DESC, rowid DESC'
    ),
    deletePairingCodeByHash: db.prepare('DELETE FROM pairing_codes WHERE hash = ?'),
    consumePairingCodeCas: db.prepare(
      'UPDATE pairing_codes SET data_json = ?, used_at = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ?'
    ),

    listTasks: db.prepare('SELECT data_json FROM tasks ORDER BY created_at ASC'),
    getTask: db.prepare('SELECT data_json FROM tasks WHERE id = ?'),
    findTaskByIdempotencyKey: db.prepare(
      'SELECT data_json FROM tasks WHERE idempotency_key = ? ORDER BY created_at DESC LIMIT 1'
    ),
    findOpenTaskByIdempotencyKey: db.prepare(
      "SELECT data_json FROM tasks WHERE idempotency_key = ? AND status IN ('queued', 'assigned', 'running', 'waiting_human') ORDER BY created_at DESC LIMIT 1"
    ),
    listQueuedTasksForDevice: db.prepare(
      "SELECT data_json FROM tasks WHERE device_id = ? AND status = 'queued' ORDER BY created_at ASC"
    ),
    listQueuedTasksAll: db.prepare(
      "SELECT data_json FROM tasks WHERE status = 'queued' ORDER BY created_at ASC"
    ),
    listNonTerminalTasks: db.prepare(
      "SELECT data_json FROM tasks WHERE status IN ('queued', 'assigned', 'running', 'waiting_human') ORDER BY created_at ASC"
    ),
    listOpenTasksForDevice: db.prepare(
      "SELECT data_json FROM tasks WHERE device_id = ? AND status IN ('queued', 'assigned', 'running', 'waiting_human') ORDER BY created_at ASC"
    ),
    listActiveTaskIds: db.prepare(
      "SELECT id FROM tasks WHERE status IN ('assigned', 'running', 'waiting_human') OR (status = 'queued' AND dispatched_at IS NOT NULL)"
    ),
    hasActiveTasks: db.prepare(
      "SELECT 1 AS found FROM tasks WHERE status IN ('queued', 'assigned', 'running', 'waiting_human') LIMIT 1"
    ),
    listTaskActivityMeta: db.prepare(
      'SELECT role_id, status, updated_at FROM tasks ORDER BY updated_at DESC'
    ),
    listRunningTaskIdsForDevice: db.prepare(
      "SELECT id FROM tasks WHERE device_id = ? AND status IN ('assigned', 'running', 'waiting_human') ORDER BY created_at ASC"
    ),
    countTasksInUnit: db.prepare('SELECT COUNT(*) AS cnt FROM tasks WHERE work_unit_id = ?'),
    hasOpenTaskInUnit: db.prepare(
      "SELECT 1 AS found FROM tasks WHERE status IN ('queued', 'assigned', 'running', 'waiting_human') AND work_unit_id = ? LIMIT 1"
    ),
    countTasks: db.prepare('SELECT COUNT(*) AS cnt FROM tasks'),
    selectEvictableTerminalTasks: db.prepare(
      "SELECT id FROM tasks WHERE status NOT IN ('queued', 'assigned', 'running', 'waiting_human') ORDER BY updated_at DESC LIMIT -1 OFFSET ?"
    ),
    upsertTask: db.prepare(
      'INSERT INTO tasks (id, device_id, status, idempotency_key, created_at, updated_at, role_id, work_unit_id, dispatched_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id, status = excluded.status, idempotency_key = excluded.idempotency_key, created_at = excluded.created_at, updated_at = excluded.updated_at, role_id = excluded.role_id, work_unit_id = excluded.work_unit_id, dispatched_at = excluded.dispatched_at, data_json = excluded.data_json'
    ),
    deleteTask: db.prepare('DELETE FROM tasks WHERE id = ?'),
    upsertTaskDiff: db.prepare(
      'INSERT INTO task_diffs (task_id, diff_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET diff_json = excluded.diff_json, updated_at = excluded.updated_at'
    ),
    getTaskDiff: db.prepare('SELECT diff_json FROM task_diffs WHERE task_id = ?'),
    deleteTaskDiff: db.prepare('DELETE FROM task_diffs WHERE task_id = ?'),

    listUnits: db.prepare('SELECT data_json FROM units ORDER BY created_at ASC'),
    getUnit: db.prepare('SELECT data_json FROM units WHERE unit_id = ?'),
    upsertUnit: db.prepare(
      'INSERT INTO units (unit_id, device_id, closed_at, created_at, data_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(unit_id) DO UPDATE SET device_id = excluded.device_id, closed_at = excluded.closed_at, created_at = excluded.created_at, data_json = excluded.data_json'
    ),
    updateUnit: db.prepare(
      'UPDATE units SET device_id = ?, closed_at = ?, data_json = ? WHERE unit_id = ?'
    ),
    pruneClosedUnits: db.prepare(
      'DELETE FROM units WHERE unit_id IN (SELECT unit_id FROM units WHERE closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT -1 OFFSET ?)'
    ),

    listAuthorizations: db.prepare('SELECT data_json FROM authorizations'),
    getAuthorization: db.prepare('SELECT data_json FROM authorizations WHERE id = ?'),
    listActiveAuthorizations: db.prepare(
      'SELECT data_json FROM authorizations WHERE revoked_at IS NULL AND expires_at > ? ORDER BY confirmed_at DESC'
    ),
    upsertAuthorization: db.prepare(
      'INSERT INTO authorizations (id, data_json, confirmed_at, expires_at, revoked_at, role_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, confirmed_at = excluded.confirmed_at, expires_at = excluded.expires_at, revoked_at = excluded.revoked_at, role_id = excluded.role_id'
    ),
    revokeAuthorization: db.prepare(
      'UPDATE authorizations SET data_json = ?, revoked_at = ? WHERE id = ?'
    ),
    pruneExpiredAuthorizations: db.prepare(
      'DELETE FROM authorizations WHERE id IN (SELECT id FROM authorizations WHERE revoked_at IS NOT NULL OR expires_at <= ? ORDER BY confirmed_at DESC LIMIT -1 OFFSET ?)'
    ),

    listMemories: db.prepare(
      'SELECT id, kind, content, tags_json, source, pinned, role_id, event_at, expires_at, salience, created_at, updated_at FROM memories ORDER BY pinned DESC, updated_at DESC'
    ),
    listMemoriesGlobal: db.prepare(
      'SELECT id, kind, content, tags_json, source, pinned, role_id, event_at, expires_at, salience, created_at, updated_at FROM memories WHERE role_id IS NULL ORDER BY pinned DESC, updated_at DESC'
    ),
    listMemoriesByRole: db.prepare(
      'SELECT id, kind, content, tags_json, source, pinned, role_id, event_at, expires_at, salience, created_at, updated_at FROM memories WHERE role_id = ? ORDER BY pinned DESC, updated_at DESC'
    ),
    listMemoriesGlobalAndRole: db.prepare(
      'SELECT id, kind, content, tags_json, source, pinned, role_id, event_at, expires_at, salience, created_at, updated_at FROM memories WHERE role_id IS NULL OR role_id = ? ORDER BY pinned DESC, updated_at DESC'
    ),
    getMemory: db.prepare(
      'SELECT id, kind, content, tags_json, source, pinned, role_id, event_at, expires_at, salience, created_at, updated_at FROM memories WHERE id = ?'
    ),
    countMemories: db.prepare('SELECT COUNT(*) AS cnt FROM memories'),
    countProtectedMemoriesGlobal: db.prepare(
      "SELECT COUNT(*) AS cnt FROM memories WHERE role_id IS NULL AND (pinned = 1 OR source = 'manual')"
    ),
    countProtectedMemoriesByRole: db.prepare(
      "SELECT COUNT(*) AS cnt FROM memories WHERE role_id = ? AND (pinned = 1 OR source = 'manual')"
    ),
    countProtectedMemoriesAll: db.prepare(
      "SELECT COUNT(*) AS cnt FROM memories WHERE pinned = 1 OR source = 'manual'"
    ),
    pruneOverflowMemoriesGlobal: db.prepare(
      "DELETE FROM memories WHERE id IN (SELECT id FROM memories WHERE role_id IS NULL AND pinned = 0 AND source != 'manual' ORDER BY updated_at DESC LIMIT -1 OFFSET ?)"
    ),
    pruneOverflowMemoriesByRole: db.prepare(
      "DELETE FROM memories WHERE id IN (SELECT id FROM memories WHERE role_id = ? AND pinned = 0 AND source != 'manual' ORDER BY updated_at DESC LIMIT -1 OFFSET ?)"
    ),
    pruneOverflowMemoriesAll: db.prepare(
      "DELETE FROM memories WHERE id IN (SELECT id FROM memories WHERE pinned = 0 AND source != 'manual' ORDER BY updated_at DESC LIMIT -1 OFFSET ?)"
    ),
    hasAutoMemoryUpdatedAfter: db.prepare(
      "SELECT 1 AS hit FROM memories WHERE source = 'auto' AND pinned = 0 AND updated_at > ? LIMIT 1"
    ),
    upsertMemory: db.prepare(
      'INSERT INTO memories (id, kind, content, tags_json, source, pinned, role_id, event_at, expires_at, salience, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, content = excluded.content, tags_json = excluded.tags_json, source = excluded.source, pinned = excluded.pinned, role_id = excluded.role_id, event_at = excluded.event_at, expires_at = excluded.expires_at, salience = excluded.salience, created_at = excluded.created_at, updated_at = excluded.updated_at'
    ),
    deleteMemory: db.prepare('DELETE FROM memories WHERE id = ?'),
    deleteMemoriesByRole: db.prepare('DELETE FROM memories WHERE role_id = ?'),
    migrateMemoriesByRoleToGlobal: db.prepare('UPDATE memories SET role_id = NULL WHERE role_id = ?'),
    clearMemories: db.prepare('DELETE FROM memories'),

    listDreams: db.prepare(
      'SELECT id, at, trigger, summary, added, merged, removed FROM dreams ORDER BY at DESC'
    ),
    countDreams: db.prepare('SELECT COUNT(*) AS cnt FROM dreams'),
    maxDreamAt: db.prepare('SELECT COALESCE(MAX(at), 0) AS max_at FROM dreams'),
    insertDream: db.prepare(
      'INSERT OR REPLACE INTO dreams (id, at, trigger, summary, added, merged, removed) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ),
    pruneDreams: db.prepare(
      'DELETE FROM dreams WHERE id IN (SELECT id FROM dreams ORDER BY at DESC LIMIT -1 OFFSET ?)'
    ),

    listMcpServers: db.prepare(
      'SELECT id, name, transport, enabled, config_cipher, updated_at FROM mcp_servers ORDER BY updated_at DESC, id ASC'
    ),
    getMcpServer: db.prepare(
      'SELECT id, name, transport, enabled, config_cipher, updated_at FROM mcp_servers WHERE id = ?'
    ),
    upsertMcpServer: db.prepare(
      'INSERT INTO mcp_servers (id, name, transport, enabled, config_cipher, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, transport = excluded.transport, enabled = excluded.enabled, config_cipher = excluded.config_cipher, updated_at = excluded.updated_at'
    ),
    deleteMcpServer: db.prepare('DELETE FROM mcp_servers WHERE id = ?'),

    listSchedules: db.prepare(
      'SELECT id, role_id, title, kind, cron_expr, run_at, timezone, prompt, execution_mode, enabled, last_run_at, next_run_at, last_status, last_error, consecutive_failures, created_by, created_at, updated_at FROM schedules ORDER BY enabled DESC, COALESCE(next_run_at, 9223372036854775807) ASC, updated_at DESC'
    ),
    getSchedule: db.prepare(
      'SELECT id, role_id, title, kind, cron_expr, run_at, timezone, prompt, execution_mode, enabled, last_run_at, next_run_at, last_status, last_error, consecutive_failures, created_by, created_at, updated_at FROM schedules WHERE id = ?'
    ),
    countEnabledSchedules: db.prepare('SELECT COUNT(*) AS cnt FROM schedules WHERE enabled = 1'),
    upsertSchedule: db.prepare(
      'INSERT INTO schedules (id, role_id, title, kind, cron_expr, run_at, timezone, prompt, execution_mode, enabled, last_run_at, next_run_at, last_status, last_error, consecutive_failures, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET role_id = excluded.role_id, title = excluded.title, kind = excluded.kind, cron_expr = excluded.cron_expr, run_at = excluded.run_at, timezone = excluded.timezone, prompt = excluded.prompt, execution_mode = excluded.execution_mode, enabled = excluded.enabled, last_run_at = excluded.last_run_at, next_run_at = excluded.next_run_at, last_status = excluded.last_status, last_error = excluded.last_error, consecutive_failures = excluded.consecutive_failures, updated_at = excluded.updated_at'
    ),
    deleteSchedule: db.prepare('DELETE FROM schedules WHERE id = ?'),
    pauseSchedulesByRole: db.prepare(
      'UPDATE schedules SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE role_id = ?'
    ),

    listScheduleRunsBySchedule: db.prepare(
      'SELECT id, schedule_id, schedule_title, fired_at, completed_at, status, summary, error FROM schedule_runs WHERE schedule_id = ? ORDER BY fired_at DESC LIMIT ?'
    ),
    listRecentScheduleRuns: db.prepare(
      'SELECT id, schedule_id, schedule_title, fired_at, completed_at, status, summary, error FROM schedule_runs ORDER BY fired_at DESC LIMIT ?'
    ),
    insertScheduleRun: db.prepare(
      'INSERT INTO schedule_runs (id, schedule_id, schedule_title, fired_at, completed_at, status, summary, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    updateScheduleRun: db.prepare(
      'UPDATE schedule_runs SET completed_at = ?, status = ?, summary = ?, error = ? WHERE id = ?'
    ),
    pruneScheduleRunsForSchedule: db.prepare(
      'DELETE FROM schedule_runs WHERE schedule_id = ? AND id NOT IN (SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY fired_at DESC LIMIT ?)'
    ),

    insertAttachment: db.prepare(
      'INSERT INTO attachments (id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, role_id, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getAttachment: db.prepare(
      'SELECT id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, role_id, created_at, used_at FROM attachments WHERE id = ?'
    ),
    markAttachmentUsed: db.prepare(
      'UPDATE attachments SET used_at = ?, role_id = COALESCE(role_id, ?) WHERE id = ?'
    ),
    deleteAttachment: db.prepare('DELETE FROM attachments WHERE id = ?'),
    deleteAttachmentIfUnused: db.prepare('DELETE FROM attachments WHERE id = ? AND used_at IS NULL'),
    listStaleUnusedAttachments: db.prepare(
      'SELECT id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, role_id, created_at, used_at FROM attachments WHERE used_at IS NULL AND created_at < ?'
    ),
    listExpiredUsedAttachments: db.prepare(
      'SELECT id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, role_id, created_at, used_at FROM attachments WHERE used_at IS NOT NULL AND used_at < ?'
    ),
    listAttachmentsByRole: db.prepare(
      'SELECT id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, role_id, created_at, used_at FROM attachments WHERE role_id = ?'
    ),
    deleteAttachmentsByRole: db.prepare('DELETE FROM attachments WHERE role_id = ?'),
    listAllAttachmentStorageNames: db.prepare('SELECT storage_name FROM attachments'),

    listKnowledgeDocs: db.prepare(
      'SELECT id, title, filename, mime_type, size_bytes, tags_json, chunk_count, char_count, content_hash, source, created_at, updated_at FROM knowledge_docs ORDER BY updated_at DESC, id ASC'
    ),
    getKnowledgeDoc: db.prepare(
      'SELECT id, title, filename, mime_type, size_bytes, tags_json, chunk_count, char_count, content_hash, source, created_at, updated_at FROM knowledge_docs WHERE id = ?'
    ),
    getKnowledgeDocRawContent: db.prepare('SELECT raw_content FROM knowledge_docs WHERE id = ?'),
    findKnowledgeDocByHash: db.prepare(
      'SELECT id, title, filename, mime_type, size_bytes, tags_json, chunk_count, char_count, content_hash, source, created_at, updated_at FROM knowledge_docs WHERE content_hash = ? LIMIT 1'
    ),
    findKnowledgeDocByHashAndSource: db.prepare(
      'SELECT id, title, filename, mime_type, size_bytes, tags_json, chunk_count, char_count, content_hash, source, created_at, updated_at FROM knowledge_docs WHERE content_hash = ? AND source = ? LIMIT 1'
    ),
    getKnowledgeStats: db.prepare(
      'SELECT COUNT(*) AS doc_count, COALESCE(SUM(char_count), 0) AS total_chars, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM knowledge_docs'
    ),
    upsertKnowledgeDoc: db.prepare(
      'INSERT INTO knowledge_docs (id, title, filename, mime_type, size_bytes, tags_json, chunk_count, char_count, content_hash, source, created_at, updated_at, raw_content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, filename = excluded.filename, mime_type = excluded.mime_type, size_bytes = excluded.size_bytes, tags_json = excluded.tags_json, chunk_count = excluded.chunk_count, char_count = excluded.char_count, content_hash = excluded.content_hash, updated_at = excluded.updated_at, raw_content = COALESCE(excluded.raw_content, knowledge_docs.raw_content)'
    ),
    updateKnowledgeDocMetadata: db.prepare(
      'UPDATE knowledge_docs SET title = ?, tags_json = ?, updated_at = ? WHERE id = ?'
    ),
    deleteKnowledgeDoc: db.prepare('DELETE FROM knowledge_docs WHERE id = ?'),
    insertKnowledgeChunk: db.prepare(
      'INSERT INTO knowledge_chunks (doc_id, chunk_index, heading, content, char_count) VALUES (?, ?, ?, ?, ?)'
    ),
    insertKnowledgeFts: db.prepare(
      'INSERT INTO knowledge_chunks_fts (rowid, title, heading, content) VALUES (?, ?, ?, ?)'
    ),
    rebuildKnowledgeFtsTitleByDoc: db.prepare(
      'INSERT INTO knowledge_chunks_fts (rowid, title, heading, content) SELECT id, ?, heading, content FROM knowledge_chunks WHERE doc_id = ?'
    ),
    deleteKnowledgeFtsByDoc: db.prepare(
      'DELETE FROM knowledge_chunks_fts WHERE rowid IN (SELECT id FROM knowledge_chunks WHERE doc_id = ?)'
    ),
    deleteKnowledgeChunksByDoc: db.prepare('DELETE FROM knowledge_chunks WHERE doc_id = ?'),
    listKnowledgeChunksRange: db.prepare(
      'SELECT id, doc_id, chunk_index, heading, content, char_count FROM knowledge_chunks WHERE doc_id = ? AND chunk_index >= ? ORDER BY chunk_index ASC LIMIT ?'
    ),
    listAllKnowledgeChunks: db.prepare(
      'SELECT id, doc_id, chunk_index, heading, content, char_count FROM knowledge_chunks WHERE doc_id = ? ORDER BY chunk_index ASC'
    ),

    listToolApprovalPolicies: db.prepare(
      'SELECT tool_name, policy, server_id, updated_at FROM tool_approval_policies ORDER BY updated_at DESC, tool_name ASC'
    ),
    getToolApprovalPolicy: db.prepare(
      'SELECT tool_name, policy, server_id, updated_at FROM tool_approval_policies WHERE tool_name = ?'
    ),
    upsertToolApprovalPolicy: db.prepare(
      'INSERT INTO tool_approval_policies (tool_name, policy, server_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(tool_name) DO UPDATE SET policy = excluded.policy, server_id = COALESCE(excluded.server_id, tool_approval_policies.server_id), updated_at = excluded.updated_at'
    ),
    deleteToolApprovalPolicy: db.prepare('DELETE FROM tool_approval_policies WHERE tool_name = ?'),
    deleteToolApprovalPoliciesByPrefix: db.prepare(
      "DELETE FROM tool_approval_policies WHERE tool_name LIKE ? ESCAPE '\\'"
    ),
    deleteToolApprovalPoliciesByServerId: db.prepare(
      'DELETE FROM tool_approval_policies WHERE server_id = ?'
    ),

    listSubagentRuns: db.prepare(
      'SELECT id, title, prompt, caller_role_id, target_role_id, status, summary, report, error, turns_count, tool_calls_count, steps_json, knowledge_doc_id, schedule_id, save_to_knowledge, created_at, started_at, finished_at FROM subagent_runs ORDER BY created_at DESC LIMIT ?'
    ),
    listSubagentRunSummaries: db.prepare(
      "SELECT id, title, '' AS prompt, caller_role_id, target_role_id, status, summary, NULL AS report, error, turns_count, tool_calls_count, steps_json, knowledge_doc_id, schedule_id, save_to_knowledge, created_at, started_at, finished_at FROM subagent_runs ORDER BY created_at DESC LIMIT ?"
    ),
    getSubagentRun: db.prepare(
      'SELECT id, title, prompt, caller_role_id, target_role_id, status, summary, report, error, turns_count, tool_calls_count, steps_json, knowledge_doc_id, schedule_id, save_to_knowledge, created_at, started_at, finished_at FROM subagent_runs WHERE id = ?'
    ),
    upsertSubagentRun: db.prepare(
      'INSERT INTO subagent_runs (id, title, prompt, caller_role_id, target_role_id, status, summary, report, error, turns_count, tool_calls_count, steps_json, knowledge_doc_id, schedule_id, save_to_knowledge, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, caller_role_id = excluded.caller_role_id, target_role_id = excluded.target_role_id, status = excluded.status, summary = excluded.summary, report = excluded.report, error = excluded.error, turns_count = excluded.turns_count, tool_calls_count = excluded.tool_calls_count, steps_json = excluded.steps_json, knowledge_doc_id = excluded.knowledge_doc_id, started_at = excluded.started_at, finished_at = excluded.finished_at'
    ),
    markRunningSubagentRunsInterrupted: db.prepare(
      "UPDATE subagent_runs SET status = 'interrupted', error = COALESCE(error, ?), finished_at = COALESCE(finished_at, ?) WHERE status = 'running'"
    ),
    pruneSubagentRuns: db.prepare(
      'DELETE FROM subagent_runs WHERE id IN (SELECT id FROM subagent_runs ORDER BY created_at DESC LIMIT -1 OFFSET ?)'
    ),

    listPushSubscriptions: db.prepare(
      'SELECT id, kind, endpoint, p256dh, auth, device_token, device_label, user_agent, created_at, last_ok_at FROM push_subscriptions ORDER BY created_at DESC LIMIT 50'
    ),
    getPushSubscription: db.prepare(
      'SELECT id, kind, endpoint, p256dh, auth, device_token, device_label, user_agent, created_at, last_ok_at FROM push_subscriptions WHERE id = ?'
    ),
    getPushSubscriptionByEndpoint: db.prepare(
      'SELECT id, kind, endpoint, p256dh, auth, device_token, device_label, user_agent, created_at, last_ok_at FROM push_subscriptions WHERE endpoint = ? LIMIT 1'
    ),
    upsertPushSubscription: db.prepare(
      'INSERT INTO push_subscriptions (id, kind, endpoint, p256dh, auth, device_token, device_label, user_agent, created_at, last_ok_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET kind = excluded.kind, p256dh = excluded.p256dh, auth = excluded.auth, device_token = excluded.device_token, device_label = excluded.device_label, user_agent = excluded.user_agent, created_at = excluded.created_at'
    ),
    prunePushSubscriptions: db.prepare(
      'DELETE FROM push_subscriptions WHERE id NOT IN (SELECT id FROM push_subscriptions ORDER BY created_at DESC LIMIT 50)'
    ),
    markPushSubscriptionDelivered: db.prepare(
      'UPDATE push_subscriptions SET last_ok_at = ? WHERE id = ?'
    ),
    deletePushSubscription: db.prepare('DELETE FROM push_subscriptions WHERE id = ?'),
    deletePushSubscriptionByEndpoint: db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?'),

    listRolesActive: db.prepare(
      'SELECT id, slug, name, avatar, description, system_prompt, session_id, model_id, thinking_level, capabilities_json, memory_policy, knowledge_tags_json, use_global_user_profile, companion_config_json, is_default, archived, sort_order, last_message_preview, last_message_at, created_at, updated_at FROM roles WHERE archived = 0 ORDER BY is_default DESC, sort_order ASC, created_at ASC'
    ),
    listRolesAll: db.prepare(
      'SELECT id, slug, name, avatar, description, system_prompt, session_id, model_id, thinking_level, capabilities_json, memory_policy, knowledge_tags_json, use_global_user_profile, companion_config_json, is_default, archived, sort_order, last_message_preview, last_message_at, created_at, updated_at FROM roles ORDER BY is_default DESC, archived ASC, sort_order ASC, created_at ASC'
    ),
    getRole: db.prepare(
      'SELECT id, slug, name, avatar, description, system_prompt, session_id, model_id, thinking_level, capabilities_json, memory_policy, knowledge_tags_json, use_global_user_profile, companion_config_json, is_default, archived, sort_order, last_message_preview, last_message_at, created_at, updated_at FROM roles WHERE id = ?'
    ),
    findRoleBySlug: db.prepare(
      'SELECT id, slug, name, avatar, description, system_prompt, session_id, model_id, thinking_level, capabilities_json, memory_policy, knowledge_tags_json, use_global_user_profile, companion_config_json, is_default, archived, sort_order, last_message_preview, last_message_at, created_at, updated_at FROM roles WHERE LOWER(slug) = LOWER(?) LIMIT 1'
    ),
    countActiveRoles: db.prepare('SELECT COUNT(*) AS cnt FROM roles WHERE archived = 0'),
    upsertRole: db.prepare(
      'INSERT INTO roles (id, slug, name, avatar, description, system_prompt, session_id, model_id, thinking_level, capabilities_json, memory_policy, knowledge_tags_json, use_global_user_profile, companion_config_json, is_default, archived, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, name = excluded.name, avatar = excluded.avatar, description = excluded.description, system_prompt = excluded.system_prompt, session_id = excluded.session_id, model_id = excluded.model_id, thinking_level = excluded.thinking_level, capabilities_json = excluded.capabilities_json, memory_policy = excluded.memory_policy, knowledge_tags_json = excluded.knowledge_tags_json, use_global_user_profile = excluded.use_global_user_profile, companion_config_json = excluded.companion_config_json, archived = excluded.archived, sort_order = excluded.sort_order, updated_at = excluded.updated_at'
    ),
    updateRoleSessionId: db.prepare('UPDATE roles SET session_id = ?, updated_at = ? WHERE id = ?'),
    updateRoleSystemPrompt: db.prepare(
      'UPDATE roles SET system_prompt = ?, updated_at = ? WHERE id = ?'
    ),
    updateRoleLastMessage: db.prepare(
      'UPDATE roles SET last_message_preview = ?, last_message_at = ? WHERE id = ?'
    ),
    deleteRole: db.prepare('DELETE FROM roles WHERE id = ? AND is_default = 0'),

    listRoleReadStates: db.prepare(
      'SELECT role_id, last_read_seq, last_read_at FROM role_read_state'
    ),
    getRoleReadState: db.prepare(
      'SELECT role_id, last_read_seq, last_read_at FROM role_read_state WHERE role_id = ?'
    ),
    upsertRoleReadState: db.prepare(
      'INSERT INTO role_read_state (role_id, last_read_seq, last_read_at) VALUES (?, ?, ?) ON CONFLICT(role_id) DO UPDATE SET last_read_seq = excluded.last_read_seq, last_read_at = excluded.last_read_at'
    ),
    deleteRoleReadState: db.prepare('DELETE FROM role_read_state WHERE role_id = ?'),

    getRoleLivingState: db.prepare(
      'SELECT role_id, summary, mood_hint, open_threads_json, last_extracted_entry_id, updated_at FROM role_living_state WHERE role_id = ?'
    ),
    upsertRoleLivingState: db.prepare(
      'INSERT INTO role_living_state (role_id, summary, mood_hint, open_threads_json, last_extracted_entry_id, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(role_id) DO UPDATE SET summary = excluded.summary, mood_hint = excluded.mood_hint, open_threads_json = excluded.open_threads_json, last_extracted_entry_id = excluded.last_extracted_entry_id, updated_at = excluded.updated_at'
    ),
    deleteRoleLivingState: db.prepare('DELETE FROM role_living_state WHERE role_id = ?'),

    listRoleDiaryEntries: db.prepare(
      'SELECT id, role_id, date_key, content, mood, created_at, updated_at FROM role_diary_entries WHERE role_id = ? ORDER BY date_key DESC, updated_at DESC LIMIT ?'
    ),
    getRoleDiaryByDate: db.prepare(
      'SELECT id, role_id, date_key, content, mood, created_at, updated_at FROM role_diary_entries WHERE role_id = ? AND date_key = ?'
    ),
    upsertRoleDiaryEntry: db.prepare(
      'INSERT INTO role_diary_entries (id, role_id, date_key, content, mood, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(role_id, date_key) DO UPDATE SET content = excluded.content, mood = excluded.mood, updated_at = excluded.updated_at'
    ),
    deleteRoleDiaryEntry: db.prepare('DELETE FROM role_diary_entries WHERE id = ?'),
    deleteRoleDiaryEntryForRole: db.prepare(
      'DELETE FROM role_diary_entries WHERE id = ? AND role_id = ?'
    ),
    deleteRoleDiaryEntriesByRole: db.prepare('DELETE FROM role_diary_entries WHERE role_id = ?'),

    listProactiveLogs: db.prepare(
      'SELECT id, role_id, at, status, trigger, reason, preview FROM proactive_logs WHERE role_id = ? ORDER BY at DESC LIMIT ?'
    ),
    insertProactiveLog: db.prepare(
      'INSERT INTO proactive_logs (id, role_id, at, status, trigger, reason, preview) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ),
    pruneProactiveSentLogs: db.prepare(
      "DELETE FROM proactive_logs WHERE role_id = ? AND status = 'sent' AND id NOT IN (SELECT id FROM proactive_logs WHERE role_id = ? AND status = 'sent' ORDER BY at DESC LIMIT ?)"
    ),
    pruneProactiveOtherLogs: db.prepare(
      "DELETE FROM proactive_logs WHERE role_id = ? AND status != 'sent' AND id NOT IN (SELECT id FROM proactive_logs WHERE role_id = ? AND status != 'sent' ORDER BY at DESC LIMIT ?)"
    ),
    countProactiveSentSince: db.prepare(
      "SELECT COUNT(*) AS cnt FROM proactive_logs WHERE role_id = ? AND status = 'sent' AND at >= ?"
    ),
    listRecentProactiveSent: db.prepare(
      "SELECT id, role_id, at, status, trigger, reason, preview FROM proactive_logs WHERE role_id = ? AND status = 'sent' ORDER BY at DESC LIMIT ?"
    ),
    deleteProactiveLogsByRole: db.prepare('DELETE FROM proactive_logs WHERE role_id = ?'),

    listMemoryEmbeddingsByModel: db.prepare(
      'SELECT memory_id, model, vector, updated_at FROM memory_embeddings WHERE model = ?'
    ),
    countMemoryEmbeddingsByModel: db.prepare(
      'SELECT COUNT(*) AS cnt FROM memory_embeddings WHERE model = ?'
    ),
    upsertMemoryEmbedding: db.prepare(
      'INSERT INTO memory_embeddings (memory_id, model, vector, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(memory_id) DO UPDATE SET model = excluded.model, vector = excluded.vector, updated_at = excluded.updated_at'
    ),
    deleteMemoryEmbedding: db.prepare('DELETE FROM memory_embeddings WHERE memory_id = ?'),
    pruneOrphanMemoryEmbeddings: db.prepare(
      'DELETE FROM memory_embeddings WHERE memory_id NOT IN (SELECT id FROM memories)'
    ),
    listMemoryIdsMissingEmbedding: db.prepare(
      'SELECT m.id FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ? WHERE e.memory_id IS NULL ORDER BY m.updated_at DESC LIMIT ?'
    ),

    updateAttachmentExtractedText: db.prepare(
      'UPDATE attachments SET extracted_text = ? WHERE id = ?'
    ),

    listReactionsByRole: db.prepare(
      'SELECT role_id, message_id, reaction_key, created_at FROM (SELECT role_id, message_id, reaction_key, created_at FROM message_reactions WHERE role_id = ? ORDER BY created_at DESC LIMIT 2000) ORDER BY created_at ASC'
    ),
    listReactionsForMessage: db.prepare(
      'SELECT reaction_key FROM message_reactions WHERE role_id = ? AND message_id = ? ORDER BY created_at ASC'
    ),
    insertMessageReaction: db.prepare(
      'INSERT OR IGNORE INTO message_reactions (role_id, message_id, reaction_key, created_at) VALUES (?, ?, ?, ?)'
    ),
    deleteMessageReaction: db.prepare(
      'DELETE FROM message_reactions WHERE role_id = ? AND message_id = ? AND reaction_key = ?'
    ),
    deleteMessageReactionsByRole: db.prepare('DELETE FROM message_reactions WHERE role_id = ?'),
  }
}
