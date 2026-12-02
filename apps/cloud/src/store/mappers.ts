/**
 * 云端 SQLite 行结构定义与纯映射/查询构造工具函数。
 */

import { timingSafeEqual } from 'crypto'
import {
  CLOUD_DEFAULT_ROLE_ID,
  isCloudRoleAvatar,
  isCompanionModeConfig,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
  type CloudRoleMemoryPolicy,
  type CloudSubagentStatus,
  type CloudSubagentStepSnapshot,
  type CloudToolApprovalPolicy,
} from 'pi-bridge'
import type {
  CloudDreamRecord,
  CloudMemoryItem,
  CloudMemoryKind,
  CloudMemorySource,
} from '../memory/memory-store.js'
import type {
  CloudAttachmentRecord,
  CloudKnowledgeChunkRecord,
  CloudKnowledgeDocRecord,
  CloudMcpServerRecord,
  CloudProactiveLogRecord,
  CloudProactiveLogStatus,
  CloudPushSubscriptionKind,
  CloudPushSubscriptionRecord,
  CloudRoleDiaryRecord,
  CloudRoleLivingStateRecord,
  CloudRoleOpenThread,
  CloudRoleRecord,
  CloudScheduleRecord,
  CloudScheduleRunRecord,
  CloudScheduleRunStatus,
  CloudSubagentRunRecord,
  CloudToolApprovalPolicyRecord,
} from './types.js'

export function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

/** 旧记录形态（只用于识别并丢弃） */
export function isLegacyConfigRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.provider === 'string' || typeof record.apiUrl === 'string'
}

export function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function parseTaskNumericId(taskId: string): number {
  const match = /^T-(\d+)$/.exec(taskId)
  if (!match) return 0
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) && value > 0 ? value : 0
}

export function float32ToBuffer(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function bufferToFloat32(buf: Uint8Array): Float32Array {
  const byteLength = buf.byteLength - (buf.byteLength % 4)
  const copy = new Uint8Array(byteLength)
  copy.set(buf.subarray(0, byteLength))
  return new Float32Array(copy.buffer)
}

/** 构造 FTS5 trigram 查询与短词（<3 码点）补充过滤词，支持长短词混合查询 */
export function parseKnowledgeSearchQuery(raw: string): {
  ftsQuery: string | null
  shortTerms: string[]
  allTerms: string[]
} {
  const cleaned = raw.trim().replace(/\s+/g, ' ')
  if (!cleaned) return { ftsQuery: null, shortTerms: [], allTerms: [] }
  const tokens = cleaned.split(' ').filter(Boolean)
  const quoteTerm = (term: string) => `"${term.replace(/"/g, '""')}"`
  const longTerms: string[] = []
  const shortTerms: string[] = []
  for (const token of tokens) {
    if ([...token].length >= 3) longTerms.push(token)
    else shortTerms.push(token.toLowerCase())
  }
  if (longTerms.length > 0) {
    return {
      ftsQuery: longTerms.slice(0, 8).map(quoteTerm).join(' AND '),
      shortTerms: shortTerms.slice(0, 6),
      allTerms: tokens.map((t) => t.toLowerCase()).slice(0, 8),
    }
  }
  if ([...cleaned].length >= 3 && tokens.length === 1) {
    return { ftsQuery: quoteTerm(cleaned), shortTerms: [], allTerms: [cleaned.toLowerCase()] }
  }
  return {
    ftsQuery: null,
    shortTerms: shortTerms.slice(0, 6),
    allTerms: tokens.map((t) => t.toLowerCase()).slice(0, 8),
  }
}

export function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&')
}

export interface MemoryDbRow {
  id: string
  kind: string
  content: string
  tags_json: string
  source: string
  pinned: number
  role_id?: string | null
  event_at?: number | null
  expires_at?: number | null
  salience?: number | null
  created_at: number
  updated_at: number
}

export interface RoleDbRow {
  id: string
  slug: string
  name: string
  avatar: string
  description: string
  system_prompt: string
  session_id: string | null
  model_id: string | null
  thinking_level: string | null
  capabilities_json: string
  memory_policy: string
  knowledge_tags_json: string
  use_global_user_profile?: number | null
  companion_config_json?: string | null
  is_default: number
  archived: number
  sort_order: number
  last_message_preview?: string | null
  last_message_at?: number | null
  created_at: number
  updated_at: number
}

