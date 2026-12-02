/**
 * 云端前端共享数据形状与常量（桌面端 CloudView 与云端 Web 共用，零 Electron / zustand 依赖）。
 *
 * 协议层类型、常量与气泡切分工具直接从 `pi-bridge/protocol` 单一真相源复导出，
 * 避免前后端手工双份镜像导致字段漂移；本文件仅保留 UI 视图状态与 REST 表单专用类型。
 */

import {
  CLOUD_COMPANION_BUBBLE_SPLIT_MARKER,
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_PROTOCOL_VERSION,
  CLOUD_ROLE_AVATARS,
  CLOUD_SKILL_ID_RE,
  DEFAULT_CLOUD_ROLE_COMPANION_CONFIG,
  DEFAULT_COMPANION_MODE_CONFIG,
  isCompanionModeConfig,
  isValidCloudSkillId,
  splitCompanionReplyBubbles,
  type CloudAgentStatus,
  type CloudAttachmentMeta,
  type CloudAuthorizationView,
  type CloudChatTraceItem,
  type CloudDocBudgetKey,
  type CloudPendingApproval,
  type CloudRoleAvatar,
  type CloudRoleCapabilities,
  type CloudRoleCompanionConfig,
  type CloudRoleMcpMode,
  type CloudRoleMemoryPolicy,
  type CloudRoleMode,
  type CloudRoleProactiveLevel,
  type CloudRoleReplyLength,
  type CloudRoleSummary,
  type CloudSecretHit,
  type CloudSkillDetail,
  type CloudSkillDiagnostic,
  type CloudSkillFileEntry,
  type CloudSkillRuntimeStatus,
  type CloudSkillSource,
  type CloudSkillSummary,
  type CloudSubagentRunSnapshot,
  type CloudSubagentStatus,
  type CloudSubagentStepSnapshot,
  type CloudSubagentStepStatus,
  type CloudTaskStatus,
  type CloudToolApprovalAction,
  type CloudToolApprovalPolicy,
  type CloudUnitView,
  type CloudWorkspaceInfo,
} from 'pi-bridge/protocol'

// ------------------------------ 协议单一真相源复导出 ------------------------------

export {
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_PROTOCOL_VERSION,
  CLOUD_ROLE_AVATARS as CLOUD_ROLE_AVATAR_KEYS,
  CLOUD_SKILL_ID_RE,
  CLOUD_COMPANION_BUBBLE_SPLIT_MARKER as CLOUD_COMPANION_SPLIT_MARKER,
  DEFAULT_CLOUD_ROLE_COMPANION_CONFIG as DEFAULT_ASSISTANT_COMPANION_CONFIG,
  DEFAULT_COMPANION_MODE_CONFIG as DEFAULT_COMPANION_CONFIG,
  isValidCloudSkillId,
}

export type {
  CloudAgentStatus as CloudAgentStatusName,
  CloudAttachmentMeta as CloudAttachmentRow,
  CloudAuthorizationView as CloudAuthorizationRow,
  CloudChatTraceItem as CloudTraceRow,
  CloudDocBudgetKey as CloudEditableDocName,
  CloudPendingApproval as CloudPendingApprovalRow,
  CloudRoleAvatar as CloudRoleAvatarName,
  CloudRoleCapabilities as CloudRoleCapabilitiesRow,
  CloudRoleCompanionConfig as CloudRoleCompanionConfigRow,
  CloudRoleMcpMode as CloudRoleMcpModeName,
  CloudRoleMemoryPolicy as CloudRoleMemoryPolicyName,
  CloudRoleMode as CloudRoleModeName,
  CloudRoleProactiveLevel as CloudRoleProactiveLevelName,
  CloudRoleReplyLength as CloudRoleReplyLengthName,
  CloudRoleSummary as CloudRoleSummaryRow,
  CloudSecretHit as CloudSecretHitRow,
  CloudSkillDetail,
  CloudSkillDiagnostic,
  CloudSkillFileEntry,
  CloudSkillRuntimeStatus,
  CloudSkillSource,
  CloudSkillSummary,
  CloudSubagentRunSnapshot as CloudSubagentRunRow,
  CloudSubagentStatus as CloudSubagentStatusName,
  CloudSubagentStepSnapshot as CloudSubagentStepRow,
  CloudSubagentStepStatus as CloudSubagentStepStatusName,
  CloudTaskStatus as CloudTaskStatusName,
  CloudToolApprovalAction,
  CloudToolApprovalPolicy,
  CloudUnitView as CloudUnitRow,
  CloudWorkspaceInfo as CloudWorkspaceEntry,
}

