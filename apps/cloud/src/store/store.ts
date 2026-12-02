/**
 * 云端持久化：账号、设备、配对码、工单、工单 diff、工作单元、云端配置、客户端游标、记忆与梦境。
 *
 * 使用 Node 24 内置 `node:sqlite`（`cloud.db`，WAL 模式 + `PRAGMA user_version` 版本化迁移 + 预编译语句缓存），
 * 所有读写直查 SQLite（无全表 JS 数组副本），支持 `SAVEPOINT` 嵌套事务与 SQL 级原子 CAS。
 * 首次在旧目录启动时自动将历史 `*.json` 与 `task-diffs/*.json` 一次性迁移入库（保留原文件作备份）。
 * 会话 JSONL 不在这里——那是 SDK 的 `agentDir/sessions`，也是唯一真相源（F-42）。
 */

import { timingSafeEqual } from 'crypto'
import { promises as fs } from 'fs'
import { createRequire } from 'module'
import * as path from 'path'
import type {
  DatabaseSync as SqliteDatabaseSync,
  StatementSync as SqliteStatementSync,
} from 'node:sqlite'
import {
  CLOUD_DEFAULT_ROLE_ID,
  DEFAULT_CLOUD_ROLE_CAPABILITIES,
  isCloudRoleAvatar,
  isCompanionModeConfig,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
  type CloudRoleAvatar,
  type CloudRoleCapabilities,
  type CloudRoleCompanionConfig,
  type CloudRoleMemoryPolicy,
  type CloudSubagentStatus,
  type CloudSubagentStepSnapshot,
  type CloudToolApprovalPolicy,
  type CloudWorkspaceInfo,
  type CloudTaskResult,
  type CloudTaskSnapshot,
} from 'pi-bridge'
import { readJson } from './atomic.js'
import { extractTokenKid, verifyToken, type TokenHash } from '../auth/credentials.js'
import type { AuthorizationRecord } from '../tasks/authorization.js'
import type {
  CloudDreamRecord,
  CloudMemoryItem,
  CloudMemoryKind,
  CloudMemorySource,
} from '../memory/memory-store.js'

const requireFromHere = createRequire(import.meta.url)

function openSqliteDatabase(dbPath: string): SqliteDatabaseSync {
  const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite')
  return new DatabaseSync(dbPath)
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

export interface AccountRecord {
  passwordHash: string
  salt: string
  createdAt: number
  updatedAt: number
  /** 服务端会话版本号；登出后递增，令已签发的旧 Cookie 立即失效 */
  sessionVersion?: number
}

export interface DeviceRecord {
  id: string
  name: string
  platform: string
  /** 设备执行通道 token（最小权限：仅 /device/ws、工作区上报与自吊销） */
  token: TokenHash
  /** 桌面用户控制面 token（用于 /client/ws 与管理 REST；缺失时拒绝控制面鉴权，需重新配对） */
  clientToken?: TokenHash
  createdAt: number
  lastSeenAt: number
  workspaces: CloudWorkspaceInfo[]
  revokedAt: number | null
}

export interface PairingCodeRecord {
  /** 只存哈希：码本身只在生成响应里出现一次 */
  hash: string
  salt: string
  createdAt: number
  expiresAt: number
  usedAt: number | null
}

/**
 * 云端模型配置；`credentialCipher` 是 AES-256-GCM 密文，明文永不落盘。
 *
 * 旧记录（`provider` + `apiUrl` + `apiKeyCipher`）在读取时整体作废，必须重配（D20）：
 * 白名单换了，旧端点对应的 provider 无法可靠映射到 catalog。
 */
export interface CloudConfigRecord {
  providerId: string
  model: string
  credentialCipher: string
  updatedAt: number
  /** OAuth 刷新等仅更新凭证的时间戳；与 `updatedAt` 分离，避免触发 AgentManager 重建 */
  credentialUpdatedAt?: number
}

/**
 * 云端 MCP 服务器持久化记录；`configCipher` 是 AES-256-GCM 密文（完整 `McpServerConfig` JSON），
 * `env`、`headers`、`command`/`args`/`cwd`、`url` 均不以明文落入 `cloud.db`。
 */
export interface CloudMcpServerRecord {
  id: string
  name: string
  transport: string
  enabled: boolean
  configCipher: string
  updatedAt: number
}

/**
 * 云端联网搜索配置；`keyCiphers` 仅存 AES-256-GCM 密文，明文永不落盘。
 */
export interface CloudWebSearchRecord {
  provider: string | null
  endpoint: 'global' | 'china'
  keyCiphers: Record<string, string>
  updatedAt: number
}

export type CloudScheduleKind = 'cron' | 'once'
export type CloudScheduleRunStatus = 'triggered' | 'completed' | 'failed' | 'skipped'
export type CloudScheduleCreator = 'user' | 'agent'
export type CloudScheduleExecutionMode = 'main' | 'subagent'

/** 定时任务 / 提醒持久化记录（Schema v4 + v6 executionMode + v9 roleId） */
export interface CloudScheduleRecord {
  id: string
  roleId?: string
  title: string
  kind: CloudScheduleKind
  cronExpr: string | null
  runAt: number | null
  timezone: string
  prompt: string
  executionMode: CloudScheduleExecutionMode
  enabled: boolean
  lastRunAt: number | null
  nextRunAt: number | null
  lastStatus: CloudScheduleRunStatus | null
  lastError: string | null
  createdBy: CloudScheduleCreator
  createdAt: number
  updatedAt: number
}

/** 云端工具审批持久化策略（Schema v6：精确到单个工具名） */
export interface CloudToolApprovalPolicyRecord {
  toolName: string
  policy: CloudToolApprovalPolicy
  updatedAt: number
}

/** 后台 Sub-Agent 运行记录（Schema v6/v7/v9） */
export interface CloudSubagentRunRecord {
  id: string
  title: string
  prompt: string
  callerRoleId?: string
  targetRoleId?: string | null
  status: CloudSubagentStatus
  summary: string | null
  report: string | null
  error: string | null
  turnsCount?: number
  toolCallsCount: number
  steps?: CloudSubagentStepSnapshot[]
  knowledgeDocId: string | null
  scheduleId: string | null
  saveToKnowledge: boolean
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
}

/** 多角色定义持久化记录（Schema v9 + v11 最近消息预览 + v12 角色级持久化陪伴模式；同步落盘 `${dataDir}/roles/<id>/role.json` + `SOUL.md`） */
export interface CloudRoleRecord {
  id: string
  slug: string
  name: string
  avatar: CloudRoleAvatar
  description: string
  systemPrompt: string
  sessionId: string | null
  modelId: string | null
  thinkingLevel: string | null
  capabilities: CloudRoleCapabilities
  memoryPolicy: CloudRoleMemoryPolicy
  knowledgeTags: string[]
  /** 是否读取全局用户档案 memory/USER.md（缺省按 true 处理） */
  useGlobalUserProfile?: boolean
  /** 角色级持久化陪伴配置（缺省按 assistant 助理模式处理） */
  companionConfig?: CloudRoleCompanionConfig
  isDefault: boolean
  archived: boolean
  sortOrder: number
  lastMessagePreview?: string | null
  lastMessageAt?: number | null
  createdAt: number
  updatedAt: number
}

/** 角色待跟进生活线索（Phase 2–3：静默抽取 & 梦境整理维护，主动关怀读取） */
export interface CloudRoleOpenThread {
  id: string
  topic: string
  dueAt?: number | null
  note?: string
  createdAt: number
  followedUpAt?: number | null
}

/** 角色近期状态快照（Schema v12，每角色 1 行） */
export interface CloudRoleLivingStateRecord {
  roleId: string
  summary: string
  moodHint: string
  openThreads: CloudRoleOpenThread[]
  lastExtractedEntryId: string | null
  updatedAt: number
}

/** 角色日记条目（Schema v12） */
export interface CloudRoleDiaryRecord {
  id: string
  roleId: string
  dateKey: string
  content: string
  mood: string | null
  createdAt: number
  updatedAt: number
}

export type CloudProactiveLogStatus =
  | 'sent'
  | 'skipped'
  | 'suppressed_quiet'
  | 'suppressed_cooldown'
  | 'suppressed_quota'
  | 'suppressed_backoff'
  | 'error'

/** 陪伴角色主动关怀心跳审计日志（Schema v12） */
export interface CloudProactiveLogRecord {
  id: string
  roleId: string
  at: number
  status: CloudProactiveLogStatus
  trigger: string | null
  reason: string
  preview: string | null
}

/** 云端语义检索 Embedding 配置（存 kv_state；远端 Key 经 AES-GCM 加密） */
export interface CloudEmbeddingConfigRecord {
  provider: 'local' | 'remote' | 'off'
  localModel: string
  hfEndpoint?: string | null
  remoteBaseUrl?: string | null
  remoteModel?: string | null
  remoteApiKeyCipher?: string | null
  updatedAt: number
}

/** 云端语义向量缓存行（Schema v12） */
export interface CloudMemoryEmbeddingRow {
  memoryId: string
  model: string
  vector: Float32Array
  updatedAt: number
}

/** 云端语音服务（STT / TTS）配置（存 kv_state；Key 经 AES-GCM 加密） */
export interface CloudVoiceConfigRecord {
  enabled: boolean
  baseUrl: string | null
  sttModel: string
  ttsModel: string
  defaultVoice: string
  apiKeyCipher: string | null
  reuseCloudKey: boolean
  updatedAt: number
}

/** 单条消息的轻量反应记录（Schema v13） */
export interface CloudMessageReactionRecord {
  roleId: string
  messageId: string
  reactionKey: string
  createdAt: number
}

/** 单角色已读游标记录（Schema v9） */
export interface CloudRoleReadStateRecord {
  roleId: string
  lastReadSeq: number
  lastReadAt: number
}

/** 客户端推送订阅类型：当前支持浏览器 PWA Web Push，同时预留自有原生 App 的 APNs / FCM */
export type CloudPushSubscriptionKind = 'web_push' | 'apns' | 'fcm'

/** 推送订阅记录（Schema v8） */
export interface CloudPushSubscriptionRecord {
  id: string
  kind: CloudPushSubscriptionKind
  endpoint: string
  p256dh: string | null
  auth: string | null
  deviceToken: string | null
  deviceLabel: string
  userAgent: string | null
  createdAt: number
  lastOkAt: number | null
}

/** 云端通知事件偏好与免打扰设置（存 kv_state） */
export interface CloudNotificationPrefsRecord {
  enabled: boolean
  approvalRequired: boolean
  subagentFinished: boolean
  scheduleFired: boolean
  taskAttention: boolean
  /** 陪伴角色主动关怀推送开关（缺省 true，严格服从免打扰） */
  companionCheckin?: boolean
  quietHoursEnabled: boolean
  quietStartHour: number
  quietEndHour: number
  quietTimezone: string
  approvalBypassQuiet: boolean
  updatedAt: number
}

/** 自动生成的 ES256 VAPID 密钥对（私钥经 AES-256-GCM 加密后存 kv_state） */
export interface CloudVapidKeysRecord {
  subject: string
  publicKey: string
  privateKeyCipher: string
  createdAt: number
}

/** 定时任务触发记录 / 结构化提醒流（面向 Web、桌面与未来手机 App） */
export interface CloudScheduleRunRecord {
  id: string
  scheduleId: string
  scheduleTitle: string
  firedAt: number
  completedAt: number | null
  status: CloudScheduleRunStatus
  summary: string | null
  error: string | null
}

/** 聊天上传附件元数据记录（Schema v5 + Phase 4 音频） */
export interface CloudAttachmentRecord {
  id: string
  filename: string
  mimeType: string
  kind: 'image' | 'document' | 'audio'
  sizeBytes: number
  sha256: string
  storageName: string
  extractedText: string | null
  createdAt: number
  usedAt: number | null
}

/** 个人知识库文档元数据记录（Schema v5） */
export interface CloudKnowledgeDocRecord {
  id: string
  title: string
  filename: string
  mimeType: string
  sizeBytes: number
  tags: string[]
  chunkCount: number
  charCount: number
  contentHash: string
  source: 'upload' | 'note'
  createdAt: number
  updatedAt: number
}

export interface CloudKnowledgeChunkRecord {
  id: number
  docId: string
  chunkIndex: number
  heading: string
  content: string
  charCount: number
}

export interface CloudKnowledgeSearchHit {
  docId: string
  title: string
  filename: string
  tags: string[]
  chunkIndex: number
  heading: string
  snippet: string
  content: string
  score: number
}

/** 旧记录形态（只用于识别并丢弃） */
function isLegacyConfigRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.provider === 'string' || typeof record.apiUrl === 'string'
}