export interface RoleLivingStateDbRow {
  role_id: string
  summary: string
  mood_hint: string
  open_threads_json: string
  last_extracted_entry_id: string | null
  updated_at: number
}

export interface RoleDiaryDbRow {
  id: string
  role_id: string
  date_key: string
  content: string
  mood: string | null
  created_at: number
  updated_at: number
}

export interface ProactiveLogDbRow {
  id: string
  role_id: string
  at: number
  status: string
  trigger: string | null
  reason: string
  preview: string | null
}

export interface MemoryEmbeddingDbRow {
  memory_id: string
  model: string
  vector: Uint8Array
  updated_at: number
}

export interface RoleReadStateDbRow {
  role_id: string
  last_read_seq: number
  last_read_at: number
}

export interface DreamDbRow {
  id: string
  at: number
  trigger: string
  summary: string
  added: number
  merged: number
  removed: number
}

export interface McpServerDbRow {
  id: string
  name: string
  transport: string
  enabled: number
  config_cipher: string
  updated_at: number
}

export interface ScheduleDbRow {
  id: string
  role_id?: string | null
  title: string
  kind: string
  cron_expr: string | null
  run_at: number | null
  timezone: string
  prompt: string
  execution_mode?: string | null
  enabled: number
  last_run_at: number | null
  next_run_at: number | null
  last_status: string | null
  last_error: string | null
  consecutive_failures?: number | null
  created_by: string
  created_at: number
  updated_at: number
}

export interface ToolApprovalPolicyDbRow {
  tool_name: string
  policy: string
  server_id?: string | null
  updated_at: number
}

export interface SubagentRunDbRow {
  id: string
  title: string
  prompt: string
  caller_role_id?: string | null
  target_role_id?: string | null
  status: string
  summary: string | null
  report: string | null
  error: string | null
  turns_count?: number | null
  tool_calls_count: number
  steps_json?: string | null
  knowledge_doc_id: string | null
  schedule_id: string | null
  save_to_knowledge: number
  created_at: number
  started_at: number | null
  finished_at: number | null
}

export interface PushSubscriptionDbRow {
  id: string
  kind: string
  endpoint: string
  p256dh: string | null
  auth: string | null
  device_token: string | null
  device_label: string
  user_agent: string | null
  created_at: number
  last_ok_at: number | null
}

export interface ScheduleRunDbRow {
  id: string
  schedule_id: string
  schedule_title: string
  fired_at: number
  completed_at: number | null
  status: string
  summary: string | null
  error: string | null
}

export interface AttachmentDbRow {
  id: string
  filename: string
  mime_type: string
  kind: string
  size_bytes: number
  sha256: string
  storage_name: string
  extracted_text: string | null
  role_id?: string | null
  created_at: number
  used_at: number | null
}

export interface KnowledgeDocDbRow {
  id: string
  title: string
  filename: string
  mime_type: string
  size_bytes: number
  tags_json: string
  chunk_count: number
  char_count: number
  content_hash: string
  source: string
  created_at: number
  updated_at: number
}

export interface KnowledgeChunkDbRow {
  id: number
  doc_id: string
  chunk_index: number
  heading: string
  content: string
  char_count: number
}