// ------------------------------ 陪伴模式 UI 辅助（委托协议实现） ------------------------------

export function isCompanionRoleRow(
  role?: { companionConfig?: CloudRoleCompanionConfig | null } | null
): boolean {
  return isCompanionModeConfig(role?.companionConfig)
}

/** 按 `<<SPLIT>>` 将陪伴角色回复拆分为连续短气泡；流式输出时抑制末尾未闭合标记前缀 */
export function splitCompanionBubbles(rawText: string, streaming = false): string[] {
  return splitCompanionReplyBubbles(rawText, { streaming })
}

/** 清理文本中的 `<<SPLIT>>` 气泡分隔标记（预览摘要、引用回复与非分气泡回退渲染共用） */
export function stripCompanionSplitMarkers(
  rawText: string,
  streaming = false,
  replacement = ' '
): string {
  return splitCompanionReplyBubbles(rawText, { streaming }).join(replacement)
}

// ------------------------------ UI 视图与状态类型 ------------------------------

export interface CloudChatRow {
  id: string
  role: 'user' | 'assistant'
  text: string
  at: number
  /** 流式中的消息：下一次 text_delta 直接追加 */
  streaming?: boolean
  /** 思考/工具先于正文时创建的占位行，下一条 assistant message_start 到达时原地复用 */
  pendingTrace?: boolean
  /** 实时流式与重连快照恢复的思考过程文本 */
  thinking?: string
  thinkingRedacted?: boolean
  thinkingStartedAt?: number
  thinkingDurationMs?: number
  traces: CloudChatTraceItem[]
  attachments?: CloudAttachmentMeta[]
  error?: string
}

export const CLOUD_ACTIVE_TASK_STATUSES: readonly CloudTaskStatus[] = [
  'queued',
  'assigned',
  'running',
  'waiting_human',
] as const

export function isCloudTaskActiveStatus(status: string): boolean {
  return (CLOUD_ACTIVE_TASK_STATUSES as readonly string[]).includes(status)
}

export interface CloudChangedFileRow {
  path: string
  kind: string
  attention?: string
}

export interface CloudAwaySummaryRow {
  since: number
  until: number
  text: string
  items: Array<{
    taskId: string
    title: string
    status: CloudTaskStatus
    terminalReason?: string
    at: number
  }>
}

export interface CloudTaskRow {
  id: string
  /** 派发该工单的角色 ID（历史老数据缺省按 'default' 理解） */
  roleId?: string
  title: string
  deviceId: string
  workspacePath: string
  status: CloudTaskStatus
  createdAt: number
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  terminalReason?: string
  /** 终端回报的里程碑文本（最后一条） */
  lastMilestone?: string
  question?: { id: string; text: string; at: number }
  changedFiles?: CloudChangedFileRow[]
  secretHits?: CloudSecretHit[]
  result?: { summary: string; changedFiles: CloudChangedFileRow[]; secretHits?: CloudSecretHit[] }
  error?: string
  worktreePath?: string
  branch?: string
  /** 归属工作单元：同一单元的后续工单不需要重新确认（O-06） */
  workUnitId: string
}

export interface CloudDeviceRow {
  id: string
  name: string
  platform: string
  online: boolean
  workspaces: CloudWorkspaceInfo[]
  lastSeenAt?: number
}

export interface CloudNotice {
  level: 'info' | 'warn' | 'error'
  text: string
  at: number
  key?: string
}

// ------------------------------ REST 控制面数据视图 ------------------------------

export type CloudMemoryKind =
  | 'fact'
  | 'preference'
  | 'project'
  | 'decision'
  | 'todo'
  | 'episode'
  | 'milestone'
  | 'boundary'
  | 'relationship'

export interface CloudMemoryItem {
  id: string
  kind: CloudMemoryKind
  content: string
  tags: string[]
  source: 'auto' | 'dream' | 'manual'
  pinned: boolean
  roleId?: string | null
  eventAt?: number | null
  expiresAt?: number | null
  salience?: number
  createdAt: number
  updatedAt: number
}

export interface CloudDocItem {
  name: CloudDocBudgetKey
  content: string
  exists: boolean
  updatedAt: number | null
}

export interface CloudDreamItem {
  id: string
  at: number
  trigger: 'idle' | 'manual'
  summary: string
  added: number
  merged: number
  removed: number
}

export type CloudScheduleKind = 'cron' | 'once'
export type CloudScheduleRunStatus = 'triggered' | 'completed' | 'failed' | 'skipped'
export type CloudScheduleExecutionMode = 'main' | 'subagent'

