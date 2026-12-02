/**
 * 单源强类型 IPC 契约（Main / Preload / Renderer 共享）。
 *
 * 铁律：
 * - 零 `electron` 依赖、零 `node:*` 依赖、零 `Buffer`（使用标准 `TextEncoder`），
 *   确保 Electron 主进程、沙盒 preload bundle 与 Vite 浏览器包都能直接引入。
 * - 所有已有通道名不可修改（兼容性与落盘约束见 AGENTS.md §3）。
 */

import { z } from 'zod'
import type {
  McpServerInput,
  McpServerSource,
  McpServerState,
  McpServerStatus,
  McpTestResult,
  McpToolInfo,
  McpTransportType,
} from 'pi-bridge/mcp'
import type {
  CloudSkillDetail,
  CloudSkillDiagnostic,
  CloudSkillFileEntry,
  CloudSkillRuntimeStatus,
  CloudSkillSource,
  CloudSkillSummary,
} from 'pi-bridge/protocol'

export type {
  McpServerInput,
  McpServerSource,
  McpServerState,
  McpServerStatus,
  McpTestResult,
  McpToolInfo,
  McpTransportType,
  CloudSkillDetail,
  CloudSkillDiagnostic,
  CloudSkillFileEntry,
  CloudSkillRuntimeStatus,
  CloudSkillSource,
  CloudSkillSummary,
}

// ============================================================================
// 1. 领域契约类型（主进程 / 预加载 / 渲染层共用）
// ============================================================================

/** 拖出拆窗时主进程返回的落点判定 */
export interface AuxDetachResult {
  success: boolean
  /** 光标仍在主窗口内：不拆 */
  inside?: boolean
  rect?: { x: number; y: number; width: number; height: number }
  /** 光标离拖动起点的 DIP 距离（主进程按同一坐标源计算） */
  distance?: number
  error?: string
}

/** 自绘窗口按钮的最大化状态：主窗口与辅助窗口各自上报 */
export interface WindowMaximizedState {
  host: string
  maximized: boolean
}

/** 自绘窗口按钮的三种动作，主窗口 / 辅助窗口共用 */
export type WindowCommand = 'minimize' | 'toggleMaximize' | 'close'

export interface AuxWindowCommandResult {
  success: boolean
  maximized?: boolean
  error?: string
}

/** 支持拆出为独立原生 BrowserWindow 的面板标识 */
export type DetachablePanelId = 'files' | 'git' | 'chat' | 'terminal'

export interface PanelDetachRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PanelDetachRequest {
  workspaceDir: string
  panel: DetachablePanelId
  hostId: string
  title?: string
  rect?: PanelDetachRect
  theme?: 'light' | 'dark'
  language?: 'zh' | 'en'
}

export interface PanelDetachResult {
  success: boolean
  hostId?: string
  frameName?: string
  error?: string
}

export interface PanelDockResult {
  success: boolean
  error?: string
}

/** 主窗口与独立原生面板窗口之间的状态广播载荷 */
export type WindowSyncMessage =
  | { sourceHost: string; kind: 'theme'; mode: 'light' | 'dark' | 'system' }
  | { sourceHost: string; kind: 'language'; language: 'zh' | 'en' }
  | { sourceHost: string; kind: 'active-session'; workspaceDir: string; sessionId: string | null }
  | { sourceHost: string; kind: 'open-file'; workspaceDir: string; filePath: string; line?: number }
  | { sourceHost: string; kind: 'panel-ui-state'; workspaceDir: string; name: string; value: unknown }
  | { sourceHost: string; kind: 'worktree-changed'; workspaceDir: string; sessionId?: string | null; root?: string }
  | { sourceHost: string; kind: 'panel-docked'; workspaceDir: string; panel: DetachablePanelId; hostId: string }
  | { sourceHost: string; kind: 'panel-ready'; workspaceDir: string; panel: DetachablePanelId }
  | { sourceHost: string; kind: 'open-settings'; section?: string }

export interface GitRepoInfo {
  root: string
  gitDir: string
  commonDir: string
  bare: boolean
  linkedWorktree: boolean
  branch: string | null
  head: string | null
  detached: boolean
  remoteUrl: string | null
  github: { owner: string; repo: string } | null
  /** git config user.email；用于把当前用户的提交标成「你」 */
  userEmail: string | null
}

/** 链接工作树的依赖安装状态（GIT-118） */
export type GitWorktreeDepsState = 'none' | 'idle' | 'installing' | 'ready' | 'failed'

export interface GitWorktreeDepsStatus {
  state: GitWorktreeDepsState
  manager: 'pnpm' | 'bun' | 'yarn' | 'npm' | 'uv' | null
  /** `${manager}:${sha1}`；无 lockfile 时为 null */
  hash: string | null
  error?: string
  startedAt?: string
}

/** 主进程推送的依赖状态变化：只带渲染层需要的字段 */
export interface GitWorktreeDepsPayload {
  workspaceDir: string
  key: string
  state: GitWorktreeDepsState
  manager: GitWorktreeDepsStatus['manager']
  error?: string
}

export interface GitWorktreeView {
  id: string
  path: string
  relativePath: string
  branch: string | null
  base: string
  managed: boolean
  isMain: boolean
  missing: boolean
  boundSessionCount: number
  boundToActiveSession: boolean
  /** 云端工作单元复用合成绑定 `cloud:<unitId>`；有值时可从 Git 视图结束该单元（F-19a） */
  cloudUnitId?: string | null
  dirtyCount: number
  ahead: number
  behind: number
  /** 依赖安装状态；主工作树与失效工作树恒为 none */
  deps: GitWorktreeDepsStatus
}

export interface GitBranchInfo {
  name: string
  fullName: string
  sha: string
  upstream: string | null
  current: boolean
  remote: boolean
}

export interface GitStatusInfo {
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  detached: boolean
  clean: boolean
  files: Array<{ status: string; path: string }>
}

export interface GitCommitInfo {
  sha: string
  shortSha: string
  author: string
  email: string
  date: string
  subject: string
  refs: string
  parents: string[]
}

export interface GitCommitStats {
  additions: number
  deletions: number
  addedFiles: number
  modifiedFiles: number
  deletedFiles: number
}

export interface GitCommitDetail {
  commit: GitCommitInfo
  /** 提交信息中标题之后的正文，可能为空 */
  body: string
  files: Array<{ status: string; path: string }>
  patch: string
  truncated: boolean
}

export interface GithubPrStatus {
  available: boolean
  reason?: string
  pull?: {
    number: number
    title: string
    url: string
    state: string
    draft: boolean
  }
  checks?: {
    state: 'success' | 'failure' | 'pending' | 'none'
    total: number
    failing: string[]
  }
}

export interface GithubAuthUser {
  login: string
  name: string | null
  avatarUrl: string | null
}

export interface GithubAuthConfigResult {
  success: boolean
  /** 本地是否配置了 OAuth App（client id/secret） */
  appConfigured?: boolean
  /** 是否已经保存了 token */
  linked?: boolean
  error?: string
}

export interface GithubAuthStartResult {
  success: boolean
  authUrl?: string
  error?: string
}

export interface GithubAuthCompletePayload {
  success: boolean
  user?: GithubAuthUser | null
  error?: string
}

export interface GithubAuthStatusResult {
  success: boolean
  configured?: boolean
  user?: GithubAuthUser | null
  error?: string
}

export interface GithubDeviceLoginStartResult {
  success: boolean
  userCode?: string
  verificationUri?: string
  expiresIn?: number
  interval?: number
  error?: string
}

export type GithubDeviceLoginEvent =
  | { status: 'pending' }
  | { status: 'slow_down'; interval: number }
  | { status: 'expired' | 'denied' | 'error'; error: string }

export interface GitSessionBinding {
  key: string
  path: string
  branch: string | null
}

/** Git 面板自动同步：refs = 分支/提交/提交图；status = 工作树脏状态 */
export type GitChangeScope = 'refs' | 'status'

export interface GitChangedPayload {
  workspaceDir: string
  repoRoot: string
  scopes: GitChangeScope[]
  reason: 'watch' | 'fetch'
}

export interface GitFetchResult {
  success: boolean
  skipped?: boolean
  error?: string
}

/** 云端配对状态（与 electron/cloud/link-store.ts 的 CloudLinkView 对应） */
export interface CloudLinkView {
  linked: boolean
  baseUrl?: string
  deviceId?: string
  deviceName?: string
  pairedAt?: number
  lastConnectedAt?: number
}

/** 终端侧连接状态（与 electron/cloud/device-agent.ts 的 DeviceLinkState 对应） */
export interface CloudDeviceState {
  status: 'unlinked' | 'connecting' | 'online' | 'offline' | 'error'
  deviceId?: string
  baseUrl?: string
  lastError?: string
  lastConnectedAt?: number
  /** 已被云端解绑（F-08 / A-15）：重连已停手，UI 应引导重新配对 */
  revoked?: boolean
  /** 离线队列里还没送出去的帧数 */
  pending: number
}

/** 上报给云端的工作区条目（与 electron/cloud/inventory.ts 对应） */
export interface CloudWorkspaceEntry {
  path: string
  name: string
  remote?: string
  defaultBranch?: string
  isGit: boolean
}

/** 云端模型目录条目（来自 /v1/cloud-config/catalog） */
export interface CloudCatalogModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  vision?: boolean
}

/** 云端记忆类型（与 @pi-workbench/cloud-ui 保持结构一致） */
export type CloudMemoryKindContract =
  | 'fact'
  | 'preference'
  | 'project'
  | 'decision'
  | 'todo'
  | 'episode'
  | 'milestone'
  | 'boundary'
  | 'relationship'

export interface CloudMemoryItemContract {
  id: string
  kind: CloudMemoryKindContract
  content: string
  tags: string[]
  source: 'auto' | 'dream' | 'manual'
  pinned: boolean
  /** 角色专属记忆 ID；null/undefined 表示全局共享记忆 */
  roleId?: string | null
  eventAt?: number | null
  expiresAt?: number | null
  salience?: number
  createdAt: number
  updatedAt: number
}

export type CloudDocNameContract =
  | 'AGENTS.md'
  | 'SOUL.md'
  | 'USER.md'
  | 'ROLE_USER.md'
  | 'EXAMPLES.md'

export interface CloudDocItemContract {
  name: CloudDocNameContract
  content: string
  exists: boolean
  updatedAt: number | null
}

export interface CloudDreamItemContract {
  id: string
  at: number
  trigger: 'idle' | 'manual'
  summary: string
  added: number
  merged: number
  removed: number
}

/** 云端模型配置（只回掩码，Key 永不出服务器） */
export interface CloudConfigResult {
  success: boolean
  config?: {
    configured: boolean
    providerId?: string
    model?: string
    credentialType?: string
    apiKeyMasked?: string
    updatedAt?: number
  }
  error?: string
}

export interface CloudConfigInput {
  providerId: string
  model: string
  /** 同供应商切换模型时可留空，云端自动沿用已保存密文 */
  apiKey?: string
}

/** 云端联网搜索脱敏配置与保存契约（明文 Key 永不回传渲染层） */
export interface CloudWebSearchConfigViewContract {
  provider: string | null
  endpoint: 'global' | 'china'
  configuredKeys: Record<string, boolean>
}

export interface CloudWebSearchSaveInput {
  provider: string | null
  endpoint: 'global' | 'china'
  keys?: Record<string, string>
  clearKeys?: string[]
}

export interface CloudWebSearchGetResult {
  success: boolean
  config?: CloudWebSearchConfigViewContract
  error?: string
}

export interface CloudWebSearchSaveResult {
  success: boolean
  config?: CloudWebSearchConfigViewContract
  error?: string
}

/** 云端定时任务与提醒记录契约（Personal Agent M2a + P0 executionMode） */
export type CloudScheduleKindContract = 'cron' | 'once'
export type CloudScheduleRunStatusContract = 'triggered' | 'completed' | 'failed' | 'skipped'
export type CloudScheduleExecutionModeContract = 'main' | 'subagent'

export interface CloudScheduleItemContract {
  id: string
  title: string
  kind: CloudScheduleKindContract
  cronExpr: string | null
  runAt: number | null
  timezone: string
  prompt: string
  executionMode?: CloudScheduleExecutionModeContract
  /** 归属角色 ID，默认 `'default'` */
  roleId?: string
  enabled: boolean
  lastRunAt: number | null
  nextRunAt: number | null
  lastStatus: CloudScheduleRunStatusContract | null
  lastError: string | null
  createdBy: 'user' | 'agent'
  createdAt: number
  updatedAt: number
}

export interface CloudScheduleRunItemContract {
  id: string
  scheduleId: string
  scheduleTitle: string
  firedAt: number
  completedAt: number | null
  status: CloudScheduleRunStatusContract
  summary: string | null
  error: string | null
}

export interface CloudScheduleCreateInputContract {
  title: string
  kind: CloudScheduleKindContract
  cronExpr?: string | null
  runAt?: number | string | null
  timezone?: string
  prompt: string
  executionMode?: CloudScheduleExecutionModeContract
  roleId?: string
  enabled?: boolean
}

export interface CloudScheduleUpdateInputContract {
  id: string
  title?: string
  kind?: CloudScheduleKindContract
  cronExpr?: string | null
  runAt?: number | string | null
  timezone?: string
  prompt?: string
  executionMode?: CloudScheduleExecutionModeContract
  roleId?: string
  enabled?: boolean
}

/** 云端多模态附件与个人知识库契约（Personal Agent M3） */
export interface CloudAttachmentItemContract {
  id: string
  filename: string
  mimeType: string
  kind: 'image' | 'document' | 'audio'
  sizeBytes: number
  durationSec?: number
  transcript?: string
  createdAt?: number
  excerpt?: string
}

export interface CloudAttachmentUploadInputContract {
  filename: string
  mimeType?: string
  contentBase64: string
  roleId?: string
}

export interface CloudKnowledgeDocItemContract {
  id: string
  title: string
  filename: string
  mimeType: string
  sizeBytes: number
  tags: string[]
  chunkCount: number
  charCount: number
  source: 'upload' | 'note'
  createdAt: number
  updatedAt: number
}