export function rowToRoleRecord(row: RoleDbRow): CloudRoleRecord {
  const memoryPolicy: CloudRoleMemoryPolicy =
    row.memory_policy === 'role_only' || row.memory_policy === 'global_only'
      ? row.memory_policy
      : 'global_plus_role'
  const rawTags = parseJsonSafe<unknown>(row.knowledge_tags_json, [])
  const knowledgeTags = Array.isArray(rawTags)
    ? rawTags
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 32))
        .slice(0, 20)
    : []
  const parsedCompanion =
    typeof row.companion_config_json === 'string' && row.companion_config_json.trim()
      ? normalizeCloudRoleCompanionConfig(parseJsonSafe<unknown>(row.companion_config_json, null))
      : undefined
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    avatar: isCloudRoleAvatar(row.avatar) ? row.avatar : 'sparkles',
    description: row.description ?? '',
    systemPrompt: row.system_prompt ?? '',
    sessionId: row.session_id ?? null,
    modelId: row.model_id ?? null,
    thinkingLevel: row.thinking_level ?? null,
    capabilities: normalizeCloudRoleCapabilities(
      parseJsonSafe<unknown>(row.capabilities_json, {}),
      undefined,
      { companion: isCompanionModeConfig(parsedCompanion) }
    ),
    memoryPolicy,
    knowledgeTags,
    useGlobalUserProfile: row.use_global_user_profile !== 0,
    ...(parsedCompanion ? { companionConfig: parsedCompanion } : {}),
    isDefault: Boolean(row.is_default),
    archived: Boolean(row.archived),
    sortOrder: Number(row.sort_order ?? 0),
    ...(typeof row.last_message_preview === 'string' && row.last_message_preview
      ? { lastMessagePreview: row.last_message_preview }
      : {}),
    ...(typeof row.last_message_at === 'number' && Number.isFinite(row.last_message_at)
      ? { lastMessageAt: row.last_message_at }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function rowToLivingState(row: RoleLivingStateDbRow): CloudRoleLivingStateRecord {
  const rawThreads = parseJsonSafe<unknown>(row.open_threads_json, [])
  const openThreads: CloudRoleOpenThread[] = Array.isArray(rawThreads)
    ? rawThreads
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `th-${row.updated_at}`,
          topic: typeof item.topic === 'string' ? item.topic.trim().slice(0, 120) : '',
          ...(typeof item.dueAt === 'number' && Number.isFinite(item.dueAt) ? { dueAt: item.dueAt } : {}),
          ...(typeof item.note === 'string' && item.note.trim() ? { note: item.note.trim().slice(0, 240) } : {}),
          createdAt:
            typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
              ? item.createdAt
              : row.updated_at,
          ...(typeof item.followedUpAt === 'number' && Number.isFinite(item.followedUpAt)
            ? { followedUpAt: item.followedUpAt }
            : {}),
        }))
        .filter((item) => item.topic.length > 0)
        .slice(0, 8)
    : []
  return {
    roleId: row.role_id,
    summary: row.summary ?? '',
    moodHint: row.mood_hint ?? '',
    openThreads,
    lastExtractedEntryId: row.last_extracted_entry_id ?? null,
    updatedAt: row.updated_at,
  }
}