export interface CloudScheduleItem {
  id: string
  roleId?: string
  title: string
  kind: CloudScheduleKind
  cronExpr: string | null
  runAt: number | null
  timezone: string
  prompt: string
  executionMode?: CloudScheduleExecutionMode
  enabled: boolean
  lastRunAt: number | null
  nextRunAt: number | null
  lastStatus: CloudScheduleRunStatus | null
  lastError: string | null
  createdBy: 'user' | 'agent'
  createdAt: number
  updatedAt: number
}

export interface CloudScheduleRunItem {
  id: string
  scheduleId: string
  scheduleTitle: string
  firedAt: number
  completedAt: number | null
  status: CloudScheduleRunStatus
  summary: string | null
  error: string | null
}

export interface CloudScheduleCreateInput {
  roleId?: string
  title: string
  kind: CloudScheduleKind
  cronExpr?: string | null
  runAt?: number | string | null
  timezone?: string
  prompt: string
  executionMode?: CloudScheduleExecutionMode
  enabled?: boolean
}

export interface CloudScheduleUpdateInput {
  roleId?: string
  title?: string
  kind?: CloudScheduleKind
  cronExpr?: string | null
  runAt?: number | string | null
  timezone?: string
  prompt?: string
  executionMode?: CloudScheduleExecutionMode
  enabled?: boolean
}

export interface CloudToolApprovalPolicyRow {
  toolName: string
  policy: CloudToolApprovalPolicy
  updatedAt: number
}