export interface CloudKnowledgeSearchHitContract {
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

export interface CloudKnowledgeAddNoteInputContract {
  title: string
  content: string
  tags?: string[]
}

export interface CloudKnowledgeUploadInputContract {
  filename: string
  mimeType?: string
  contentBase64: string
  title?: string
  tags?: string[]
}

export interface CloudKnowledgeUpdateInputContract {
  id: string
  title?: string
  tags?: string[]
  content?: string
}

/** 云端单会话控制状态契约（Personal Agent Phase 2） */
export interface CloudSessionStatsContract {
  tokens: number
  input: number
  output: number
  cost: number
  toolCalls: number
  messages: number
}

export interface CloudSessionStatusContract {
  roleId?: string
  ready: boolean
  sessionId: string | null
  busy: boolean
  status: 'idle' | 'thinking' | 'replying' | 'error'
  providerId?: string
  model?: string
  thinkingLevel?: string
  contextUsage?: {
    tokens: number | null
    contextWindow: number
    percent: number | null
    autoCompactPercent?: number
  }
  stats?: CloudSessionStatsContract
}

export interface CloudSessionHistoryInputContract {
  roleId?: string
  before?: number
  limit?: number
  query?: string
}

/** 云端多角色契约（Multi-Role Personal Agent） */
export type CloudRoleAvatarContract =
  | 'sparkles'
  | 'code'
  | 'book-open'
  | 'calendar'
  | 'pen-tool'
  | 'compass'
  | 'briefcase'
  | 'heart'
  | 'cpu'
  | 'shield'
  | 'globe'
  | 'layers'

export type CloudRoleMemoryPolicyContract = 'global_plus_role' | 'role_only' | 'global_only'
export type CloudRoleMcpModeContract = 'all' | 'selected' | 'none'

export interface CloudRoleCapabilitiesContract {
  webSearch: boolean
  knowledgeRead: boolean
  knowledgeWrite: boolean
  memoryReadWrite: boolean
  schedules: boolean
  desktopDispatch: boolean
  subagents: boolean
  bash?: boolean
  mcpMode: CloudRoleMcpModeContract
  mcpServerIds?: string[]
  disabledSkillIds?: string[]
  allowAsSubagent: boolean
}

export interface CloudRoleCompanionConfigContract {
  mode: 'assistant' | 'companion'
  userNickname?: string
  relationship?: string
  antiSlop: boolean
  replyLength: 'short' | 'balanced' | 'detailed'
  burstCoalesceMs: number
  splitReplies: boolean
  showTechnicalDetails?: boolean
  proactive: {
    level: 'off' | 'events_only' | 'gentle'
    maxPerDay: number
    minGapHours: number
  }
  voice?: {
    enabled: boolean
    voiceId?: string
    speed?: number
    autoPlay?: boolean
  }
}

export interface CloudRoleSummaryContract {
  id: string
  slug: string
  name: string
  avatar: CloudRoleAvatarContract
  description: string
  isDefault: boolean
  archived: boolean
  sortOrder: number
  modelId: string | null
  thinkingLevel: string | null
  memoryPolicy: CloudRoleMemoryPolicyContract
  knowledgeTags: string[]
  capabilities: CloudRoleCapabilitiesContract
  useGlobalUserProfile?: boolean
  companionConfig?: CloudRoleCompanionConfigContract
  status: 'idle' | 'thinking' | 'replying' | 'error'
  canStopReply: boolean
  unreadCount: number
  lastMessageAt?: number
  lastMessagePreview?: string
  createdAt: number
  updatedAt: number
}

export interface CloudRoleDetailContract extends CloudRoleSummaryContract {
  systemPrompt: string
  userProfile?: string
  examples?: string
  sessionId?: string | null
}

export interface CloudRoleTemplateContract {
  key: string
  slug: string
  name: string
  avatar: CloudRoleAvatarContract
  description: string
  systemPrompt: string
  userProfile?: string
  examples?: string
  thinkingLevel?: string | null
  memoryPolicy: CloudRoleMemoryPolicyContract
  knowledgeTags: string[]
  capabilities: CloudRoleCapabilitiesContract
  useGlobalUserProfile?: boolean
  companionConfig?: CloudRoleCompanionConfigContract
}

export interface CloudRoleSaveInputContract {
  id?: string
  name: string
  slug?: string
  avatar?: CloudRoleAvatarContract
  description?: string
  systemPrompt?: string
  userProfile?: string
  examples?: string
  modelId?: string | null
  thinkingLevel?: string | null
  memoryPolicy?: CloudRoleMemoryPolicyContract
  knowledgeTags?: string[]
  useGlobalUserProfile?: boolean
  capabilities?: Partial<CloudRoleCapabilitiesContract>
  companionConfig?: Partial<CloudRoleCompanionConfigContract>
  archived?: boolean
  sortOrder?: number
}

export interface CloudRoleWizardDraftContract extends Partial<CloudRoleSaveInputContract> {
  readyToCreate?: boolean
  missingHints?: string[]
}

export interface CloudRoleWizardTurnInputContract {
  wizardId?: string
  message: string
  currentDraft?: CloudRoleWizardDraftContract | null
  language?: 'zh' | 'en'
}

export interface CloudRoleWizardTurnResultContract {
  success: boolean
  wizardId?: string
  reply?: string
  draft?: CloudRoleWizardDraftContract
  draftUpdated?: boolean
  turnCount?: number
  hasGlobalUserProfile?: boolean
  error?: string
}

export interface CloudRoleOpenThreadContract {
  id: string
  topic: string
  dueAt?: number | null
  note?: string
  createdAt: number
  followedUpAt?: number | null
}

export interface CloudRoleLivingStateContract {
  roleId: string
  summary: string
  moodHint: string
  openThreads: CloudRoleOpenThreadContract[]
  lastExtractedEntryId: string | null
  updatedAt: number
}

export interface CloudRoleDiaryContract {
  id: string
  roleId: string
  dateKey: string
  content: string
  mood: string | null
  createdAt: number
  updatedAt: number
}

export interface CloudProactiveLogContract {
  id: string
  roleId: string
  at: number
  status: string
  trigger: string | null
  reason: string
  preview: string | null
}

export interface CloudEmbeddingStatusContract {
  provider: 'local' | 'remote' | 'off'
  localModel: string
  hfEndpoint?: string | null
  remoteBaseUrl?: string | null
  remoteModel?: string | null
  hasRemoteKey: boolean
  remoteKeyMask?: string | null
  status: 'ready' | 'loading' | 'idle' | 'error' | 'off'
  indexedCount: number
  totalMemories: number
  lastError?: string | null
}

export interface CloudEmbeddingSaveInputContract {
  provider?: 'local' | 'remote' | 'off'
  localModel?: string
  hfEndpoint?: string | null
  remoteBaseUrl?: string | null
  remoteModel?: string | null
  remoteApiKey?: string | null
  clearRemoteApiKey?: boolean
}

export interface CloudVoiceConfigViewContract {
  enabled: boolean
  baseUrl?: string | null
  sttModel: string
  ttsModel: string
  defaultVoice: string
  hasApiKey: boolean
  apiKeyMask?: string | null
  reuseCloudKey: boolean
}

export interface CloudVoiceSaveInputContract {
  enabled?: boolean
  baseUrl?: string | null
  sttModel?: string
  ttsModel?: string
  defaultVoice?: string
  apiKey?: string | null
  clearApiKey?: boolean
  reuseCloudKey?: boolean
}

export interface CloudMessageReactionContract {
  roleId: string
  messageId: string
  reactionKey: string
  createdAt: number
}

export interface CloudSessionHistoryPageContract {
  total: number
  messages: unknown[]
  hasMore: boolean
  nextBefore: number | null
  query?: string
}

/** 云端自有客户端通知与推送订阅契约（Personal Agent Phase 1） */
export type CloudPushSubscriptionKindContract = 'web_push' | 'apns' | 'fcm'

export interface CloudNotificationPrefsContract {
  enabled: boolean
  approvalRequired: boolean
  subagentFinished: boolean
  scheduleFired: boolean
  taskAttention: boolean
  companionCheckin?: boolean
  quietHoursEnabled: boolean
  quietStartHour: number
  quietEndHour: number
  quietTimezone: string
  approvalBypassQuiet: boolean
  updatedAt: number
}

export interface CloudNotificationPrefsInputContract {
  enabled?: boolean
  approvalRequired?: boolean
  subagentFinished?: boolean
  scheduleFired?: boolean
  taskAttention?: boolean
  companionCheckin?: boolean
  quietHoursEnabled?: boolean
  quietStartHour?: number
  quietEndHour?: number
  quietTimezone?: string
  approvalBypassQuiet?: boolean
}

export interface CloudPushSubscriptionItemContract {
  id: string
  kind: CloudPushSubscriptionKindContract
  deviceLabel: string
  endpointHost: string
  userAgent: string | null
  createdAt: number
  lastOkAt: number | null
}

export interface CloudNotificationConfigContract {
  prefs: CloudNotificationPrefsContract
  vapidPublicKey: string
  subscriptions: CloudPushSubscriptionItemContract[]
}

export interface CloudNotificationTestResultContract {
  attempted: number
  delivered: number
  removed: number
  skippedReason?: string
  errors: Array<{ id: string; status?: number; message: string }>
}

/** 云端分级审批与后台 Sub-Agent 契约（Personal Agent P0） */
export type CloudToolApprovalPolicyContract = 'allow' | 'ask' | 'deny'
export type CloudToolApprovalActionContract = 'allow-once' | 'allow-tool' | 'deny'

export interface CloudPendingApprovalContract {
  requestId: string
  toolCallId: string
  roleId?: string
  toolName: string
  serverId?: string
  serverName?: string
  rawToolName?: string
  destructive?: boolean
  summary: string
  argsPreview?: string
  createdAt: number
  expiresAt: number
}

export interface CloudToolApprovalPolicyItemContract {
  toolName: string
  policy: CloudToolApprovalPolicyContract
  updatedAt: number
}

export type CloudSubagentStatusContract =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export interface CloudSubagentStepItemContract {
  toolName: string
  argsPreview?: string
  status: 'running' | 'done' | 'error' | 'blocked'
  durationMs?: number
  startedAt: number
}

export interface CloudSubagentRunItemContract {
  id: string
  title: string
  callerRoleId?: string
  targetRoleId?: string
  targetRoleName?: string
  status: CloudSubagentStatusContract
  currentTool?: string
  turnsCount?: number
  toolCallsCount: number
  steps?: CloudSubagentStepItemContract[]
  summary?: string
  report?: string
  error?: string
  knowledgeDocId?: string
  scheduleId?: string
  createdAt: number
  startedAt?: number
  finishedAt?: number
}

/** 客户端通道状态（与 electron/cloud/client-link.ts 的 CloudClientState 对应） */
export type CloudClientState =
  | { status: 'closed' }
  | { status: 'connecting' }
  | { status: 'open'; lastSeq: number }
  | { status: 'error'; error: string; revoked?: boolean; fatal?: boolean }

/** 渲染层能发的客户端帧（不再新增类型：帧格式由 pi-bridge 冻结） */
export type CloudClientOutgoingFrame =
  | {
      type: 'say'
      text: string
      clientMessageId: string
      attachmentIds?: string[]
      roleId?: string
      replyTo?: { messageId: string; role: 'user' | 'assistant' | 'system'; excerpt: string }
    }
  | { type: 'retry'; clientMessageId?: string; roleId?: string }
  | { type: 'edit_resend'; text: string; clientMessageId?: string; roleId?: string }
  | {
      type: 'confirm_plan'
      planText: string
      items: Array<{ deviceId: string; workspacePath: string }>
      quota: number
      roleId?: string
    }
  | { type: 'stop_reply'; roleId?: string }
  | { type: 'stop_task'; taskId: string }
  /** F-19a：结束工作单元（回收工作树）；脏树才会真的保留 */
  | { type: 'close_unit'; unitId: string }
  /** F-52 / C-03c：客户端上报已读游标 */
  | { type: 'mark_read'; seq?: number; at?: number; roleId?: string }
  /** C-03d：向运行中或待回答工单发送追加指令 / 回复 */
  | { type: 'task_message'; taskId: string; text: string; at?: number }
  /** P0-1：响应云端工具审批请求 */
  | {
      type: 'approval_response'
      requestId: string
      action: CloudToolApprovalActionContract
      reason?: string
    }
  /** P0-2：中止运行中的后台 Sub-Agent 任务 */
  | { type: 'cancel_subtask'; runId: string }
  | { type: 'ack'; seq: number }
  | { type: 'ping'; at: number }

export interface CloudLinkStatusResult {
  success: boolean
  link: CloudLinkView
  state: CloudDeviceState
  dataDir?: string
  error?: string
}

export interface CloudPairInput {
  baseUrl: string
  code: string
  deviceName?: string
}

export interface CloudPairResult {
  success: boolean
  link?: CloudLinkView
  state?: CloudDeviceState
  error?: string
}

export interface OpenDirectoryResult {
  success: boolean
  path?: string
  canceled?: boolean
  error?: string
}

/** 通过原生对话框选中的附件：任意路径与格式 */
export interface PickedAttachment {
  path: string
  name: string
  size: number
  /** 最后修改时间（ms） */
  mtime: number
  mime: string
  /** 仅图片类型填充：base64（不含 data: 前缀）；其余文件不读内容 */
  data?: string
}

export interface AttachmentPickResult {
  success: boolean
  canceled: boolean
  files: PickedAttachment[]
  error?: string
}

/** 扫描页渲染请求：字节由主进程给，渲染层不需要文件访问能力 */
export interface DocumentRenderRequestPayload {
  id: string
  name: string
  bytes: Uint8Array
  pages: number[]
  scale: number
}

export interface DocumentRenderResultPayload {
  id: string
  images?: { data: string; mimeType: string }[]
  error?: string
}

/** 程序内只读预览的数据模型（主进程 `electron/documents/preview.ts` 产出） */
export type DocumentPreviewBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'bullet'; text: string }
  | { type: 'table'; rows: string[][] }

export interface DocumentPreviewSheet {
  name: string
  rows: string[][]
  dimension?: string
  merges: string[]
  truncated: boolean
}

export interface DocumentPreviewSlide {
  index: number
  lines: string[]
  images: { name: string; dataUrl: string }[]
}

export interface DocumentPreviewChapter {
  label: string
  lines: string[]
}

export type DocumentPreview =
  | { kind: 'word'; format: string; blocks: DocumentPreviewBlock[]; truncated: boolean }
  | { kind: 'sheet'; format: string; sheets: DocumentPreviewSheet[] }
  | { kind: 'slide'; format: string; slides: DocumentPreviewSlide[] }
  | { kind: 'epub'; format: string; chapters: DocumentPreviewChapter[] }
  | { kind: 'pdf'; format: 'pdf' }
  | { kind: 'legacy'; format: 'legacy-office'; message: string }
  | { kind: 'error'; message: string }

export interface DocumentPreviewResult {
  success: boolean
  preview?: DocumentPreview
  error?: string
}

export interface ListDirectoryResult {
  success: boolean
  items?: Array<{
    name: string
    path: string
    isDirectory: boolean
  }>
  error?: string
}

export interface ReadFileResult {
  success: boolean
  content?: string
  /** 二进制文件：不返回 content，交给 pw-file:// 协议渲染 */
  binary?: boolean
  /** 二进制探测得到的 MIME 猜测 */
  mime?: string
  size?: number
  error?: string
}

export interface WriteFileResult {
  success: boolean
  error?: string
}

export interface CreateFileResult {
  success: boolean
  code?: string
  error?: string
}

export interface ExistsResult {
  success: boolean
  exists?: boolean
  error?: string
}

export interface StatResult {
  success: boolean
  isFile?: boolean
  isDirectory?: boolean
  size?: number
  error?: string
}

export interface GetAppDirResult {
  success: boolean
  appDir?: string
  error?: string
}

export interface AppSettingsRecord {
  language: string
  theme: string
  autoSave: boolean
  autoSaveDelay: number
  runWhileBusy?: 'queue' | 'steer'
  [key: string]: unknown
}

export interface GetSettingsResult {
  success: boolean
  settings?: AppSettingsRecord
  error?: string
}

export interface SaveSettingsResult {
  success: boolean
  error?: string
}

export interface WorkspaceResult {
  success: boolean
  error?: string
}

/** 固定供应商白名单（8 家）；模型能力与协议由 Pi catalog 提供 */
export type ProviderId =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'xai'
  | 'deepseek'
  | 'xiaomi'
  | 'xiaomi-token-plan-cn'
  | 'openai-codex'

export type ProviderAuthMethod = 'api_key' | 'oauth'

/** 按模型存的下调值；缺省 = catalog 真值 */
export interface ProviderModelOverrides {
  contextWindow?: number
  maxTokens?: number
}

/** 生效容量：catalog 真值与用户下调值中的较小者 */
export interface ProviderModelLimits {
  contextWindow: number
  maxTokens: number
}

export interface ProviderModelEnrichmentCost {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
}

export interface ProviderModelEnrichment {
  description?: string
  cost?: ProviderModelEnrichmentCost
  modalities?: { input: string[]; output: string[] }
  knowledge?: string
  releaseDate?: string
  openWeights?: boolean
  status?: string
}

export interface ProviderModelView {
  id: string
  name: string
  limits: ProviderModelLimits
  /** 目录原始上限（用于设置下拉允许把已下调的值调回更高档位） */
  catalogLimits?: ProviderModelLimits
  /** 归一化后的下调值；没有覆盖时不出现 */
  overrides?: ProviderModelOverrides
  reasoning: boolean
  vision: boolean
  /** 请求协议（能力表展示） */
  api: string
  thinkingLevels: string[]
  input: string[]
  cost?: unknown
  /** models.dev 独立富数据（可选展示增强） */
  enrichment?: ProviderModelEnrichment
}

export interface ProviderDirectoryView {
  source: 'remote' | 'bundled'
  checkedAt?: number
  lastModified?: number
}

export interface ProviderView {
  id: ProviderId
  name: string
  connected: boolean
  credentialType?: 'api_key' | 'oauth'
  authMethods: ProviderAuthMethod[]
  active: boolean
  model?: string
  models: ProviderModelView[]
  directory?: ProviderDirectoryView
}

export interface ProvidersListResult {
  success: boolean
  providers?: ProviderView[]
  activeProvider?: string | null
  offline?: boolean
  builtinGeneratedAt?: number
  error?: string
}

/** 登录过程中需要用户输入的一步 */
export interface ProviderAuthPrompt {
  requestId: string
  prompt: {
    type: 'text' | 'secret' | 'select' | 'manual_code'
    message: string
    placeholder?: string
    options?: Array<{ id: string; label: string; description?: string }>
  }
}

/** 登录事件：授权链接 / 设备码 / 进度 / 需要输入 / 结果 */
export type ProviderAuthEvent =
  | { providerId: string; kind: 'prompt'; prompt: ProviderAuthPrompt }
  | { providerId: string; kind: 'info'; message: string; links?: Array<{ url: string; label?: string }> }
  | { providerId: string; kind: 'auth_url'; url: string; instructions?: string }
  | {
      providerId: string
      kind: 'device_code'
      userCode: string
      verificationUri: string
      intervalSeconds?: number
      expiresInSeconds?: number
    }
  | { providerId: string; kind: 'progress'; message: string }
  | { providerId: string; kind: 'result'; success: boolean; error?: string }

// 联网搜索（内置能力）
export type WebSearchProviderId =
  | 'tavily'
  | 'exa'
  | 'brave'
  | 'firecrawl'
  | 'perplexity'
  | 'parallel'
  | 'jina'
  | 'bocha'
  | 'zai'
  | 'duckduckgo'

export type WebSearchEndpoint = 'global' | 'china'

export interface WebSearchConfig {
  /** null 表示尚未选择来源 */
  provider: WebSearchProviderId | null
  endpoint: WebSearchEndpoint
  /** 按供应商提交的新 Key（读取时永不返回明文） */
  keys: Partial<Record<WebSearchProviderId, string>>
  /** 读取时标记哪些供应商已在主进程安全保存 Key */
  configuredKeys?: Partial<Record<WebSearchProviderId, boolean>>
}

export interface WebSearchGetResult {
  success: boolean
  config?: WebSearchConfig
  error?: string
}

export interface WebSearchSaveResult {
  success: boolean
  error?: string
}

// MCP 服务器管理（全局与项目级）
export type McpServerSaveInput = McpServerInput

export type McpTestRequest =
  | { scope: 'global'; id: string }
  | { scope: 'project'; workspaceDir: string; id: string }
  | { scope: 'inline'; config: McpServerSaveInput; workspaceDir?: string }

export interface McpListResult {
  success: boolean
  global: McpServerStatus[]
  project: McpServerStatus[]
  error?: string
}

export interface McpSaveGlobalResult {
  success: boolean
  server?: McpServerStatus
  error?: string
}

export interface McpDeleteGlobalResult {
  success: boolean
  error?: string
}

export interface McpSetEnabledResult {
  success: boolean
  server?: McpServerStatus
  error?: string
}

export interface McpTestCallResult {
  success: boolean
  result?: McpTestResult
  error?: string
}

// 云端 MCP 服务器管理代理（桌面端转发云端 /v1/mcp*）
export interface CloudMcpListResult {
  success: boolean
  servers: McpServerStatus[]
  error?: string
}

export interface CloudMcpSaveResult {
  success: boolean
  server?: McpServerStatus
  error?: string
}

export interface CloudMcpDeleteResult {
  success: boolean
  error?: string
}

export interface CloudMcpTestInput {
  id?: string
  config?: McpServerSaveInput
}