export function rowToDiaryRecord(row: RoleDiaryDbRow): CloudRoleDiaryRecord {
  return {
    id: row.id,
    roleId: row.role_id,
    dateKey: row.date_key,
    content: row.content,
    mood: row.mood ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function rowToProactiveLog(row: ProactiveLogDbRow): CloudProactiveLogRecord {
  return {
    id: row.id,
    roleId: row.role_id,
    at: row.at,
    status: row.status as CloudProactiveLogStatus,
    trigger: row.trigger ?? null,
    reason: row.reason ?? '',
    preview: row.preview ?? null,
  }
}

export function rowToMcpServerRecord(row: McpServerDbRow): CloudMcpServerRecord {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    enabled: Boolean(row.enabled),
    configCipher: row.config_cipher,
    updatedAt: row.updated_at,
  }
}

export function rowToPushSubscriptionRecord(
  row: PushSubscriptionDbRow
): CloudPushSubscriptionRecord {
  const kind: CloudPushSubscriptionKind =
    row.kind === 'apns' || row.kind === 'fcm' ? row.kind : 'web_push'
  return {
    id: row.id,
    kind,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    deviceToken: row.device_token,
    deviceLabel: row.device_label || '',
    userAgent: row.user_agent,
    createdAt: row.created_at,
    lastOkAt: row.last_ok_at,
  }
}

export function rowToScheduleRecord(row: ScheduleDbRow): CloudScheduleRecord {
  return {
    id: row.id,
    roleId: row.role_id?.trim() || CLOUD_DEFAULT_ROLE_ID,
    title: row.title,
    kind: row.kind === 'once' ? 'once' : 'cron',
    cronExpr: row.cron_expr,
    runAt: row.run_at,
    timezone: row.timezone,
    prompt: row.prompt,
    executionMode: row.execution_mode === 'subagent' ? 'subagent' : 'main',
    enabled: Boolean(row.enabled),
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    lastStatus: (row.last_status as CloudScheduleRunStatus | null) ?? null,
    lastError: row.last_error,
    consecutiveFailures: Math.max(0, Math.floor(Number(row.consecutive_failures ?? 0))),
    createdBy: row.created_by === 'agent' ? 'agent' : 'user',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function rowToToolApprovalPolicyRecord(
  row: ToolApprovalPolicyDbRow
): CloudToolApprovalPolicyRecord {
  const policy: CloudToolApprovalPolicy =
    row.policy === 'allow' || row.policy === 'deny' ? row.policy : 'ask'
  return {
    toolName: row.tool_name,
    policy,
    ...(row.server_id ? { serverId: row.server_id } : {}),
    updatedAt: row.updated_at,
  }
}

export function rowToSubagentRunRecord(row: SubagentRunDbRow): CloudSubagentRunRecord {
  const status: CloudSubagentStatus =
    row.status === 'running' ||
    row.status === 'completed' ||
    row.status === 'failed' ||
    row.status === 'cancelled' ||
    row.status === 'interrupted'
      ? row.status
      : 'failed'
  const rawSteps = parseJsonSafe<unknown>(row.steps_json, null)
  const steps = Array.isArray(rawSteps)
    ? (rawSteps.filter(
        (item): item is CloudSubagentStepSnapshot =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as CloudSubagentStepSnapshot).toolName === 'string' &&
          typeof (item as CloudSubagentStepSnapshot).startedAt === 'number'
      ) as CloudSubagentStepSnapshot[])
    : undefined
  return {
    id: row.id,
    title: row.title,
    prompt: row.prompt,
    callerRoleId: row.caller_role_id?.trim() || CLOUD_DEFAULT_ROLE_ID,
    targetRoleId: row.target_role_id?.trim() || null,
    status,
    summary: row.summary,
    report: row.report,
    error: row.error,
    turnsCount: Number(row.turns_count ?? 0),
    toolCallsCount: Number(row.tool_calls_count ?? 0),
    ...(steps && steps.length > 0 ? { steps } : {}),
    knowledgeDocId: row.knowledge_doc_id,
    scheduleId: row.schedule_id,
    saveToKnowledge: Boolean(row.save_to_knowledge),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

export function rowToScheduleRunRecord(row: ScheduleRunDbRow): CloudScheduleRunRecord {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    scheduleTitle: row.schedule_title,
    firedAt: row.fired_at,
    completedAt: row.completed_at,
    status: row.status as CloudScheduleRunStatus,
    summary: row.summary,
    error: row.error,
  }
}

export function rowToAttachmentRecord(row: AttachmentDbRow): CloudAttachmentRecord {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    kind: row.kind === 'image' ? 'image' : row.kind === 'audio' ? 'audio' : 'document',
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    storageName: row.storage_name,
    extractedText: row.extracted_text,
    ...(row.role_id ? { roleId: row.role_id } : {}),
    createdAt: row.created_at,
    usedAt: row.used_at,
  }
}

export function rowToKnowledgeDocRecord(row: KnowledgeDocDbRow): CloudKnowledgeDocRecord {
  return {
    id: row.id,
    title: row.title,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    tags: parseJsonSafe<string[]>(row.tags_json, []),
    chunkCount: row.chunk_count,
    charCount: row.char_count,
    contentHash: row.content_hash,
    source: row.source === 'note' ? 'note' : 'upload',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function rowToKnowledgeChunkRecord(row: KnowledgeChunkDbRow): CloudKnowledgeChunkRecord {
  return {
    id: row.id,
    docId: row.doc_id,
    chunkIndex: row.chunk_index,
    heading: row.heading,
    content: row.content,
    charCount: row.char_count,
  }
}

export function rowToMemoryItem(row: MemoryDbRow): CloudMemoryItem {
  return {
    id: row.id,
    kind: row.kind as CloudMemoryKind,
    content: row.content,
    tags: parseJsonSafe<string[]>(row.tags_json, []),
    source: row.source as CloudMemorySource,
    pinned: Boolean(row.pinned),
    roleId: row.role_id ?? null,
    ...(typeof row.event_at === 'number' && Number.isFinite(row.event_at)
      ? { eventAt: row.event_at }
      : {}),
    ...(typeof row.expires_at === 'number' && Number.isFinite(row.expires_at)
      ? { expiresAt: row.expires_at }
      : {}),
    ...(typeof row.salience === 'number' && Number.isFinite(row.salience)
      ? { salience: row.salience }
      : { salience: 1.0 }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function rowToDreamRecord(row: DreamDbRow): CloudDreamRecord {
  return {
    id: row.id,
    at: row.at,
    trigger: row.trigger === 'idle' ? 'idle' : 'manual',
    summary: row.summary,
    added: row.added,
    merged: row.merged,
    removed: row.removed,
  }
}