export interface CloudKnowledgeDocItem {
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

export interface CloudKnowledgeSearchHitItem {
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

export interface CloudSessionStatsView {
  tokens: number
  input: number
  output: number
  cost: number
  toolCalls: number
  messages: number
}

export interface CloudSessionStatusView {
  ready: boolean
  sessionId: string | null
  busy: boolean
  status: CloudAgentStatus
  providerId?: string
  model?: string
  thinkingLevel?: string
  contextUsage?: {
    tokens: number | null
    contextWindow: number
    percent: number | null
    autoCompactPercent?: number
  }
  stats?: CloudSessionStatsView
}

export interface CloudSessionHistoryPage {
  total: number
  messages: CloudChatRow[]
  hasMore: boolean
  nextBefore: number | null
  query?: string
}

export type CloudPushSubscriptionKind = 'web_push' | 'apns' | 'fcm'

export interface CloudNotificationPrefs {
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

export interface CloudNotificationPrefsInput {
  enabled?: boolean
  approvalRequired?: boolean
  subagentFinished?: boolean
  scheduleFired?: boolean
  taskAttention?: boolean
  quietHoursEnabled?: boolean
  quietStartHour?: number
  quietEndHour?: number
  quietTimezone?: string
  approvalBypassQuiet?: boolean
  companionCheckin?: boolean
}

export interface CloudPushSubscriptionItem {
  id: string
  kind: CloudPushSubscriptionKind
  deviceLabel: string
  endpointHost: string
  userAgent: string | null
  createdAt: number
  lastOkAt: number | null
}

export interface CloudNotificationConfigView {
  prefs: CloudNotificationPrefs
  vapidPublicKey: string
  subscriptions: CloudPushSubscriptionItem[]
}

export interface CloudNotificationTestResult {
  attempted: number
  delivered: number
  removed: number
  skippedReason?: string
  errors: Array<{ id: string; status?: number; message: string }>
}

export interface CloudCatalogModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  vision?: boolean
}

export interface CloudRoleDetailRow extends CloudRoleSummary {
  systemPrompt: string
  userProfile?: string
  examples?: string
  sessionId?: string | null
}

export interface CloudRoleTemplateRow {
  key: string
  slug: string
  name: string
  avatar: CloudRoleAvatar
  description: string
  systemPrompt: string
  userProfile?: string
  examples?: string
  thinkingLevel?: string | null
  memoryPolicy: CloudRoleMemoryPolicy
  knowledgeTags: string[]
  capabilities: CloudRoleCapabilities
  useGlobalUserProfile?: boolean
  companionConfig?: CloudRoleCompanionConfig
}

export interface CloudRoleSaveInput {
  name: string
  slug?: string
  avatar?: CloudRoleAvatar
  description?: string
  systemPrompt?: string
  userProfile?: string
  examples?: string
  modelId?: string | null
  thinkingLevel?: string | null
  capabilities?: Partial<CloudRoleCapabilities>
  memoryPolicy?: CloudRoleMemoryPolicy
  knowledgeTags?: string[]
  useGlobalUserProfile?: boolean
  companionConfig?: Partial<CloudRoleCompanionConfig>
  archived?: boolean
  sortOrder?: number
}

export interface CloudRoleWizardDraft extends Partial<CloudRoleSaveInput> {
  readyToCreate?: boolean
  missingHints?: string[]
}

export interface CloudRoleWizardMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  draftUpdated?: boolean
}

export interface CloudRoleWizardTurnInput {
  wizardId?: string
  message: string
  currentDraft?: CloudRoleWizardDraft | null
  language?: 'zh' | 'en'
}

export interface CloudRoleWizardTurnResult {
  ok: boolean
  wizardId?: string
  reply?: string
  draft?: CloudRoleWizardDraft
  draftUpdated?: boolean
  turnCount?: number
  hasGlobalUserProfile?: boolean
  error?: string
}

export interface CloudRoleOpenThreadRow {
  id: string
  topic: string
  dueAt?: number | null
  note?: string
  createdAt: number
  followedUpAt?: number | null
}

export interface CloudRoleLivingStateRow {
  roleId: string
  summary: string
  moodHint: string
  openThreads: CloudRoleOpenThreadRow[]
  lastExtractedEntryId: string | null
  updatedAt: number
}

export interface CloudRoleDiaryRow {
  id: string
  roleId: string
  dateKey: string
  content: string
  mood: string | null
  createdAt: number
  updatedAt: number
}

export interface CloudProactiveLogRow {
  id: string
  roleId: string
  at: number
  status: string
  trigger: string | null
  reason: string
  preview: string | null
}

export interface CloudEmbeddingStatusView {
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

export interface CloudVoiceConfigView {
  enabled: boolean
  baseUrl?: string | null
  sttModel: string
  ttsModel: string
  defaultVoice: string
  hasApiKey: boolean
  apiKeyMask?: string | null
  reuseCloudKey: boolean
}

export interface CloudMessageReactionRow {
  roleId: string
  messageId: string
  reactionKey: string
  createdAt: number
}

export interface CloudRoleChatSlice {
  messages: CloudChatRow[]
  loadedHistory: boolean
  agentStatus: CloudAgentStatus
  canStopReply: boolean
}

export interface CloudSessionState {
  messages: CloudChatRow[]
  roles: CloudRoleSummary[]
  activeRoleId: string
  roleChats: Record<string, CloudRoleChatSlice>
  tasks: CloudTaskRow[]
  devices: CloudDeviceRow[]
  units: CloudUnitView[]
  authorizations: CloudAuthorizationView[]
  pendingApprovals: CloudPendingApproval[]
  subagentRuns: CloudSubagentRunSnapshot[]
  notices: CloudNotice[]
  awaySummary: CloudAwaySummaryRow | null
  bootId?: string | null
  lastSeq: number
  lastReadSeq: number
  unreadCount: number
  agentStatus: CloudAgentStatus
  canStopReply: boolean
  stoppingTaskIds: Record<string, true>
  /** 按 roleId -> messageId 存储的消息轻量反应列表 */
  reactionsByRole?: Record<string, Record<string, string[]>>
}

export const INITIAL_CLOUD_SESSION_STATE: CloudSessionState = {
  messages: [],
  roles: [],
  activeRoleId: CLOUD_DEFAULT_ROLE_ID,
  roleChats: {},
  tasks: [],
  devices: [],
  units: [],
  authorizations: [],
  pendingApprovals: [],
  subagentRuns: [],
  notices: [],
  awaySummary: null,
  bootId: null,
  lastSeq: 0,
  lastReadSeq: 0,
  unreadCount: 0,
  agentStatus: 'idle',
  canStopReply: false,
  stoppingTaskIds: {},
  reactionsByRole: {},
}

/** 固定供应商白名单（桌面端与云端 Web 共用；模型能力来自 Pi catalog） */
export const CLOUD_PROVIDER_PRESETS: ReadonlyArray<{
  id: string
  label: string
  /** 仅支持 OAuth 登录的供应商：云端尚未开放 OAuth 前在 API Key 配置表单中禁用 */
  oauthOnly?: true
}> = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'google', label: 'Google' },
  { id: 'xai', label: 'xAI' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'xiaomi', label: '小米 MiMo' },
  { id: 'xiaomi-token-plan-cn', label: '小米（Token 套餐）' },
  { id: 'openai-codex', label: 'OpenAI Codex', oauthOnly: true },
]