export interface CloudMcpTestResult {
  success: boolean
  result?: McpTestResult
  error?: string
}

// 云端 Skills 管理与显式运行时重启代理（桌面端转发云端 /v1/skills* 与 /v1/runtime/restart）
export interface CloudSkillsListResult {
  success: boolean
  skills: CloudSkillSummary[]
  runtime?: CloudSkillRuntimeStatus
  error?: string
}

export interface CloudSkillsGetResult {
  success: boolean
  skill?: CloudSkillDetail
  runtime?: CloudSkillRuntimeStatus
  error?: string
}

export interface CloudSkillsSaveInput {
  id: string
  content: string
}

export interface CloudSkillsSaveResult {
  success: boolean
  skill?: CloudSkillDetail
  runtime?: CloudSkillRuntimeStatus
  error?: string
}

export interface CloudSkillsReadFileInput {
  id: string
  path: string
}

export interface CloudSkillsReadFileResult {
  success: boolean
  path?: string
  content?: string
  editable?: boolean
  error?: string
}

export interface CloudSkillsSaveFileInput {
  id: string
  path: string
  content: string
}

export interface CloudSkillsSaveFileResult {
  success: boolean
  skill?: CloudSkillDetail
  path?: string
  runtime?: CloudSkillRuntimeStatus
  error?: string
}

export interface CloudSkillsDeleteFileInput {
  id: string
  path: string
}

export interface CloudSkillsDeleteFileResult {
  success: boolean
  skill?: CloudSkillDetail
  runtime?: CloudSkillRuntimeStatus
  error?: string
}

export interface CloudSkillsImportZipInput {
  base64: string
  skillId?: string
  overwrite?: boolean
}

export interface CloudSkillsImportZipResult {
  success: boolean
  skill?: CloudSkillDetail
  importedFiles?: string[]
  skippedFiles?: string[]
  overwritten?: boolean
  runtime?: CloudSkillRuntimeStatus
  conflict?: boolean
  error?: string
}

export interface CloudSkillsDeleteResult {
  success: boolean
  runtime?: CloudSkillRuntimeStatus
  error?: string
}

export interface CloudRuntimeRestartResult {
  success: boolean
  reloaded?: boolean
  message?: string
  runtime?: CloudSkillRuntimeStatus
  busy?: boolean
  error?: string
}

export interface AgentInitConfig {
  workspaceDir: string
  /** Agent 数据目录（主进程默认使用 {appDir}/data/agent） */
  agentDir?: string
}

export interface AgentInitResult {
  success: boolean
  error?: string
  /** 隔离在 Electron utilityProcess 中运行时返回其 OS PID（进程内回退时省略） */
  utilityProcessPid?: number
}

/** Agent 运行时进程诊断信息（用于验证隔离进程 PID 与运行状态） */
export interface AgentHostInfoResult {
  success: boolean
  isolated?: boolean
  mainPid?: number
  utilityProcessPid?: number | null
  runningSessionIds?: string[]
  error?: string
}

/** Agent utilityProcess 意外退出广播载荷（供渲染层解除流式锁并提示可重试恢复） */
export interface AgentHostCrashedPayload {
  workspaceDir: string
  exitCode: number
  interruptedSessionIds: string[]
}

/** 发送给 Agent 的图像附件（base64，不含 data: 前缀） */
export interface AgentImagePayload {
  data: string
  mimeType: string
}

export type ToolCategory = 'read' | 'write' | 'command' | 'other'
export type PermissionAction = 'allow' | 'ask' | 'deny'

export interface PermissionPolicy {
  read: PermissionAction
  write: PermissionAction
  command: PermissionAction
  other: PermissionAction
}

/** 默认权限档位（AF-02）：全局只提供新会话的默认档 */
export type PermissionLevel = 'readonly' | 'ask' | 'auto'

/** 会话模式：权限档位 + 计划工作流；计划可选但不作为默认档 */
export type SessionMode = PermissionLevel | 'plan'

export interface SessionPermission {
  mode: SessionMode
  /** 会话内额外允许的类别；只在 ask 模式下有效 */
  grants: ToolCategory[]
}

export interface ApprovalRequestPayload {
  requestId: string
  workspaceDir: string
  sessionId: string
  toolCallId: string
  toolName: string
  category: ToolCategory
  summary: string
  details: {
    path?: string
    command?: string
    preview?: string
    editCount?: number
  }
  createdAt: number
  expiresAt: number
}

export type ApprovalDecision =
  | { action: 'allow-once' }
  | { action: 'allow-always' }
  | { action: 'deny'; reason?: string }

/** 上下文窗口占用 */
export interface ContextUsageInfo {
  tokens: number | null
  contextWindow: number
  percent: number | null
  /** 触发自动压缩的近似占比（整数百分比） */
  autoCompactPercent?: number
}

/** 会话置顶 / 归档元数据 */
export interface SessionMeta {
  pinned: string[]
  archived: string[]
}

/** 同一条用户消息下的可切换回复（R-03） */
export interface ConversationBranchOption {
  entryId: string
  preview: string
}

export interface ConversationBranchGroup {
  /** 该轮用户消息的时间戳，与历史消息的 timestamp 对应 */
  userTimestamp: number
  /** 该轮用户消息在 JSONL 中的持久化 entryId（优先匹配锚点） */
  userEntryId?: string
  activeIndex: number
  branches: ConversationBranchOption[]
}

/** 会话导出格式（R-10） */
export type ExportSessionFormat = 'md' | 'html' | 'jsonl'

/** 工具结果全量查看（R-20） */
export interface ToolResultMeta {
  toolName: string
  kind: 'text' | 'image'
  chars: number
  bytes: number
  lines: number
  imageCount: number
}

/** 模型能力提示（R-06） */
export interface ModelCapabilityInfo {
  id: string
  available: boolean
  contextWindow: number
  maxTokens: number | null
  /** 生效值来源：auto=档位推导，user=用户档位，clamped=被 catalog 封顶 */
  maxTokensSource?: 'auto' | 'user' | 'clamped'
  reasoning: boolean | null
  vision: boolean
  thinkingLevels: string[]
}

/** 提示模板与技能（R-13） */
export interface PromptTemplateInfo {
  name: string
  description: string
  argumentHint?: string
  scope: 'user' | 'project' | 'temporary'
}

export interface SkillInfo {
  name: string
  description: string
  scope: 'user' | 'project' | 'temporary'
  disableModelInvocation: boolean
}

/** 结构化计划（R-04） */
export type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped'
export type PlanStatus = 'proposed' | 'approved' | 'rejected'

export interface PlanStep {
  id: string
  title: string
  files: string[]
  risk?: string
  status: PlanStepStatus
}

export interface StructuredPlan {
  id: string
  summary: string
  steps: PlanStep[]
  status: PlanStatus
  createdAt: number
  updatedAt: number
}

/** 会话累计用量与成本 */
export interface SessionStatsInfo {
  tokens: number
  input: number
  output: number
  cost: number
  toolCalls: number
  messages: number
}

export interface FileEdit {
  path: string
  oldContent: string
  newContent: string
  /** 触发该修改的工具调用；用于在工具步骤里打开对应 Diff */
  toolCallId?: string
}

/** 助手消息中的有序过程 / 正文片段 */
export type AgentTracePart =
  | { type: 'text'; id: string; text: string }
  | {
      type: 'thinking'
      id: string
      text: string
      redacted?: boolean
      durationMs?: number
    }
  | {
      type: 'tool'
      id: string
      toolCallId: string
      toolName: string
      argsSummary: string
      status: 'running' | 'success' | 'error'
      isError?: boolean
      durationMs?: number
      resultPreview?: string
      filePath?: string
      /** 嵌套调用的父级工具调用（R-16） */
      parentToolCallId?: string
    }
  | {
      /** Plan 模式提交的结构化计划（R-04），只读展示 */
      type: 'plan'
      id: string
      plan: StructuredPlan
    }
  | {
      /** 上下文压缩点：随 parts 时间线排序，位置跟随压缩发生的先后 */
      type: 'compaction'
      id: string
      /** 对应 JSONL compaction entry id；实时与重载后共用同一锚点 */
      entryId?: string
      timestamp: number
      tokensBefore?: number
    }

/** 主进程归一化后的流式事件（不含路由字段） */
export type AgentStreamEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'thinking_redacted' }
  | {
      type: 'tool_start'
      toolCallId: string
      toolName: string
      argsSummary: string
      startedAt: number
      parentToolCallId?: string
    }
  | {
      type: 'tool_update'
      toolCallId: string
      resultPreview?: string
      parentToolCallId?: string
    }
  | {
      type: 'tool_end'
      toolCallId: string
      toolName: string
      status: 'success' | 'error'
      durationMs?: number
      resultPreview?: string
      filePath?: string
      parentToolCallId?: string
    }
  | {
      type: 'retry_start'
      attempt: number
      maxAttempts: number
      delayMs: number
      message?: string
    }
  | { type: 'retry_end'; success: boolean }
  | { type: 'compaction_start'; reason: 'manual' | 'threshold' | 'overflow' }
  | {
      type: 'compaction_end'
      reason: 'manual' | 'threshold' | 'overflow'
      tokensBefore?: number
      error?: string
      /** 压缩被取消或未完成：不画分隔线 */
      aborted?: boolean
      willRetry?: boolean
      /** 已落盘的 compaction entry id 与时间戳 */
      entryId?: string
      timestamp?: number
    }
  | { type: 'plan_submitted'; plan: StructuredPlan }
  | { type: 'plan_updated'; plan: StructuredPlan }

export type AgentStreamPayload = {
  /** 发起请求时生成，用于忽略过期会话的增量 */
  requestId?: string
  /** 产生增量的工作区与会话（多会话/多工作区路由） */
  workspaceDir?: string
  sessionId?: string
} & AgentStreamEvent

export interface AgentChatResult {
  success: boolean
  response?: string
  error?: string
  /** 前置手动压缩失败导致本轮未发送即终止 */
  compactionFailed?: boolean
  /** Agent 本轮修改过的文件（用于 Diff 展示） */
  edits?: FileEdit[]
  /** 本轮 Plan 模式新提交的结构化计划（R-04） */
  plan?: StructuredPlan
}

export interface SessionSummary {
  id: string
  title: string
  messageCount: number
  createdAt: number
  updatedAt: number
}

export interface SessionListResult {
  success: boolean
  sessions?: SessionSummary[]
  currentId?: string | null
  error?: string
}

/** 引用块：划词引用 / 选区快照（正文内联） */
export interface MessageContextQuote {
  /** 来源标题：「对话引用」或文件名 */
  label?: string
  /** 来源文件路径；对话引用没有路径 */
  path?: string
  startLine?: number
  endLine?: number
  content: string
}

/** 文件附件：只交路径与元信息，内容由 Agent 自己读 */
export interface MessageContextFile {
  path: string
  name?: string
  size?: number
  mime?: string
  mtime?: number
  /** 位于工作区之外 */
  external?: boolean
}

/** 一条用户消息随行的附件 / 引用 */
export interface MessageContext {
  quotes: MessageContextQuote[]
  files: MessageContextFile[]
}

export interface AgentHistoryResult {
  success: boolean
  history?: Array<{
    entryId?: string
    role: 'user' | 'assistant'
    content: string
    parts?: AgentTracePart[]
    usage?: {
      input: number
      output: number
      reasoning: number
      cacheRead: number
      cacheWrite: number
      totalTokens: number
      cost: number
    }
    /** 用户消息附带的图片（R-08） */
    images?: AgentImagePayload[]
    /** 用户消息随行的引用与附件；从会话记录里的上下文块解析而来 */
    context?: MessageContext
    timestamp: number
  }>
  error?: string
}

export interface SessionOpenResult {
  success: boolean
  session?: SessionSummary
  history?: AgentHistoryResult['history']
  error?: string
}

export interface SessionTabs {
  open: string[]
  active: string | null
}

export interface SessionTabsResult {
  success: boolean
  tabs?: SessionTabs
  error?: string
}

export interface EditorTabs {
  open: string[]
  active: string | null
  /** 标签所属的工作树根；主工作树时省略 */
  root?: string
}

export interface EditorTabsResult {
  success: boolean
  tabs?: EditorTabs
  error?: string
}

/** 仓库地图：文件在工作区里的角色（与 i18n 的 repoMapRole* 一一对应） */
export type RepoMapRole =
  | 'component'
  | 'state'
  | 'ipc'
  | 'util'
  | 'type'
  | 'style'
  | 'test'
  | 'doc'
  | 'config'
  | 'asset'
  | 'other'

/** 仓库地图条目：事实（与语言无关）+ 相对仓库根的路径 */
export interface RepoMapFile {
  path: string
  role: RepoMapRole
  binary: boolean
  size: number
  mtimeMs: number
  /** 是否已生成描述；降级模式下未展开的文件为 false */
  described: boolean
  /** 文件首部注释（原文摘要，渲染层再截断） */
  headComment?: string
  exports?: string[]
  symbol?: string
}

export interface RepoMapResult {
  success: boolean
  isRepo: boolean
  repoRoot?: string
  total: number
  described: number
  /** 仓库超过全量扫描上限时为 true：描述按目录 / 搜索补齐 */
  truncated: boolean
  files: RepoMapFile[]
  error?: string
}

export interface RepoMapScanOptions {
  /** 忽略指纹缓存，全部重读 */
  force?: boolean
  /** 需要确保已描述的路径（降级模式下展开 / 搜索时传入） */
  paths?: string[]
}

/** 画布上的点（世界坐标，与缩放无关） */
export interface RepoMapPoint {
  x: number
  y: number
}

/** 顶层文件夹：只记手动拖过的位置；缺省表示由底层布局决定 */
export interface RepoMapFolderState {
  x?: number
  y?: number
}

/** 画布视图状态：落盘在 `.pi-workbench/repo-map-canvas.json`（只含底层地图） */
export interface RepoMapCanvasState {
  version: number
  /** 底层布局版本：升级时旧坐标整批作废 */
  layoutVersion: number
  zoom: number
  pan: RepoMapPoint
  /** 键是顶层目录相对路径（无尾斜杠） */
  folders: Record<string, RepoMapFolderState>
  /** 键是根目录文件相对路径；只有手动拖过的才在这里 */
  files: Record<string, RepoMapPoint>
}

export interface RepoMapCanvasGetResult {
  success: boolean
  state: RepoMapCanvasState
  error?: string
}

export interface RepoMapCanvasSetResult {
  success: boolean
  error?: string
}

export interface AgentDisposeResult {
  success: boolean
  error?: string
}

export interface TerminalCreateResult {
  success: boolean
  id?: string
  logPath?: string | null
  /** 实际启动的 shell 名称（用于终端标题） */
  shell?: string
  error?: string
}

export interface TerminalResult {
  success: boolean
  error?: string
}

/** 主进程运行中 PTY 的快照（供拆窗或回位时无缝接管当前 shell 与滚动历史） */
export interface TerminalSnapshotInfo {
  id: string
  workspaceDir: string
  cwd: string
  shell: string
  logPath: string | null
  replay: string
}

export interface TerminalListResult {
  success: boolean
  terminals?: TerminalSnapshotInfo[]
  error?: string
}

export interface PluginCommandInfo {
  id: string
  title: string
  description?: string
  pluginId: string
  pluginName: string
}

export interface PluginInfo {
  id: string
  name: string
  version?: string
  description?: string
  enabled: boolean
  commands: PluginCommandInfo[]
  error?: string
}

export interface PluginsListResult {
  success: boolean
  plugins: PluginInfo[]
  error?: string
}

export interface PluginCommandResult {
  success: boolean
  message?: string
  output?: string
  error?: string
}

export interface RecentWorkspacesResult {
  success: boolean
  workspaces: string[]
  error?: string
}

export interface DraftRecord {
  workspace: string
  path: string
  content: string
  updatedAt: number
}

export interface DraftResult {
  success: boolean
  error?: string
}

export interface DraftListResult {
  success: boolean
  drafts: DraftRecord[]
  error?: string
}

export type UpdateStatusKind =
  | 'unsupported'
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'not-available'
  | 'error'

export interface UpdateState {
  status: UpdateStatusKind
  currentVersion: string
  platform: string
  /** Windows / Linux 可自动下载并安装；macOS 需手动下载 */
  canAutoInstall: boolean
  version?: string
  percent?: number
  releaseNotes?: string
  message?: string
  checkedAt?: number
  downloadUrl?: string
}

export interface UpdateCheckResult {
  success: boolean
  state: UpdateState
  error?: string
}

export interface UpdateActionResult {
  success: boolean
  error?: string
}

export interface UpdateStateResult {
  success: boolean
  state: UpdateState
  error?: string
}

export interface UpdateNoticeResult {
  success: boolean
  notice?: { from: string; to: string } | null
  error?: string
}

export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
  arch: string
  appDir: string
  portable?: boolean
}

export interface AppInfoResult {
  success: boolean
  info: AppInfo
}

export interface AppActiveWorkResult {
  success: boolean
  terminal: boolean
}

export interface NotifyClickPayload {
  /** 通知目标视图；缺省为本地工作区，`'cloud'` 点击后切到云端视图 */
  target?: 'cloud'
  /** 云端多角色通知目标角色 ID（点击后切换到该角色） */
  roleId?: string
  /** 本地工作区会话才有 */
  workspaceDir: string | null
  sessionId: string
}

// ============================================================================
// 2. 通道映射单源真值表（Invoke / Event / Send）
// ============================================================================