export interface UnitRecord {
  unitId: string
  deviceId: string
  workspacePath: string
  /** 创建该工作单元时绑定的授权 ID，用于约束 sameUnit 后续派单边界 */
  authorizationId?: string
  /** device 侧维护的 worktree 台账回执，用于 Git 视图与回收 */
  worktreePath?: string
  branch?: string
  createdAt: number
  /** 已回收（设备回执后落盘）；脏树保留时保持 null */
  closedAt: number | null
  /** 已发出回收请求、还没收到设备回执（防止 UI 提前显示“已回收”） */
  closeRequestedAt?: number
  /** 最近一次回收因脏树被拒的时间；UI 标「待清理」 */
  dirtyAt?: number
}

interface AccountsFile {
  account: AccountRecord | null
}

interface DevicesFile {
  devices: DeviceRecord[]
}

interface PairingFile {
  codes: PairingCodeRecord[]
}

interface TasksFile {
  tasks: CloudTaskSnapshot[]
}

interface UnitsFile {
  units: UnitRecord[]
}

interface ConfigFile {
  config: CloudConfigRecord | null
}

interface AuthorizationsFile {
  items: AuthorizationRecord[]
}

interface ClientStateFile {
  /** 最后一个客户端断开连接的时间；重连快照据此生成「你离开期间…」汇总（F-51 / A-23） */
  lastClientLeftAt: number | null
  /** 服务端记录的最后已读游标（F-52 / C-03c） */
  lastReadSeq?: number
  /** 最后标记已读的时间戳（服务端重启 seq 归零后用于兜底计算未读） */
  lastReadAt?: number | null
}

export const CLOUD_DB_SCHEMA_VERSION = 14
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000
export const MAX_ACTIVE_PAIRING_CODES = 5
export const MAX_CLOSED_UNITS_RETENTION = 500
export const MAX_EXPIRED_AUTHORIZATIONS_RETENTION = 500
const MAX_STORED_TASKS_THRESHOLD = 250
const MAX_KEPT_TERMINAL_TASKS = 200
const MAX_STORED_DREAMS = 50
const MAX_PROACTIVE_LOGS_PER_ROLE = 50

const KV_ACCOUNT = 'account'
const KV_CONFIG = 'cloud_config'
const KV_WEB_SEARCH = 'web_search_config'
const KV_EMBEDDING_CONFIG = 'embedding_config'
const KV_VOICE_CONFIG = 'voice_config'
const KV_NOTIFICATION_PREFS = 'notifications_prefs'
const KV_VAPID_KEYS = 'vapid_keys'
const KV_CLIENT_STATE = 'client_state'
const KV_ROLE_LAST_USER_MSG_AT = 'role_last_user_msg_at'
const KV_MIGRATED = 'legacy_json_migrated'
const KV_TASK_SEQ = 'task_seq'

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

function readSchemaVersion(db: SqliteDatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  return Number(row?.user_version ?? 0)
}

function parseTaskNumericId(taskId: string): number {
  const match = /^T-(\d+)$/.exec(taskId)
  if (!match) return 0
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) && value > 0 ? value : 0
}

