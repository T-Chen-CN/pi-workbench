/**
 * 云端 SQLite 持久化记录类型与核心保留常量定义。
 */

import type {
  CloudRoleAvatar,
  CloudRoleCapabilities,
  CloudRoleCompanionConfig,
  CloudRoleMemoryPolicy,
  CloudSubagentStatus,
  CloudSubagentStepSnapshot,
  CloudToolApprovalPolicy,
  CloudWorkspaceInfo,
  CloudTaskSnapshot,
} from 'pi-bridge'
import type { TokenHash } from '../auth/credentials.js'
import type { AuthorizationRecord } from '../tasks/authorization.js'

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

/** 定时任务 / 提醒持久化记录（Schema v4 + v6 executionMode + v9 roleId + v15 consecutiveFailures） */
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
  /** 连续失败次数（Schema v15，用于定时任务熔断自动暂停） */
  consecutiveFailures?: number
  createdBy: CloudScheduleCreator
  createdAt: number
  updatedAt: number
}

/** 云端工具审批持久化策略（Schema v6 + v15 serverId 归属） */
export interface CloudToolApprovalPolicyRecord {
  toolName: string
  policy: CloudToolApprovalPolicy
  serverId?: string | null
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

/** 聊天上传附件元数据记录（Schema v5 + Phase 4 音频 + v15 roleId 归属） */
export interface CloudAttachmentRecord {
  id: string
  filename: string
  mimeType: string
  kind: 'image' | 'document' | 'audio'
  sizeBytes: number
  sha256: string
  storageName: string
  extractedText: string | null
  roleId?: string | null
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

export interface AccountsFile {
  account: AccountRecord | null
}

export interface DevicesFile {
  devices: DeviceRecord[]
}

export interface PairingFile {
  codes: PairingCodeRecord[]
}

export interface TasksFile {
  tasks: CloudTaskSnapshot[]
}

export interface UnitsFile {
  units: UnitRecord[]
}

export interface ConfigFile {
  config: CloudConfigRecord | null
}

export interface AuthorizationsFile {
  items: AuthorizationRecord[]
}

export interface ClientStateFile {
  /** 最后一个客户端断开连接的时间；重连快照据此生成「你离开期间…」汇总（F-51 / A-23） */
  lastClientLeftAt: number | null
  /** 服务端记录的最后已读游标（F-52 / C-03c） */
  lastReadSeq?: number
  /** 最后标记已读的时间戳（服务端重启 seq 归零后用于兜底计算未读） */
  lastReadAt?: number | null
}

export const CLOUD_DB_SCHEMA_VERSION = 15
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000
export const MAX_ACTIVE_PAIRING_CODES = 5
export const MAX_CLOSED_UNITS_RETENTION = 500
export const MAX_EXPIRED_AUTHORIZATIONS_RETENTION = 500
export const MAX_STORED_TASKS_THRESHOLD = 250
export const MAX_KEPT_TERMINAL_TASKS = 200
export const MAX_STORED_DREAMS = 50
export const MAX_PROACTIVE_LOGS_PER_ROLE = 50

export const KV_ACCOUNT = 'account'
export const KV_CONFIG = 'cloud_config'
export const KV_WEB_SEARCH = 'web_search_config'
export const KV_EMBEDDING_CONFIG = 'embedding_config'
export const KV_VOICE_CONFIG = 'voice_config'
export const KV_NOTIFICATION_PREFS = 'notifications_prefs'
export const KV_VAPID_KEYS = 'vapid_keys'
export const KV_CLIENT_STATE = 'client_state'
export const KV_ROLE_LAST_USER_MSG_AT = 'role_last_user_msg_at'
export const KV_MIGRATED = 'legacy_json_migrated'
export const KV_TASK_SEQ = 'task_seq'