/** ElectronAPI invoke 方法名 → 主进程 ipcMain.handle 通道名 */
export const IPC_INVOKE_CHANNELS = {
  // 文件系统与外部打开
  openDirectoryDialog: 'dialog:openDirectory',
  readFile: 'fs:readFile',
  createFile: 'fs:createFile',
  writeFile: 'fs:writeFile',
  openPathExternally: 'fs:openExternally',
  openExternalUrl: 'shell:openExternal',
  writeClipboardText: 'clipboard:writeText',
  listDirectory: 'fs:listDirectory',
  exists: 'fs:exists',
  stat: 'fs:stat',
  deletePath: 'fs:delete',
  renamePath: 'fs:rename',
  watchWorkspace: 'fs:watch',
  unwatchWorkspace: 'fs:unwatch',

  // 自动更新与应用信息
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateGetState: 'update:getState',
  updateOpenDownload: 'update:openDownload',
  consumeUpdateNotice: 'app:consumeUpdateNotice',
  appGetInfo: 'app:getInfo',
  appHasActiveWork: 'app:hasActiveWork',
  logRenderer: 'log:renderer',

  // 应用配置与数据目录
  getAppDir: 'app:getAppDir',
  openDataDir: 'app:openDataDir',
  getSettings: 'app:getSettings',
  saveSettings: 'app:saveSettings',
  getRecentWorkspaces: 'app:getRecentWorkspaces',
  addRecentWorkspace: 'app:addRecentWorkspace',

  // 窗口与辅助面板窗口
  minimizeWindow: 'window:minimize',
  toggleMaximizeWindow: 'window:toggleMaximize',
  closeWindow: 'window:close',
  isWindowMaximized: 'window:isMaximized',
  auxDetachAt: 'aux:detach-at',
  auxDragBegin: 'aux:drag-begin',
  auxWindowCommand: 'aux:window-command',
  auxWindowState: 'aux:window-state',
  panelDetach: 'panel:detach',
  panelDock: 'panel:dock',
  syncBroadcast: 'sync:broadcast',

  // 工作区、草稿、标签与仓库地图
  initWorkspace: 'workspace:init',
  disposeWorkspace: 'workspace:dispose',
  draftSave: 'draft:save',
  draftDelete: 'draft:delete',
  draftList: 'draft:list',
  draftClear: 'draft:clear',
  editorTabsGet: 'workspace:editorTabs:get',
  editorTabsSet: 'workspace:editorTabs:set',
  repoMapScan: 'repo-map:scan',
  repoMapDescribe: 'repo-map:describe',
  repoMapCanvasGet: 'repo-map:canvas:get',
  repoMapCanvasSet: 'repo-map:canvas:set',
  searchWorkspaceFiles: 'workspace:searchFiles',
  pickAttachments: 'attachment:pick',

  // Pi Agent
  agentInitialize: 'agent:initialize',
  agentHostInfo: 'agent:hostInfo',
  agentChat: 'agent:chat',
  agentAbort: 'agent:abort',
  agentDispose: 'agent:dispose',
  agentSessionsList: 'agent:sessions:list',
  agentSessionsOpen: 'agent:sessions:open',
  agentSessionsCreate: 'agent:sessions:create',
  agentSessionsClose: 'agent:sessions:close',
  agentSessionsRename: 'agent:sessions:rename',
  agentSessionsDelete: 'agent:sessions:delete',
  agentSessionsGetTabs: 'agent:sessions:getTabs',
  agentSessionsSetTabs: 'agent:sessions:setTabs',
  agentSteer: 'agent:steer',
  agentContextUsage: 'agent:context:usage',
  agentCompactContext: 'agent:context:compact',
  agentRewind: 'agent:rewind',
  agentBranchesList: 'agent:branches:list',
  agentBranchesSwitch: 'agent:branches:switch',
  agentSessionSettings: 'agent:session:settings',
  agentSessionSetPermission: 'agent:session:setPermission',
  agentSessionStats: 'agent:session:stats',
  agentModelCapabilities: 'agent:models:capabilities',
  agentPromptResources: 'agent:prompt-resources',
  agentPlanGet: 'agent:plan:get',
  agentPlanApprove: 'agent:plan:approve',
  agentPlanReject: 'agent:plan:reject',
  agentToolResultMeta: 'agent:tool-result:meta',
  agentToolResultChunk: 'agent:tool-result:chunk',
  agentToolResultImage: 'agent:tool-result:image',
  agentToolResultOpen: 'agent:tool-result:open',
  agentExportSession: 'agent:export-session',
  agentSessionSetModel: 'agent:session:setModel',
  agentSessionSetThinking: 'agent:session:setThinking',
  agentSessionsMetaGet: 'agent:sessions:meta:get',
  agentSessionsMetaSet: 'agent:sessions:meta:set',
  agentRespondApproval: 'agent:approval:respond',

  // 终端
  terminalCreate: 'terminal:create',
  terminalWrite: 'terminal:write',
  terminalResize: 'terminal:resize',
  terminalClose: 'terminal:close',
  terminalFlush: 'terminal:flush',
  terminalList: 'terminal:list',

  // Git 与 GitHub 认证
  gitRepoInfo: 'git:repoInfo',
  gitFetch: 'git:fetch',
  gitListWorktrees: 'git:listWorktrees',
  gitForgetWorktree: 'git:forgetWorktree',
  gitInstallWorktreeDeps: 'git:installWorktreeDeps',
  gitBranches: 'git:branches',
  gitStatus: 'git:status',
  gitSessionBinding: 'git:sessionBinding',
  gitBindWorktree: 'git:bindWorktree',
  gitReleaseSession: 'git:releaseSession',
  gitCleanupOrphans: 'git:cleanupOrphans',
  gitLog: 'git:log',
  gitCommitStats: 'git:commitStats',
  gitCreateBranch: 'git:createBranch',
  gitCommitDetail: 'git:commitDetail',
  gitDiff: 'git:diff',
  gitCheckout: 'git:checkout',
  gitMerge: 'git:merge',
  gitGithubTokenStatus: 'git:githubTokenStatus',
  githubAuthConfig: 'github:auth:config',
  githubAuthStart: 'github:auth:start',
  githubAuthStatus: 'github:auth:status',
  githubAuthLogout: 'github:auth:logout',
  githubAuthDeviceStart: 'github:auth:device:start',
  githubAuthDeviceCancel: 'github:auth:device:cancel',
  githubAuthDeviceOpen: 'github:auth:device:open',
  gitSetGithubToken: 'git:setGithubToken',
  gitPrStatus: 'git:prStatus',

  // 云端连接与云端记忆
  cloudLinkStatus: 'cloud:linkStatus',
  cloudTestConnection: 'cloud:testConnection',
  cloudPair: 'cloud:pair',
  cloudUnlink: 'cloud:unlink',
  cloudReconnect: 'cloud:reconnect',
  cloudRefreshWorkspaces: 'cloud:refreshWorkspaces',
  cloudListWorkspaces: 'cloud:listWorkspaces',
  cloudClientOpen: 'cloud:clientOpen',
  cloudClientClose: 'cloud:clientClose',
  cloudClientSend: 'cloud:clientSend',
  cloudClientState: 'cloud:clientState',
  cloudGetConfig: 'cloud:getConfig',
  cloudSaveConfig: 'cloud:saveConfig',
  cloudFetchModels: 'cloud:fetchModels',
  cloudAuthorizationsRevoke: 'cloud:authorizations:revoke',
  cloudGetMemoryData: 'cloud:getMemoryData',
  cloudAddMemory: 'cloud:addMemory',
  cloudUpdateMemory: 'cloud:updateMemory',
  cloudDeleteMemory: 'cloud:deleteMemory',
  cloudSaveDoc: 'cloud:saveDoc',
  cloudRunDream: 'cloud:runDream',
  cloudMcpList: 'cloud:mcp:list',
  cloudMcpSave: 'cloud:mcp:save',
  cloudMcpDelete: 'cloud:mcp:delete',
  cloudMcpTest: 'cloud:mcp:test',
  cloudSkillsList: 'cloud:skills:list',
  cloudSkillsGet: 'cloud:skills:get',
  cloudSkillsSave: 'cloud:skills:save',
  cloudSkillsReadFile: 'cloud:skills:readFile',
  cloudSkillsSaveFile: 'cloud:skills:saveFile',
  cloudSkillsDeleteFile: 'cloud:skills:deleteFile',
  cloudSkillsImportZip: 'cloud:skills:importZip',
  cloudSkillsDelete: 'cloud:skills:delete',
  cloudRuntimeRestart: 'cloud:runtime:restart',
  cloudWebSearchGet: 'cloud:webSearch:get',
  cloudWebSearchSave: 'cloud:webSearch:save',
  cloudSchedulesList: 'cloud:schedules:list',
  cloudSchedulesCreate: 'cloud:schedules:create',
  cloudSchedulesUpdate: 'cloud:schedules:update',
  cloudSchedulesDelete: 'cloud:schedules:delete',
  cloudSchedulesRunNow: 'cloud:schedules:runNow',
  cloudSchedulesRuns: 'cloud:schedules:runs',
  cloudAttachmentsUpload: 'cloud:attachments:upload',
  cloudAttachmentsDelete: 'cloud:attachments:delete',
  cloudAttachmentsOpen: 'cloud:attachments:open',
  cloudAttachmentsReveal: 'cloud:attachments:reveal',
  cloudAttachmentsThumbnail: 'cloud:attachments:thumbnail',
  cloudKnowledgeList: 'cloud:knowledge:list',
  cloudKnowledgeRead: 'cloud:knowledge:read',
  cloudKnowledgeUpdate: 'cloud:knowledge:update',
  cloudKnowledgeAddNote: 'cloud:knowledge:addNote',
  cloudKnowledgeUpload: 'cloud:knowledge:upload',
  cloudKnowledgeDelete: 'cloud:knowledge:delete',
  cloudKnowledgeSearch: 'cloud:knowledge:search',
  cloudApprovalsList: 'cloud:approvals:list',
  cloudApprovalsRespond: 'cloud:approvals:respond',
  cloudApprovalsSetPolicy: 'cloud:approvals:setPolicy',
  cloudApprovalsDeletePolicy: 'cloud:approvals:deletePolicy',
  cloudSubtasksList: 'cloud:subtasks:list',
  cloudSubtasksGet: 'cloud:subtasks:get',
  cloudSubtasksCancel: 'cloud:subtasks:cancel',
  cloudSessionStatus: 'cloud:session:status',
  cloudSessionHistory: 'cloud:session:history',
  cloudSessionCompact: 'cloud:session:compact',
  cloudSessionSetThinking: 'cloud:session:setThinking',
  cloudSessionExport: 'cloud:session:export',
  cloudNotificationsGet: 'cloud:notifications:get',
  cloudNotificationsSave: 'cloud:notifications:save',
  cloudNotificationsDeleteSub: 'cloud:notifications:deleteSub',
  cloudNotificationsTest: 'cloud:notifications:test',
  cloudRolesList: 'cloud:roles:list',
  cloudRolesCreate: 'cloud:roles:create',
  cloudRolesUpdate: 'cloud:roles:update',
  cloudRolesDelete: 'cloud:roles:delete',
  cloudRolesWizardTurn: 'cloud:roles:wizard:turn',
  cloudRolesWizardReset: 'cloud:roles:wizard:reset',
  cloudRolesLivingStateGet: 'cloud:roles:livingState:get',
  cloudRolesLivingStateSave: 'cloud:roles:livingState:save',
  cloudRolesDiaryList: 'cloud:roles:diary:list',
  cloudRolesDiarySave: 'cloud:roles:diary:save',
  cloudRolesDiaryDelete: 'cloud:roles:diary:delete',
  cloudRolesProactiveLogs: 'cloud:roles:proactiveLogs',
  cloudRolesProactiveCheck: 'cloud:roles:proactiveCheck',
  cloudEmbeddingGet: 'cloud:embedding:get',
  cloudEmbeddingSave: 'cloud:embedding:save',
  cloudEmbeddingWarmup: 'cloud:embedding:warmup',
  cloudEmbeddingUnload: 'cloud:embedding:unload',
  cloudVoiceGet: 'cloud:voice:get',
  cloudVoiceSave: 'cloud:voice:save',
  cloudVoiceTranscribe: 'cloud:voice:transcribe',
  cloudVoiceTts: 'cloud:voice:tts',
  cloudAttachmentsAudioUrl: 'cloud:attachments:audioUrl',
  cloudRolesReactionsList: 'cloud:roles:reactions:list',
  cloudRolesReactionsToggle: 'cloud:roles:reactions:toggle',

  // 工作台插件
  pluginsList: 'plugins:list',
  pluginsInvoke: 'plugins:invoke',
  pluginsReload: 'plugins:reload',
  pluginsSetEnabled: 'plugins:setEnabled',

  // 供应商与凭证
  providersList: 'providers:list',
  providersSetActive: 'providers:setActive',
  providersSetOverrides: 'providers:setOverrides',
  providersRefresh: 'providers:refresh',
  providersSetApiKey: 'providers:setApiKey',
  providersForget: 'providers:forget',
  providersLogin: 'providers:login',
  providersAuthAnswer: 'providers:authAnswer',
  providersCancelLogin: 'providers:cancelLogin',

  // 联网搜索
  webSearchGet: 'webSearch:get',
  webSearchSave: 'webSearch:save',

  // MCP 服务器管理
  mcpList: 'mcp:list',
  mcpSaveGlobal: 'mcp:saveGlobal',
  mcpDeleteGlobal: 'mcp:deleteGlobal',
  mcpSetGlobalEnabled: 'mcp:setGlobalEnabled',
  mcpSetProjectTrust: 'mcp:setProjectTrust',
  mcpTest: 'mcp:test',

  // 文档预览与扫描页渲染回传
  documentsPreview: 'documents:preview',
  documentRenderResult: 'documents:render-result',
} as const

/** ElectronAPI 事件订阅方法名 → 主进程 webContents.send 推送通道名 */
export const IPC_EVENT_CHANNELS = {
  onFsChanged: 'fs:changed',
  onUpdateStatus: 'update:status',
  onWindowMaximizedChange: 'window:maximized-changed',
  onAuxWindowClosed: 'aux:window-closed',
  onSyncState: 'sync:state',
  onAppBootExpanded: 'app:boot-expanded',
  onAgentStream: 'agent:stream',
  onAgentHostCrashed: 'agent:host-crashed',
  onAgentSessionTitle: 'agent:session-title',
  onNotifyClick: 'app:notify-click',
  onAgentApprovalRequest: 'agent:approval-request',
  onAgentApprovalResolved: 'agent:approval-resolved',
  onTerminalData: 'terminal:data',
  onTerminalExit: 'terminal:exit',
  onGitChanged: 'git:changed',
  onGitWorktreeDeps: 'git:worktree-deps',
  onGithubAuthComplete: 'github:auth:complete',
  onGithubAuthDeviceEvent: 'github:auth:device:event',
  onAgentSessionRootChanged: 'agent:session-root-changed',
  onCloudState: 'cloud:state',
  onCloudClientFrame: 'cloud:client-frame',
  onCloudClientState: 'cloud:client-state',
  onPluginsChanged: 'plugins:changed',
  onProvidersAuthEvent: 'providers:auth-event',
  onDocumentRenderRequest: 'documents:render-request',
} as const

/** 单向通知（ipcRenderer.send → ipcMain.on）通道名 */
export const IPC_SEND_CHANNELS = {
  appBootReady: 'app:boot-ready',
} as const

export type IpcInvokeMethod = keyof typeof IPC_INVOKE_CHANNELS
export type IpcInvokeChannel = (typeof IPC_INVOKE_CHANNELS)[IpcInvokeMethod]
export type IpcEventMethod = keyof typeof IPC_EVENT_CHANNELS
export type IpcEventChannel = (typeof IPC_EVENT_CHANNELS)[IpcEventMethod]
export type IpcSendMethod = keyof typeof IPC_SEND_CHANNELS
export type IpcSendChannel = (typeof IPC_SEND_CHANNELS)[IpcSendMethod]

// ============================================================================
// 3. 强类型 Invoke / Event 契约映射
// ============================================================================

export interface IpcInvokeContract {
  // 文件系统与外部打开
  'dialog:openDirectory': { args: []; result: OpenDirectoryResult }
  'fs:readFile': { args: [path: string]; result: ReadFileResult }
  'fs:createFile': { args: [filePath: string]; result: CreateFileResult }
  'fs:writeFile': { args: [path: string, content: string]; result: WriteFileResult }
  'fs:openExternally': { args: [path: string]; result: WorkspaceResult }
  'shell:openExternal': { args: [url: string]; result: WorkspaceResult }
  'clipboard:writeText': { args: [text: string]; result: { success: boolean; error?: string } }
  'fs:listDirectory': { args: [path: string]; result: ListDirectoryResult }
  'fs:exists': { args: [path: string]; result: ExistsResult }
  'fs:stat': { args: [path: string]; result: StatResult }
  'fs:delete': { args: [path: string]; result: WorkspaceResult }
  'fs:rename': { args: [oldPath: string, newPath: string]; result: WorkspaceResult }
  'fs:watch': { args: [workspacePath: string]; result: WorkspaceResult }
  'fs:unwatch': { args: [workspacePath?: string]; result: WorkspaceResult }

  // 自动更新与应用信息
  'update:check': { args: []; result: UpdateCheckResult }
  'update:download': { args: []; result: UpdateActionResult }
  'update:install': { args: []; result: UpdateActionResult }
  'update:getState': { args: []; result: UpdateStateResult }
  'update:openDownload': { args: []; result: UpdateActionResult }
  'app:consumeUpdateNotice': { args: []; result: UpdateNoticeResult }
  'app:getInfo': { args: []; result: AppInfoResult }
  'app:hasActiveWork': { args: []; result: AppActiveWorkResult }
  'log:renderer': { args: [level: string, args: unknown[]]; result: { success: boolean } }

  // 应用配置与数据目录
  'app:getAppDir': { args: []; result: GetAppDirResult }
  'app:openDataDir': { args: []; result: { success: boolean; error?: string } }
  'app:getSettings': { args: []; result: GetSettingsResult }
  'app:saveSettings': { args: [settings: Record<string, unknown>]; result: SaveSettingsResult }
  'app:getRecentWorkspaces': { args: []; result: RecentWorkspacesResult }
  'app:addRecentWorkspace': { args: [workspacePath: string]; result: RecentWorkspacesResult }