interface MemoryDbRow {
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

interface RoleDbRow {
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

interface RoleLivingStateDbRow {
  role_id: string
  summary: string
  mood_hint: string
  open_threads_json: string
  last_extracted_entry_id: string | null
  updated_at: number
}

interface RoleDiaryDbRow {
  id: string
  role_id: string
  date_key: string
  content: string
  mood: string | null
  created_at: number
  updated_at: number
}

interface ProactiveLogDbRow {
  id: string
  role_id: string
  at: number
  status: string
  trigger: string | null
  reason: string
  preview: string | null
}

interface MemoryEmbeddingDbRow {
  memory_id: string
  model: string
  vector: Uint8Array
  updated_at: number
}

interface RoleReadStateDbRow {
  role_id: string
  last_read_seq: number
  last_read_at: number
}

function rowToRoleRecord(row: RoleDbRow): CloudRoleRecord {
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

function rowToLivingState(row: RoleLivingStateDbRow): CloudRoleLivingStateRecord {
  const rawThreads = parseJsonSafe<unknown>(row.open_threads_json, [])
  const openThreads: CloudRoleOpenThread[] = Array.isArray(rawThreads)
    ? rawThreads
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `th-${row.updated_at}`,
          topic: typeof item.topic === 'string' ? item.topic.trim().slice(0, 120) : '',
          ...(typeof item.dueAt === 'number' && Number.isFinite(item.dueAt) ? { dueAt: item.dueAt } : {}),
          ...(typeof item.note === 'string' && item.note.trim() ? { note: item.note.trim().slice(0, 240) } : {}),
          createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : row.updated_at,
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

function rowToDiaryRecord(row: RoleDiaryDbRow): CloudRoleDiaryRecord {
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

function rowToProactiveLog(row: ProactiveLogDbRow): CloudProactiveLogRecord {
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

function float32ToBuffer(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

function bufferToFloat32(buf: Uint8Array): Float32Array {
  const byteLength = buf.byteLength - (buf.byteLength % 4)
  const copy = new Uint8Array(byteLength)
  copy.set(buf.subarray(0, byteLength))
  return new Float32Array(copy.buffer)
}

interface DreamDbRow {
  id: string
  at: number
  trigger: string
  summary: string
  added: number
  merged: number
  removed: number
}

interface McpServerDbRow {
  id: string
  name: string
  transport: string
  enabled: number
  config_cipher: string
  updated_at: number
}

function rowToMcpServerRecord(row: McpServerDbRow): CloudMcpServerRecord {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    enabled: Boolean(row.enabled),
    configCipher: row.config_cipher,
    updatedAt: row.updated_at,
  }
}

interface ScheduleDbRow {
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
  created_by: string
  created_at: number
  updated_at: number
}

interface ToolApprovalPolicyDbRow {
  tool_name: string
  policy: string
  updated_at: number
}

interface SubagentRunDbRow {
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

interface PushSubscriptionDbRow {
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

function rowToPushSubscriptionRecord(row: PushSubscriptionDbRow): CloudPushSubscriptionRecord {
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

interface ScheduleRunDbRow {
  id: string
  schedule_id: string
  schedule_title: string
  fired_at: number
  completed_at: number | null
  status: string
  summary: string | null
  error: string | null
}

function rowToScheduleRecord(row: ScheduleDbRow): CloudScheduleRecord {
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
    createdBy: row.created_by === 'agent' ? 'agent' : 'user',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToToolApprovalPolicyRecord(row: ToolApprovalPolicyDbRow): CloudToolApprovalPolicyRecord {
  const policy: CloudToolApprovalPolicy =
    row.policy === 'allow' || row.policy === 'deny' ? row.policy : 'ask'
  return {
    toolName: row.tool_name,
    policy,
    updatedAt: row.updated_at,
  }
}

function rowToSubagentRunRecord(row: SubagentRunDbRow): CloudSubagentRunRecord {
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

function rowToScheduleRunRecord(row: ScheduleRunDbRow): CloudScheduleRunRecord {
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

interface AttachmentDbRow {
  id: string
  filename: string
  mime_type: string
  kind: string
  size_bytes: number
  sha256: string
  storage_name: string
  extracted_text: string | null
  created_at: number
  used_at: number | null
}

interface KnowledgeDocDbRow {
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

interface KnowledgeChunkDbRow {
  id: number
  doc_id: string
  chunk_index: number
  heading: string
  content: string
  char_count: number
}

function rowToAttachmentRecord(row: AttachmentDbRow): CloudAttachmentRecord {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    kind: row.kind === 'image' ? 'image' : row.kind === 'audio' ? 'audio' : 'document',
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    storageName: row.storage_name,
    extractedText: row.extracted_text,
    createdAt: row.created_at,
    usedAt: row.used_at,
  }
}

function rowToKnowledgeDocRecord(row: KnowledgeDocDbRow): CloudKnowledgeDocRecord {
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

function rowToKnowledgeChunkRecord(row: KnowledgeChunkDbRow): CloudKnowledgeChunkRecord {
  return {
    id: row.id,
    docId: row.doc_id,
    chunkIndex: row.chunk_index,
    heading: row.heading,
    content: row.content,
    charCount: row.char_count,
  }
}

/** 构造 FTS5 trigram 查询与短词（<3 码点）补充过滤词，支持长短词混合查询 */
function parseKnowledgeSearchQuery(raw: string): {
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
      ftsQuery: longTerms.map(quoteTerm).join(' AND '),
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

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&')
}

function rowToMemoryItem(row: MemoryDbRow): CloudMemoryItem {
  return {
    id: row.id,
    kind: row.kind as CloudMemoryKind,
    content: row.content,
    tags: parseJsonSafe<string[]>(row.tags_json, []),
    source: row.source as CloudMemorySource,
    pinned: Boolean(row.pinned),
    roleId: row.role_id ?? null,
    ...(typeof row.event_at === 'number' && Number.isFinite(row.event_at) ? { eventAt: row.event_at } : {}),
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

function rowToDreamRecord(row: DreamDbRow): CloudDreamRecord {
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

interface PreparedStatements {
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

  listKnowledgeDocs: SqliteStatementSync
  getKnowledgeDoc: SqliteStatementSync
  getKnowledgeDocRawContent: SqliteStatementSync
  findKnowledgeDocByHash: SqliteStatementSync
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
  searchKnowledgeFts: SqliteStatementSync
  searchKnowledgeLike: SqliteStatementSync

  listToolApprovalPolicies: SqliteStatementSync
  getToolApprovalPolicy: SqliteStatementSync
  upsertToolApprovalPolicy: SqliteStatementSync
  deleteToolApprovalPolicy: SqliteStatementSync
  deleteToolApprovalPoliciesByPrefix: SqliteStatementSync

  listSubagentRuns: SqliteStatementSync
  getSubagentRun: SqliteStatementSync
  upsertSubagentRun: SqliteStatementSync
  markRunningSubagentRunsInterrupted: SqliteStatementSync
  pruneSubagentRuns: SqliteStatementSync

  listPushSubscriptions: SqliteStatementSync
  getPushSubscription: SqliteStatementSync
  upsertPushSubscription: SqliteStatementSync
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

function prepareAllStatements(db: SqliteDatabaseSync): PreparedStatements {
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
      "SELECT id FROM tasks WHERE status IN ('assigned', 'running', 'waiting_human') OR (status = 'queued' AND json_extract(data_json, '$.dispatchedAt') IS NOT NULL)"
    ),
    listRunningTaskIdsForDevice: db.prepare(
      "SELECT id FROM tasks WHERE device_id = ? AND status IN ('assigned', 'running', 'waiting_human') ORDER BY created_at ASC"
    ),
    countTasksInUnit: db.prepare(
      "SELECT COUNT(*) AS cnt FROM tasks WHERE json_extract(data_json, '$.spec.workUnitId') = ?"
    ),
    hasOpenTaskInUnit: db.prepare(
      "SELECT 1 AS found FROM tasks WHERE status IN ('queued', 'assigned', 'running', 'waiting_human') AND json_extract(data_json, '$.spec.workUnitId') = ? LIMIT 1"
    ),
    countTasks: db.prepare('SELECT COUNT(*) AS cnt FROM tasks'),
    selectEvictableTerminalTasks: db.prepare(
      "SELECT id FROM tasks WHERE status NOT IN ('queued', 'assigned', 'running', 'waiting_human') ORDER BY updated_at DESC LIMIT -1 OFFSET ?"
    ),
    upsertTask: db.prepare(
      'INSERT INTO tasks (id, device_id, status, idempotency_key, created_at, updated_at, role_id, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id, status = excluded.status, idempotency_key = excluded.idempotency_key, created_at = excluded.created_at, updated_at = excluded.updated_at, role_id = excluded.role_id, data_json = excluded.data_json'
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
      'SELECT id, role_id, title, kind, cron_expr, run_at, timezone, prompt, execution_mode, enabled, last_run_at, next_run_at, last_status, last_error, created_by, created_at, updated_at FROM schedules ORDER BY enabled DESC, COALESCE(next_run_at, 9223372036854775807) ASC, updated_at DESC'
    ),
    getSchedule: db.prepare(
      'SELECT id, role_id, title, kind, cron_expr, run_at, timezone, prompt, execution_mode, enabled, last_run_at, next_run_at, last_status, last_error, created_by, created_at, updated_at FROM schedules WHERE id = ?'
    ),
    countEnabledSchedules: db.prepare('SELECT COUNT(*) AS cnt FROM schedules WHERE enabled = 1'),
    upsertSchedule: db.prepare(
      'INSERT INTO schedules (id, role_id, title, kind, cron_expr, run_at, timezone, prompt, execution_mode, enabled, last_run_at, next_run_at, last_status, last_error, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET role_id = excluded.role_id, title = excluded.title, kind = excluded.kind, cron_expr = excluded.cron_expr, run_at = excluded.run_at, timezone = excluded.timezone, prompt = excluded.prompt, execution_mode = excluded.execution_mode, enabled = excluded.enabled, last_run_at = excluded.last_run_at, next_run_at = excluded.next_run_at, last_status = excluded.last_status, last_error = excluded.last_error, updated_at = excluded.updated_at'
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
      'INSERT INTO attachments (id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getAttachment: db.prepare(
      'SELECT id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, created_at, used_at FROM attachments WHERE id = ?'
    ),
    markAttachmentUsed: db.prepare('UPDATE attachments SET used_at = ? WHERE id = ?'),
    deleteAttachment: db.prepare('DELETE FROM attachments WHERE id = ?'),
    deleteAttachmentIfUnused: db.prepare('DELETE FROM attachments WHERE id = ? AND used_at IS NULL'),
    listStaleUnusedAttachments: db.prepare(
      'SELECT id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, created_at, used_at FROM attachments WHERE used_at IS NULL AND created_at < ?'
    ),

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
    searchKnowledgeFts: db.prepare(
      `SELECT d.id AS doc_id, d.title, d.filename, d.tags_json, c.chunk_index, c.heading, c.content,
              snippet(knowledge_chunks_fts, 2, '【', '】', '…', 24) AS snippet,
              bm25(knowledge_chunks_fts) AS score
         FROM knowledge_chunks_fts
         JOIN knowledge_chunks c ON c.id = knowledge_chunks_fts.rowid
         JOIN knowledge_docs d ON d.id = c.doc_id
        WHERE knowledge_chunks_fts MATCH ?
        ORDER BY score ASC, d.updated_at DESC
        LIMIT ?`
    ),
    searchKnowledgeLike: db.prepare(
      `SELECT d.id AS doc_id, d.title, d.filename, d.tags_json, c.chunk_index, c.heading, c.content
         FROM knowledge_chunks c
         JOIN knowledge_docs d ON d.id = c.doc_id
        WHERE LOWER(c.content) LIKE ? ESCAPE '\\'
           OR LOWER(c.heading) LIKE ? ESCAPE '\\'
           OR LOWER(d.title) LIKE ? ESCAPE '\\'
        ORDER BY d.updated_at DESC, c.chunk_index ASC
        LIMIT ?`
    ),

    listToolApprovalPolicies: db.prepare(
      'SELECT tool_name, policy, updated_at FROM tool_approval_policies ORDER BY updated_at DESC, tool_name ASC'
    ),
    getToolApprovalPolicy: db.prepare(
      'SELECT tool_name, policy, updated_at FROM tool_approval_policies WHERE tool_name = ?'
    ),
    upsertToolApprovalPolicy: db.prepare(
      'INSERT INTO tool_approval_policies (tool_name, policy, updated_at) VALUES (?, ?, ?) ON CONFLICT(tool_name) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at'
    ),
    deleteToolApprovalPolicy: db.prepare('DELETE FROM tool_approval_policies WHERE tool_name = ?'),
    deleteToolApprovalPoliciesByPrefix: db.prepare(
      "DELETE FROM tool_approval_policies WHERE tool_name LIKE ? ESCAPE '\\'"
    ),

    listSubagentRuns: db.prepare(
      'SELECT id, title, prompt, caller_role_id, target_role_id, status, summary, report, error, turns_count, tool_calls_count, steps_json, knowledge_doc_id, schedule_id, save_to_knowledge, created_at, started_at, finished_at FROM subagent_runs ORDER BY created_at DESC LIMIT ?'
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
    upsertPushSubscription: db.prepare(
      'INSERT INTO push_subscriptions (id, kind, endpoint, p256dh, auth, device_token, device_label, user_agent, created_at, last_ok_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET kind = excluded.kind, p256dh = excluded.p256dh, auth = excluded.auth, device_token = excluded.device_token, device_label = excluded.device_label, user_agent = excluded.user_agent'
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
      'SELECT role_id, message_id, reaction_key, created_at FROM message_reactions WHERE role_id = ? ORDER BY created_at ASC'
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

export class CloudStore {
  private closed = false
  private txDepth = 0
  private savepointSeq = 0
  private readonly stmts: PreparedStatements

  private constructor(private readonly db: SqliteDatabaseSync) {
    this.stmts = prepareAllStatements(db)
  }

  static async open(dataDir: string): Promise<CloudStore> {
    await fs.mkdir(dataDir, { recursive: true })
    const dbPath = path.join(dataDir, 'cloud.db')
    const db = openSqliteDatabase(dbPath)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
      `)

      const versionBefore = readSchemaVersion(db)
      if (versionBefore > CLOUD_DB_SCHEMA_VERSION) {
        throw new Error(
          `Unsupported cloud.db schema version ${versionBefore} (supported <= ${CLOUD_DB_SCHEMA_VERSION}); upgrade Pi Cloud before opening this database.`
        )
      }
      if (versionBefore < 1) {
        CloudStore.applyMigrationV1(db)
      }

      await CloudStore.migrateLegacyJsonIfNeeded(db, dataDir)

      if (readSchemaVersion(db) < 2) {
        CloudStore.applyMigrationV2(db)
      }

      if (readSchemaVersion(db) < 3) {
        CloudStore.applyMigrationV3(db)
      }

      if (readSchemaVersion(db) < 4) {
        CloudStore.applyMigrationV4(db)
      }

      if (readSchemaVersion(db) < 5) {
        CloudStore.applyMigrationV5(db)
      }

      if (readSchemaVersion(db) < 6) {
        CloudStore.applyMigrationV6(db)
      }

      if (readSchemaVersion(db) < 7) {
        CloudStore.applyMigrationV7(db)
      }

      if (readSchemaVersion(db) < 8) {
        CloudStore.applyMigrationV8(db)
      }

      if (readSchemaVersion(db) < 9) {
        CloudStore.applyMigrationV9(db)
      }

      if (readSchemaVersion(db) < 10) {
        CloudStore.applyMigrationV10(db)
      }

      if (readSchemaVersion(db) < 11) {
        CloudStore.applyMigrationV11(db)
      }

      if (readSchemaVersion(db) < 12) {
        CloudStore.applyMigrationV12(db)
      }

      if (readSchemaVersion(db) < 13) {
        CloudStore.applyMigrationV13(db)
      }

      if (readSchemaVersion(db) < 14) {
        CloudStore.applyMigrationV14(db)
      }

      return new CloudStore(db)
    } catch (error) {
      try {
        db.close()
      } catch {
        // ignore close failure
      }
      throw error
    }
  }

  /** v0 → v1：基础业务表结构 */
  private static applyMigrationV1(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV2(db: SqliteDatabaseSync): void {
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

      // 回填已有设备的 token_kid / client_token_kid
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

      // 从现有工单表初始化持久化单调序号 task_seq，避免历史工单淘汰后序号回退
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
  private static applyMigrationV3(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV4(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV5(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV6(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV7(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV8(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV9(db: SqliteDatabaseSync): void {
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
      db.exec('CREATE INDEX IF NOT EXISTS idx_memories_role_pinned ON memories(role_id, pinned DESC, updated_at DESC)')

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
  private static applyMigrationV10(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV11(db: SqliteDatabaseSync): void {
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
      db.exec('CREATE INDEX IF NOT EXISTS idx_authorizations_role ON authorizations(role_id, revoked_at, expires_at);')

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
  private static applyMigrationV12(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV13(db: SqliteDatabaseSync): void {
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
  private static applyMigrationV14(db: SqliteDatabaseSync): void {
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

  /**
   * 首次升级自动把旧 `*.json` 与 `task-diffs/*.json` 一次性导入 SQLite，保留原文件作回滚备份。
   * 必须用 INSERT OR IGNORE，确保不覆盖库内已存在的新数据。
   */
  private static async migrateLegacyJsonIfNeeded(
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

  /** 返回当前 SQLite `PRAGMA user_version` */
  getSchemaVersion(): number {
    if (this.closed) return 0
    return readSchemaVersion(this.db)
  }

  /**
   * 同步事务封装：顶层用 `BEGIN IMMEDIATE` 抢写锁，嵌套调用自动切 `SAVEPOINT` 支持部分回滚。
   */
  runTransaction<T>(fn: () => T): T {
    if (this.closed) throw new Error('CloudStore is closed')
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE')
      this.txDepth = 1
      try {
        const result = fn()
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // ignore rollback error
        }
        throw error
      } finally {
        this.txDepth = 0
      }
    }
    this.savepointSeq += 1
    const sp = `sp_${this.savepointSeq}`
    this.db.exec(`SAVEPOINT ${sp}`)
    this.txDepth += 1
    try {
      const result = fn()
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      return result
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        // ignore rollback error
      }
      throw error
    } finally {
      this.txDepth -= 1
    }
  }

  private readKv<T>(key: string, fallback: T): T {
    if (this.closed) return fallback
    const row = this.stmts.getKv.get(key) as { value_json?: string } | undefined
    return parseJsonSafe<T>(row?.value_json, fallback)
  }

  private upsertKv(key: string, value: unknown, now = Date.now()): void {
    this.stmts.upsertKv.run(key, JSON.stringify(value), now)
  }

  // ------------------------------ 账号 ------------------------------

  getAccount(): AccountRecord | null {
    return this.readKv<AccountRecord | null>(KV_ACCOUNT, null)
  }

  /**
   * 创建管理员账号：只允许创建一次。
   * 判重与写入由 SQLite `INSERT OR IGNORE` 原子完成，并发请求只有一个成功。
   */
  async createAccount(record: AccountRecord): Promise<boolean> {
    return this.runTransaction(() => {
      const info = this.stmts.insertKvIfAbsent.run(KV_ACCOUNT, JSON.stringify(record), Date.now())
      return Number(info.changes) === 1
    })
  }

  async updateAccount(record: AccountRecord): Promise<void> {
    this.runTransaction(() => {
      this.upsertKv(KV_ACCOUNT, record)
    })
  }

  /**
   * 仅升级管理员密码哈希（在事务内重读最新 account，保留期间可能递增的 sessionVersion）。
   */
  async updateAccountPasswordHash(
    passwordHash: string,
    salt: string,
    updatedAt = Date.now()
  ): Promise<boolean> {
    return this.runTransaction(() => {
      const current = this.getAccount()
      if (!current) return false
      this.upsertKv(KV_ACCOUNT, {
        ...current,
        passwordHash,
        salt,
        updatedAt,
      })
      return true
    })
  }

  getSessionVersion(): number {
    return this.getAccount()?.sessionVersion ?? 1
  }

  /** 递增管理员会话版本号，使旧的签名 Cookie 立即作废 */
  async bumpSessionVersion(): Promise<number> {
    return this.runTransaction(() => {
      const account = this.getAccount()
      if (!account) return 1
      const nextVersion = (account.sessionVersion ?? 1) + 1
      const nextAccount: AccountRecord = {
        ...account,
        sessionVersion: nextVersion,
        updatedAt: Date.now(),
      }
      this.upsertKv(KV_ACCOUNT, nextAccount)
      return nextVersion
    })
  }

  // ------------------------------ 设备 ------------------------------

  listDevices(options?: { includeRevoked?: boolean }): DeviceRecord[] {
    if (this.closed) return []
    const rows = (
      options?.includeRevoked
        ? this.stmts.listDevicesAll.all()
        : this.stmts.listDevicesActive.all()
    ) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<DeviceRecord | null>(row.data_json, null))
      .filter((item): item is DeviceRecord => item !== null)
  }

  findDevice(id: string): DeviceRecord | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getDevice.get(id) as { data_json?: string } | undefined
    return parseJsonSafe<DeviceRecord | null>(row?.data_json, null) ?? undefined
  }

  /** O(1) 索引定位 `pk_<kid>.<secret>`；旧版无 `.` token 仅回退扫描 `token_kid IS NULL` 行 */
  findDeviceByToken(token: string): DeviceRecord | undefined {
    if (this.closed || !token) return undefined
    const kid = extractTokenKid(token)
    if (kid) {
      const indexed = this.stmts.findDevicesByTokenKid.all(kid) as Array<{ data_json: string }>
      for (const row of indexed) {
        const device = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
        if (device && device.revokedAt === null && verifyToken(token, device.token)) {
          return device
        }
      }
    }
    const legacy = this.stmts.findDevicesWithoutTokenKid.all() as Array<{ data_json: string }>
    for (const row of legacy) {
      const device = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
      if (device && device.revokedAt === null && verifyToken(token, device.token)) {
        return device
      }
    }
    return undefined
  }

  /**
   * 桌面控制面鉴权：只认独立签发的 `clientToken`（优先 O(1) `client_token_kid` 索引），
   * 严格拒绝仅限执行通道的设备 `token`；未分离 `clientToken` 的旧配对记录必须重新配对。
   */
  findDeviceByClientToken(token: string): DeviceRecord | undefined {
    if (this.closed || !token) return undefined
    const kid = extractTokenKid(token)
    if (kid) {
      const indexed = this.stmts.findDevicesByClientTokenKid.all(kid) as Array<{ data_json: string }>
      for (const row of indexed) {
        const device = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
        if (
          device &&
          device.revokedAt === null &&
          device.clientToken &&
          verifyToken(token, device.clientToken)
        ) {
          return device
        }
      }
    }
    const legacy = this.stmts.findDevicesWithoutClientTokenKid.all() as Array<{ data_json: string }>
    for (const row of legacy) {
      const device = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
      if (
        device &&
        device.revokedAt === null &&
        device.clientToken &&
        verifyToken(token, device.clientToken)
      ) {
        return device
      }
    }
    return undefined
  }

  async addDevice(record: DeviceRecord): Promise<void> {
    this.runTransaction(() => {
      this.stmts.upsertDevice.run(
        record.id,
        JSON.stringify(record),
        record.revokedAt ?? null,
        record.lastSeenAt,
        record.token?.kid ?? null,
        record.clientToken?.kid ?? null
      )
    })
  }

  async updateDevice(id: string, patch: Partial<DeviceRecord>): Promise<DeviceRecord | null> {
    return this.runTransaction(() => {
      const existing = this.findDevice(id)
      if (!existing) return null
      const updated: DeviceRecord = { ...existing, ...patch }
      this.stmts.updateDevice.run(
        JSON.stringify(updated),
        updated.revokedAt ?? null,
        updated.lastSeenAt,
        updated.token?.kid ?? null,
        updated.clientToken?.kid ?? null,
        id
      )
      return updated
    })
  }

  async revokeAllDevices(now = Date.now()): Promise<void> {
    this.runTransaction(() => {
      const devices = this.listDevices({ includeRevoked: true })
      for (const device of devices) {
        const updated: DeviceRecord = { ...device, revokedAt: now }
        this.stmts.updateDevice.run(
          JSON.stringify(updated),
          now,
          updated.lastSeenAt,
          updated.token?.kid ?? null,
          updated.clientToken?.kid ?? null,
          updated.id
        )
      }
    })
  }

  // ------------------------------ 配对码 ------------------------------

  async issuePairingCode(input: { codeHash: string; salt: string; now?: number }): Promise<void> {
    const now = input.now ?? Date.now()
    const record: PairingCodeRecord = {
      hash: input.codeHash,
      salt: input.salt,
      createdAt: now,
      expiresAt: now + PAIRING_CODE_TTL_MS,
      usedAt: null,
    }
    this.runTransaction(() => {
      this.stmts.deleteStalePairingCodes.run(now)
      this.stmts.upsertPairingCode.run(
        record.hash,
        JSON.stringify(record),
        record.expiresAt,
        null
      )
      // 限制并发活跃配对码数量上限（默认 5 个），超限淘汰最旧码
      const active = this.stmts.listActivePairingCodes.all(now) as Array<{ hash: string }>
      for (const excess of active.slice(MAX_ACTIVE_PAIRING_CODES)) {
        this.stmts.deletePairingCodeByHash.run(excess.hash)
      }
    })
  }

  /**
   * 消费配对码：TTL + 一次性（事务内 SQL `WHERE used_at IS NULL` CAS，`changes === 1` 才成功）。
   * 返回码记录或 null；null 时不区分「不存在 / 已过期 / 已用过」。
   */
  async consumePairingCode(
    candidateHash: string,
    now = Date.now()
  ): Promise<PairingCodeRecord | null> {
    return this.runTransaction(() => {
      const rows = this.stmts.listActivePairingCodes.all(now) as Array<{
        hash: string
        data_json: string
      }>
      let matched: PairingCodeRecord | null = null
      for (const row of rows) {
        if (!constantTimeStringEqual(row.hash, candidateHash)) continue
        const parsed = parseJsonSafe<PairingCodeRecord | null>(row.data_json, null)
        if (!parsed || parsed.usedAt !== null || parsed.expiresAt <= now) continue
        matched = { ...parsed, usedAt: now }
        break
      }
      if (!matched) return null
      const info = this.stmts.consumePairingCodeCas.run(
        JSON.stringify(matched),
        now,
        matched.hash,
        now
      )
      return Number(info.changes) === 1 ? matched : null
    })
  }

  listPairingCodes(now = Date.now()): PairingCodeRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listActivePairingCodes.all(now) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<PairingCodeRecord | null>(row.data_json, null))
      .filter((code): code is PairingCodeRecord => code !== null && !code.usedAt && code.expiresAt > now)
  }

  // ------------------------------ 工单 ------------------------------

  /** 持久化单调工单序号（存 `kv_state`），防止重启或历史工单淘汰后序号回退碰撞 */
  nextTaskSeq(): number {
    return this.runTransaction(() => {
      const stored = this.readKv<{ seq?: number } | number | null>(KV_TASK_SEQ, null)
      let current =
        typeof stored === 'number'
          ? stored
          : typeof stored?.seq === 'number'
            ? stored.seq
            : 0
      if (!Number.isFinite(current) || current < 0) current = 0
      const next = Math.floor(current) + 1
      this.upsertKv(KV_TASK_SEQ, { seq: next })
      return next
    })
  }

  listTasks(): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listTasks.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  getTask(id: string): CloudTaskSnapshot | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getTask.get(id) as { data_json?: string } | undefined
    return parseJsonSafe<CloudTaskSnapshot | null>(row?.data_json, null) ?? undefined
  }

  findTask(id: string): CloudTaskSnapshot | undefined {
    return this.getTask(id)
  }

  findTaskByIdempotencyKey(key: string): CloudTaskSnapshot | undefined {
    if (this.closed || !key) return undefined
    const row = this.stmts.findTaskByIdempotencyKey.get(key) as { data_json?: string } | undefined
    return parseJsonSafe<CloudTaskSnapshot | null>(row?.data_json, null) ?? undefined
  }

  /** 仅返回同幂等键的非终态工单（允许对已失败/已取消的工单用相同参数重新派发） */
  findOpenTaskByIdempotencyKey(key: string): CloudTaskSnapshot | undefined {
    if (this.closed || !key) return undefined
    const row = this.stmts.findOpenTaskByIdempotencyKey.get(key) as
      | { data_json?: string }
      | undefined
    return parseJsonSafe<CloudTaskSnapshot | null>(row?.data_json, null) ?? undefined
  }

  /** 将脱敏 diff 单独存盘到 task_diffs 表，避免把大体积 diff 塞进 tasks 行与前端快照 */
  async saveTaskDiff(
    taskId: string,
    diff: NonNullable<CloudTaskResult['diff']>
  ): Promise<void> {
    if (!/^[A-Za-z0-9._-]+$/.test(taskId)) return
    const now = Date.now()
    this.runTransaction(() => {
      this.stmts.upsertTaskDiff.run(taskId, JSON.stringify(diff), now)
    })
  }

  async loadTaskDiff(taskId: string): Promise<NonNullable<CloudTaskResult['diff']> | undefined> {
    if (this.closed || !/^[A-Za-z0-9._-]+$/.test(taskId)) return undefined
    const row = this.stmts.getTaskDiff.get(taskId) as { diff_json?: string } | undefined
    if (!row?.diff_json) return undefined
    const parsed = parseJsonSafe<NonNullable<CloudTaskResult['diff']> | null>(row.diff_json, null)
    if (parsed && typeof parsed.excerpt === 'string' && typeof parsed.bytes === 'number') {
      return parsed
    }
    return undefined
  }

  async saveTask(task: CloudTaskSnapshot): Promise<void> {
    // 强制剥离大体积 diff 正文并转存独立 task_diffs 表，杜绝写入放大与前端快照泄漏
    const inlineDiff = task.progress.diff
    let storedTask = task
    if (inlineDiff) {
      const { diff: _stripped, ...restProgress } = task.progress
      storedTask = { ...task, progress: restProgress }
    }

    const now = Date.now()
    this.runTransaction(() => {
      if (inlineDiff && /^[A-Za-z0-9._-]+$/.test(storedTask.id)) {
        this.stmts.upsertTaskDiff.run(storedTask.id, JSON.stringify(inlineDiff), now)
      }
      this.stmts.upsertTask.run(
        storedTask.id,
        storedTask.spec.deviceId,
        storedTask.status,
        storedTask.idempotencyKey ?? null,
        storedTask.createdAt,
        storedTask.updatedAt,
        storedTask.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID,
        JSON.stringify(storedTask)
      )

      const numericId = parseTaskNumericId(storedTask.id)
      if (numericId > 0) {
        const storedSeq = this.readKv<{ seq?: number } | number | null>(KV_TASK_SEQ, null)
        const currentSeq =
          typeof storedSeq === 'number'
            ? storedSeq
            : typeof storedSeq?.seq === 'number'
              ? storedSeq.seq
              : 0
        if (numericId > currentSeq) {
          this.upsertKv(KV_TASK_SEQ, { seq: numericId }, now)
        }
      }

      // 控制终态工单历史上限，防止数据库与 snapshot 无限膨胀
      const total = Number(
        (this.stmts.countTasks.get() as { cnt?: number } | undefined)?.cnt ?? 0
      )
      if (total > MAX_STORED_TASKS_THRESHOLD) {
        const evictable = this.stmts.selectEvictableTerminalTasks.all(
          MAX_KEPT_TERMINAL_TASKS
        ) as Array<{ id: string }>
        for (const row of evictable) {
          this.stmts.deleteTask.run(row.id)
          this.stmts.deleteTaskDiff.run(row.id)
        }
      }
    })
  }

  /** 同一设备上的待执行工单按入队顺序（FIFO） */
  queuedTasksFor(deviceId: string): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listQueuedTasksForDevice.all(deviceId) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** 全局所有 queued 工单按创建时间正序 */
  listQueuedTasks(): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listQueuedTasksAll.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** 全局所有非终态工单（用于超时巡检等热路径，避免反序列化全部历史终态工单） */
  listNonTerminalTasks(): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listNonTerminalTasks.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** 指定设备的全部非终态工单 */
  listOpenTasksForDevice(deviceId: string): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listOpenTasksForDevice.all(deviceId) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** 全局所有占槽活跃工单 ID（含 assigned / running / waiting_human 与已下发待 ACK 的 queued） */
  listActiveTaskIds(): string[] {
    if (this.closed) return []
    const rows = this.stmts.listActiveTaskIds.all() as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  /** 全局活跃工单计数 */
  countActiveTasks(): number {
    return this.listActiveTaskIds().length
  }

  /** 指定设备当前执行中的工单 ID（assigned / running / waiting_human） */
  listRunningTaskIdsForDevice(deviceId: string): string[] {
    if (this.closed) return []
    const rows = this.stmts.listRunningTaskIdsForDevice.all(deviceId) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  /** 指定工作单元历史累计工单数（含终态） */
  countTasksInUnit(unitId: string): number {
    if (this.closed) return 0
    const row = this.stmts.countTasksInUnit.get(unitId) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  /** 指定工作单元是否存在任意非终态工单 */
  hasOpenTaskInUnit(unitId: string): boolean {
    if (this.closed) return false
    return Boolean(this.stmts.hasOpenTaskInUnit.get(unitId))
  }

  // ------------------------------ 工作单元 ------------------------------

  listUnits(): UnitRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listUnits.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<UnitRecord | null>(row.data_json, null))
      .filter((item): item is UnitRecord => item !== null)
  }

  findUnit(unitId: string): UnitRecord | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getUnit.get(unitId) as { data_json?: string } | undefined
    return parseJsonSafe<UnitRecord | null>(row?.data_json, null) ?? undefined
  }

  async saveUnit(unit: UnitRecord): Promise<void> {
    this.runTransaction(() => {
      this.stmts.upsertUnit.run(
        unit.unitId,
        unit.deviceId,
        unit.closedAt ?? null,
        unit.createdAt,
        JSON.stringify(unit)
      )
      if (unit.closedAt !== null) {
        this.stmts.pruneClosedUnits.run(MAX_CLOSED_UNITS_RETENTION)
      }
    })
  }

  /** 在事务内原子读取并修改单元，避免并发帧（如 task_worktree vs unit_closed）互相覆写 closedAt */
  async patchUnit(
    unitId: string,
    mutate: (unit: UnitRecord) => UnitRecord
  ): Promise<UnitRecord | undefined> {
    return this.runTransaction(() => {
      const existing = this.findUnit(unitId)
      if (!existing) return undefined
      const updated = mutate(existing)
      this.stmts.updateUnit.run(
        updated.deviceId,
        updated.closedAt ?? null,
        JSON.stringify(updated),
        unitId
      )
      if (updated.closedAt !== null) {
        this.stmts.pruneClosedUnits.run(MAX_CLOSED_UNITS_RETENTION)
      }
      return updated
    })
  }

  /**
   * 设备回执：`dirty` 时不写 `closedAt`（保留 = 还要用户处理），只记 `dirtyAt`；
   * 带 `error` 的回执也不能写：删树失败却标已回收，就是“云端说回收了、磁盘还在”。
   */
  async settleUnitClose(
    unitId: string,
    input: {
      removed: boolean
      dirty: boolean
      worktreePath?: string
      branch?: string
      error?: string
    },
    now = Date.now()
  ): Promise<void> {
    const failed = Boolean(input.error)
    await this.patchUnit(unitId, (unit) => {
      const next: UnitRecord = { ...unit }
      delete next.closeRequestedAt
      if (input.worktreePath) next.worktreePath = input.worktreePath
      if (input.branch) next.branch = input.branch
      if (failed) return next
      if (input.dirty) {
        next.dirtyAt = now
        next.closedAt = unit.closedAt
      } else {
        next.dirtyAt = undefined
        next.closedAt = unit.closedAt ?? now
      }
      return next
    })
  }

  // ------------------------------ 云端配置 ------------------------------

  getCloudConfig(): CloudConfigRecord | null {
    const stored = this.readKv<unknown>(KV_CONFIG, null)
    // 旧配置整体丢弃：不返回、不迁移，UI 看到的是「未配置」（D20）
    if (isLegacyConfigRecord(stored)) return null
    return stored as CloudConfigRecord | null
  }

  getWebSearchConfig(): CloudWebSearchRecord | null {
    const stored = this.readKv<unknown>(KV_WEB_SEARCH, null)
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null
    const record = stored as Record<string, unknown>
    return {
      provider: typeof record.provider === 'string' ? record.provider : null,
      endpoint: record.endpoint === 'global' ? 'global' : 'china',
      keyCiphers:
        record.keyCiphers && typeof record.keyCiphers === 'object' && !Array.isArray(record.keyCiphers)
          ? (record.keyCiphers as Record<string, string>)
          : {},
      updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
    }
  }

  async saveWebSearchConfig(record: CloudWebSearchRecord): Promise<void> {
    this.runTransaction(() => {
      this.upsertKv(KV_WEB_SEARCH, record, record.updatedAt || Date.now())
    })
  }

  async saveCloudConfig(record: CloudConfigRecord): Promise<void> {
    this.runTransaction(() => {
      const prev = this.readKv<{ updatedAt?: number } | null>(KV_CONFIG, null)
      const prevStamp = typeof prev?.updatedAt === 'number' ? prev.updatedAt : 0
      // 保证相邻两次保存的时间戳严格递增：SQLite 写入在亚毫秒内完成，相同 ms 会被轮换逻辑误判为同一份配置
      const nextRecord: CloudConfigRecord =
        record.updatedAt <= prevStamp
          ? { ...record, updatedAt: prevStamp + 1 }
          : record
      this.upsertKv(KV_CONFIG, nextRecord)
    })
  }

  async clearCloudConfig(): Promise<void> {
    this.runTransaction(() => {
      this.upsertKv(KV_CONFIG, null)
    })
  }

  /** 只换凭证，保留 provider / 模型（OAuth 刷新走此路径；绝不改 updatedAt，否则会触发 AgentManager 无谓重建） */
  async saveCloudCredential(providerId: string, credentialCipher: string): Promise<void> {
    this.runTransaction(() => {
      const record = this.getCloudConfig()
      if (!record || record.providerId !== providerId) return
      const next: CloudConfigRecord = {
        ...record,
        credentialCipher,
        credentialUpdatedAt: Date.now(),
      }
      this.upsertKv(KV_CONFIG, next)
    })
  }

  // ------------------------------ 方案授权 ------------------------------

  listAuthorizations(): AuthorizationRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listAuthorizations.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<AuthorizationRecord | null>(row.data_json, null))
      .filter((item): item is AuthorizationRecord => item !== null)
  }

  findAuthorization(id: string): AuthorizationRecord | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getAuthorization.get(id) as { data_json?: string } | undefined
    return parseJsonSafe<AuthorizationRecord | null>(row?.data_json, null) ?? undefined
  }

  /** 当前仍有效的授权（未撤销、未过期），按确认时间倒序 */
  activeAuthorizations(now = Date.now()): AuthorizationRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listActiveAuthorizations.all(now) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<AuthorizationRecord | null>(row.data_json, null))
      .filter((item): item is AuthorizationRecord => item !== null)
  }

  /** 在 `BEGIN IMMEDIATE` 事务内原子读取、校验并扣减配额，彻底消除并发 dispatch TOCTOU */
  async updateAuthorization(
    id: string,
    mutate: (current: AuthorizationRecord | undefined) => AuthorizationRecord | undefined
  ): Promise<AuthorizationRecord | undefined> {
    return this.runTransaction(() => {
      const existing = this.findAuthorization(id)
      const next = mutate(existing)
      if (!next) return undefined
      this.stmts.upsertAuthorization.run(
        next.id,
        JSON.stringify(next),
        next.confirmedAt,
        next.expiresAt,
        next.revokedAt ?? null,
        next.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
      )
      return next
    })
  }

  async saveAuthorization(record: AuthorizationRecord): Promise<void> {
    this.runTransaction(() => {
      this.stmts.upsertAuthorization.run(
        record.id,
        JSON.stringify(record),
        record.confirmedAt,
        record.expiresAt,
        record.revokedAt ?? null,
        record.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
      )
      this.stmts.pruneExpiredAuthorizations.run(Date.now(), MAX_EXPIRED_AUTHORIZATIONS_RETENTION)
    })
  }

  async revokeAuthorization(id: string, now = Date.now()): Promise<void> {
    this.runTransaction(() => {
      const existing = this.findAuthorization(id)
      if (!existing) return
      const next: AuthorizationRecord = { ...existing, revokedAt: existing.revokedAt ?? now }
      this.stmts.revokeAuthorization.run(JSON.stringify(next), next.revokedAt ?? now, id)
      this.stmts.pruneExpiredAuthorizations.run(now, MAX_EXPIRED_AUTHORIZATIONS_RETENTION)
    })
  }

  async revokeAuthorizationsByRole(roleId: string, now = Date.now()): Promise<number> {
    const clean = roleId.trim()
    if (!clean) return 0
    return this.runTransaction(() => {
      const active = this.activeAuthorizations(now)
      let revoked = 0
      for (const existing of active) {
        if ((existing.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID) !== clean) continue
        const next: AuthorizationRecord = { ...existing, revokedAt: existing.revokedAt ?? now }
        this.stmts.revokeAuthorization.run(JSON.stringify(next), next.revokedAt ?? now, existing.id)
        revoked += 1
      }
      if (revoked > 0) {
        this.stmts.pruneExpiredAuthorizations.run(now, MAX_EXPIRED_AUTHORIZATIONS_RETENTION)
      }
      return revoked
    })
  }

  // ------------------------------ 持久记忆与梦境（统一落入 cloud.db） ------------------------------

  listMemories(): CloudMemoryItem[] {
    if (this.closed) return []
    const rows = this.stmts.listMemories.all() as unknown as MemoryDbRow[]
    return rows.map(rowToMemoryItem)
  }

  findMemory(id: string): CloudMemoryItem | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getMemory.get(id) as unknown as MemoryDbRow | undefined
    return row ? rowToMemoryItem(row) : undefined
  }

  countMemories(): number {
    if (this.closed) return 0
    const row = this.stmts.countMemories.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  replaceMemories(items: CloudMemoryItem[]): void {
    this.runTransaction(() => {
      this.stmts.clearMemories.run()
      for (const item of items) {
        this.stmts.upsertMemory.run(
          item.id,
          item.kind,
          item.content,
          JSON.stringify(item.tags),
          item.source,
          item.pinned ? 1 : 0,
          item.roleId ?? null,
          item.eventAt ?? null,
          item.expiresAt ?? null,
          typeof item.salience === 'number' && Number.isFinite(item.salience) ? item.salience : 1.0,
          item.createdAt,
          item.updatedAt
        )
      }
      this.stmts.pruneOrphanMemoryEmbeddings.run()
    })
  }

  upsertMemory(item: CloudMemoryItem): void {
    this.runTransaction(() => {
      this.stmts.upsertMemory.run(
        item.id,
        item.kind,
        item.content,
        JSON.stringify(item.tags),
        item.source,
        item.pinned ? 1 : 0,
        item.roleId ?? null,
        item.eventAt ?? null,
        item.expiresAt ?? null,
        typeof item.salience === 'number' && Number.isFinite(item.salience) ? item.salience : 1.0,
        item.createdAt,
        item.updatedAt
      )
    })
  }

  /**
   * 增量事务写入记忆并按作用域与全局总上限裁剪溢出非置顶自动/梦境条目（绝不整表 DELETE + 全量重插）。
   */
  applyMemoryDelta(delta: {
    upserts?: readonly CloudMemoryItem[]
    deleteIds?: readonly string[]
    touchedScopes?: ReadonlyArray<string | null>
    maxPerScope: number
    maxTotal: number
  }): void {
    const upserts = delta.upserts ?? []
    const deleteIds = delta.deleteIds ?? []
    if (upserts.length === 0 && deleteIds.length === 0) return

    this.runTransaction(() => {
      for (const id of deleteIds) {
        this.stmts.deleteMemoryEmbedding.run(id)
        this.stmts.deleteMemory.run(id)
      }
      for (const item of upserts) {
        this.stmts.upsertMemory.run(
          item.id,
          item.kind,
          item.content,
          JSON.stringify(item.tags),
          item.source,
          item.pinned ? 1 : 0,
          item.roleId ?? null,
          item.eventAt ?? null,
          item.expiresAt ?? null,
          typeof item.salience === 'number' && Number.isFinite(item.salience) ? item.salience : 1.0,
          item.createdAt,
          item.updatedAt
        )
      }

      let pruned = 0
      if (upserts.length > 0) {
        const scopes = new Set<string | null>(
          delta.touchedScopes ?? upserts.map((item) => item.roleId ?? null)
        )
        for (const scope of scopes) {
          if (scope === null) {
            const row = this.stmts.countProtectedMemoriesGlobal.get() as { cnt?: number } | undefined
            const room = Math.max(0, delta.maxPerScope - Number(row?.cnt ?? 0))
            const info = this.stmts.pruneOverflowMemoriesGlobal.run(room)
            pruned += Number(info.changes ?? 0)
          } else {
            const row = this.stmts.countProtectedMemoriesByRole.get(scope) as { cnt?: number } | undefined
            const room = Math.max(0, delta.maxPerScope - Number(row?.cnt ?? 0))
            const info = this.stmts.pruneOverflowMemoriesByRole.run(scope, room)
            pruned += Number(info.changes ?? 0)
          }
        }
        if (this.countMemories() > delta.maxTotal) {
          const row = this.stmts.countProtectedMemoriesAll.get() as { cnt?: number } | undefined
          const room = Math.max(0, delta.maxTotal - Number(row?.cnt ?? 0))
          const info = this.stmts.pruneOverflowMemoriesAll.run(room)
          pruned += Number(info.changes ?? 0)
        }
      }

      if (pruned > 0) {
        this.stmts.pruneOrphanMemoryEmbeddings.run()
      }
    })
  }

  hasAutoMemoryUpdatedAfter(sinceMs: number): boolean {
    if (this.closed) return false
    return this.stmts.hasAutoMemoryUpdatedAfter.get(sinceMs) !== undefined
  }

  deleteMemoryRow(id: string): boolean {
    return this.runTransaction(() => {
      this.stmts.deleteMemoryEmbedding.run(id)
      const info = this.stmts.deleteMemory.run(id)
      return Number(info.changes) > 0
    })
  }

  deleteMemoriesByRole(roleId: string): number {
    return this.runTransaction(() => {
      const info = this.stmts.deleteMemoriesByRole.run(roleId)
      this.stmts.pruneOrphanMemoryEmbeddings.run()
      return Number(info.changes)
    })
  }

  migrateMemoriesByRoleToGlobal(roleId: string): number {
    return this.runTransaction(() => {
      const info = this.stmts.migrateMemoriesByRoleToGlobal.run(roleId)
      return Number(info.changes)
    })
  }

  listDreams(): CloudDreamRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listDreams.all() as unknown as DreamDbRow[]
    return rows.map(rowToDreamRecord)
  }

  countDreams(): number {
    if (this.closed) return 0
    const row = this.stmts.countDreams.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  lastDreamAt(): number {
    if (this.closed) return 0
    const row = this.stmts.maxDreamAt.get() as { max_at?: number } | undefined
    return Number(row?.max_at ?? 0)
  }

  appendDreamRecord(record: CloudDreamRecord, maxDreams = MAX_STORED_DREAMS): void {
    this.runTransaction(() => {
      this.stmts.insertDream.run(
        record.id,
        record.at,
        record.trigger,
        record.summary,
        record.added,
        record.merged,
        record.removed
      )
      this.stmts.pruneDreams.run(maxDreams)
    })
  }

  importDreams(records: CloudDreamRecord[], maxDreams = MAX_STORED_DREAMS): void {
    this.runTransaction(() => {
      for (const record of records) {
        this.stmts.insertDream.run(
          record.id,
          record.at,
          record.trigger,
          record.summary,
          record.added,
          record.merged,
          record.removed
        )
      }
      this.stmts.pruneDreams.run(maxDreams)
    })
  }

  // ------------------------------ 云端 MCP 服务器（加密落盘） ------------------------------

  listMcpServerRecords(): CloudMcpServerRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listMcpServers.all() as unknown as McpServerDbRow[]
    return rows.map(rowToMcpServerRecord)
  }

  getMcpServerRecord(id: string): CloudMcpServerRecord | null {
    if (this.closed) return null
    const row = this.stmts.getMcpServer.get(id) as unknown as McpServerDbRow | undefined
    return row ? rowToMcpServerRecord(row) : null
  }

  upsertMcpServerRecord(record: CloudMcpServerRecord): void {
    this.runTransaction(() => {
      this.stmts.upsertMcpServer.run(
        record.id,
        record.name,
        record.transport,
        record.enabled ? 1 : 0,
        record.configCipher,
        record.updatedAt
      )
    })
  }

  deleteMcpServerRecord(id: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteMcpServer.run(id)
      return Number(info.changes) > 0
    })
  }

  // ------------------------------ 定时任务与提醒流（Schema v4） ------------------------------

  listSchedules(): CloudScheduleRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listSchedules.all() as unknown as ScheduleDbRow[]
    return rows.map(rowToScheduleRecord)
  }

  getSchedule(id: string): CloudScheduleRecord | null {
    if (this.closed) return null
    const row = this.stmts.getSchedule.get(id) as unknown as ScheduleDbRow | undefined
    return row ? rowToScheduleRecord(row) : null
  }

  countEnabledSchedules(): number {
    if (this.closed) return 0
    const row = this.stmts.countEnabledSchedules.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  upsertSchedule(record: CloudScheduleRecord): void {
    this.runTransaction(() => {
      this.stmts.upsertSchedule.run(
        record.id,
        record.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID,
        record.title,
        record.kind,
        record.cronExpr ?? null,
        record.runAt ?? null,
        record.timezone,
        record.prompt,
        record.executionMode === 'subagent' ? 'subagent' : 'main',
        record.enabled ? 1 : 0,
        record.lastRunAt ?? null,
        record.nextRunAt ?? null,
        record.lastStatus ?? null,
        record.lastError ?? null,
        record.createdBy,
        record.createdAt,
        record.updatedAt
      )
    })
  }

  deleteSchedule(id: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteSchedule.run(id)
      return Number(info.changes) > 0
    })
  }

  pauseSchedulesByRole(roleId: string, now = Date.now()): number {
    return this.runTransaction(() => {
      const info = this.stmts.pauseSchedulesByRole.run(now, roleId)
      return Number(info.changes)
    })
  }

  listScheduleRuns(scheduleId?: string, limit = 30): CloudScheduleRunRecord[] {
    if (this.closed) return []
    const capped = Math.min(200, Math.max(1, Math.floor(limit)))
    const rows = (
      scheduleId
        ? this.stmts.listScheduleRunsBySchedule.all(scheduleId, capped)
        : this.stmts.listRecentScheduleRuns.all(capped)
    ) as unknown as ScheduleRunDbRow[]
    return rows.map(rowToScheduleRunRecord)
  }

  insertScheduleRun(record: CloudScheduleRunRecord, maxPerSchedule = 50): void {
    this.runTransaction(() => {
      this.stmts.insertScheduleRun.run(
        record.id,
        record.scheduleId,
        record.scheduleTitle,
        record.firedAt,
        record.completedAt ?? null,
        record.status,
        record.summary ?? null,
        record.error ?? null
      )
      this.stmts.pruneScheduleRunsForSchedule.run(record.scheduleId, record.scheduleId, maxPerSchedule)
    })
  }

  updateScheduleRun(
    id: string,
    patch: {
      completedAt: number | null
      status: CloudScheduleRunStatus
      summary?: string | null
      error?: string | null
    }
  ): void {
    this.runTransaction(() => {
      this.stmts.updateScheduleRun.run(
        patch.completedAt,
        patch.status,
        patch.summary ?? null,
        patch.error ?? null,
        id
      )
    })
  }

  // ------------------------------ 附件存储（Schema v5） ------------------------------

  insertAttachment(record: CloudAttachmentRecord): void {
    this.runTransaction(() => {
      this.stmts.insertAttachment.run(
        record.id,
        record.filename,
        record.mimeType,
        record.kind,
        record.sizeBytes,
        record.sha256,
        record.storageName,
        record.extractedText ?? null,
        record.createdAt,
        record.usedAt ?? null
      )
    })
  }

  getAttachment(id: string): CloudAttachmentRecord | null {
    if (this.closed) return null
    const row = this.stmts.getAttachment.get(id) as unknown as AttachmentDbRow | undefined
    return row ? rowToAttachmentRecord(row) : null
  }

  markAttachmentUsed(id: string, usedAt = Date.now()): void {
    this.runTransaction(() => {
      this.stmts.markAttachmentUsed.run(usedAt, id)
    })
  }

  deleteAttachment(id: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteAttachment.run(id)
      return Number(info.changes) > 0
    })
  }