  // 窗口与辅助面板窗口
  'window:minimize': { args: []; result: { success: boolean } }
  'window:toggleMaximize': { args: []; result: { success: boolean; maximized: boolean } }
  'window:close': { args: []; result: { success: boolean } }
  'window:isMaximized': { args: []; result: { success: boolean; maximized: boolean } }
  'aux:detach-at': { args: []; result: AuxDetachResult }
  'aux:drag-begin': { args: []; result: { success: boolean } }
  'aux:window-command': { args: [host: string, command: WindowCommand]; result: AuxWindowCommandResult }
  'aux:window-state': { args: [host: string]; result: AuxWindowCommandResult }
  'panel:detach': { args: [options: PanelDetachRequest]; result: PanelDetachResult }
  'panel:dock': { args: [hostId: string]; result: PanelDockResult }
  'sync:broadcast': { args: [message: WindowSyncMessage]; result: { success: boolean; error?: string } }

  // 工作区、草稿、标签与仓库地图
  'workspace:init': { args: [workspacePath: string]; result: WorkspaceResult }
  'workspace:dispose': { args: [workspacePath: string]; result: WorkspaceResult }
  'draft:save': { args: [workspacePath: string, filePath: string, content: string]; result: DraftResult }
  'draft:delete': { args: [workspacePath: string, filePath: string]; result: DraftResult }
  'draft:list': { args: [workspacePath: string]; result: DraftListResult }
  'draft:clear': { args: [workspacePath: string]; result: DraftResult }
  'workspace:editorTabs:get': { args: [workspacePath: string]; result: EditorTabsResult }
  'workspace:editorTabs:set': { args: [workspacePath: string, tabs: EditorTabs]; result: WorkspaceResult }
  'repo-map:scan': { args: [workspacePath: string, options?: RepoMapScanOptions]; result: RepoMapResult }
  'repo-map:describe': { args: [workspacePath: string, paths: string[]]; result: RepoMapResult }
  'repo-map:canvas:get': { args: [workspacePath: string]; result: RepoMapCanvasGetResult }
  'repo-map:canvas:set': {
    args: [workspacePath: string, state: RepoMapCanvasState]
    result: RepoMapCanvasSetResult
  }
  'workspace:searchFiles': {
    args: [workspaceDir: string, query: string, limit?: number]
    result: { success: boolean; files?: string[]; error?: string }
  }
  'attachment:pick': { args: []; result: AttachmentPickResult }

  // Pi Agent
  'agent:initialize': { args: [config: AgentInitConfig]; result: AgentInitResult }
  'agent:hostInfo': { args: [workspaceDir: string]; result: AgentHostInfoResult }
  'agent:chat': {
    args: [
      message: string,
      requestId?: string,
      workspaceDir?: string,
      sessionId?: string,
      images?: AgentImagePayload[],
    ]
    result: AgentChatResult
  }
  'agent:abort': { args: [workspaceDir?: string, sessionId?: string]; result: AgentDisposeResult }
  'agent:dispose': { args: [workspaceDir?: string]; result: AgentDisposeResult }
  'agent:sessions:list': { args: [workspaceDir: string]; result: SessionListResult }
  'agent:sessions:open': { args: [workspaceDir: string, sessionId?: string]; result: SessionOpenResult }
  'agent:sessions:create': { args: [workspaceDir: string, root?: string]; result: SessionOpenResult }
  'agent:sessions:close': { args: [workspaceDir: string, sessionId: string]; result: AgentDisposeResult }
  'agent:sessions:rename': {
    args: [workspaceDir: string, sessionId: string, name: string]
    result: AgentDisposeResult
  }
  'agent:sessions:delete': { args: [workspaceDir: string, sessionId: string]; result: AgentDisposeResult }
  'agent:sessions:getTabs': { args: [workspaceDir: string]; result: SessionTabsResult }
  'agent:sessions:setTabs': { args: [workspaceDir: string, tabs: SessionTabs]; result: AgentDisposeResult }
  'agent:steer': {
    args: [workspaceDir: string, sessionId: string, message: string, images?: AgentImagePayload[]]
    result: { success: boolean; error?: string }
  }
  'agent:context:usage': {
    args: [workspaceDir: string, sessionId: string]
    result: { success: boolean; usage?: ContextUsageInfo; error?: string }
  }
  'agent:context:compact': {
    args: [workspaceDir: string, sessionId: string]
    result: {
      success: boolean
      tokensBefore?: number
      estimatedTokensAfter?: number
      entryId?: string
      timestamp?: number
      error?: string
    }
  }
  'agent:rewind': {
    args: [workspaceDir: string, sessionId: string, newText?: string]
    result: {
      success: boolean
      text?: string
      context?: MessageContext
      error?: string
    }
  }
  'agent:branches:list': {
    args: [workspaceDir: string, sessionId: string]
    result: { success: boolean; groups?: ConversationBranchGroup[]; error?: string }
  }
  'agent:branches:switch': {
    args: [workspaceDir: string, sessionId: string, entryId: string]
    result: { success: boolean; history?: AgentHistoryResult['history']; error?: string }
  }
  'agent:session:settings': {
    args: [workspaceDir: string, sessionId: string]
    result: {
      success: boolean
      modelId?: string
      thinkingLevel?: string
      permission?: SessionPermission
      error?: string
    }
  }
  'agent:session:setPermission': {
    args: [workspaceDir: string, sessionId: string, permission: SessionPermission]
    result: { success: boolean; permission?: SessionPermission; error?: string }
  }
  'agent:session:stats': {
    args: [workspaceDir: string, sessionId: string]
    result: { success: boolean; stats?: SessionStatsInfo; error?: string }
  }
  'agent:models:capabilities': {
    args: [workspaceDir: string]
    result: { success: boolean; models?: ModelCapabilityInfo[]; selected?: string; error?: string }
  }
  'agent:prompt-resources': {
    args: [workspaceDir: string, sessionId: string]
    result: {
      success: boolean
      templates?: PromptTemplateInfo[]
      skills?: SkillInfo[]
      error?: string
    }
  }
  'agent:plan:get': {
    args: [workspaceDir: string, sessionId: string]
    result: { success: boolean; plan?: StructuredPlan | null; error?: string }
  }
  'agent:plan:approve': {
    args: [workspaceDir: string, sessionId: string, planId: string, targetMode: 'ask' | 'auto']
    result: {
      success: boolean
      plan?: StructuredPlan
      permission?: SessionPermission
      error?: string
    }
  }
  'agent:plan:reject': {
    args: [workspaceDir: string, sessionId: string, planId: string]
    result: { success: boolean; plan?: StructuredPlan; error?: string }
  }
  'agent:tool-result:meta': {
    args: [workspaceDir: string, sessionId: string, toolCallId: string]
    result: { success: boolean; meta?: ToolResultMeta; error?: string }
  }
  'agent:tool-result:chunk': {
    args: [
      workspaceDir: string,
      sessionId: string,
      toolCallId: string,
      offset?: number,
      limit?: number,
    ]
    result: {
      success: boolean
      text?: string
      offset?: number
      nextOffset?: number
      chars?: number
      done?: boolean
      error?: string
    }
  }
  'agent:tool-result:image': {
    args: [workspaceDir: string, sessionId: string, toolCallId: string, index?: number]
    result: { success: boolean; data?: string; mimeType?: string; error?: string }
  }
  'agent:tool-result:open': {
    args: [workspaceDir: string, sessionId: string, toolCallId: string]
    result: { success: boolean; path?: string; error?: string }
  }
  'agent:export-session': {
    args: [
      workspaceDir: string,
      sessionId: string,
      format: ExportSessionFormat,
      language?: 'zh' | 'en',
    ]
    result: { success: boolean; path?: string; canceled?: boolean; error?: string }
  }
  'agent:session:setModel': {
    args: [workspaceDir: string, sessionId: string, modelId: string]
    result: { success: boolean; error?: string }
  }
  'agent:session:setThinking': {
    args: [workspaceDir: string, sessionId: string, level: string]
    result: { success: boolean; error?: string }
  }
  'agent:sessions:meta:get': {
    args: [workspaceDir: string]
    result: { success: boolean; meta?: SessionMeta; error?: string }
  }
  'agent:sessions:meta:set': {
    args: [workspaceDir: string, meta: SessionMeta]
    result: { success: boolean; error?: string }
  }
  'agent:approval:respond': {
    args: [requestId: string, decision: ApprovalDecision]
    result: { success: boolean; error?: string }
  }

  // 终端
  'terminal:create': {
    args: [workspaceDir: string, cols: number, rows: number, cwd?: string]
    result: TerminalCreateResult
  }
  'terminal:write': { args: [id: string, data: string]; result: TerminalResult }
  'terminal:resize': { args: [id: string, cols: number, rows: number]; result: TerminalResult }
  'terminal:close': { args: [id: string]; result: TerminalResult }
  'terminal:flush': { args: [id: string]; result: TerminalResult }
  'terminal:list': { args: [workspaceDir: string]; result: TerminalListResult }

  // Git 与 GitHub 认证
  'git:repoInfo': {
    args: [workspaceDir: string]
    result: {
      success: boolean
      repo?: GitRepoInfo | null
      worktrees?: GitWorktreeView[]
      error?: string
    }
  }
  'git:fetch': { args: [workspaceDir: string, options?: { force?: boolean }]; result: GitFetchResult }
  'git:listWorktrees': {
    args: [workspaceDir: string, activeSessionId?: string]
    result: { success: boolean; worktrees?: GitWorktreeView[]; error?: string }
  }
  'git:forgetWorktree': {
    args: [workspaceDir: string, id: string, activeSessionId?: string]
    result: { success: boolean; worktrees?: GitWorktreeView[]; error?: string }
  }
  'git:installWorktreeDeps': {
    args: [workspaceDir: string, id: string]
    result: { success: boolean; deps?: GitWorktreeDepsStatus; error?: string }
  }
  'git:branches': {
    args: [workspaceDir: string]
    result: { success: boolean; branches?: GitBranchInfo[]; error?: string }
  }
  'git:status': {
    args: [workspaceDir: string, worktreePath?: string]
    result: { success: boolean; status?: GitStatusInfo; error?: string }
  }
  'git:sessionBinding': {
    args: [workspaceDir: string, sessionId: string]
    result: { success: boolean; binding?: GitSessionBinding; error?: string }
  }
  'git:bindWorktree': {
    args: [workspaceDir: string, sessionId: string, target: string, base?: string]
    result: {
      success: boolean
      worktree?: GitWorktreeView
      sharedWith?: number
      switched?: { success: boolean; scheduled?: boolean; error?: string }
      error?: string
    }
  }
  'git:releaseSession': {
    args: [workspaceDir: string, sessionId: string]
    result: {
      success: boolean
      removed?: boolean
      dirty?: boolean
      worktreePath?: string
      error?: string
    }
  }
  'git:cleanupOrphans': {
    args: [workspaceDir: string]
    result: {
      success: boolean
      removed?: string[]
      dirty?: string[]
      external?: string[]
      error?: string
    }
  }
  'git:log': {
    args: [workspaceDir: string, limit?: number, branch?: string, all?: boolean]
    result: { success: boolean; commits?: GitCommitInfo[]; error?: string }
  }
  'git:commitStats': {
    args: [workspaceDir: string, limit?: number, branch?: string, all?: boolean]
    result: { success: boolean; stats?: Record<string, GitCommitStats>; error?: string }
  }
  'git:createBranch': {
    args: [workspaceDir: string, sha: string, name: string]
    result: { success: boolean; error?: string }
  }
  'git:commitDetail': {
    args: [workspaceDir: string, sha: string]
    result: { success: boolean; detail?: GitCommitDetail; error?: string }
  }
  'git:diff': {
    args: [workspaceDir: string, from: string, to: string]
    result: { success: boolean; patch?: string; error?: string }
  }
  'git:checkout': {
    args: [workspaceDir: string, worktreePath: string, branch: string]
    result: { success: boolean; error?: string }
  }
  'git:merge': {
    args: [workspaceDir: string, worktreePath: string, branch: string, strategy?: 'merge' | 'squash' | 'rebase']
    result: { success: boolean; error?: string }
  }
  'git:githubTokenStatus': { args: []; result: { success: boolean; configured?: boolean } }
  'github:auth:config': { args: []; result: GithubAuthConfigResult }
  'github:auth:start': { args: []; result: GithubAuthStartResult }
  'github:auth:status': { args: []; result: GithubAuthStatusResult }
  'github:auth:logout': { args: []; result: { success: boolean; error?: string } }
  'github:auth:device:start': { args: []; result: GithubDeviceLoginStartResult }
  'github:auth:device:cancel': { args: []; result: { success: boolean; cancelled?: boolean } }
  'github:auth:device:open': { args: []; result: { success: boolean } }
  'git:setGithubToken': { args: [token: string]; result: { success: boolean; error?: string } }
  'git:prStatus': {
    args: [workspaceDir: string, worktreePath?: string]
    result: { success: boolean; status?: GithubPrStatus; error?: string }
  }

  // 云端连接与云端记忆
  'cloud:linkStatus': { args: []; result: CloudLinkStatusResult }
  'cloud:testConnection': {
    args: [baseUrl: string]
    result: {
      success: boolean
      version?: string
      ready?: boolean
      latencyMs?: number
      error?: string
    }
  }
  'cloud:pair': { args: [input: CloudPairInput]; result: CloudPairResult }
  'cloud:unlink': { args: []; result: { success: boolean; error?: string } }
  'cloud:reconnect': { args: []; result: { success: boolean; state?: CloudDeviceState; error?: string } }
  'cloud:refreshWorkspaces': {
    args: []
    result: { success: boolean; workspaces?: CloudWorkspaceEntry[]; error?: string }
  }
  'cloud:listWorkspaces': { args: []; result: { success: boolean; workspaces: CloudWorkspaceEntry[] } }
  'cloud:clientOpen': { args: []; result: { success: boolean; state: CloudClientState; error?: string } }
  'cloud:clientClose': { args: []; result: { success: boolean } }
  'cloud:clientSend': { args: [frame: CloudClientOutgoingFrame]; result: { success: boolean; error?: string } }
  'cloud:clientState': { args: []; result: { success: boolean; state: CloudClientState } }
  'cloud:getConfig': { args: []; result: CloudConfigResult }
  'cloud:saveConfig': {
    args: [config: CloudConfigInput]
    result: {
      success: boolean
      result?: {
        ok?: boolean
        apiKeyMasked?: string
        reusedCredential?: boolean
        takesEffect?: string
        warning?: string
      }
      error?: string
    }
  }
  'cloud:fetchModels': {
    args: [input: { providerId: string }]
    result: { success: boolean; models: string[]; catalog?: CloudCatalogModel[]; error?: string }
  }
  'cloud:authorizations:revoke': {
    args: [id: string]
    result: { success: boolean; error?: string }
  }
  'cloud:getMemoryData': {
    args: [roleId?: string]
    result: {
      success: boolean
      memories?: CloudMemoryItemContract[]
      docs?: CloudDocItemContract[]
      dreams?: CloudDreamItemContract[]
      error?: string
    }
  }
  'cloud:addMemory': {
    args: [
      input: {
        kind?: string
        content: string
        tags?: string[]
        pinned?: boolean
        roleId?: string | null
        eventAt?: number | null
        expiresAt?: number | null
        salience?: number
      },
    ]
    result: { success: boolean; memory?: CloudMemoryItemContract; error?: string }
  }
  'cloud:updateMemory': {
    args: [
      input: {
        id: string
        kind?: string
        content?: string
        tags?: string[]
        pinned?: boolean
        roleId?: string | null
        eventAt?: number | null
        expiresAt?: number | null
        salience?: number
      },
    ]
    result: { success: boolean; memory?: CloudMemoryItemContract; error?: string }
  }
  'cloud:deleteMemory': { args: [id: string]; result: { success: boolean; error?: string } }
  'cloud:saveDoc': {
    args: [input: { name: CloudDocNameContract; content: string; roleId?: string }]
    result: { success: boolean; doc?: CloudDocItemContract; error?: string }
  }
  'cloud:runDream': {
    args: [roleId?: string | null]
    result: { success: boolean; dream?: CloudDreamItemContract | null; error?: string }
  }
  'cloud:mcp:list': { args: []; result: CloudMcpListResult }
  'cloud:mcp:save': { args: [input: McpServerSaveInput]; result: CloudMcpSaveResult }
  'cloud:mcp:delete': { args: [id: string]; result: CloudMcpDeleteResult }
  'cloud:mcp:test': { args: [payload: CloudMcpTestInput]; result: CloudMcpTestResult }
  'cloud:skills:list': { args: []; result: CloudSkillsListResult }
  'cloud:skills:get': { args: [id: string]; result: CloudSkillsGetResult }
  'cloud:skills:save': { args: [input: CloudSkillsSaveInput]; result: CloudSkillsSaveResult }
  'cloud:skills:readFile': {
    args: [input: CloudSkillsReadFileInput]
    result: CloudSkillsReadFileResult
  }
  'cloud:skills:saveFile': {
    args: [input: CloudSkillsSaveFileInput]
    result: CloudSkillsSaveFileResult
  }
  'cloud:skills:deleteFile': {
    args: [input: CloudSkillsDeleteFileInput]
    result: CloudSkillsDeleteFileResult
  }
  'cloud:skills:importZip': {
    args: [input: CloudSkillsImportZipInput]
    result: CloudSkillsImportZipResult
  }
  'cloud:skills:delete': { args: [id: string]; result: CloudSkillsDeleteResult }
  'cloud:runtime:restart': { args: []; result: CloudRuntimeRestartResult }
  'cloud:webSearch:get': { args: []; result: CloudWebSearchGetResult }
  'cloud:webSearch:save': { args: [input: CloudWebSearchSaveInput]; result: CloudWebSearchSaveResult }
  'cloud:schedules:list': {
    args: []
    result: {
      success: boolean
      schedules: CloudScheduleItemContract[]
      runs?: CloudScheduleRunItemContract[]
      error?: string
    }
  }
  'cloud:schedules:create': {
    args: [input: CloudScheduleCreateInputContract]
    result: { success: boolean; schedule?: CloudScheduleItemContract; error?: string }
  }
  'cloud:schedules:update': {
    args: [input: CloudScheduleUpdateInputContract]
    result: { success: boolean; schedule?: CloudScheduleItemContract; error?: string }
  }
  'cloud:schedules:delete': { args: [id: string]; result: { success: boolean; error?: string } }
  'cloud:schedules:runNow': {
    args: [id: string]
    result: { success: boolean; run?: CloudScheduleRunItemContract; error?: string }
  }
  'cloud:schedules:runs': {
    args: [scheduleId?: string]
    result: { success: boolean; runs: CloudScheduleRunItemContract[]; error?: string }
  }
  'cloud:attachments:upload': {
    args: [input: CloudAttachmentUploadInputContract]
    result: { success: boolean; attachment?: CloudAttachmentItemContract; error?: string }
  }
  'cloud:attachments:delete': {
    args: [id: string]
    result: { success: boolean; error?: string }
  }
  'cloud:attachments:open': {
    args: [input: { id: string; filename?: string; allowDangerous?: boolean }]
    result: {
      success: boolean
      path?: string
      blocked?: boolean
      riskReason?: string
      filename?: string
      sizeBytes?: number
      sha256?: string
      inspectableText?: string
      error?: string
    }
  }
  'cloud:attachments:reveal': {
    args: [filePath: string]
    result: { success: boolean; error?: string }
  }
  'cloud:attachments:thumbnail': {
    args: [id: string]
    result: { success: boolean; dataUrl?: string; error?: string }
  }
  'cloud:knowledge:list': {
    args: []
    result: { success: boolean; docs: CloudKnowledgeDocItemContract[]; error?: string }
  }
  'cloud:knowledge:read': {
    args: [id: string]
    result: {
      success: boolean
      doc?: CloudKnowledgeDocItemContract
      content?: string
      error?: string
    }
  }
  'cloud:knowledge:update': {
    args: [input: CloudKnowledgeUpdateInputContract]
    result: { success: boolean; doc?: CloudKnowledgeDocItemContract; error?: string }
  }
  'cloud:knowledge:addNote': {
    args: [input: CloudKnowledgeAddNoteInputContract]
    result: {
      success: boolean
      doc?: CloudKnowledgeDocItemContract
      deduplicated?: boolean
      error?: string
    }
  }
  'cloud:knowledge:upload': {
    args: [input: CloudKnowledgeUploadInputContract]
    result: {
      success: boolean
      doc?: CloudKnowledgeDocItemContract
      deduplicated?: boolean
      error?: string
    }
  }
  'cloud:knowledge:delete': { args: [id: string]; result: { success: boolean; error?: string } }
  'cloud:knowledge:search': {
    args: [input: { query: string; tag?: string; limit?: number }]
    result: { success: boolean; hits: CloudKnowledgeSearchHitContract[]; error?: string }
  }
  'cloud:approvals:list': {
    args: []
    result: {
      success: boolean
      pending: CloudPendingApprovalContract[]
      policies: CloudToolApprovalPolicyItemContract[]
      error?: string
    }
  }
  'cloud:approvals:respond': {
    args: [input: { requestId: string; action: CloudToolApprovalActionContract; reason?: string }]
    result: { success: boolean; error?: string }
  }
  'cloud:approvals:setPolicy': {
    args: [input: { toolName: string; policy: CloudToolApprovalPolicyContract }]
    result: { success: boolean; policy?: CloudToolApprovalPolicyItemContract; error?: string }
  }
  'cloud:approvals:deletePolicy': {
    args: [toolName: string]
    result: { success: boolean; error?: string }
  }
  'cloud:subtasks:list': {
    args: [limit?: number]
    result: { success: boolean; runs: CloudSubagentRunItemContract[]; error?: string }
  }
  'cloud:subtasks:get': {
    args: [runId: string]
    result: { success: boolean; run?: CloudSubagentRunItemContract; error?: string }
  }
  'cloud:subtasks:cancel': {
    args: [runId: string]
    result: { success: boolean; error?: string }
  }
  'cloud:session:status': {
    args: [roleId?: string]
    result: { success: boolean; status?: CloudSessionStatusContract; error?: string }
  }
  'cloud:session:history': {
    args: [input?: CloudSessionHistoryInputContract]
    result: { success: boolean; page?: CloudSessionHistoryPageContract; error?: string }
  }
  'cloud:session:compact': {
    args: [roleId?: string]
    result: {
      success: boolean
      tokensBefore?: number
      estimatedTokensAfter?: number
      error?: string
    }
  }
  'cloud:session:setThinking': {
    args: [level: string, roleId?: string]
    result: { success: boolean; thinkingLevel?: string; error?: string }
  }
  'cloud:session:export': {
    args: [language?: 'zh' | 'en', roleId?: string]
    result: {
      success: boolean
      title?: string
      filename?: string
      content?: string
      error?: string
    }
  }
  'cloud:notifications:get': {
    args: []
    result: { success: boolean; config?: CloudNotificationConfigContract; error?: string }
  }
  'cloud:notifications:save': {
    args: [prefs: CloudNotificationPrefsInputContract]
    result: { success: boolean; prefs?: CloudNotificationPrefsContract; error?: string }
  }
  'cloud:notifications:deleteSub': {
    args: [id: string]
    result: { success: boolean; error?: string }
  }
  'cloud:notifications:test': {
    args: [subscriptionId?: string]
    result: { success: boolean; result?: CloudNotificationTestResultContract; error?: string }
  }
  'cloud:roles:list': {
    args: [options?: { includeArchived?: boolean }]
    result: {
      success: boolean
      roles: CloudRoleDetailContract[]
      templates: CloudRoleTemplateContract[]
      error?: string
    }
  }
  'cloud:roles:create': {
    args: [input: CloudRoleSaveInputContract]
    result: { success: boolean; role?: CloudRoleDetailContract; error?: string }
  }
  'cloud:roles:update': {
    args: [input: Partial<CloudRoleSaveInputContract> & { id: string }]
    result: { success: boolean; role?: CloudRoleDetailContract; error?: string }
  }
  'cloud:roles:delete': {
    args: [input: { id: string; deleteMemories?: boolean }]
    result: { success: boolean; error?: string }
  }
  'cloud:roles:wizard:turn': {
    args: [input: CloudRoleWizardTurnInputContract]
    result: CloudRoleWizardTurnResultContract
  }
  'cloud:roles:wizard:reset': {
    args: [wizardId: string]
    result: { success: boolean; error?: string }
  }
  'cloud:roles:livingState:get': {
    args: [roleId: string]
    result: { success: boolean; livingState?: CloudRoleLivingStateContract | null; error?: string }
  }
  'cloud:roles:livingState:save': {
    args: [
      input: {
        roleId: string
        summary: string
        moodHint: string
        openThreads: CloudRoleOpenThreadContract[]
      },
    ]
    result: { success: boolean; livingState?: CloudRoleLivingStateContract | null; error?: string }
  }
  'cloud:roles:diary:list': {
    args: [roleId: string, limit?: number]
    result: { success: boolean; entries: CloudRoleDiaryContract[]; error?: string }
  }
  'cloud:roles:diary:save': {
    args: [input: { roleId: string; dateKey: string; content: string; mood?: string | null }]
    result: { success: boolean; entry?: CloudRoleDiaryContract; error?: string }
  }
  'cloud:roles:diary:delete': {
    args: [input: { roleId: string; entryId: string }]
    result: { success: boolean; error?: string }
  }
  'cloud:roles:proactiveLogs': {
    args: [roleId: string, limit?: number]
    result: { success: boolean; logs: CloudProactiveLogContract[]; error?: string }
  }
  'cloud:roles:proactiveCheck': {
    args: [roleId: string]
    result: { success: boolean; result?: unknown; error?: string }
  }
  'cloud:embedding:get': {
    args: []
    result: { success: boolean; config?: CloudEmbeddingStatusContract; error?: string }
  }
  'cloud:embedding:save': {
    args: [input: CloudEmbeddingSaveInputContract]
    result: { success: boolean; config?: CloudEmbeddingStatusContract; error?: string }
  }
  'cloud:embedding:warmup': {
    args: []
    result: {
      success: boolean
      status?: CloudEmbeddingStatusContract
      indexed?: number
      error?: string
    }
  }
  'cloud:embedding:unload': {
    args: []
    result: { success: boolean; config?: CloudEmbeddingStatusContract; error?: string }
  }
  'cloud:voice:get': {
    args: []
    result: { success: boolean; config?: CloudVoiceConfigViewContract; error?: string }
  }
  'cloud:voice:save': {
    args: [input: CloudVoiceSaveInputContract]
    result: { success: boolean; config?: CloudVoiceConfigViewContract; error?: string }
  }
  'cloud:voice:transcribe': {
    args: [attachmentId: string, force?: boolean]
    result: { success: boolean; transcript?: string; error?: string }
  }
  'cloud:voice:tts': {
    args: [input: { text: string; roleId?: string; voiceId?: string; speed?: number }]
    result: {
      success: boolean
      audioBase64?: string
      mimeType?: string
      cached?: boolean
      error?: string
    }
  }
  'cloud:attachments:audioUrl': {
    args: [id: string]
    result: { success: boolean; dataUrl?: string; error?: string }
  }
  'cloud:roles:reactions:list': {
    args: [roleId: string]
    result: { success: boolean; reactions: CloudMessageReactionContract[]; error?: string }
  }
  'cloud:roles:reactions:toggle': {
    args: [input: { roleId: string; messageId: string; reactionKey: string }]
    result: { success: boolean; reactions?: string[]; error?: string }
  }

  // 工作台插件
  'plugins:list': { args: [workspaceDir: string]; result: PluginsListResult }
  'plugins:invoke': {
    args: [workspaceDir: string, commandId: string, args?: unknown]
    result: PluginCommandResult
  }
  'plugins:reload': { args: [workspaceDir: string]; result: PluginsListResult }
  'plugins:setEnabled': {
    args: [workspaceDir: string, pluginId: string, enabled: boolean]
    result: PluginsListResult
  }

  // 供应商与凭证
  'providers:list': { args: []; result: ProvidersListResult }
  'providers:setActive': {
    args: [providerId: string, modelId?: string]
    result: { success: boolean; error?: string }
  }
  'providers:setOverrides': {
    args: [providerId: string, modelId: string, overrides: ProviderModelOverrides]
    result: {
      success: boolean
      error?: string
      effective?: ProviderModelLimits
      /** true：正在跑的会话会在轮次边界才用新上限（D23） */
      pending?: boolean
    }
  }
  'providers:refresh': {
    args: [force?: boolean]
    result: {
      success: boolean
      added: number
      removed: number
      checkedAt: number
      error?: string
    }
  }
  'providers:setApiKey': {
    args: [providerId: string, apiKey: string]
    result: { success: boolean; error?: string }
  }
  'providers:forget': { args: [providerId: string]; result: { success: boolean } }
  'providers:login': {
    args: [providerId: string, type: ProviderAuthMethod]
    result: { success: boolean; error?: string }
  }
  'providers:authAnswer': { args: [requestId: string, value: string]; result: { ok: boolean } }
  'providers:cancelLogin': { args: [providerId: string]; result: { ok: boolean } }

  // 联网搜索
  'webSearch:get': { args: []; result: WebSearchGetResult }
  'webSearch:save': { args: [config: WebSearchConfig]; result: WebSearchSaveResult }

  // MCP 服务器管理
  'mcp:list': { args: [workspaceDir?: string]; result: McpListResult }
  'mcp:saveGlobal': { args: [input: McpServerSaveInput]; result: McpSaveGlobalResult }
  'mcp:deleteGlobal': { args: [id: string]; result: McpDeleteGlobalResult }
  'mcp:setGlobalEnabled': { args: [id: string, enabled: boolean]; result: McpSetEnabledResult }
  'mcp:setProjectTrust': {
    args: [workspaceDir: string, serverId: string, enabled: boolean]
    result: McpSetEnabledResult
  }
  'mcp:test': { args: [request: McpTestRequest]; result: McpTestCallResult }

  // 文档预览与扫描页渲染回传
  'documents:preview': { args: [path: string]; result: DocumentPreviewResult }
  'documents:render-result': {
    args: [payload: DocumentRenderResultPayload]
    result: { success: boolean }
  }
}

export interface IpcEventContract {
  'fs:changed': { payload: { type: string; path: string } }
  'update:status': { payload: UpdateState }
  'window:maximized-changed': { payload: WindowMaximizedState }
  'aux:window-closed': { payload: string }
  'sync:state': { payload: WindowSyncMessage }
  'app:boot-expanded': { payload: void }
  'agent:stream': { payload: AgentStreamPayload }
  'agent:host-crashed': { payload: AgentHostCrashedPayload }
  'agent:session-title': { payload: { workspaceDir: string; sessionId: string; title: string } }
  'app:notify-click': { payload: NotifyClickPayload }
  'agent:approval-request': { payload: ApprovalRequestPayload }
  'agent:approval-resolved': {
    payload: {
      requestId: string
      workspaceDir: string
      sessionId: string
      decision: ApprovalDecision
    }
  }
  'terminal:data': { payload: { id: string; data: string } }
  'terminal:exit': { payload: { id: string; exitCode: number } }
  'git:changed': { payload: GitChangedPayload }
  'git:worktree-deps': { payload: GitWorktreeDepsPayload }
  'github:auth:complete': { payload: GithubAuthCompletePayload }
  'github:auth:device:event': { payload: GithubDeviceLoginEvent }
  'agent:session-root-changed': { payload: { workspaceDir: string; sessionId: string; root: string } }
  'cloud:state': { payload: CloudDeviceState }
  'cloud:client-frame': { payload: unknown }
  'cloud:client-state': { payload: CloudClientState }
  'plugins:changed': { payload: { workspaceDir: string } }
  'providers:auth-event': { payload: ProviderAuthEvent }
  'documents:render-request': { payload: DocumentRenderRequestPayload }
}

// 编译期完备性断言：确保通道表与契约映射 100% 严格一一对应
type AssertExactKeys<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never] ? true : never
type _CheckInvokeKeys = AssertExactKeys<IpcInvokeChannel, keyof IpcInvokeContract>
type _CheckEventKeys = AssertExactKeys<IpcEventChannel, keyof IpcEventContract>
const _ASSERT_INVOKE_COMPLETE: _CheckInvokeKeys = true
const _ASSERT_EVENT_COMPLETE: _CheckEventKeys = true
void _ASSERT_INVOKE_COMPLETE
void _ASSERT_EVENT_COMPLETE

export type IpcMethodArgs<M extends IpcInvokeMethod> =
  IpcInvokeContract[(typeof IPC_INVOKE_CHANNELS)[M]]['args']

export type IpcMethodResult<M extends IpcInvokeMethod> =
  IpcInvokeContract[(typeof IPC_INVOKE_CHANNELS)[M]]['result']

export type IpcEventPayload<M extends IpcEventMethod> =
  IpcEventContract[(typeof IPC_EVENT_CHANNELS)[M]]['payload']

export type IpcEventCallback<M extends IpcEventMethod> =
  IpcEventPayload<M> extends void ? () => void : (payload: IpcEventPayload<M>) => void

export type IpcInvokeBridge = {
  [M in IpcInvokeMethod]: (...args: IpcMethodArgs<M>) => Promise<IpcMethodResult<M>>
}

export type IpcEventBridge = {
  [M in IpcEventMethod]: (callback: IpcEventCallback<M>) => () => void
}

export interface IpcSendBridge {
  appBootReady: () => void
}

export interface ElectronAPIContract extends IpcInvokeBridge, IpcEventBridge, IpcSendBridge {
  platform: string
  /** Windows / Linux 原生 titleBarOverlay 已启用时为 true，渲染层仅预留右侧安全区不重复渲染按钮 */
  nativeTitleBarOverlay?: boolean
  getPathForFile: (file: File) => string
}

// ============================================================================
// 4. 高危通道纯 JS Zod 校验表（零 Node 全局依赖，可 tree-shake）
// ============================================================================

const MAX_PATH_LEN = 4096
const MAX_TEXT_WRITE_BYTES = 32 * 1024 * 1024
const MAX_TERMINAL_WRITE_BYTES = 1024 * 1024
const MAX_CLIPBOARD_BYTES = 4 * 1024 * 1024

let cachedEncoder: { encode(input?: string): Uint8Array } | null = null
function utf8ByteLength(value: string): number {
  if (!cachedEncoder) cachedEncoder = new TextEncoder()
  return cachedEncoder.encode(value).length
}