  /** 原子删除仍未被消息引用的孤儿附件，消除 pruneUnused 与 resolveForChat 的 TOCTOU */
  deleteAttachmentIfUnused(id: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteAttachmentIfUnused.run(id)
      return Number(info.changes) > 0
    })
  }

  listStaleUnusedAttachments(olderThanMs: number): CloudAttachmentRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listStaleUnusedAttachments.all(olderThanMs) as unknown as AttachmentDbRow[]
    return rows.map(rowToAttachmentRecord)
  }

  // ------------------------------ SQLite FTS5 个人知识库（Schema v5） ------------------------------

  listKnowledgeDocs(): CloudKnowledgeDocRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listKnowledgeDocs.all() as unknown as KnowledgeDocDbRow[]
    return rows.map(rowToKnowledgeDocRecord)
  }

  getKnowledgeDoc(id: string): CloudKnowledgeDocRecord | null {
    if (this.closed) return null
    const row = this.stmts.getKnowledgeDoc.get(id) as unknown as KnowledgeDocDbRow | undefined
    return row ? rowToKnowledgeDocRecord(row) : null
  }

  /** 按需读取知识库文档完整原文（不随 listKnowledgeDocs 批量加载，避免内存放大） */
  getKnowledgeDocRawContent(id: string): string | null {
    if (this.closed) return null
    const row = this.stmts.getKnowledgeDocRawContent.get(id) as
      | { raw_content?: string | null }
      | undefined
    return typeof row?.raw_content === 'string' ? row.raw_content : null
  }

  findKnowledgeDocByHash(contentHash: string): CloudKnowledgeDocRecord | null {
    if (this.closed) return null
    const row = this.stmts.findKnowledgeDocByHash.get(contentHash) as unknown as KnowledgeDocDbRow | undefined
    return row ? rowToKnowledgeDocRecord(row) : null
  }

  saveKnowledgeDocWithChunks(
    doc: CloudKnowledgeDocRecord,
    chunks: ReadonlyArray<{ chunkIndex: number; heading: string; content: string; charCount: number }>,
    rawContent?: string | null
  ): void {
    this.runTransaction(() => {
      // 若为覆盖更新，先清旧 FTS 索引与分块再写入新分块
      this.stmts.deleteKnowledgeFtsByDoc.run(doc.id)
      this.stmts.deleteKnowledgeChunksByDoc.run(doc.id)
      this.stmts.upsertKnowledgeDoc.run(
        doc.id,
        doc.title,
        doc.filename,
        doc.mimeType,
        doc.sizeBytes,
        JSON.stringify(doc.tags),
        chunks.length,
        doc.charCount,
        doc.contentHash,
        doc.source,
        doc.createdAt,
        doc.updatedAt,
        rawContent ?? null
      )
      for (const chunk of chunks) {
        const info = this.stmts.insertKnowledgeChunk.run(
          doc.id,
          chunk.chunkIndex,
          chunk.heading,
          chunk.content,
          chunk.charCount
        )
        const rowId = Number(info.lastInsertRowid)
        this.stmts.insertKnowledgeFts.run(rowId, doc.title, chunk.heading, chunk.content)
      }
    })
  }

  /** 仅更新标题/标签元数据并同步刷新 FTS 标题列，绝不触碰或删写 `knowledge_chunks` 分块表 */
  updateKnowledgeDocMetadata(
    id: string,
    patch: { title: string; tags: string[]; updatedAt: number }
  ): boolean {
    return this.runTransaction(() => {
      const existing = this.getKnowledgeDoc(id)
      if (!existing) return false
      this.stmts.updateKnowledgeDocMetadata.run(
        patch.title,
        JSON.stringify(patch.tags),
        patch.updatedAt,
        id
      )
      if (existing.title !== patch.title) {
        this.stmts.deleteKnowledgeFtsByDoc.run(id)
        this.stmts.rebuildKnowledgeFtsTitleByDoc.run(patch.title, id)
      }
      return true
    })
  }

  deleteKnowledgeDoc(id: string): boolean {
    return this.runTransaction(() => {
      this.stmts.deleteKnowledgeFtsByDoc.run(id)
      const info = this.stmts.deleteKnowledgeDoc.run(id)
      return Number(info.changes) > 0
    })
  }

  readKnowledgeChunks(
    docId: string,
    startIndex = 0,
    count = 5
  ): CloudKnowledgeChunkRecord[] {
    if (this.closed) return []
    const start = Math.max(0, Math.floor(startIndex))
    const limit = Math.min(30, Math.max(1, Math.floor(count)))
    const rows = this.stmts.listKnowledgeChunksRange.all(docId, start, limit) as unknown as KnowledgeChunkDbRow[]
    return rows.map(rowToKnowledgeChunkRecord)
  }

  /** 读取文档全部分块（不受 30 块单页上限限制，用于旧记录无 raw_content 时的完整阅读回退） */
  readAllKnowledgeChunks(docId: string): CloudKnowledgeChunkRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listAllKnowledgeChunks.all(docId) as unknown as KnowledgeChunkDbRow[]
    return rows.map(rowToKnowledgeChunkRecord)
  }

  searchKnowledge(
    rawQuery: string,
    options?: { tag?: string; limit?: number }
  ): CloudKnowledgeSearchHit[] {
    if (this.closed) return []
    const query = rawQuery.trim()
    if (!query) return []
    const limit = Math.min(30, Math.max(1, Math.floor(options?.limit ?? 8)))
    const tagFilter = options?.tag?.trim().toLowerCase() || null

    const parsed = parseKnowledgeSearchQuery(query)
    let rawHits: CloudKnowledgeSearchHit[] = []

    const tagSqlClause = tagFilter
      ? ' AND EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE LOWER(value) = ?)'
      : ''

    if (parsed.ftsQuery) {
      try {
        const extraLikeClauses: string[] = []
        const params: Array<string | number> = [parsed.ftsQuery]
        if (tagFilter) params.push(tagFilter)
        for (const shortTerm of parsed.shortTerms) {
          const pattern = `%${escapeSqlLike(shortTerm)}%`
          extraLikeClauses.push(
            "(LOWER(c.content) LIKE ? ESCAPE '\\' OR LOWER(c.heading) LIKE ? ESCAPE '\\' OR LOWER(d.title) LIKE ? ESCAPE '\\')"
          )
          params.push(pattern, pattern, pattern)
        }
        params.push(limit)
        const extraWhere = extraLikeClauses.length > 0 ? ` AND ${extraLikeClauses.join(' AND ')}` : ''
        const sql = `SELECT d.id AS doc_id, d.title, d.filename, d.tags_json, c.chunk_index, c.heading, c.content,
              snippet(knowledge_chunks_fts, 2, '【', '】', '…', 24) AS snippet,
              bm25(knowledge_chunks_fts) AS score
         FROM knowledge_chunks_fts
         JOIN knowledge_chunks c ON c.id = knowledge_chunks_fts.rowid
         JOIN knowledge_docs d ON d.id = c.doc_id
        WHERE knowledge_chunks_fts MATCH ?${tagSqlClause}${extraWhere}
        ORDER BY score ASC, d.updated_at DESC
        LIMIT ?`
        const rows = this.db.prepare(sql).all(...params) as Array<{
          doc_id: string
          title: string
          filename: string
          tags_json: string
          chunk_index: number
          heading: string
          content: string
          snippet: string
          score: number
        }>
        rawHits = rows.map((row) => ({
          docId: row.doc_id,
          title: row.title,
          filename: row.filename,
          tags: parseJsonSafe<string[]>(row.tags_json, []),
          chunkIndex: row.chunk_index,
          heading: row.heading,
          snippet: row.snippet || row.content.slice(0, 220),
          content: row.content,
          score: Number(row.score ?? 0),
        }))
      } catch {
        rawHits = []
      }
    }

    // 长度 < 3（中文双字词/单字词）或 FTS5 无命中时降级 LIKE 多词 AND 子串检索（tag 过滤同样下推至 SQL）
    if (rawHits.length === 0) {
      const terms = parsed.allTerms.length > 0 ? parsed.allTerms : [query.toLowerCase()]
      const termClauses: string[] = []
      const params: Array<string | number> = []
      for (const term of terms) {
        const pattern = `%${escapeSqlLike(term)}%`
        termClauses.push(
          "(LOWER(c.content) LIKE ? ESCAPE '\\' OR LOWER(c.heading) LIKE ? ESCAPE '\\' OR LOWER(d.title) LIKE ? ESCAPE '\\')"
        )
        params.push(pattern, pattern, pattern)
      }
      if (tagFilter) params.push(tagFilter)
      params.push(limit)
      const sql = `SELECT d.id AS doc_id, d.title, d.filename, d.tags_json, c.chunk_index, c.heading, c.content
         FROM knowledge_chunks c
         JOIN knowledge_docs d ON d.id = c.doc_id
        WHERE ${termClauses.join(' AND ')}${tagSqlClause}
        ORDER BY d.updated_at DESC, c.chunk_index ASC
        LIMIT ?`
      const rows = this.db.prepare(sql).all(...params) as Array<{
        doc_id: string
        title: string
        filename: string
        tags_json: string
        chunk_index: number
        heading: string
        content: string
      }>
      rawHits = rows.map((row, idx) => ({
        docId: row.doc_id,
        title: row.title,
        filename: row.filename,
        tags: parseJsonSafe<string[]>(row.tags_json, []),
        chunkIndex: row.chunk_index,
        heading: row.heading,
        snippet: row.content.slice(0, 240),
        content: row.content,
        score: idx,
      }))
    }

    return rawHits.slice(0, limit)
  }

  // ------------------------------ 云端工具审批策略（Schema v6） ------------------------------

  listToolApprovalPolicies(): CloudToolApprovalPolicyRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listToolApprovalPolicies.all() as unknown as ToolApprovalPolicyDbRow[]
    return rows.map(rowToToolApprovalPolicyRecord)
  }

  getToolApprovalPolicy(toolName: string): CloudToolApprovalPolicyRecord | null {
    if (this.closed) return null
    const row = this.stmts.getToolApprovalPolicy.get(toolName) as unknown as
      | ToolApprovalPolicyDbRow
      | undefined
    return row ? rowToToolApprovalPolicyRecord(row) : null
  }

  upsertToolApprovalPolicy(
    toolName: string,
    policy: CloudToolApprovalPolicy,
    updatedAt = Date.now()
  ): CloudToolApprovalPolicyRecord {
    this.runTransaction(() => {
      this.stmts.upsertToolApprovalPolicy.run(toolName, policy, updatedAt)
    })
    return { toolName, policy, updatedAt }
  }

  deleteToolApprovalPolicy(toolName: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteToolApprovalPolicy.run(toolName)
      return Number(info.changes) > 0
    })
  }

  /** 清理指定 MCP 服务器名下的全部持久化审批策略（防删服重名复用旧 allow 策略） */
  deleteToolApprovalPoliciesByServer(serverId: string): number {
    const cleaned = serverId
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
    if (!cleaned) return 0
    const prefix = `mcp__${cleaned}__`
    const escaped = prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)
    return this.runTransaction(() => {
      const info = this.stmts.deleteToolApprovalPoliciesByPrefix.run(`${escaped}%`)
      return Number(info.changes)
    })
  }

  // ------------------------------ 后台 Sub-Agent 任务记录（Schema v6） ------------------------------

  listSubagentRuns(limit = 30): CloudSubagentRunRecord[] {
    if (this.closed) return []
    const capped = Math.min(200, Math.max(1, Math.floor(limit)))
    const rows = this.stmts.listSubagentRuns.all(capped) as unknown as SubagentRunDbRow[]
    return rows.map(rowToSubagentRunRecord)
  }

  getSubagentRun(id: string): CloudSubagentRunRecord | null {
    if (this.closed) return null
    const row = this.stmts.getSubagentRun.get(id) as unknown as SubagentRunDbRow | undefined
    return row ? rowToSubagentRunRecord(row) : null
  }

  upsertSubagentRun(record: CloudSubagentRunRecord, maxKept = 100): void {
    const stepsJson =
      record.steps && record.steps.length > 0 ? JSON.stringify(record.steps.slice(0, 60)) : null
    this.runTransaction(() => {
      this.stmts.upsertSubagentRun.run(
        record.id,
        record.title,
        record.prompt,
        record.callerRoleId?.trim() || CLOUD_DEFAULT_ROLE_ID,
        record.targetRoleId ?? null,
        record.status,
        record.summary ?? null,
        record.report ?? null,
        record.error ?? null,
        Math.max(0, Math.floor(record.turnsCount ?? 0)),
        Math.max(0, Math.floor(record.toolCallsCount)),
        stepsJson,
        record.knowledgeDocId ?? null,
        record.scheduleId ?? null,
        record.saveToKnowledge ? 1 : 0,
        record.createdAt,
        record.startedAt ?? null,
        record.finishedAt ?? null
      )
      this.stmts.pruneSubagentRuns.run(maxKept)
    })
  }

  markRunningSubagentRunsInterrupted(
    finishedAt = Date.now(),
    reason = 'Cloud service restarted while this background task was running.'
  ): number {
    return this.runTransaction(() => {
      const info = this.stmts.markRunningSubagentRunsInterrupted.run(reason, finishedAt)
      return Number(info.changes)
    })
  }

  // ------------------------------ 自有客户端推送订阅与通知偏好（Schema v8） ------------------------------

  listPushSubscriptions(): CloudPushSubscriptionRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listPushSubscriptions.all() as unknown as PushSubscriptionDbRow[]
    return rows.map(rowToPushSubscriptionRecord)
  }

  getPushSubscription(id: string): CloudPushSubscriptionRecord | null {
    if (this.closed) return null
    const row = this.stmts.getPushSubscription.get(id) as unknown as PushSubscriptionDbRow | undefined
    return row ? rowToPushSubscriptionRecord(row) : null
  }

  upsertPushSubscription(record: CloudPushSubscriptionRecord): CloudPushSubscriptionRecord {
    return this.runTransaction(() => {
      this.stmts.upsertPushSubscription.run(
        record.id,
        record.kind,
        record.endpoint,
        record.p256dh ?? null,
        record.auth ?? null,
        record.deviceToken ?? null,
        record.deviceLabel,
        record.userAgent ?? null,
        record.createdAt,
        record.lastOkAt ?? null
      )
      const all = this.listPushSubscriptions()
      return all.find((item) => item.endpoint === record.endpoint) ?? record
    })
  }

  markPushSubscriptionDelivered(id: string, at = Date.now()): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.markPushSubscriptionDelivered.run(at, id)
    })
  }

  deletePushSubscription(id: string): boolean {
    if (this.closed) return false
    return this.runTransaction(() => {
      const info = this.stmts.deletePushSubscription.run(id)
      return Number(info.changes) > 0
    })
  }

  deletePushSubscriptionByEndpoint(endpoint: string): boolean {
    if (this.closed) return false
    return this.runTransaction(() => {
      const info = this.stmts.deletePushSubscriptionByEndpoint.run(endpoint)
      return Number(info.changes) > 0
    })
  }

  getNotificationPrefs(): CloudNotificationPrefsRecord | null {
    return this.readKv<CloudNotificationPrefsRecord | null>(KV_NOTIFICATION_PREFS, null)
  }

  saveNotificationPrefs(record: CloudNotificationPrefsRecord): void {
    this.runTransaction(() => {
      this.upsertKv(KV_NOTIFICATION_PREFS, record)
    })
  }

  getVapidKeys(): CloudVapidKeysRecord | null {
    return this.readKv<CloudVapidKeysRecord | null>(KV_VAPID_KEYS, null)
  }

  saveVapidKeys(record: CloudVapidKeysRecord): void {
    this.runTransaction(() => {
      this.upsertKv(KV_VAPID_KEYS, record)
    })
  }

  // ------------------------------ 多角色定义与单角色已读游标（Schema v9） ------------------------------

  listRoles(options?: { includeArchived?: boolean }): CloudRoleRecord[] {
    if (this.closed) return []
    const rows = (
      options?.includeArchived ? this.stmts.listRolesAll.all() : this.stmts.listRolesActive.all()
    ) as unknown as RoleDbRow[]
    return rows.map(rowToRoleRecord)
  }

  getRole(id: string): CloudRoleRecord | null {
    if (this.closed) return null
    const row = this.stmts.getRole.get(id) as unknown as RoleDbRow | undefined
    return row ? rowToRoleRecord(row) : null
  }

  findRoleBySlug(slug: string): CloudRoleRecord | null {
    if (this.closed) return null
    const row = this.stmts.findRoleBySlug.get(slug) as unknown as RoleDbRow | undefined
    return row ? rowToRoleRecord(row) : null
  }

  findRoleByIdOrSlug(ref: string): CloudRoleRecord | null {
    const cleaned = ref.trim()
    if (!cleaned) return null
    return this.getRole(cleaned) ?? this.findRoleBySlug(cleaned)
  }

  countActiveRoles(): number {
    if (this.closed) return 0
    const row = this.stmts.countActiveRoles.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  upsertRole(role: CloudRoleRecord): void {
    this.runTransaction(() => {
      this.stmts.upsertRole.run(
        role.id,
        role.slug,
        role.name,
        role.avatar,
        role.description,
        role.systemPrompt,
        role.sessionId ?? null,
        role.modelId ?? null,
        role.thinkingLevel ?? null,
        JSON.stringify(
          normalizeCloudRoleCapabilities(role.capabilities, undefined, {
            companion: isCompanionModeConfig(role.companionConfig),
          })
        ),
        role.memoryPolicy,
        JSON.stringify(role.knowledgeTags),
        role.useGlobalUserProfile === false ? 0 : 1,
        role.companionConfig
          ? JSON.stringify(normalizeCloudRoleCompanionConfig(role.companionConfig))
          : null,
        role.isDefault ? 1 : 0,
        role.archived ? 1 : 0,
        Math.floor(role.sortOrder),
        role.createdAt,
        role.updatedAt
      )
    })
  }

  updateRoleSessionId(id: string, sessionId: string | null, updatedAt = Date.now()): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.updateRoleSessionId.run(sessionId, updatedAt, id)
    })
  }

  updateRoleLastMessage(id: string, preview: string, at: number): void {
    if (this.closed) return
    const cleanPreview = preview.trim().slice(0, 140)
    if (!cleanPreview) return
    this.runTransaction(() => {
      this.stmts.updateRoleLastMessage.run(cleanPreview, at, id)
    })
  }

  deleteRole(id: string): boolean {
    if (this.closed || id === CLOUD_DEFAULT_ROLE_ID) return false
    return this.runTransaction(() => {
      this.stmts.deleteRoleReadState.run(id)
      this.stmts.deleteRoleLivingState.run(id)
      this.stmts.deleteRoleDiaryEntriesByRole.run(id)
      this.stmts.deleteProactiveLogsByRole.run(id)
      this.stmts.deleteMessageReactionsByRole.run(id)
      const info = this.stmts.deleteRole.run(id)
      return Number(info.changes) > 0
    })
  }

  // ------------------------------ 陪伴模式：近期状态 / 角色日记 / 主动关怀日志 / 语义向量（Schema v12） ------------------------------

  getRoleLivingState(roleId: string): CloudRoleLivingStateRecord | null {
    if (this.closed) return null
    const row = this.stmts.getRoleLivingState.get(roleId) as unknown as RoleLivingStateDbRow | undefined
    return row ? rowToLivingState(row) : null
  }

  upsertRoleLivingState(record: CloudRoleLivingStateRecord): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.upsertRoleLivingState.run(
        record.roleId,
        record.summary.trim().slice(0, 600),
        record.moodHint.trim().slice(0, 80),
        JSON.stringify(record.openThreads.slice(0, 8)),
        record.lastExtractedEntryId ?? null,
        record.updatedAt
      )
    })
  }

  deleteRoleLivingState(roleId: string): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.deleteRoleLivingState.run(roleId)
    })
  }

  listRoleDiaryEntries(roleId: string, limit = 30): CloudRoleDiaryRecord[] {
    if (this.closed) return []
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows = this.stmts.listRoleDiaryEntries.all(roleId, clamped) as unknown as RoleDiaryDbRow[]
    return rows.map(rowToDiaryRecord)
  }

  getRoleDiaryByDate(roleId: string, dateKey: string): CloudRoleDiaryRecord | null {
    if (this.closed) return null
    const row = this.stmts.getRoleDiaryByDate.get(roleId, dateKey) as unknown as RoleDiaryDbRow | undefined
    return row ? rowToDiaryRecord(row) : null
  }

  upsertRoleDiaryEntry(entry: CloudRoleDiaryRecord): CloudRoleDiaryRecord {
    return this.runTransaction(() => {
      this.stmts.upsertRoleDiaryEntry.run(
        entry.id,
        entry.roleId,
        entry.dateKey,
        entry.content.trim().slice(0, 4000),
        entry.mood ? entry.mood.trim().slice(0, 80) : null,
        entry.createdAt,
        entry.updatedAt
      )
      return this.getRoleDiaryByDate(entry.roleId, entry.dateKey) ?? entry
    })
  }

  deleteRoleDiaryEntry(id: string, roleId?: string): boolean {
    if (this.closed) return false
    return this.runTransaction(() => {
      const info = roleId
        ? this.stmts.deleteRoleDiaryEntryForRole.run(id, roleId)
        : this.stmts.deleteRoleDiaryEntry.run(id)
      return Number(info.changes) > 0
    })
  }

  appendProactiveLog(log: CloudProactiveLogRecord): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.insertProactiveLog.run(
        log.id,
        log.roleId,
        log.at,
        log.status,
        log.trigger ?? null,
        log.reason.slice(0, 300),
        log.preview ? log.preview.slice(0, 200) : null
      )
      // sent 与非 sent 分桶裁剪，防止高频 suppressed/skipped 心跳挤掉 sent 记录并破坏无回复退避护栏
      if (log.status === 'sent') {
        this.stmts.pruneProactiveSentLogs.run(log.roleId, log.roleId, MAX_PROACTIVE_LOGS_PER_ROLE)
      } else {
        this.stmts.pruneProactiveOtherLogs.run(log.roleId, log.roleId, MAX_PROACTIVE_LOGS_PER_ROLE)
      }
    })
  }

  listProactiveLogs(roleId: string, limit = 30): CloudProactiveLogRecord[] {
    if (this.closed) return []
    const clamped = Math.max(1, Math.min(MAX_PROACTIVE_LOGS_PER_ROLE, Math.floor(limit)))
    const rows = this.stmts.listProactiveLogs.all(roleId, clamped) as unknown as ProactiveLogDbRow[]
    return rows.map(rowToProactiveLog)
  }

  countProactiveSentSince(roleId: string, sinceMs: number): number {
    if (this.closed) return 0
    const row = this.stmts.countProactiveSentSince.get(roleId, sinceMs) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  listRecentProactiveSent(roleId: string, limit = 5): CloudProactiveLogRecord[] {
    if (this.closed) return []
    const clamped = Math.max(1, Math.min(20, Math.floor(limit)))
    const rows = this.stmts.listRecentProactiveSent.all(roleId, clamped) as unknown as ProactiveLogDbRow[]
    return rows.map(rowToProactiveLog)
  }

  listMemoryEmbeddingsByModel(model: string): CloudMemoryEmbeddingRow[] {
    if (this.closed) return []
    const rows = this.stmts.listMemoryEmbeddingsByModel.all(model) as unknown as MemoryEmbeddingDbRow[]
    return rows.map((row) => ({
      memoryId: row.memory_id,
      model: row.model,
      vector: bufferToFloat32(row.vector),
      updatedAt: row.updated_at,
    }))
  }

  setMemoryEmbedding(memoryId: string, vector: Float32Array, model: string, updatedAt = Date.now()): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.upsertMemoryEmbedding.run(memoryId, model, float32ToBuffer(vector), updatedAt)
    })
  }

  clearMemoryEmbedding(memoryId: string): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.deleteMemoryEmbedding.run(memoryId)
    })
  }

  listMemoryIdsMissingEmbedding(model: string, limit = 32): string[] {
    if (this.closed) return []
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows = this.stmts.listMemoryIdsMissingEmbedding.all(model, clamped) as Array<{ id: string }>
    return rows.map((r) => r.id)
  }

  getEmbeddingConfig(): CloudEmbeddingConfigRecord | null {
    return this.readKv<CloudEmbeddingConfigRecord | null>(KV_EMBEDDING_CONFIG, null)
  }

  saveEmbeddingConfig(config: CloudEmbeddingConfigRecord): void {
    this.runTransaction(() => {
      this.upsertKv(KV_EMBEDDING_CONFIG, config)
    })
  }

  getRoleLastUserMessageAt(roleId: string): number | null {
    const map = this.readKv<Record<string, number>>(KV_ROLE_LAST_USER_MSG_AT, {})
    const value = map[roleId]
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
  }

  setRoleLastUserMessageAt(roleId: string, at: number): void {
    if (this.closed || !Number.isFinite(at) || at <= 0) return
    this.runTransaction(() => {
      const map = this.readKv<Record<string, number>>(KV_ROLE_LAST_USER_MSG_AT, {})
      const prev = map[roleId] ?? 0
      if (at <= prev) return
      map[roleId] = Math.floor(at)
      this.upsertKv(KV_ROLE_LAST_USER_MSG_AT, map)
    })
  }

  updateAttachmentExtractedText(id: string, extractedText: string | null): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.updateAttachmentExtractedText.run(extractedText, id)
    })
  }

  getVoiceConfig(): CloudVoiceConfigRecord | null {
    return this.readKv<CloudVoiceConfigRecord | null>(KV_VOICE_CONFIG, null)
  }

  saveVoiceConfig(config: CloudVoiceConfigRecord): void {
    this.runTransaction(() => {
      this.upsertKv(KV_VOICE_CONFIG, config)
    })
  }

  listReactionsByRole(roleId: string): CloudMessageReactionRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listReactionsByRole.all(roleId) as Array<{
      role_id: string
      message_id: string
      reaction_key: string
      created_at: number
    }>
    return rows.map((row) => ({
      roleId: row.role_id,
      messageId: row.message_id,
      reactionKey: row.reaction_key,
      createdAt: Number(row.created_at),
    }))
  }

  listReactionsForMessage(roleId: string, messageId: string): string[] {
    if (this.closed) return []
    const rows = this.stmts.listReactionsForMessage.all(roleId, messageId) as Array<{
      reaction_key: string
    }>
    return rows.map((row) => row.reaction_key)
  }

  addMessageReaction(
    roleId: string,
    messageId: string,
    reactionKey: string,
    now = Date.now()
  ): string[] {
    if (this.closed) return []
    return this.runTransaction(() => {
      this.stmts.insertMessageReaction.run(roleId, messageId, reactionKey, now)
      return this.listReactionsForMessage(roleId, messageId)
    })
  }

  removeMessageReaction(roleId: string, messageId: string, reactionKey: string): string[] {
    if (this.closed) return []
    return this.runTransaction(() => {
      this.stmts.deleteMessageReaction.run(roleId, messageId, reactionKey)
      return this.listReactionsForMessage(roleId, messageId)
    })
  }

  listRoleReadStates(): CloudRoleReadStateRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listRoleReadStates.all() as unknown as RoleReadStateDbRow[]
    return rows.map((row) => ({
      roleId: row.role_id,
      lastReadSeq: Number(row.last_read_seq ?? 0),
      lastReadAt: Number(row.last_read_at ?? 0),
    }))
  }

  getRoleReadState(roleId: string): CloudRoleReadStateRecord {
    if (this.closed) return { roleId, lastReadSeq: 0, lastReadAt: 0 }
    const row = this.stmts.getRoleReadState.get(roleId) as unknown as RoleReadStateDbRow | undefined
    return row
      ? {
          roleId: row.role_id,
          lastReadSeq: Number(row.last_read_seq ?? 0),
          lastReadAt: Number(row.last_read_at ?? 0),
        }
      : { roleId, lastReadSeq: 0, lastReadAt: 0 }
  }

  setRoleReadState(roleId: string, lastReadSeq: number, lastReadAt: number): void {
    if (this.closed) return
    const normalizedSeq = Math.max(0, Math.floor(lastReadSeq))
    this.runTransaction(() => {
      this.stmts.upsertRoleReadState.run(roleId, normalizedSeq, lastReadAt)
    })
  }

  // ------------------------------ 客户端离线游标（F-51） ------------------------------

  getLastClientLeftAt(): number | null {
    return this.readKv<ClientStateFile>(KV_CLIENT_STATE, { lastClientLeftAt: null }).lastClientLeftAt
  }

  async setLastClientLeftAt(at: number | null): Promise<void> {
    this.runTransaction(() => {
      const current = this.readKv<ClientStateFile>(KV_CLIENT_STATE, { lastClientLeftAt: null })
      if (current.lastClientLeftAt === at) return
      const next: ClientStateFile = { ...current, lastClientLeftAt: at }
      this.upsertKv(KV_CLIENT_STATE, next)
    })
  }

  getReadState(): { lastReadSeq: number; lastReadAt: number | null } {
    const state = this.readKv<ClientStateFile>(KV_CLIENT_STATE, { lastClientLeftAt: null })
    return {
      lastReadSeq:
        typeof state.lastReadSeq === 'number' &&
        Number.isFinite(state.lastReadSeq) &&
        state.lastReadSeq > 0
          ? Math.floor(state.lastReadSeq)
          : 0,
      lastReadAt:
        typeof state.lastReadAt === 'number' && Number.isFinite(state.lastReadAt)
          ? state.lastReadAt
          : null,
    }
  }

  async setReadState(lastReadSeq: number, lastReadAt: number): Promise<void> {
    const normalizedSeq = Math.max(0, Math.floor(lastReadSeq))
    this.runTransaction(() => {
      const current = this.readKv<ClientStateFile>(KV_CLIENT_STATE, { lastClientLeftAt: null })
      const next: ClientStateFile = {
        ...current,
        lastReadSeq: normalizedSeq,
        lastReadAt,
      }
      this.upsertKv(KV_CLIENT_STATE, next)
    })
  }

  /** 退出流程用：主动触发 WAL checkpoint 确保变更落主库文件 */
  async flush(): Promise<void> {
    if (this.closed) return
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    } catch {
      // ignore checkpoint failure on shutdown
    }
  }

  /** 关闭 SQLite 句柄（幂等；必须先 checkpoint 再关闭以释放 WAL/SHM 文件锁） */
  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // ignore
    }
    try {
      this.db.close()
    } catch {
      // ignore
    }
  }
}