function buildIpcInvokeSchemas(): Partial<Record<IpcInvokeChannel, z.ZodType<readonly unknown[]>>> {
  const safePath = z
    .string()
    .min(1, 'Path is required')
    .max(MAX_PATH_LEN, 'Path is too long')
    .refine((v) => !v.includes('\0'), 'Path must not contain NUL bytes')

  const terminalId = z.string().min(1).max(128)
  const auxHostId = z.string().regex(/^aux:\d+$/, 'Invalid host id')
  const detachablePanel = z.enum(['files', 'git', 'chat', 'terminal'])
  const panelDetachRect = z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite(),
    height: z.number().finite(),
  })
  const windowSyncMessage = z.discriminatedUnion('kind', [
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('theme'),
      mode: z.enum(['light', 'dark', 'system']),
    }),
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('language'),
      language: z.enum(['zh', 'en']),
    }),
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('active-session'),
      workspaceDir: safePath,
      sessionId: z.string().max(128).nullable(),
    }),
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('open-file'),
      workspaceDir: safePath,
      filePath: safePath,
      line: z.number().int().min(1).max(1_000_000).optional(),
    }),
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('panel-ui-state'),
      workspaceDir: safePath,
      name: z.string().min(1).max(128),
      value: z.unknown(),
    }),
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('worktree-changed'),
      workspaceDir: safePath,
      sessionId: z.string().max(128).nullable().optional(),
      root: safePath.optional(),
    }),
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('panel-docked'),
      workspaceDir: safePath,
      panel: detachablePanel,
      hostId: auxHostId,
    }),
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('panel-ready'),
      workspaceDir: safePath,
      panel: detachablePanel,
    }),
    z.object({
      sourceHost: z.string().min(1).max(64),
      kind: z.literal('open-settings'),
      section: z.string().max(64).optional(),
    }),
  ])

  const appSaveSettings = z.object({
    language: z.enum(['zh', 'en', 'zh-CN', 'en-US']).optional(),
    theme: z.enum(['light', 'dark', 'system']).optional(),
    autoSave: z.boolean().optional(),
    autoSaveDelay: z.number().int().min(200).max(60_000).optional(),
    runWhileBusy: z.enum(['queue', 'steer']).optional(),
    permissionLevel: z.enum(['readonly', 'ask', 'auto']).optional().catch(undefined),
    notifications: z
      .object({
        enabled: z.boolean().optional(),
        approval: z.boolean().optional(),
        complete: z.boolean().optional(),
        error: z.boolean().optional(),
      })
      .optional(),
    budgetUsd: z.number().finite().min(0).max(100_000).optional(),
    keybindings: z.record(z.string().max(64), z.string().max(64)).optional(),
    explorerSortBy: z.enum(['name', 'type']).optional().catch(undefined),
    explorerFoldersFirst: z.boolean().optional().catch(undefined),
    explorerSortReverse: z.boolean().optional().catch(undefined),
    closeToTray: z.boolean().optional().catch(undefined),
    autoInstallWorktreeDeps: z.boolean().optional().catch(undefined),
    useSystemProxy: z.boolean().optional().catch(undefined),
    autoRefreshCatalog: z.boolean().optional().catch(undefined),
    panelWidths: z
      .object({
        sidebar: z.number().int().min(160).max(600).optional(),
        chat: z.number().int().min(260).max(900).optional(),
        terminalHeight: z.number().int().min(100).max(700).optional(),
      })
      .optional()
      .catch(undefined),
    permissions: z.record(z.string().max(32), z.enum(['allow', 'ask', 'deny'])).optional(),
  })

  const mcpServerId = z
    .string()
    .trim()
    .min(1, 'Server id is required.')
    .max(64, 'Server id must be at most 64 characters.')
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Invalid MCP server id')
  const mcpSecretMap = z.record(z.string().min(1).max(128), z.string().max(4096))
  const mcpServerInput = z.object({
    id: mcpServerId.optional(),
    name: z.string().trim().min(1).max(120),
    enabled: z.boolean().optional(),
    transport: z.enum(['stdio', 'http', 'sse']),
    command: z.string().trim().max(1024).optional(),
    args: z.array(z.string().max(2048)).max(64).optional(),
    cwd: z.string().trim().max(1024).optional(),
    env: mcpSecretMap.optional(),
    url: z.string().trim().max(2048).optional(),
    headers: mcpSecretMap.optional(),
    timeoutMs: z.number().int().min(1000).max(120000).optional(),
    source: z.enum(['global', 'project', 'cloud']).optional(),
  })
  const mcpTestRequest = z.discriminatedUnion('scope', [
    z.object({ scope: z.literal('global'), id: mcpServerId }),
    z.object({ scope: z.literal('project'), workspaceDir: safePath, id: mcpServerId }),
    z.object({
      scope: z.literal('inline'),
      config: mcpServerInput,
      workspaceDir: safePath.optional(),
    }),
  ])

  const cloudSkillId = z
    .string()
    .trim()
    .min(1, 'Skill id is required.')
    .max(64, 'Skill id must be at most 64 characters.')
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/, 'Invalid skill id')
  const cloudSkillRelPath = z
    .string()
    .trim()
    .min(1, 'File path is required.')
    .max(256, 'File path is too long.')
    .refine(
      (v) => !v.includes('\0') && !v.includes('..') && !v.startsWith('/') && !v.startsWith('\\'),
      'Invalid skill relative path'
    )

  return {
    'fs:createFile': z.tuple([safePath]),
    'fs:writeFile': z.tuple([
      safePath,
      z
        .string()
        .refine((v) => utf8ByteLength(v) <= MAX_TEXT_WRITE_BYTES, 'File content exceeds 32 MB write limit'),
    ]),
    'fs:delete': z.tuple([safePath]),
    'fs:rename': z.tuple([safePath, safePath]),
    'draft:save': z.tuple([safePath, safePath, z.string()]),
    'draft:delete': z.tuple([safePath, safePath]),
    'terminal:create': z.tuple([
      safePath,
      z.number().int().min(1).max(1000).catch(80),
      z.number().int().min(1).max(500).catch(24),
      safePath.optional(),
    ]),
    'terminal:write': z.tuple([
      terminalId,
      z
        .string()
        .refine((v) => utf8ByteLength(v) <= MAX_TERMINAL_WRITE_BYTES, 'Terminal input chunk exceeds 1 MB limit'),
    ]),
    'terminal:resize': z.tuple([
      terminalId,
      z.number().int().min(1).max(1000),
      z.number().int().min(1).max(500),
    ]),
    'terminal:close': z.tuple([terminalId]),
    'terminal:flush': z.tuple([terminalId]),
    'terminal:list': z.tuple([safePath]),
    'panel:detach': z.tuple([
      z.object({
        workspaceDir: safePath,
        panel: detachablePanel,
        hostId: auxHostId,
        title: z.string().max(256).optional(),
        rect: panelDetachRect.optional(),
        theme: z.enum(['light', 'dark']).optional(),
        language: z.enum(['zh', 'en']).optional(),
      }),
    ]),
    'panel:dock': z.tuple([auxHostId]),
    'sync:broadcast': z.tuple([windowSyncMessage]),
    'plugins:setEnabled': z.tuple([safePath, z.string().min(1).max(128), z.boolean()]),
    'shell:openExternal': z.tuple([z.string().min(1).max(4096)]),
    'clipboard:writeText': z.tuple([
      z
        .string()
        .refine((v) => utf8ByteLength(v) <= MAX_CLIPBOARD_BYTES, 'Clipboard text exceeds 4 MB limit'),
    ]),
    'app:saveSettings': z.tuple([appSaveSettings]),
    'git:bindWorktree': z.tuple([
      safePath,
      z.string().min(1).max(128),
      z.string().min(1).max(MAX_PATH_LEN),
      z.string().max(256).optional(),
    ]),
    'git:createBranch': z.tuple([
      safePath,
      z.string().regex(/^[0-9a-f]{4,64}$/i, 'Invalid commit sha'),
      z.string().min(1).max(256),
    ]),
    'git:checkout': z.tuple([safePath, safePath, z.string().min(1).max(256)]),
    'git:merge': z.tuple([
      safePath,
      safePath,
      z.string().min(1).max(256),
      z.enum(['merge', 'squash', 'rebase']).optional(),
    ]),
    'cloud:testConnection': z.tuple([z.string().trim().min(1).max(2048)]),
    'cloud:pair': z.tuple([
      z.object({
        baseUrl: z.string().min(1).max(2048),
        code: z.string().min(1).max(128),
        deviceName: z.string().max(128).optional(),
      }),
    ]),
    'cloud:clientSend': z.tuple([
      z.discriminatedUnion('type', [
        z.object({
          type: z.literal('say'),
          roleId: z.string().min(1).max(64).optional(),
          text: z.string().max(200_000),
          clientMessageId: z.string().max(256),
          attachmentIds: z.array(z.string().min(1).max(64)).max(6).optional(),
          replyTo: z
            .object({
              messageId: z.string().min(1).max(256),
              role: z.enum(['user', 'assistant', 'system']),
              excerpt: z.string().max(400),
            })
            .optional(),
        }),
        z.object({
          type: z.literal('retry'),
          roleId: z.string().min(1).max(64).optional(),
          clientMessageId: z.string().max(256).optional(),
        }),
        z.object({
          type: z.literal('edit_resend'),
          roleId: z.string().min(1).max(64).optional(),
          text: z.string().min(1).max(200_000),
          clientMessageId: z.string().max(256).optional(),
        }),
        z.object({
          type: z.literal('confirm_plan'),
          roleId: z.string().min(1).max(64).optional(),
          planText: z.string().max(200_000),
          items: z
            .array(
              z.object({
                deviceId: z.string().min(1).max(128),
                workspacePath: z.string().min(1).max(1024),
              })
            )
            .max(100),
          quota: z.number().int().min(1).max(10_000),
        }),
        z.object({
          type: z.literal('stop_reply'),
          roleId: z.string().min(1).max(64).optional(),
        }),
        z.object({
          type: z.literal('stop_task'),
          taskId: z.string().min(1).max(128),
        }),
        z.object({
          type: z.literal('task_message'),
          taskId: z.string().min(1).max(128),
          text: z.string().max(200_000),
          at: z.number().finite().optional(),
        }),
        z.object({
          type: z.literal('close_unit'),
          unitId: z.string().min(1).max(128),
        }),
        z.object({
          type: z.literal('mark_read'),
          roleId: z.string().min(1).max(64).optional(),
          seq: z.number().int().min(0).optional(),
          at: z.number().finite().optional(),
        }),
        z.object({
          type: z.literal('approval_response'),
          requestId: z.string().min(1).max(128),
          action: z.enum(['allow-once', 'allow-tool', 'deny']),
          reason: z.string().max(1000).optional(),
        }),
        z.object({
          type: z.literal('cancel_subtask'),
          runId: z.string().min(1).max(128),
        }),
        z.object({
          type: z.literal('ack'),
          seq: z.number().int().min(0),
        }),
        z.object({
          type: z.literal('ping'),
          at: z.number().finite(),
        }),
      ]),
    ]),
    'cloud:saveConfig': z.tuple([
      z.object({
        providerId: z.string().min(1).max(64),
        model: z.string().min(1).max(256),
        apiKey: z.string().max(4096).optional(),
      }),
    ]),
    'cloud:fetchModels': z.tuple([
      z.object({
        providerId: z.string().trim().min(1).max(64),
      }),
    ]),
    'cloud:authorizations:revoke': z.tuple([z.string().trim().min(1).max(64)]),
    'cloud:getMemoryData': z.tuple([z.string().min(1).max(64).optional()]),
    'cloud:addMemory': z.tuple([
      z.object({
        kind: z.string().min(1).max(32).optional(),
        content: z.string().trim().min(1).max(4000),
        tags: z.array(z.string().max(32)).max(20).optional(),
        pinned: z.boolean().optional(),
        roleId: z.string().min(1).max(64).nullable().optional(),
        eventAt: z.number().finite().nullable().optional(),
        expiresAt: z.number().finite().nullable().optional(),
        salience: z.number().finite().min(0).max(10).optional(),
      }),
    ]),
    'cloud:updateMemory': z.tuple([
      z.object({
        id: z.string().min(1).max(64),
        kind: z.string().min(1).max(32).optional(),
        content: z.string().min(1).max(4000).optional(),
        tags: z.array(z.string().max(32)).max(20).optional(),
        pinned: z.boolean().optional(),
        roleId: z.string().min(1).max(64).nullable().optional(),
        eventAt: z.number().finite().nullable().optional(),
        expiresAt: z.number().finite().nullable().optional(),
        salience: z.number().finite().min(0).max(10).optional(),
      }),
    ]),
    'cloud:deleteMemory': z.tuple([z.string().trim().min(1).max(64)]),
    'cloud:saveDoc': z.tuple([
      z.object({
        name: z.enum(['AGENTS.md', 'SOUL.md', 'USER.md', 'ROLE_USER.md', 'EXAMPLES.md']),
        content: z.string().max(64 * 1024),
        roleId: z.string().min(1).max(64).optional(),
      }),
    ]),
    'cloud:runDream': z.tuple([z.string().min(1).max(64).nullable().optional()]),
    'mcp:saveGlobal': z.tuple([mcpServerInput]),
    'mcp:deleteGlobal': z.tuple([mcpServerId]),
    'mcp:setGlobalEnabled': z.tuple([mcpServerId, z.boolean()]),
    'mcp:setProjectTrust': z.tuple([safePath, mcpServerId, z.boolean()]),
    'mcp:test': z.tuple([mcpTestRequest]),
    'cloud:mcp:save': z.tuple([mcpServerInput]),
    'cloud:mcp:delete': z.tuple([mcpServerId]),
    'cloud:mcp:test': z.tuple([
      z
        .object({
          id: mcpServerId.optional(),
          config: mcpServerInput.optional(),
        })
        .refine((v) => Boolean(v.id || v.config), {
          message: 'Either id or config is required.',
        }),
    ]),
    'cloud:skills:list': z.tuple([]),
    'cloud:skills:get': z.tuple([cloudSkillId]),
    'cloud:skills:save': z.tuple([
      z.object({
        id: cloudSkillId,
        content: z.string().max(256 * 1024),
      }),
    ]),
    'cloud:skills:readFile': z.tuple([
      z.object({
        id: cloudSkillId,
        path: cloudSkillRelPath,
      }),
    ]),
    'cloud:skills:saveFile': z.tuple([
      z.object({
        id: cloudSkillId,
        path: cloudSkillRelPath,
        content: z.string().max(256 * 1024),
      }),
    ]),
    'cloud:skills:deleteFile': z.tuple([
      z.object({
        id: cloudSkillId,
        path: cloudSkillRelPath,
      }),
    ]),
    'cloud:skills:importZip': z.tuple([
      z.object({
        base64: z.string().min(1).max(2 * 1024 * 1024),
        skillId: cloudSkillId.optional(),
        overwrite: z.boolean().optional(),
      }),
    ]),
    'cloud:skills:delete': z.tuple([cloudSkillId]),
    'cloud:runtime:restart': z.tuple([]),
    'cloud:webSearch:save': z.tuple([
      z.object({
        provider: z.string().min(1).max(64).nullable(),
        endpoint: z.enum(['global', 'china']),
        keys: z.record(z.string().min(1).max(64), z.string().max(4096)).optional(),
        clearKeys: z.array(z.string().min(1).max(64)).max(32).optional(),
      }),
    ]),
    'cloud:schedules:create': z.tuple([
      z.object({
        title: z.string().min(1).max(120),
        kind: z.enum(['cron', 'once']),
        cronExpr: z.string().max(120).nullable().optional(),
        runAt: z.union([z.number().finite(), z.string().max(64)]).nullable().optional(),
        timezone: z.string().max(64).optional(),
        prompt: z.string().min(1).max(4000),
        executionMode: z.enum(['main', 'subagent']).optional(),
        roleId: z.string().min(1).max(64).optional(),
        enabled: z.boolean().optional(),
      }),
    ]),
    'cloud:schedules:update': z.tuple([
      z.object({
        id: z.string().min(1).max(64),
        title: z.string().min(1).max(120).optional(),
        kind: z.enum(['cron', 'once']).optional(),
        cronExpr: z.string().max(120).nullable().optional(),
        runAt: z.union([z.number().finite(), z.string().max(64)]).nullable().optional(),
        timezone: z.string().max(64).optional(),
        prompt: z.string().min(1).max(4000).optional(),
        executionMode: z.enum(['main', 'subagent']).optional(),
        roleId: z.string().min(1).max(64).optional(),
        enabled: z.boolean().optional(),
      }),
    ]),
    'cloud:schedules:delete': z.tuple([z.string().min(1).max(64)]),
    'cloud:schedules:runNow': z.tuple([z.string().min(1).max(64)]),
    'cloud:schedules:runs': z.tuple([z.string().max(64).optional()]),
    'cloud:attachments:upload': z.tuple([
      z.object({
        filename: z.string().min(1).max(256),
        mimeType: z.string().max(128).optional(),
        contentBase64: z.string().min(1).max(22 * 1024 * 1024),
        roleId: z.string().min(1).max(64).optional(),
      }),
    ]),
    'cloud:attachments:delete': z.tuple([z.string().trim().min(1).max(64)]),
    'cloud:attachments:open': z.tuple([
      z.object({
        id: z.string().trim().min(1).max(64),
        filename: z.string().max(256).optional(),
        allowDangerous: z.boolean().optional(),
      }),
    ]),
    'cloud:attachments:reveal': z.tuple([safePath]),
    'cloud:attachments:thumbnail': z.tuple([z.string().trim().min(1).max(64)]),
    'cloud:knowledge:addNote': z.tuple([
      z.object({
        title: z.string().min(1).max(120),
        content: z.string().min(1).max(300_000),
        tags: z.array(z.string().max(32)).max(12).optional(),
      }),
    ]),
    'cloud:knowledge:upload': z.tuple([
      z.object({
        filename: z.string().min(1).max(256),
        mimeType: z.string().max(128).optional(),
        contentBase64: z.string().min(1).max(22 * 1024 * 1024),
        title: z.string().max(120).optional(),
        tags: z.array(z.string().max(32)).max(12).optional(),
      }),
    ]),
    'cloud:knowledge:read': z.tuple([z.string().min(1).max(64)]),
    'cloud:knowledge:update': z.tuple([
      z.object({
        id: z.string().min(1).max(64),
        title: z.string().min(1).max(120).optional(),
        tags: z.array(z.string().max(32)).max(12).optional(),
        content: z.string().min(1).max(300_000).optional(),
      }),
    ]),
    'cloud:knowledge:delete': z.tuple([z.string().min(1).max(64)]),
    'cloud:knowledge:search': z.tuple([
      z.object({
        query: z.string().max(500),
        tag: z.string().max(64).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
    ]),
    'cloud:approvals:respond': z.tuple([
      z.object({
        requestId: z.string().min(1).max(128),
        action: z.enum(['allow-once', 'allow-tool', 'deny']),
        reason: z.string().max(500).optional(),
      }),
    ]),
    'cloud:approvals:setPolicy': z.tuple([
      z.object({
        toolName: z.string().min(1).max(256),
        policy: z.enum(['allow', 'ask', 'deny']),
      }),
    ]),
    'cloud:approvals:deletePolicy': z.tuple([z.string().min(1).max(256)]),
    'cloud:subtasks:list': z.tuple([z.number().int().min(1).max(100).optional()]),
    'cloud:subtasks:get': z.tuple([z.string().min(1).max(64)]),
    'cloud:subtasks:cancel': z.tuple([z.string().min(1).max(64)]),
    'cloud:session:status': z.tuple([z.string().min(1).max(64).optional()]),
    'cloud:session:history': z.tuple([
      z
        .object({
          roleId: z.string().min(1).max(64).optional(),
          before: z.number().int().min(0).max(1_000_000).optional(),
          limit: z.number().int().min(1).max(200).optional(),
          query: z.string().max(256).optional(),
        })
        .optional(),
    ]),
    'cloud:session:compact': z.tuple([z.string().min(1).max(64).optional()]),
    'cloud:session:setThinking': z.tuple([
      z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
      z.string().min(1).max(64).optional(),
    ]),
    'cloud:session:export': z.tuple([
      z.enum(['zh', 'en']).optional(),
      z.string().min(1).max(64).optional(),
    ]),
    'cloud:notifications:save': z.tuple([
      z.object({
        enabled: z.boolean().optional(),
        approvalRequired: z.boolean().optional(),
        subagentFinished: z.boolean().optional(),
        scheduleFired: z.boolean().optional(),
        taskAttention: z.boolean().optional(),
        companionCheckin: z.boolean().optional(),
        quietHoursEnabled: z.boolean().optional(),
        quietStartHour: z.number().int().min(0).max(23).optional(),
        quietEndHour: z.number().int().min(0).max(23).optional(),
        quietTimezone: z.string().min(1).max(64).optional(),
        approvalBypassQuiet: z.boolean().optional(),
      }),
    ]),
    'cloud:notifications:deleteSub': z.tuple([z.string().min(1).max(64)]),
    'cloud:notifications:test': z.tuple([z.string().max(64).optional()]),
    'cloud:roles:list': z.tuple([
      z
        .object({
          includeArchived: z.boolean().optional(),
        })
        .optional(),
    ]),
    'cloud:roles:create': z.tuple([
      z.object({
        id: z.string().min(1).max(64).optional(),
        name: z.string().trim().min(1).max(80),
        slug: z.string().max(64).optional(),
        avatar: z
          .enum([
            'sparkles',
            'code',
            'book-open',
            'calendar',
            'pen-tool',
            'compass',
            'briefcase',
            'heart',
            'cpu',
            'shield',
            'globe',
            'layers',
          ])
          .optional(),
        description: z.string().max(400).optional(),
        systemPrompt: z.string().max(40_000).optional(),
        userProfile: z.string().max(64 * 1024).optional(),
        examples: z.string().max(20_000).optional(),
        modelId: z.string().max(256).nullable().optional(),
        thinkingLevel: z.string().max(32).nullable().optional(),
        memoryPolicy: z.enum(['global_plus_role', 'role_only', 'global_only']).optional(),
        knowledgeTags: z.array(z.string().max(32)).max(20).optional(),
        useGlobalUserProfile: z.boolean().optional(),
        companionConfig: z
          .object({
            mode: z.enum(['assistant', 'companion']).optional(),
            userNickname: z.string().max(40).optional(),
            relationship: z.string().max(80).optional(),
            antiSlop: z.boolean().optional(),
            replyLength: z.enum(['short', 'balanced', 'detailed']).optional(),
            burstCoalesceMs: z.number().int().min(0).max(5000).optional(),
            splitReplies: z.boolean().optional(),
            showTechnicalDetails: z.boolean().optional(),
            proactive: z
              .object({
                level: z.enum(['off', 'events_only', 'gentle']).optional(),
                maxPerDay: z.number().int().min(1).max(4).optional(),
                minGapHours: z.number().int().min(2).max(24).optional(),
              })
              .optional(),
            voice: z
              .object({
                enabled: z.boolean().optional(),
                voiceId: z.string().max(80).optional(),
                speed: z.number().min(0.5).max(2.0).optional(),
                autoPlay: z.boolean().optional(),
              })
              .optional(),
          })
          .optional(),
        capabilities: z
          .object({
            webSearch: z.boolean().optional(),
            knowledgeRead: z.boolean().optional(),
            knowledgeWrite: z.boolean().optional(),
            memoryReadWrite: z.boolean().optional(),
            schedules: z.boolean().optional(),
            desktopDispatch: z.boolean().optional(),
            subagents: z.boolean().optional(),
            bash: z.boolean().optional(),
            mcpMode: z.enum(['all', 'selected', 'none']).optional(),
            mcpServerIds: z.array(z.string().max(64)).max(64).optional(),
            disabledSkillIds: z.array(z.string().max(64)).max(256).optional(),
            allowAsSubagent: z.boolean().optional(),
          })
          .optional(),
        archived: z.boolean().optional(),
        sortOrder: z.number().int().min(0).max(10_000).optional(),
      }),
    ]),
    'cloud:roles:update': z.tuple([
      z.object({
        id: z.string().min(1).max(64),
        name: z.string().trim().min(1).max(80).optional(),
        slug: z.string().max(64).optional(),
        avatar: z
          .enum([
            'sparkles',
            'code',
            'book-open',
            'calendar',
            'pen-tool',
            'compass',
            'briefcase',
            'heart',
            'cpu',
            'shield',
            'globe',
            'layers',
          ])
          .optional(),
        description: z.string().max(400).optional(),
        systemPrompt: z.string().max(40_000).optional(),
        userProfile: z.string().max(64 * 1024).optional(),
        examples: z.string().max(20_000).optional(),
        modelId: z.string().max(256).nullable().optional(),
        thinkingLevel: z.string().max(32).nullable().optional(),
        memoryPolicy: z.enum(['global_plus_role', 'role_only', 'global_only']).optional(),
        knowledgeTags: z.array(z.string().max(32)).max(20).optional(),
        useGlobalUserProfile: z.boolean().optional(),
        companionConfig: z
          .object({
            mode: z.enum(['assistant', 'companion']).optional(),
            userNickname: z.string().max(40).optional(),
            relationship: z.string().max(80).optional(),
            antiSlop: z.boolean().optional(),
            replyLength: z.enum(['short', 'balanced', 'detailed']).optional(),
            burstCoalesceMs: z.number().int().min(0).max(5000).optional(),
            splitReplies: z.boolean().optional(),
            showTechnicalDetails: z.boolean().optional(),
            proactive: z
              .object({
                level: z.enum(['off', 'events_only', 'gentle']).optional(),
                maxPerDay: z.number().int().min(1).max(4).optional(),
                minGapHours: z.number().int().min(2).max(24).optional(),
              })
              .optional(),
            voice: z
              .object({
                enabled: z.boolean().optional(),
                voiceId: z.string().max(80).optional(),
                speed: z.number().min(0.5).max(2.0).optional(),
                autoPlay: z.boolean().optional(),
              })
              .optional(),
          })
          .optional(),
        capabilities: z
          .object({
            webSearch: z.boolean().optional(),
            knowledgeRead: z.boolean().optional(),
            knowledgeWrite: z.boolean().optional(),
            memoryReadWrite: z.boolean().optional(),
            schedules: z.boolean().optional(),
            desktopDispatch: z.boolean().optional(),
            subagents: z.boolean().optional(),
            bash: z.boolean().optional(),
            mcpMode: z.enum(['all', 'selected', 'none']).optional(),
            mcpServerIds: z.array(z.string().max(64)).max(64).optional(),
            disabledSkillIds: z.array(z.string().max(64)).max(256).optional(),
            allowAsSubagent: z.boolean().optional(),
          })
          .optional(),
        archived: z.boolean().optional(),
        sortOrder: z.number().int().min(0).max(10_000).optional(),
      }),
    ]),
    'cloud:roles:delete': z.tuple([
      z.object({
        id: z.string().min(1).max(64),
        deleteMemories: z.boolean().optional(),
      }),
    ]),
    'cloud:roles:wizard:turn': z.tuple([
      z.object({
        wizardId: z.string().min(1).max(64).optional(),
        message: z.string().trim().min(1).max(4_000),
        currentDraft: z.record(z.string(), z.unknown()).nullable().optional(),
        language: z.enum(['zh', 'en']).optional(),
      }),
    ]),
    'cloud:roles:wizard:reset': z.tuple([z.string().min(1).max(64)]),
    'cloud:roles:livingState:get': z.tuple([z.string().min(1).max(64)]),
    'cloud:roles:livingState:save': z.tuple([
      z.object({
        roleId: z.string().min(1).max(64),
        summary: z.string().max(1200),
        moodHint: z.string().max(120),
        openThreads: z
          .array(
            z.object({
              id: z.string().max(64),
              topic: z.string().max(200),
              dueAt: z.number().nullable().optional(),
              note: z.string().max(400).optional(),
              createdAt: z.number(),
              followedUpAt: z.number().nullable().optional(),
            })
          )
          .max(12),
      }),
    ]),
    'cloud:roles:diary:list': z.tuple([
      z.string().min(1).max(64),
      z.number().int().min(1).max(120).optional(),
    ]),
    'cloud:roles:diary:save': z.tuple([
      z.object({
        roleId: z.string().min(1).max(64),
        dateKey: z.string().min(1).max(32),
        content: z.string().min(1).max(6000),
        mood: z.string().max(80).nullable().optional(),
      }),
    ]),
    'cloud:roles:diary:delete': z.tuple([
      z.object({
        roleId: z.string().min(1).max(64),
        entryId: z.string().min(1).max(64),
      }),
    ]),
    'cloud:roles:proactiveLogs': z.tuple([
      z.string().min(1).max(64),
      z.number().int().min(1).max(100).optional(),
    ]),
    'cloud:roles:proactiveCheck': z.tuple([z.string().min(1).max(64)]),
    'cloud:embedding:get': z.tuple([]),
    'cloud:embedding:save': z.tuple([
      z.object({
        provider: z.enum(['local', 'remote', 'off']).optional(),
        localModel: z.string().max(160).optional(),
        hfEndpoint: z.string().max(300).nullable().optional(),
        remoteBaseUrl: z.string().max(300).nullable().optional(),
        remoteModel: z.string().max(160).nullable().optional(),
        remoteApiKey: z.string().max(400).nullable().optional(),
        clearRemoteApiKey: z.boolean().optional(),
      }),
    ]),
    'cloud:embedding:warmup': z.tuple([]),
    'cloud:embedding:unload': z.tuple([]),
    'cloud:voice:get': z.tuple([]),
    'cloud:voice:save': z.tuple([
      z.object({
        enabled: z.boolean().optional(),
        baseUrl: z.string().max(300).nullable().optional(),
        sttModel: z.string().max(120).optional(),
        ttsModel: z.string().max(120).optional(),
        defaultVoice: z.string().max(80).optional(),
        apiKey: z.string().max(400).nullable().optional(),
        clearApiKey: z.boolean().optional(),
        reuseCloudKey: z.boolean().optional(),
      }),
    ]),
    'cloud:voice:transcribe': z.tuple([
      z.string().min(1).max(64),
      z.boolean().optional(),
    ]),
    'cloud:voice:tts': z.tuple([
      z.object({
        text: z.string().min(1).max(4000),
        roleId: z.string().max(64).optional(),
        voiceId: z.string().max(80).optional(),
        speed: z.number().min(0.5).max(2.0).optional(),
      }),
    ]),
    'cloud:attachments:audioUrl': z.tuple([z.string().min(1).max(64)]),
    'cloud:roles:reactions:list': z.tuple([z.string().min(1).max(64)]),
    'cloud:roles:reactions:toggle': z.tuple([
      z.object({
        roleId: z.string().min(1).max(64),
        messageId: z.string().min(1).max(128),
        reactionKey: z.enum(['heart', 'thumbs-up', 'sparkles', 'smile', 'bookmark']),
      }),
    ]),
  }
}

/**
 * 高危通道的运行时入参校验表（纯 JS + Zod，零 Node 全局）。
 * 标注 PURE 以便 preload / 渲染层不引用它时被 esbuild / Rollup 完整 tree-shake。
 */
export const IPC_INVOKE_SCHEMAS: Partial<Record<IpcInvokeChannel, z.ZodType<readonly unknown[]>>> =
  /*#__PURE__*/ buildIpcInvokeSchemas()

export function parseContractArgs<K extends IpcInvokeChannel>(
  channel: K,
  rawArgs: readonly unknown[]
): { ok: true; data: IpcInvokeContract[K]['args'] } | { ok: false; error: string } {
  const schema = IPC_INVOKE_SCHEMAS[channel]
  if (!schema) {
    return { ok: true, data: rawArgs as unknown as IpcInvokeContract[K]['args'] }
  }
  const result = schema.safeParse(rawArgs)
  if (result.success) {
    return { ok: true, data: result.data as unknown as IpcInvokeContract[K]['args'] }
  }
  const first = result.error.issues[0]
  const loc = first && first.path.length > 0 ? `${first.path.join('.')}: ` : ''
  return { ok: false, error: `${loc}${first?.message ?? 'Invalid IPC payload'}` }
}

// ============================================================================
// 5. Preload 桥接构建器 & 渲染层统一调用辅助
// ============================================================================

export type PreloadInvoker = (channel: IpcInvokeChannel, ...args: unknown[]) => Promise<unknown>
export type PreloadEventSubscriber = (
  channel: IpcEventChannel,
  listener: (event: unknown, payload: unknown) => void
) => () => void

/**
 * 按 `IPC_INVOKE_CHANNELS` 机械构造全部 preload invoke 转发函数，消除手工拼写通道名漂移。
 */
export function buildPreloadInvokeApi(invoke: PreloadInvoker): IpcInvokeBridge {
  const bridge: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const [method, channel] of Object.entries(IPC_INVOKE_CHANNELS) as Array<
    [IpcInvokeMethod, IpcInvokeChannel]
  >) {
    bridge[method] = (...args: unknown[]) => invoke(channel, ...args)
  }
  return bridge as unknown as IpcInvokeBridge
}

/**
 * 按 `IPC_EVENT_CHANNELS` 机械构造全部 preload 事件订阅函数，统一返回取消订阅闭包。
 */
export function buildPreloadEventApi(on: PreloadEventSubscriber): IpcEventBridge {
  const bridge: Record<string, (callback: (...args: unknown[]) => void) => () => void> = {}
  for (const [method, channel] of Object.entries(IPC_EVENT_CHANNELS) as Array<
    [IpcEventMethod, IpcEventChannel]
  >) {
    bridge[method] = (callback: (...args: unknown[]) => void) => {
      const listener = (_event: unknown, payload: unknown) => {
        if (channel === IPC_EVENT_CHANNELS.onAppBootExpanded) {
          ;(callback as () => void)()
          return
        }
        callback(payload)
      }
      return on(channel, listener)
    }
  }
  return bridge as unknown as IpcEventBridge
}

/** 统一归一化主进程 / IPC 传输抛出的异常，剥离 Electron 的 `Error invoking remote method` 前缀 */
export function normalizeIpcError(err: unknown): string {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? 'Unknown IPC error')
  const stripped = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim()
  return stripped || 'Unknown IPC error'
}

export interface ContractApiCallOptions<R> {
  /** preload 尚未暴露该接口（热更新旧主进程或纯 Web 环境）时的降级返回值 */
  fallback?: () => R
  /** 底层 IPC 抛错时的错误结果构造函数；缺省时返回 `{ success: false, error }` */
  onError?: (error: string) => R
}

/**
 * 渲染层统一的强类型 IPC 转发构造器：
 * - 自动校验 preload 桥是否存在对应方法；
 * - 自动捕获 IPC 传输异常并用 `normalizeIpcError` 归一化。
 */
export function createContractApiCall<M extends IpcInvokeMethod>(
  getBridge: () => Partial<IpcInvokeBridge>,
  method: M,
  options?: ContractApiCallOptions<IpcMethodResult<M>>
): (...args: IpcMethodArgs<M>) => Promise<IpcMethodResult<M>> {
  return async (...args: IpcMethodArgs<M>): Promise<IpcMethodResult<M>> => {
    const fn = getBridge()[method]
    if (typeof fn !== 'function') {
      if (options?.fallback) return options.fallback()
      if (options?.onError) return options.onError('Electron preload bridge is unavailable')
      return { success: false, error: 'Electron preload bridge is unavailable' } as IpcMethodResult<M>
    }
    try {
      return await (fn as (...callArgs: IpcMethodArgs<M>) => Promise<IpcMethodResult<M>>)(...args)
    } catch (err: unknown) {
      const error = normalizeIpcError(err)
      if (options?.onError) return options.onError(error)
      if (options?.fallback) return options.fallback()
      return { success: false, error } as IpcMethodResult<M>
    }
  }
}

/** 渲染层统一的强类型 IPC 事件订阅转发构造器 */
export function createContractEventSub<M extends IpcEventMethod>(
  getBridge: () => Partial<IpcEventBridge>,
  method: M
): (callback: IpcEventCallback<M>) => () => void {
  return (callback: IpcEventCallback<M>): (() => void) => {
    const fn = getBridge()[method]
    if (typeof fn !== 'function') return () => {}
    return (fn as (cb: IpcEventCallback<M>) => () => void)(callback)
  }
}
