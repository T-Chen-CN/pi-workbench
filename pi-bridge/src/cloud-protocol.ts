/**
 * 云端 Agent 的传输契约（P0）。
 *
 * 三条通道共用的唯一事实源：`/client/ws`（桌面端 / Web）与 `/device/ws`（终端执行器）。
 * 放在 pi-bridge 而不是 `apps/cloud`，是为了让 electron 主进程与云端服务共用同一份
 * 类型与常量——两份定义一定会漂移（桌面端与云端各自升级）。
 *
 * 约定：
 * - 只放**类型、常量、纯函数**，不 import 任何 Electron / Node 运行时模块，
 *   Web 客户端（无构建链）可以安全地引用这里的常量。
 * - 帧格式不做版本协商：`v` 不匹配直接拒绝（F-47，不维护旧客户端兼容）。
 * - 所有服务端 → 对端的增量帧都带单调 `seq`；`ack(seq)` 之后服务端才可以删 outbox。
 */

import { z } from 'zod'
export {
  CLOUD_COMPANION_CONTEXT_MAX_TOKENS,
  CLOUD_DOC_BUDGETS,
  CLOUD_MEMORY_CONTEXT_MAX_TOKENS,
  CLOUD_VOLATILE_MEMORY_RESERVE_TOKENS,
  clipTextToTokenBudget,
  estimateCloudPromptTokens,
  evaluateCloudDocBudget,
  resolveEffectiveContextTokenBudget,
  type ClipToTokenBudgetResult,
  type CloudDocBudgetEvaluation,
  type CloudDocBudgetKey,
  type CloudDocBudgetSpec,
  type CloudDocBudgetStatus,
} from './cloud-doc-budget.js'
import type { AgentTraceEvent } from './types.js'

/** 协议版本范围：破坏性帧变更时递增 CLOUD_PROTOCOL_VERSION，同时通过 capabilities 协商可选增量能力 */
export const CLOUD_PROTOCOL_MIN_VERSION = 1
export const CLOUD_PROTOCOL_VERSION = 1

/** 当前协议支持的可协商能力（用于桌面端/云端独立发布时的平滑前向兼容） */
export const CLOUD_PROTOCOL_CAPABILITIES = [
  'sqlite-store',
  'read-state-sync',
  'task-message',
  'diff-sidecar',
  'session-rewind',
  'attachments',
  'tool-approval',
  'subagents',
  'multi-role',
  'companion-mode',
] as const

export const CLOUD_DEFAULT_ROLE_ID = 'default'
export const CLOUD_MAX_ACTIVE_ROLES = 50
export const CLOUD_ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/

export const CLOUD_ROLE_AVATARS = [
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
] as const

export type CloudRoleAvatar = (typeof CLOUD_ROLE_AVATARS)[number]
export type CloudRoleMemoryPolicy = 'global_plus_role' | 'role_only' | 'global_only'
export type CloudRoleMcpMode = 'all' | 'selected' | 'none'
export type CloudRoleMode = 'assistant' | 'companion'
export type CloudRoleReplyLength = 'short' | 'balanced' | 'detailed'
export type CloudRoleProactiveLevel = 'off' | 'events_only' | 'gentle'

export interface CloudRoleProactiveConfig {
  level: CloudRoleProactiveLevel
  /** 单角色每日主动问候上限（1–4） */
  maxPerDay: number
  /** 距上次消息的最小静默冷却小时数（2–24） */
  minGapHours: number
}

export interface CloudRoleVoiceConfig {
  enabled: boolean
  voiceId?: string
  speed?: number
  autoPlay?: boolean
}

/** 角色级持久化陪伴配置；一旦设为 `mode: 'companion'` 即持续维持直至用户手动修改 */
export interface CloudRoleCompanionConfig {
  mode: CloudRoleMode
  /** 角色对用户的称呼 */
  userNickname?: string
  /** 角色与用户的关系定位（如「老朋友」「树洞」「恋人」） */
  relationship?: string
  /** 去 AI 腔约束（禁用客服套话与机械清单） */
  antiSlop: boolean
  /** 回复篇幅倾向 */
  replyLength: CloudRoleReplyLength
  /** 连续短消息输入防抖聚合窗（ms；0 关闭，上限 5000） */
  burstCoalesceMs: number
  /** 是否允许将回复按语义拆成连续短气泡展示 */
  splitReplies: boolean
  /** 陪伴视图默认隐藏思考链/工具/费用，可手动展开 */
  showTechnicalDetails?: boolean
  /** 主动关怀设置（Phase 3 生效） */
  proactive: CloudRoleProactiveConfig
  /** 语音偏好（Phase 4 生效） */
  voice?: CloudRoleVoiceConfig
}

export const DEFAULT_CLOUD_ROLE_COMPANION_CONFIG: CloudRoleCompanionConfig = {
  mode: 'assistant',
  antiSlop: true,
  replyLength: 'balanced',
  burstCoalesceMs: 0,
  splitReplies: false,
  showTechnicalDetails: false,
  proactive: {
    level: 'off',
    maxPerDay: 1,
    minGapHours: 6,
  },
}

export const DEFAULT_COMPANION_MODE_CONFIG: CloudRoleCompanionConfig = {
  mode: 'companion',
  antiSlop: true,
  replyLength: 'short',
  burstCoalesceMs: 2000,
  splitReplies: true,
  showTechnicalDetails: false,
  proactive: {
    level: 'events_only',
    maxPerDay: 1,
    minGapHours: 6,
  },
}

export const CLOUD_COMPANION_BUBBLE_SPLIT_MARKER = '<<SPLIT>>'

export function isCompanionModeConfig(cfg?: CloudRoleCompanionConfig | null): boolean {
  return cfg?.mode === 'companion'
}

export function normalizeCloudRoleCompanionConfig(
  raw: unknown,
  fallback: CloudRoleCompanionConfig = DEFAULT_CLOUD_ROLE_COMPANION_CONFIG
): CloudRoleCompanionConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ...fallback,
      proactive: { ...fallback.proactive },
      ...(fallback.voice ? { voice: { ...fallback.voice } } : {}),
    }
  }
  const obj = raw as Record<string, unknown>
  const mode: CloudRoleMode =
    obj.mode === 'companion' || obj.mode === 'assistant' ? obj.mode : fallback.mode
  const modeDefaults =
    mode === 'companion' && fallback.mode !== 'companion'
      ? DEFAULT_COMPANION_MODE_CONFIG
      : fallback

  const replyLength: CloudRoleReplyLength =
    obj.replyLength === 'short' ||
    obj.replyLength === 'balanced' ||
    obj.replyLength === 'detailed'
      ? obj.replyLength
      : modeDefaults.replyLength

  const burstRaw =
    typeof obj.burstCoalesceMs === 'number' && Number.isFinite(obj.burstCoalesceMs)
      ? Math.round(obj.burstCoalesceMs)
      : modeDefaults.burstCoalesceMs
  const burstCoalesceMs = Math.max(0, Math.min(5000, burstRaw))

  const rawProactive =
    obj.proactive && typeof obj.proactive === 'object' && !Array.isArray(obj.proactive)
      ? (obj.proactive as Record<string, unknown>)
      : {}
  const proactiveLevel: CloudRoleProactiveLevel =
    rawProactive.level === 'off' ||
    rawProactive.level === 'events_only' ||
    rawProactive.level === 'gentle'
      ? rawProactive.level
      : modeDefaults.proactive.level
  const maxPerDayRaw =
    typeof rawProactive.maxPerDay === 'number' && Number.isFinite(rawProactive.maxPerDay)
      ? Math.round(rawProactive.maxPerDay)
      : modeDefaults.proactive.maxPerDay
  const minGapRaw =
    typeof rawProactive.minGapHours === 'number' && Number.isFinite(rawProactive.minGapHours)
      ? Math.round(rawProactive.minGapHours)
      : modeDefaults.proactive.minGapHours

  const userNickname =
    typeof obj.userNickname === 'string'
      ? obj.userNickname.trim().slice(0, 40)
      : fallback.userNickname
  const relationship =
    typeof obj.relationship === 'string'
      ? obj.relationship.trim().slice(0, 80)
      : fallback.relationship

  let voice: CloudRoleVoiceConfig | undefined = fallback.voice ? { ...fallback.voice } : undefined
  if (obj.voice && typeof obj.voice === 'object' && !Array.isArray(obj.voice)) {
    const v = obj.voice as Record<string, unknown>
    const speedRaw =
      typeof v.speed === 'number' && Number.isFinite(v.speed) ? v.speed : voice?.speed
    const clampedSpeed =
      speedRaw !== undefined ? Math.max(0.5, Math.min(2.0, Math.round(speedRaw * 100) / 100)) : undefined
    const voiceId =
      typeof v.voiceId === 'string' ? v.voiceId.trim().slice(0, 80) : voice?.voiceId
    voice = {
      enabled: typeof v.enabled === 'boolean' ? v.enabled : (voice?.enabled ?? false),
      ...(voiceId ? { voiceId } : {}),
      ...(clampedSpeed !== undefined ? { speed: clampedSpeed } : {}),
      ...(typeof v.autoPlay === 'boolean'
        ? { autoPlay: v.autoPlay }
        : voice?.autoPlay !== undefined
          ? { autoPlay: voice.autoPlay }
          : {}),
    }
  }

  return {
    mode,
    ...(userNickname ? { userNickname } : {}),
    ...(relationship ? { relationship } : {}),
    antiSlop: typeof obj.antiSlop === 'boolean' ? obj.antiSlop : modeDefaults.antiSlop,
    replyLength,
    burstCoalesceMs,
    splitReplies:
      typeof obj.splitReplies === 'boolean' ? obj.splitReplies : modeDefaults.splitReplies,
    showTechnicalDetails:
      typeof obj.showTechnicalDetails === 'boolean'
        ? obj.showTechnicalDetails
        : (fallback.showTechnicalDetails ?? false),
    proactive: {
      level: proactiveLevel,
      maxPerDay: Math.max(1, Math.min(4, maxPerDayRaw)),
      minGapHours: Math.max(2, Math.min(24, minGapRaw)),
    },
    ...(voice ? { voice } : {}),
  }
}

/** 扫描文本中不在 Markdown 围栏/行内代码内的 `<<SPLIT>>` 分隔位置（忽略大小写） */
function findCompanionSplitSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  const marker = CLOUD_COMPANION_BUBBLE_SPLIT_MARKER
  const markerLen = marker.length
  const upper = text.toUpperCase()
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let inlineTicks = 0
  let lineStart = true

  for (let i = 0; i < text.length; ) {
    const ch = text[i]

    if (ch === '\n' || ch === '\r') {
      lineStart = true
      i += 1
      continue
    }

    if (lineStart && inlineTicks === 0) {
      let j = i
      while (j < text.length && text[j] === ' ' && j - i < 3) j += 1
      const c = text[j]
      if (c === '`' || c === '~') {
        let k = j
        while (k < text.length && text[k] === c) k += 1
        const run = k - j
        if (run >= 3) {
          if (!inFence) {
            inFence = true
            fenceChar = c
            fenceLen = run
          } else if (c === fenceChar && run >= fenceLen) {
            let tail = k
            while (tail < text.length && (text[tail] === ' ' || text[tail] === '\t')) tail += 1
            if (tail >= text.length || text[tail] === '\n' || text[tail] === '\r') {
              inFence = false
              fenceChar = ''
              fenceLen = 0
            }
          }
          lineStart = false
          i = k
          continue
        }
      }
      if (ch !== ' ' && ch !== '\t') lineStart = false
    } else if (ch !== ' ' && ch !== '\t') {
      lineStart = false
    }

    if (inFence) {
      i += 1
      continue
    }

    if (ch === '`') {
      let k = i
      while (k < text.length && text[k] === '`') k += 1
      const run = k - i
      if (inlineTicks === 0) {
        inlineTicks = run
      } else if (inlineTicks === run) {
        inlineTicks = 0
      }
      i = k
      continue
    }

    if (
      inlineTicks === 0 &&
      i + markerLen <= text.length &&
      upper.startsWith(marker, i)
    ) {
      let start = i
      while (start > 0 && /\s/.test(text[start - 1])) start -= 1
      let end = i + markerLen
      while (end < text.length && /\s/.test(text[end])) end += 1
      spans.push({ start, end })
      i = end
      continue
    }

    i += 1
  }

  return spans
}

/** 将陪伴模式回复按 `<<SPLIT>>` 切分为连续短气泡；代码块内不拆分，流式态隐藏尾部未闭合 `<<...` 前缀防闪屏 */
export function splitCompanionReplyBubbles(
  rawText: string,
  options?: { streaming?: boolean }
): string[] {
  let text = rawText
  if (options?.streaming && text.length > 0) {
    const marker = CLOUD_COMPANION_BUBBLE_SPLIT_MARKER
    const upper = text.toUpperCase()
    // 仅在尾部至少匹配 `<<`（len >= 2）时暂抑，避免普通单个 `<` 在流式首字触发空数组导致 StreamdownView 重挂载
    for (let len = marker.length - 1; len >= 2; len -= 1) {
      if (upper.endsWith(marker.slice(0, len))) {
        text = text.slice(0, -len)
        break
      }
    }
  }
  const spans = findCompanionSplitSpans(text)
  if (spans.length === 0) {
    const trimmed = text.trim()
    return trimmed ? [trimmed] : []
  }
  const parts: string[] = []
  let cursor = 0
  for (const span of spans) {
    const seg = text.slice(cursor, span.start).trim()
    if (seg.length > 0) parts.push(seg)
    cursor = span.end
  }
  const tail = text.slice(cursor).trim()
  if (tail.length > 0) parts.push(tail)
  if (parts.length > 0) return parts
  const fallback = text.trim()
  return fallback ? [fallback] : []
}

/** 清理回复中的 `<<SPLIT>>` 标记为自然段落（代码块内保持原样；用于预览摘要、历史搜索与 Markdown 导出） */
export function stripCompanionSplitMarkers(rawText: string): string {
  const spans = findCompanionSplitSpans(rawText)
  if (spans.length === 0) return rawText.trim()
  let out = ''
  let cursor = 0
  for (const span of spans) {
    out += rawText.slice(cursor, span.start)
    out += '\n\n'
    cursor = span.end
  }
  out += rawText.slice(cursor)
  return out.trim()
}

/** 标准 Skill 目录/标识符校验（对齐 agentskills.io：小写字母/数字/连字符，≤64 字符，不以连字符起止） */
export const CLOUD_SKILL_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

export function isValidCloudSkillId(id: string): boolean {
  return CLOUD_SKILL_ID_RE.test(id)
}

export type CloudSkillSource = 'bundled' | 'user' | 'agent'

export interface CloudSkillDiagnostic {
  type: 'warning' | 'collision'
  message: string
}

export interface CloudSkillFileEntry {
  /** 相对于技能根目录的 POSIX 路径（如 `SKILL.md`、`references/guide.md`、`scripts/run.py`） */
  path: string
  sizeBytes: number
  editable: boolean
}

export interface CloudSkillSummary {
  id: string
  name: string
  description: string
  source: CloudSkillSource
  editable: boolean
  fileCount: number
  totalBytes: number
  assignedRoleCount: number
  totalRoleCount: number
  diagnostics?: CloudSkillDiagnostic[]
  updatedAt: number | null
}

export interface CloudSkillDetail extends CloudSkillSummary {
  content: string
  files: CloudSkillFileEntry[]
}

export interface CloudSkillRuntimeStatus {
  agentReady: boolean
  busy: boolean
  activeSubagents: number
  skillsDirty: boolean
  skillsRevision: number
  appliedSkillsRevision: number
}

export interface CloudRoleCapabilities {
  webSearch: boolean
  knowledgeRead: boolean
  knowledgeWrite: boolean
  memoryReadWrite: boolean
  schedules: boolean
  desktopDispatch: boolean
  subagents: boolean
  mcpMode: CloudRoleMcpMode
  mcpServerIds?: string[]
  allowAsSubagent: boolean
  /** 云端受控 Bash 执行权限（缺省：助理角色默认 true，陪伴角色默认 false） */
  bash?: boolean
  /** 按角色排除的 Skill ID 列表（默认全选，列入此表的 Skill 对本角色不可见且不可读） */
  disabledSkillIds?: string[]
}

export const DEFAULT_CLOUD_ROLE_CAPABILITIES: CloudRoleCapabilities = {
  webSearch: true,
  knowledgeRead: true,
  knowledgeWrite: true,
  memoryReadWrite: true,
  schedules: true,
  desktopDispatch: true,
  subagents: true,
  mcpMode: 'all',
  allowAsSubagent: false,
  bash: true,
  disabledSkillIds: [],
}

export function isValidCloudRoleId(id: string): boolean {
  return CLOUD_ROLE_ID_RE.test(id)
}

export function isCloudRoleAvatar(value: unknown): value is CloudRoleAvatar {
  return typeof value === 'string' && (CLOUD_ROLE_AVATARS as readonly string[]).includes(value)
}

export function normalizeCloudRoleCapabilities(
  raw: unknown,
  fallback: CloudRoleCapabilities = DEFAULT_CLOUD_ROLE_CAPABILITIES,
  options?: { companion?: boolean }
): CloudRoleCapabilities {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const mcpMode: CloudRoleMcpMode =
    obj.mcpMode === 'all' || obj.mcpMode === 'selected' || obj.mcpMode === 'none'
      ? obj.mcpMode
      : fallback.mcpMode
  const rawServerIds = Array.isArray(obj.mcpServerIds)
    ? obj.mcpServerIds
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 128))
        .slice(0, 64)
    : fallback.mcpServerIds
  const rawDisabledSkills = Array.isArray(obj.disabledSkillIds)
    ? obj.disabledSkillIds
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().toLowerCase())
        .filter((item) => isValidCloudSkillId(item))
        .slice(0, 128)
    : (fallback.disabledSkillIds ?? [])
  const disabledSkillIds = Array.from(new Set(rawDisabledSkills))
  const defaultBash =
    options?.companion === true
      ? false
      : typeof fallback.bash === 'boolean'
        ? fallback.bash
        : true
  const bash = typeof obj.bash === 'boolean' ? obj.bash : defaultBash
  return {
    webSearch: typeof obj.webSearch === 'boolean' ? obj.webSearch : fallback.webSearch,
    knowledgeRead:
      typeof obj.knowledgeRead === 'boolean' ? obj.knowledgeRead : fallback.knowledgeRead,
    knowledgeWrite:
      typeof obj.knowledgeWrite === 'boolean' ? obj.knowledgeWrite : fallback.knowledgeWrite,
    memoryReadWrite:
      typeof obj.memoryReadWrite === 'boolean' ? obj.memoryReadWrite : fallback.memoryReadWrite,
    schedules: typeof obj.schedules === 'boolean' ? obj.schedules : fallback.schedules,
    desktopDispatch:
      typeof obj.desktopDispatch === 'boolean' ? obj.desktopDispatch : fallback.desktopDispatch,
    subagents: typeof obj.subagents === 'boolean' ? obj.subagents : fallback.subagents,
    mcpMode,
    ...(mcpMode === 'selected' ? { mcpServerIds: Array.from(new Set(rawServerIds ?? [])) } : {}),
    allowAsSubagent:
      typeof obj.allowAsSubagent === 'boolean' ? obj.allowAsSubagent : fallback.allowAsSubagent,
    bash,
    ...(disabledSkillIds.length > 0 ? { disabledSkillIds } : {}),
  }
}

export type CloudProtocolCapability = (typeof CLOUD_PROTOCOL_CAPABILITIES)[number]

/** 计算双方共同支持的协议能力交集；对端未上报时返回空集（按基础 v1 兼容） */
export function negotiateProtocolCapabilities(
  peerCapabilities?: readonly string[]
): CloudProtocolCapability[] {
  if (!Array.isArray(peerCapabilities) || peerCapabilities.length === 0) return []
  const supported = new Set<string>(CLOUD_PROTOCOL_CAPABILITIES)
  const negotiated: CloudProtocolCapability[] = []
  for (const item of peerCapabilities) {
    if (typeof item === 'string' && supported.has(item) && !negotiated.includes(item as CloudProtocolCapability)) {
      negotiated.push(item as CloudProtocolCapability)
    }
  }
  return negotiated
}

/** 两条数据面路径（Caddy 反代到 127.0.0.1:8787） */
export const CLOUD_WS_PATHS = {
  client: '/client/ws',
  device: '/device/ws',
} as const

/** 事件唤醒用的 custom message 类型；落盘为 custom_message，不冒充用户授权 */
export const CLOUD_TASK_EVENT_CUSTOM_TYPE = 'task-event'
export const CLOUD_SCHEDULE_EVENT_CUSTOM_TYPE = 'schedule-event'
export const CLOUD_SUBAGENT_EVENT_CUSTOM_TYPE = 'subagent-event'

// ---------------------------------------------------------------------------
// 连接游标（「我收到哪了」）
// ---------------------------------------------------------------------------

/**
 * 解析续传游标：**只有正整数才算游标**。
 *
 * `0` / 负数 / `NaN` / 空串都等于「我手上什么都没有」，必须回整份快照。
 * 按 0 去重放日志只会把旧事件播一遗，而快照里那些消息一条也到不了客户端——
 * 表现就是「一刷新历史全没了」。三端（Web / 桌面桥 / 服务端）都走这个函数。
 */
export function normalizeResumeCursor(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.floor(value)
}

/** 连接 URL 的游标参数；没有游标时返回空串（不能拼 `?lastAckSeq=0`）；传入 `bootId` 可防止服务端重启后序号重叠漏帧 */
export function clientCursorQuery(lastSeq: number, bootId?: string | null): string {
  const cursor = normalizeResumeCursor(lastSeq)
  if (cursor === null) return ''
  const cleanBootId = typeof bootId === 'string' ? bootId.trim() : ''
  return cleanBootId
    ? `?lastAckSeq=${cursor}&bootId=${encodeURIComponent(cleanBootId)}`
    : `?lastAckSeq=${cursor}`
}

/**
 * 「给我一份新快照」：`resume(0)` 就是游标为空。
 *
 * 客户端重载 / 页面重新挂载时用它——连接还活着但本地状态已清空，
 * 不复用这条连接就只能一直白屏。
 */
export function buildSnapshotRequest(): { type: 'resume'; lastAckSeq: number } {
  return { type: 'resume', lastAckSeq: 0 }
}

// ---------------------------------------------------------------------------
// 时间与容量（F-21 / F-44 / F-46 / O-15 的默认值集中在这里，改一处即可）
// ---------------------------------------------------------------------------

export const CLOUD_HEARTBEAT_INTERVAL_MS = 25_000
export const CLOUD_OFFLINE_TIMEOUT_MS = 60_000
/** `queued` 只覆盖“服务端已生成工单、终端尚未 ack”的窗口 */
export const CLOUD_QUEUED_ACK_WINDOW_MS = 60_000
export const CLOUD_WAITING_HUMAN_TIMEOUT_MS = 2 * 60 * 60 * 1000
/** 云端外部写操作审批超时窗口：5 分钟无人确认自动 fail-closed 拒绝 */
export const CLOUD_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000
/** 里程碑汇报节流：同一工单 ≥2 s 合并一次 */
export const CLOUD_EVENT_THROTTLE_MS = 2_000
/** 客户端通道 outbox 上限：超过就丢掉旧增量，resume 时回 snapshot */
export const CLOUD_OUTBOX_MAX_ENTRIES = 2_000
export const CLOUD_OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** 单进程并发会话/活跃工单上限（D-15 / A-21：超出排队而不是全放） */
export const CLOUD_MAX_CONCURRENT_SESSIONS = 8
/** 工单结果默认/最大回传 diff 字节上限（C-03b：供云端 Agent 按需审查，不向用户界面铺开） */
export const CLOUD_DEFAULT_DIFF_LIMIT_BYTES = 32 * 1024
export const CLOUD_MAX_DIFF_LIMIT_BYTES = 128 * 1024
/** 终端工单工具静默阈值：超过后上报 task_stalled（C-02） */
export const CLOUD_TOOL_STALL_MS = 10 * 60 * 1000
/** 云端工单静默巡检阈值：超过后主动唤醒一轮检查（C-02） */
export const CLOUD_TASK_SILENCE_CHECK_MS = 20 * 60 * 1000
/** 终端运行期工单心跳间隔（C-02） */
export const CLOUD_TASK_HEARTBEAT_MS = 60 * 1000
/** 客户端连接超时：把“静默被墙”变成可读错误（F-43 / A-19） */
export const CLOUD_CONNECT_TIMEOUT_MS = 8_000
/** 单帧最大字节上限（UTF-8）：在 JSON.parse 之前硬截断，防超大载荷 DoS */
export const MAX_CLOUD_FRAME_BYTES = 512 * 1024
/** 服务端下发完整快照帧的最大字节上限（UTF-8，4 MiB），避免合法长会话历史快照被客户端误拒 */
export const MAX_CLOUD_SNAPSHOT_FRAME_BYTES = 4 * 1024 * 1024

// ---------------------------------------------------------------------------
// 错误与连接分级
// ---------------------------------------------------------------------------

/** 帧级 / 连接级错误码；对端按它决定是重试、提示更新还是停止重试 */
export type CloudErrorCode =
  | 'protocol-version'
  | 'unauthorized'
  | 'rate-limited'
  | 'invalid-frame'
  | 'unknown-target'
  | 'conflict'
  | 'server-error'

/** 连接失败的用户可见分级（F-43） */
export type CloudConnectErrorKind =
  | 'offline'
  | 'dns'
  | 'timeout'
  | 'auth'
  | 'protocol'
  | 'server'

export function classifyConnectError(input: {
  stage: 'resolve' | 'connect' | 'tls' | 'http' | 'ws'
  status?: number
  code?: string
  message?: string
}): CloudConnectErrorKind {
  if (input.status === 401 || input.status === 403) return 'auth'
  if (input.status === 426 || input.code === 'protocol-version') return 'protocol'
  if (input.status && input.status >= 500) return 'server'
  const code = (input.code ?? '').toUpperCase()
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns'
  if (code === 'ECONNREFUSED' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH') {
    return 'offline'
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout'
  if (input.stage === 'resolve') return 'dns'
  return 'offline'
}

// ---------------------------------------------------------------------------
// 通用信封
// ---------------------------------------------------------------------------

interface FrameBase {
  v: typeof CLOUD_PROTOCOL_VERSION
}

/** 帧解码结果：失败时给出可直接回给对端的错误码 */
export type CloudFrameResult<T> =
  | { ok: true; frame: T }
  | { ok: false; code: CloudErrorCode; message: string }

export function encodeFrame(frame: unknown): string {
  return JSON.stringify(frame)
}

/** 已登记的上行帧类型：不认识就直接回 `invalid-frame`，否则会被静默丢弃、对端干等 */
export const CLIENT_TO_SERVER_TYPES: ReadonlySet<string> = new Set([
  'resume',
  'ack',
  'say',
  'retry',
  'edit_resend',
  'confirm_plan',
  'stop_reply',
  'stop_task',
  'close_unit',
  'mark_read',
  'task_message',
  'approval_response',
  'cancel_subtask',
  'ping',
])

export const DEVICE_TO_SERVER_TYPES: ReadonlySet<string> = new Set([
  'hello',
  'resume',
  'ack',
  'workspaces',
  'heartbeat',
  'task_status',
  'task_worktree',
  'task_milestone',
  'task_question',
  'task_stalled',
  'task_heartbeat',
  'task_result',
  'task_failed',
  'task_interrupted',
  'unit_closed',
  'unit_state',
  'ping',
])

export const SERVER_TO_CLIENT_TYPES: ReadonlySet<string> = new Set([
  'snapshot',
  'event',
  'ack',
  'pong',
  'error',
])

export const SERVER_TO_DEVICE_TYPES: ReadonlySet<string> = new Set([
  'ack',
  'task',
  'task_cancel',
  'task_answer',
  'task_message',
  'close_unit',
  'pong',
  'error',
])

const nonEmptyStr = z.string().min(1)
const idStr = nonEmptyStr.max(256)
const roleIdStr = z.string().regex(CLOUD_ROLE_ID_RE, 'Invalid role id')
const finiteNum = z.number().finite()
const nonNegInt = z.number().int().min(0)
const versionField = z.number().int().min(CLOUD_PROTOCOL_MIN_VERSION).max(CLOUD_PROTOCOL_VERSION)

const cloudErrorCodeSchema = z.enum([
  'protocol-version',
  'unauthorized',
  'rate-limited',
  'invalid-frame',
  'unknown-target',
  'conflict',
  'server-error',
])

const cloudAgentStatusSchema = z.enum(['idle', 'thinking', 'replying', 'error'])
const cloudChatRoleSchema = z.enum(['user', 'assistant', 'system', 'event'])

const cloudTaskTerminalReasonSchema = z.enum([
  'device-offline',
  'user-cancel',
  'app-quit',
  'ack-timeout',
  'waiting-human-timeout',
  'failed',
  'completed',
])

const cloudWorkspaceInfoSchema = z
  .object({
    path: nonEmptyStr.max(1_024),
    name: z.string().max(256),
    isGit: z.boolean(),
    remote: z.string().max(512).optional(),
    defaultBranch: z.string().max(256).optional(),
  })
  .loose()

const cloudChangedFileSchema = z.object({
  path: nonEmptyStr.max(1_024),
  kind: z.enum(['added', 'modified', 'deleted', 'renamed']),
  attention: z.string().max(512).optional(),
})

const cloudSecretHitSchema = z.object({
  path: nonEmptyStr.max(1_024),
  line: finiteNum,
  kind: nonEmptyStr.max(128),
})

const cloudTaskDiffSchema = z.object({
  bytes: finiteNum.min(0),
  excerpt: z.string().max(CLOUD_MAX_DIFF_LIMIT_BYTES * 2),
  truncated: z.boolean().optional(),
})

const cloudTaskTestsSchema = z.object({
  command: z.string().max(1_024),
  passed: z.boolean(),
  excerpt: z.string().max(16_000).optional(),
})

/** 终端上行工单各文本字段的协议字符上限（设备侧裁剪与服务端 Zod 共用单一真相源） */
export const CLOUD_TASK_SUMMARY_MAX_CHARS = 32_000
export const CLOUD_TASK_NOTES_MAX_CHARS = 8_000
export const CLOUD_TASK_ERROR_MAX_CHARS = 8_000
export const CLOUD_TASK_MILESTONE_MAX_CHARS = 8_000
export const CLOUD_TASK_QUESTION_MAX_CHARS = 100_000
export const CLOUD_TASK_INTERRUPTED_REASON_MAX_CHARS = 2_000

const cloudTaskResultSchema = z.object({
  summary: z.string().max(CLOUD_TASK_SUMMARY_MAX_CHARS),
  changedFiles: z.array(cloudChangedFileSchema).max(2_000),
  tests: cloudTaskTestsSchema.optional(),
  diff: cloudTaskDiffSchema.optional(),
  branch: z.string().max(256).optional(),
  commit: z.string().max(128).optional(),
  notes: z.string().max(CLOUD_TASK_NOTES_MAX_CHARS).optional(),
  secretHits: z.array(cloudSecretHitSchema).max(2_000).optional(),
  worktreeClean: z.boolean().optional(),
})

const cloudTaskStatusSchema = z.enum([
  'queued',
  'assigned',
  'running',
  'waiting_human',
  'done',
  'failed',
  'cancelled',
  'expired',
  'rejected',
  'interrupted',
])

const cloudTaskProgressSchema = z
  .object({
    step: finiteNum,
    totalSteps: finiteNum.optional(),
    summary: z.string().max(32_000).optional(),
    currentTool: z.string().max(256).optional(),
    changedFiles: z.array(cloudChangedFileSchema).max(2_000).optional(),
    secretHits: z.array(cloudSecretHitSchema).max(2_000).optional(),
    diff: cloudTaskDiffSchema.optional(),
    branch: z.string().max(256).optional(),
    commit: z.string().max(128).optional(),
    lastEventAt: finiteNum,
  })
  .loose()

const cloudTaskSpecSchema = z
  .object({
    workUnitId: idStr,
    deviceId: idStr,
    repo: z
      .object({
        workspacePath: nonEmptyStr.max(1_024),
        remote: z.string().max(512).optional(),
        baseBranch: z.string().max(256).optional(),
      })
      .loose(),
    title: z.string().max(1_024),
    background: z.string().max(64_000),
    goal: z.string().max(64_000),
    acceptance: z.string().max(64_000),
    expectedChanges: z.string().max(32_000).optional(),
    forbidden: z.array(z.string().max(1_024)).max(200).optional(),
    output: z
      .object({
        summary: z.boolean(),
        changeList: z.boolean(),
        testResult: z.boolean(),
        diffLimitBytes: finiteNum.min(0).optional(),
      })
      .loose(),
    commit: z.boolean(),
    authorizationId: idStr,
  })
  .loose()

const cloudTaskSnapshotSchema = z
  .object({
    id: idStr,
    roleId: roleIdStr.optional(),
    spec: cloudTaskSpecSchema,
    status: cloudTaskStatusSchema,
    idempotencyKey: z.string().max(512),
    createdAt: finiteNum,
    dispatchedAt: finiteNum.nullable().optional(),
    updatedAt: finiteNum,
    startedAt: finiteNum.optional(),
    finishedAt: finiteNum.optional(),
    terminalReason: cloudTaskTerminalReasonSchema.optional(),
    progress: cloudTaskProgressSchema,
    question: z
      .object({
        id: idStr,
        text: z.string().max(100_000),
        at: finiteNum,
      })
      .optional(),
    error: z.string().max(8_000).optional(),
  })
  .loose()

const cloudDeviceSnapshotSchema = z
  .object({
    id: idStr,
    name: z.string().max(256),
    platform: z.string().max(128),
    online: z.boolean(),
    lastSeenAt: finiteNum,
    workspaces: z.array(cloudWorkspaceInfoSchema).max(500),
    runningTaskIds: z.array(idStr).max(200),
  })
  .loose()

const cloudUnitViewSchema = z
  .object({
    unitId: idStr,
    deviceId: idStr,
    workspacePath: nonEmptyStr.max(1_024),
    worktreePath: z.string().max(1_024).optional(),
    branch: z.string().max(256).optional(),
    createdAt: finiteNum,
    closedAt: finiteNum.nullable(),
    closeRequestedAt: finiteNum.optional(),
    dirtyAt: finiteNum.optional(),
  })
  .loose()

const cloudAuthorizationViewSchema = z
  .object({
    id: idStr,
    roleId: roleIdStr.optional(),
    items: z
      .array(
        z.object({
          deviceId: idStr,
          workspacePath: nonEmptyStr.max(1_024),
        })
      )
      .max(200),
    quota: nonNegInt,
    used: nonNegInt,
    confirmedAt: finiteNum,
    confirmedSummary: z.string().max(2_000),
    expiresAt: finiteNum,
  })
  .loose()

const cloudAttachmentMetaSchema = z
  .object({
    id: idStr,
    filename: nonEmptyStr.max(256),
    mimeType: nonEmptyStr.max(128),
    kind: z.enum(['image', 'document', 'audio']),
    sizeBytes: nonNegInt,
    durationSec: finiteNum.min(0).max(3600).optional(),
    transcript: z.string().max(16_000).optional(),
  })
  .loose()

const cloudChatTraceItemSchema = z
  .object({
    id: nonEmptyStr.max(256),
    toolName: nonEmptyStr.max(256),
    summary: z.string().max(8_000),
    status: z.enum(['running', 'ok', 'error']),
    durationMs: finiteNum.optional(),
    resultPreview: z.string().max(8_000).optional(),
  })
  .loose()

const cloudChatMessageSchema = z
  .object({
    id: nonEmptyStr.max(256),
    role: cloudChatRoleSchema,
    text: z.string().max(200_000),
    at: finiteNum,
    streaming: z.boolean().optional(),
    error: z.string().max(8_000).optional(),
    thinking: z.string().max(200_000).optional(),
    thinkingRedacted: z.boolean().optional(),
    thinkingDurationMs: finiteNum.optional(),
    traces: z.array(cloudChatTraceItemSchema).max(200).optional(),
    attachments: z.array(cloudAttachmentMetaSchema).max(16).optional(),
    taskEvent: z
      .object({
        taskId: z.string().max(256).optional(),
        kind: nonEmptyStr.max(64),
      })
      .optional(),
    usage: z
      .object({
        input: finiteNum.optional(),
        output: finiteNum.optional(),
        reasoning: finiteNum.optional(),
        cost: finiteNum.optional(),
      })
      .optional(),
  })
  .loose()

const cloudRuntimeStateSchema = z
  .object({
    status: cloudAgentStatusSchema,
    turnStartedAt: finiteNum.optional(),
    canStopReply: z.boolean(),
    error: z.string().max(8_000).optional(),
    model: z
      .object({
        provider: nonEmptyStr.max(128),
        id: nonEmptyStr.max(256),
      })
      .optional(),
  })
  .loose()

const cloudAwaySummarySchema = z
  .object({
    since: finiteNum,
    until: finiteNum,
    items: z
      .array(
        z.object({
          taskId: idStr,
          title: z.string().max(1_024),
          status: cloudTaskStatusSchema,
          terminalReason: cloudTaskTerminalReasonSchema.optional(),
          at: finiteNum,
        })
      )
      .max(500),
    text: z.string().max(32_000),
  })
  .loose()

export const cloudToolApprovalPolicySchema = z.enum(['allow', 'ask', 'deny'])

const cloudToolApprovalActionSchema = z.enum(['allow-once', 'allow-tool', 'deny'])

const cloudPendingApprovalSchema = z
  .object({
    requestId: idStr,
    roleId: roleIdStr.optional(),
    toolCallId: z.string().max(256),
    toolName: nonEmptyStr.max(256),
    serverId: z.string().max(128).optional(),
    serverName: z.string().max(256).optional(),
    rawToolName: z.string().max(256).optional(),
    destructive: z.boolean().optional(),
    onceOnly: z.boolean().optional(),
    summary: z.string().max(4_000),
    argsPreview: z.string().max(8_000).optional(),
    createdAt: finiteNum,
    expiresAt: finiteNum,
  })
  .loose()

const cloudSubagentStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
])

const cloudSubagentStepStatusSchema = z.enum(['running', 'done', 'error', 'blocked'])

const cloudSubagentStepSchema = z
  .object({
    toolName: nonEmptyStr.max(256),
    argsPreview: z.string().max(400).optional(),
    status: cloudSubagentStepStatusSchema,
    durationMs: finiteNum.optional(),
    startedAt: finiteNum,
  })
  .loose()

const cloudSubagentRunSchema = z
  .object({
    id: idStr,
    title: z.string().max(512),
    callerRoleId: roleIdStr.optional(),
    targetRoleId: roleIdStr.optional(),
    targetRoleName: z.string().max(128).optional(),
    status: cloudSubagentStatusSchema,
    currentTool: z.string().max(256).optional(),
    turnsCount: nonNegInt.optional(),
    toolCallsCount: nonNegInt,
    steps: z.array(cloudSubagentStepSchema).max(80).optional(),
    summary: z.string().max(16_000).optional(),
    report: z.string().max(200_000).optional(),
    error: z.string().max(8_000).optional(),
    knowledgeDocId: z.string().max(256).optional(),
    scheduleId: z.string().max(256).optional(),
    createdAt: finiteNum,
    startedAt: finiteNum.optional(),
    finishedAt: finiteNum.optional(),
  })
  .loose()

export const cloudRoleAvatarSchema = z.enum(CLOUD_ROLE_AVATARS)
export const cloudRoleMemoryPolicySchema = z.enum(['global_plus_role', 'role_only', 'global_only'])
export const cloudRoleCapabilitiesSchema = z
  .object({
    webSearch: z.boolean(),
    knowledgeRead: z.boolean(),
    knowledgeWrite: z.boolean(),
    memoryReadWrite: z.boolean(),
    schedules: z.boolean(),
    desktopDispatch: z.boolean(),
    subagents: z.boolean(),
    mcpMode: z.enum(['all', 'selected', 'none']),
    mcpServerIds: z.array(idStr).max(64).optional(),
    allowAsSubagent: z.boolean(),
    bash: z.boolean().optional(),
    disabledSkillIds: z.array(idStr).max(128).optional(),
  })
  .loose()

const cloudRoleCompanionConfigSchema = z
  .object({
    mode: z.enum(['assistant', 'companion']),
    userNickname: z.string().max(40).optional(),
    relationship: z.string().max(80).optional(),
    antiSlop: z.boolean(),
    replyLength: z.enum(['short', 'balanced', 'detailed']),
    burstCoalesceMs: finiteNum,
    splitReplies: z.boolean(),
    showTechnicalDetails: z.boolean().optional(),
    proactive: z
      .object({
        level: z.enum(['off', 'events_only', 'gentle']),
        maxPerDay: finiteNum,
        minGapHours: finiteNum,
      })
      .loose(),
    voice: z
      .object({
        enabled: z.boolean(),
        voiceId: z.string().max(80).optional(),
        speed: finiteNum.optional(),
        autoPlay: z.boolean().optional(),
      })
      .loose()
      .optional(),
  })
  .loose()

export const cloudRoleSummarySchema = z
  .object({
    id: roleIdStr,
    slug: nonEmptyStr.max(64),
    name: nonEmptyStr.max(128),
    avatar: cloudRoleAvatarSchema,
    description: z.string().max(512),
    isDefault: z.boolean(),
    archived: z.boolean(),
    sortOrder: finiteNum,
    modelId: z.string().max(256).nullable(),
    thinkingLevel: z.string().max(64).nullable(),
    capabilities: cloudRoleCapabilitiesSchema,
    memoryPolicy: cloudRoleMemoryPolicySchema,
    knowledgeTags: z.array(z.string().max(64)).max(24),
    useGlobalUserProfile: z.boolean().optional(),
    companionConfig: cloudRoleCompanionConfigSchema.optional(),
    status: cloudAgentStatusSchema,
    canStopReply: z.boolean(),
    unreadCount: nonNegInt,
    lastMessagePreview: z.string().max(400).optional(),
    lastMessageAt: finiteNum.optional(),
    createdAt: finiteNum,
    updatedAt: finiteNum,
  })
  .loose()

const cloudSnapshotSchema = z
  .object({
    serverVersion: z.string().max(128),
    protocol: versionField,
    bootId: idStr.optional(),
    lastSeq: nonNegInt,
    lastReadSeq: nonNegInt.optional(),
    unreadCount: nonNegInt.optional(),
    activeRoleId: roleIdStr.optional(),
    roles: z.array(cloudRoleSummarySchema).max(200).optional(),
    cloud: cloudRuntimeStateSchema,
    messages: z.array(cloudChatMessageSchema).max(500),
    tasks: z.array(cloudTaskSnapshotSchema).max(500),
    devices: z.array(cloudDeviceSnapshotSchema).max(500),
    units: z.array(cloudUnitViewSchema).max(500),
    authorizations: z.array(cloudAuthorizationViewSchema).max(500),
    pendingApprovals: z.array(cloudPendingApprovalSchema).max(100).optional(),
    subagentRuns: z.array(cloudSubagentRunSchema).max(100).optional(),
    capabilities: z.array(z.string().max(64)).max(64).optional(),
    awaySummary: cloudAwaySummarySchema.optional(),
  })
  .loose()

const cloudEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('message_start'),
      roleId: roleIdStr.optional(),
      messageId: nonEmptyStr.max(256),
      role: cloudChatRoleSchema,
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      type: z.literal('text_delta'),
      roleId: roleIdStr.optional(),
      messageId: nonEmptyStr.max(256),
      delta: z.string().max(200_000),
    })
    .loose(),
  z
    .object({
      type: z.literal('message_end'),
      roleId: roleIdStr.optional(),
      messageId: nonEmptyStr.max(256),
      text: z.string().max(200_000),
      at: finiteNum,
      error: z.string().max(8_000).optional(),
      attachments: z.array(cloudAttachmentMetaSchema).max(16).optional(),
    })
    .loose(),
  z
    .object({
      type: z.literal('trace'),
      roleId: roleIdStr.optional(),
      messageId: z.string().max(256).optional(),
      trace: z.object({ type: nonEmptyStr.max(64) }).loose(),
    })
    .loose(),
  z
    .object({
      type: z.literal('cloud_status'),
      roleId: roleIdStr.optional(),
      status: cloudAgentStatusSchema,
      error: z.string().max(8_000).optional(),
    })
    .loose(),
  z.object({ type: z.literal('task'), task: cloudTaskSnapshotSchema }).loose(),
  z.object({ type: z.literal('device'), device: cloudDeviceSnapshotSchema }).loose(),
  z.object({ type: z.literal('unit'), unit: cloudUnitViewSchema }).loose(),
  z
    .object({
      type: z.literal('notice'),
      level: z.enum(['info', 'warn', 'error']),
      text: z.string().max(8_000),
      at: finiteNum,
      key: z.string().max(256).optional(),
    })
    .loose(),
  z
    .object({
      type: z.literal('read_state'),
      roleId: roleIdStr.optional(),
      lastReadSeq: nonNegInt,
      unreadCount: nonNegInt,
      roleUnreadCount: nonNegInt.optional(),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      type: z.literal('approval_request'),
      approval: cloudPendingApprovalSchema,
    })
    .loose(),
  z
    .object({
      type: z.literal('approval_resolved'),
      requestId: idStr,
      toolName: nonEmptyStr.max(256),
      action: cloudToolApprovalActionSchema,
      reason: z.string().max(2_000).optional(),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      type: z.literal('subagent_run'),
      run: cloudSubagentRunSchema,
    })
    .loose(),
  z
    .object({
      type: z.literal('roles_updated'),
      roles: z.array(cloudRoleSummarySchema).max(200),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      type: z.literal('role_rewound'),
      roleId: roleIdStr,
      messages: z.array(cloudChatMessageSchema).max(500),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      type: z.literal('authorizations_updated'),
      authorizations: z.array(cloudAuthorizationViewSchema).max(500),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      type: z.literal('reaction_updated'),
      roleId: roleIdStr,
      messageId: idStr,
      reactions: z.array(nonEmptyStr.max(32)).max(24),
      at: finiteNum,
    })
    .loose(),
])

/** 客户端上行帧运行时 Zod Schema（保留未知可选字段以支持前向能力扩展） */
export const clientToServerFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      v: versionField,
      type: z.literal('resume'),
      lastAckSeq: nonNegInt,
      bootId: idStr.optional(),
      capabilities: z.array(z.string().max(64)).max(64).optional(),
    })
    .loose(),
  z.object({ v: versionField, type: z.literal('ack'), seq: nonNegInt }).loose(),
  z
    .object({
      v: versionField,
      type: z.literal('say'),
      roleId: roleIdStr.optional(),
      text: z.string().max(200_000),
      clientMessageId: z.string().max(256),
      attachmentIds: z.array(idStr).max(6).optional(),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('retry'),
      roleId: roleIdStr.optional(),
      clientMessageId: z.string().max(256).optional(),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('edit_resend'),
      roleId: roleIdStr.optional(),
      text: z.string().min(1).max(200_000),
      clientMessageId: z.string().max(256).optional(),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('confirm_plan'),
      roleId: roleIdStr.optional(),
      planText: z.string().max(200_000),
      items: z
        .array(z.object({ deviceId: idStr, workspacePath: nonEmptyStr.max(1_024) }).loose())
        .max(100),
      quota: nonNegInt.max(10_000),
    })
    .loose(),
  z.object({ v: versionField, type: z.literal('stop_reply'), roleId: roleIdStr.optional() }).loose(),
  z.object({ v: versionField, type: z.literal('stop_task'), taskId: idStr }).loose(),
  z.object({ v: versionField, type: z.literal('close_unit'), unitId: idStr }).loose(),
  z
    .object({
      v: versionField,
      type: z.literal('mark_read'),
      roleId: roleIdStr.optional(),
      seq: nonNegInt.optional(),
      at: finiteNum.optional(),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_message'),
      taskId: idStr,
      text: z.string().max(200_000),
      at: finiteNum.optional(),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('approval_response'),
      requestId: idStr,
      action: cloudToolApprovalActionSchema,
      reason: z.string().max(1_000).optional(),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('cancel_subtask'),
      runId: idStr,
    })
    .loose(),
  z.object({ v: versionField, type: z.literal('ping'), at: finiteNum }).loose(),
])

/** 设备端上行帧运行时 Zod Schema（所有文本与数组字段均有严格上界，result 显式校验禁止任意 blob 透传） */
export const deviceToServerFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      v: versionField,
      type: z.literal('hello'),
      deviceId: idStr,
      workspaces: z.array(cloudWorkspaceInfoSchema).max(500),
      runningTasks: z.array(idStr).max(200).optional(),
      bootId: idStr.optional(),
      capabilities: z.array(z.string().max(64)).max(64).optional(),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('resume'),
      lastAckSeq: nonNegInt,
      bootId: idStr.optional(),
      capabilities: z.array(z.string().max(64)).max(64).optional(),
    })
    .loose(),
  z.object({ v: versionField, type: z.literal('ack'), seq: nonNegInt }).loose(),
  z
    .object({
      v: versionField,
      type: z.literal('workspaces'),
      workspaces: z.array(cloudWorkspaceInfoSchema).max(500),
    })
    .loose(),
  z.object({ v: versionField, type: z.literal('heartbeat'), at: finiteNum }).loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_status'),
      taskId: idStr,
      status: cloudTaskStatusSchema,
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_worktree'),
      taskId: idStr,
      unitId: idStr,
      path: nonEmptyStr.max(1_024),
      branch: z.string().max(256).optional(),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_milestone'),
      taskId: idStr,
      milestone: z.object({
        kind: z.enum(['accepted', 'first-change', 'tests-done', 'progress', 'uncommitted']),
        text: z.string().max(CLOUD_TASK_MILESTONE_MAX_CHARS),
        at: finiteNum,
        changedFiles: z.array(cloudChangedFileSchema).max(2_000).optional(),
      }),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_question'),
      taskId: idStr,
      questionId: idStr,
      text: z.string().max(CLOUD_TASK_QUESTION_MAX_CHARS),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_stalled'),
      taskId: idStr,
      toolName: z.string().max(256).optional(),
      idleMs: nonNegInt,
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_heartbeat'),
      taskId: idStr,
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_result'),
      taskId: idStr,
      result: cloudTaskResultSchema,
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_failed'),
      taskId: idStr,
      error: z.string().max(CLOUD_TASK_ERROR_MAX_CHARS),
      changedFiles: z.array(cloudChangedFileSchema).max(2_000).optional(),
      secretHits: z.array(cloudSecretHitSchema).max(2_000).optional(),
      worktreeClean: z.boolean().optional(),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_interrupted'),
      taskId: idStr,
      reason: z.string().max(CLOUD_TASK_INTERRUPTED_REASON_MAX_CHARS),
      worktreeClean: z.boolean().optional(),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('unit_closed'),
      unitId: idStr,
      removed: z.boolean(),
      dirty: z.boolean(),
      worktreePath: z.string().max(1_024).optional(),
      branch: z.string().max(256).optional(),
      error: z.string().max(2_000).optional(),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('unit_state'),
      unitId: idStr,
      clean: z.boolean(),
      worktreePath: z.string().max(1_024).optional(),
      at: finiteNum,
    })
    .loose(),
  z.object({ v: versionField, type: z.literal('ping'), at: finiteNum }).loose(),
])

/** 服务端 → 客户端下行帧运行时 Zod Schema */
export const serverToClientFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      v: versionField,
      type: z.literal('snapshot'),
      seq: nonNegInt,
      snapshot: cloudSnapshotSchema,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('event'),
      seq: nonNegInt,
      event: cloudEventSchema,
    })
    .loose(),
  z.object({ v: versionField, type: z.literal('ack'), seq: nonNegInt }).loose(),
  z.object({ v: versionField, type: z.literal('pong'), at: finiteNum }).loose(),
  z
    .object({
      v: versionField,
      type: z.literal('error'),
      code: cloudErrorCodeSchema,
      message: z.string().max(8_000),
      fatal: z.boolean(),
    })
    .loose(),
])

/** 服务端 → 设备端下行帧运行时 Zod Schema */
export const serverToDeviceFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      v: versionField,
      type: z.literal('ack'),
      seq: nonNegInt,
      bootId: idStr.optional(),
      capabilities: z.array(z.string().max(64)).max(64).optional(),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task'),
      seq: nonNegInt,
      task: cloudTaskSnapshotSchema,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_cancel'),
      seq: nonNegInt,
      taskId: idStr,
      reason: z.string().max(2_000),
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_answer'),
      seq: nonNegInt.optional(),
      taskId: idStr,
      questionId: idStr,
      text: z.string().max(200_000),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('task_message'),
      seq: nonNegInt,
      taskId: idStr,
      text: z.string().max(200_000),
      at: finiteNum,
    })
    .loose(),
  z
    .object({
      v: versionField,
      type: z.literal('close_unit'),
      seq: nonNegInt,
      unitId: idStr,
      reason: z.enum(['converged', 'user-close', 'sweep']),
    })
    .loose(),
  z.object({ v: versionField, type: z.literal('pong'), at: finiteNum }).loose(),
  z
    .object({
      v: versionField,
      type: z.literal('error'),
      code: cloudErrorCodeSchema,
      message: z.string().max(8_000),
      fatal: z.boolean(),
    })
    .loose(),
])

function formatZodIssues(error: z.ZodError): string {
  const first = error.issues[0]
  if (!first) return 'Frame schema validation failed.'
  const loc = first.path.length > 0 ? `${first.path.join('.')}: ` : ''
  return `${loc}${first.message}`
}

/** 纯 JS 计算字符串 UTF-8 字节数（零分配、无 Node Buffer 依赖，Web 端可用） */
function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function setsMatch(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

function isSubset(sub: ReadonlySet<string>, sup: ReadonlySet<string>): boolean {
  if (sub.size === 0 || sub.size > sup.size) return false
  for (const item of sub) {
    if (!sup.has(item)) return false
  }
  return true
}

function resolveSchemaForKnownTypes(knownTypes?: ReadonlySet<string>): z.ZodTypeAny | null {
  if (!knownTypes) return null
  if (setsMatch(knownTypes, CLIENT_TO_SERVER_TYPES)) return clientToServerFrameSchema
  if (setsMatch(knownTypes, DEVICE_TO_SERVER_TYPES)) return deviceToServerFrameSchema
  if (setsMatch(knownTypes, SERVER_TO_CLIENT_TYPES)) return serverToClientFrameSchema
  if (setsMatch(knownTypes, SERVER_TO_DEVICE_TYPES)) return serverToDeviceFrameSchema
  // 允许调用方传入单向帧集合的子集（如只解特定类型），唯一匹配时同样执行对应方向 Zod 校验
  const candidates: z.ZodTypeAny[] = []
  if (isSubset(knownTypes, CLIENT_TO_SERVER_TYPES)) candidates.push(clientToServerFrameSchema)
  if (isSubset(knownTypes, DEVICE_TO_SERVER_TYPES)) candidates.push(deviceToServerFrameSchema)
  if (isSubset(knownTypes, SERVER_TO_CLIENT_TYPES)) candidates.push(serverToClientFrameSchema)
  if (isSubset(knownTypes, SERVER_TO_DEVICE_TYPES)) candidates.push(serverToDeviceFrameSchema)
  return candidates.length === 1 ? candidates[0] : null
}

/**
 * 解帧：先硬校验 UTF-8 字节上限再 JSON.parse（防超大载荷 DoS），
 * 随后校验对象形态、`v` 兼容范围、`type` 登记表，并对四条方向自动执行 Zod 运行时字段校验。
 */
export function decodeFrame<T extends FrameBase>(
  raw: unknown,
  knownTypes?: ReadonlySet<string>,
  maxBytes?: number
): CloudFrameResult<T> {
  if (typeof raw !== 'string') return { ok: false, code: 'invalid-frame', message: 'Frame must be text.' }
  const effectiveMaxBytes =
    maxBytes ??
    (knownTypes && setsMatch(knownTypes, SERVER_TO_CLIENT_TYPES)
      ? MAX_CLOUD_SNAPSHOT_FRAME_BYTES
      : MAX_CLOUD_FRAME_BYTES)
  // O(1) 快速路径：字符数 > 上限时 UTF-8 字节数必然超限；字符数 * 3 <= 上限时必然不超限
  if (
    raw.length > effectiveMaxBytes ||
    (raw.length * 3 > effectiveMaxBytes && utf8ByteLength(raw) > effectiveMaxBytes)
  ) {
    return {
      ok: false,
      code: 'invalid-frame',
      message: `Frame exceeds maximum size of ${effectiveMaxBytes} bytes.`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, code: 'invalid-frame', message: 'Frame is not valid JSON.' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'invalid-frame', message: 'Frame must be an object.' }
  }
  const version = (parsed as { v?: unknown }).v
  if (
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    version < CLOUD_PROTOCOL_MIN_VERSION ||
    version > CLOUD_PROTOCOL_VERSION
  ) {
    return {
      ok: false,
      code: 'protocol-version',
      message: `Protocol version ${String(version)} is not supported (need ${CLOUD_PROTOCOL_VERSION}).`,
    }
  }
  const type = (parsed as { type?: unknown }).type
  if (typeof type !== 'string') {
    return { ok: false, code: 'invalid-frame', message: 'Frame is missing type.' }
  }
  if (knownTypes && !knownTypes.has(type)) {
    return { ok: false, code: 'invalid-frame', message: `Unknown frame type "${type}".` }
  }
  const schema = resolveSchemaForKnownTypes(knownTypes)
  if (schema) {
    const validated = schema.safeParse(parsed)
    if (!validated.success) {
      return { ok: false, code: 'invalid-frame', message: formatZodIssues(validated.error) }
    }
    return { ok: true, frame: validated.data as unknown as T }
  }
  return { ok: true, frame: parsed as T }
}

export function parseClientToServerFrame(raw: unknown): CloudFrameResult<ClientToServerFrame> {
  return decodeFrame<ClientToServerFrame>(raw, CLIENT_TO_SERVER_TYPES, MAX_CLOUD_FRAME_BYTES)
}

export function parseDeviceToServerFrame(raw: unknown): CloudFrameResult<DeviceToServerFrame> {
  return decodeFrame<DeviceToServerFrame>(raw, DEVICE_TO_SERVER_TYPES, MAX_CLOUD_FRAME_BYTES)
}

export function parseServerToClientFrame(raw: unknown): CloudFrameResult<ServerToClientFrame> {
  return decodeFrame<ServerToClientFrame>(
    raw,
    SERVER_TO_CLIENT_TYPES,
    MAX_CLOUD_SNAPSHOT_FRAME_BYTES
  )
}

export function parseServerToDeviceFrame(raw: unknown): CloudFrameResult<ServerToDeviceFrame> {
  return decodeFrame<ServerToDeviceFrame>(raw, SERVER_TO_DEVICE_TYPES, MAX_CLOUD_FRAME_BYTES)
}

// ---------------------------------------------------------------------------
// 共享的数据模型
// ---------------------------------------------------------------------------

/** 工单状态机（F-20）；终态由服务端先落者胜（F-21） */
export type CloudTaskStatus =
  | 'queued'
  | 'assigned'
  | 'running'
  | 'waiting_human'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'expired'
  | 'rejected'
  | 'interrupted'

export const CLOUD_TASK_TERMINAL_STATUSES: readonly CloudTaskStatus[] = [
  'done',
  'failed',
  'cancelled',
  'expired',
  'rejected',
  'interrupted',
]

export function isTerminalTaskStatus(status: CloudTaskStatus): boolean {
  return CLOUD_TASK_TERMINAL_STATUSES.includes(status)
}

/** 服务端先落终态者胜：后到的终态只能作附注，不能覆盖 */
export type CloudTaskTerminalReason =
  | 'device-offline'
  | 'user-cancel'
  | 'app-quit'
  | 'ack-timeout'
  | 'waiting-human-timeout'
  | 'failed'
  | 'completed'

export type CloudChangedFileKind = 'added' | 'modified' | 'deleted' | 'renamed'

/** 改动清单条目；`attention` 是 `.env*` / lock / CI / hooks 一类需要点名的原因 */
export interface CloudChangedFile {
  path: string
  kind: CloudChangedFileKind
  attention?: string
}

/** 疑似密钥命中：只报位置，绝不打印值（F-36） */
export interface CloudSecretHit {
  path: string
  line: number
  kind: string
}

export interface CloudTaskProgress {
  step: number
  totalSteps?: number
  summary?: string
  currentTool?: string
  changedFiles?: CloudChangedFile[]
  /** 疑似密钥命中：只存位置与类型，绝不存值（F-36 / A-29） */
  secretHits?: CloudSecretHit[]
  /** 脱敏且受字节上限控制的精简 diff（C-03b，供云端 Agent 调 get_task 按需审查） */
  diff?: { bytes: number; excerpt: string; truncated?: boolean }
  branch?: string
  /** 工作单元收敛后的提交（同一 unit 只能有一次，F-19a） */
  commit?: string
  lastEventAt: number
}

/** 派活内容：终端看不到用户与云端的对话，必须自包含（F-19） */
export interface CloudTaskSpec {
  workUnitId: string
  deviceId: string
  repo: {
    /** 终端侧绝对路径；派活时由 deviceId 的工作区清单校验 */
    workspacePath: string
    remote?: string
    baseBranch?: string
  }
  title: string
  background: string
  goal: string
  acceptance: string
  /** 沟通用：预期动哪些地方，不是执行约束 */
  expectedChanges?: string
  forbidden?: string[]
  output: {
    summary: boolean
    changeList: boolean
    testResult: boolean
    diffLimitBytes?: number
  }
  /** 由云端按工作单元判定：本单是否产出提交 */
  commit: boolean
  /** 授权凭据（G9）：服务端用它强制校验设备 × 仓库 × 额度 */
  authorizationId: string
}

export interface CloudTaskSnapshot {
  id: string
  /** 派发该工单的角色 ID（缺省为 'default'） */
  roleId?: string
  spec: CloudTaskSpec
  status: CloudTaskStatus
  idempotencyKey: string
  createdAt: number
  /** 实际下发给终端的时间；`null` 表示仍在 FIFO 队列等前序工单，不计入 60s ACK 超时 */
  dispatchedAt?: number | null
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  terminalReason?: CloudTaskTerminalReason
  progress: CloudTaskProgress
  /** 当前等待回答的问题（status === 'waiting_human' 时存在） */
  question?: { id: string; text: string; at: number }
  error?: string
}

/** 终端执行结果：汇报必须可验证（F-34） */
export interface CloudTaskResult {
  summary: string
  changedFiles: CloudChangedFile[]
  tests?: { command: string; passed: boolean; excerpt?: string }
  diff?: { bytes: number; excerpt: string; truncated?: boolean }
  branch?: string
  commit?: string
  notes?: string
  secretHits?: CloudSecretHit[]
  /**
   * 工单结束时工作树是否干净（`git status --porcelain` 无输出；ignored 文件不算脏）。
   * 服务端据此决定能不能自动回收：干净 = 什么都没留下来，删了不丢东西。
   */
  worktreeClean?: boolean
}

export interface CloudTaskQuestion {
  id: string
  taskId: string
  text: string
  at: number
  answer?: { text: string; at: number; source: 'cloud' | 'user' }
}

export interface CloudWorkspaceInfo {
  /** 绝对路径；派活按它定位仓库 */
  path: string
  name: string
  remote?: string
  defaultBranch?: string
  /** 非 git 目录不接受派活（G10） */
  isGit: boolean
}

export interface CloudDeviceSnapshot {
  id: string
  name: string
  platform: string
  online: boolean
  lastSeenAt: number
  workspaces: CloudWorkspaceInfo[]
  /** 设备上正在执行的工单数（单设备并发 1） */
  runningTaskIds: string[]
}

// ---------------------------------------------------------------------------
// 会话与指示器（F-27 / F-48 / F-49）
// ---------------------------------------------------------------------------

export type CloudAgentStatus = 'idle' | 'thinking' | 'replying' | 'error'

export interface CloudRuntimeState {
  status: CloudAgentStatus
  turnStartedAt?: number
  /** 「停止云端回复」是否可用（与「停止工单」是两个动作，F-30a） */
  canStopReply: boolean
  error?: string
  /** 只暴露 provider / 模型名；Key 永不出服务器 */
  model?: { provider: string; id: string }
}

export type CloudChatRole = 'user' | 'assistant' | 'system' | 'event'

export interface CloudChatTraceItem {
  id: string
  toolName: string
  summary: string
  status: 'running' | 'ok' | 'error'
  durationMs?: number
  resultPreview?: string
}

export interface CloudAttachmentMeta {
  id: string
  filename: string
  mimeType: string
  kind: 'image' | 'document' | 'audio'
  sizeBytes: number
  durationSec?: number
  transcript?: string
}

export interface CloudChatMessage {
  id: string
  role: CloudChatRole
  text: string
  at: number
  streaming?: boolean
  error?: string
  /** 助手思考过程文本（重连快照保留，实时流由 thinking_delta trace 追加） */
  thinking?: string
  thinkingRedacted?: boolean
  thinkingDurationMs?: number
  /** 工具调用摘要列表（重连快照保留） */
  traces?: CloudChatTraceItem[]
  /** 本条消息附带的轻量化附件元数据（真实文件通过 HTTP /v1/attachments/:id 获取） */
  attachments?: CloudAttachmentMeta[]
  /** 由工单事件唤醒的一轮：UI 上要与用户发言区分（A-31） */
  taskEvent?: { taskId?: string; kind: string }
  usage?: { input?: number; output?: number; reasoning?: number; cost?: number }
}

/** 离线期汇总条目（F-51 / A-23）：客户端离开期间落终态或进入 waiting_human 的工单 */
export interface CloudAwaySummaryItem {
  taskId: string
  title: string
  status: CloudTaskStatus
  terminalReason?: CloudTaskTerminalReason
  at: number
}

/** 服务端产出的离线期汇报，随重连快照下发（不重复触发大模型调用） */
export interface CloudAwaySummary {
  since: number
  until: number
  items: CloudAwaySummaryItem[]
  text: string
}

export type CloudToolApprovalPolicy = 'allow' | 'ask' | 'deny'

export type CloudToolApprovalAction = 'allow-once' | 'allow-tool' | 'deny'

export interface CloudPendingApproval {
  requestId: string
  /** 发起审批的角色 ID（缺省为 'default'） */
  roleId?: string
  toolCallId: string
  toolName: string
  serverId?: string
  serverName?: string
  rawToolName?: string
  destructive?: boolean
  /** 若为 true，禁止「始终信任」永久放行，每次调用均需单次确认 */
  onceOnly?: boolean
  summary: string
  argsPreview?: string
  createdAt: number
  expiresAt: number
}

export type CloudSubagentStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export type CloudSubagentStepStatus = 'running' | 'done' | 'error' | 'blocked'

export interface CloudSubagentStepSnapshot {
  toolName: string
  argsPreview?: string
  status: CloudSubagentStepStatus
  durationMs?: number
  startedAt: number
}

export interface CloudSubagentRunSnapshot {
  id: string
  title: string
  /** 派发该后台子任务的调用方角色 ID（完成后唤醒对应角色） */
  callerRoleId?: string
  /** 被委派执行的专家角色 ID（缺省表示内置通用研究员） */
  targetRoleId?: string
  /** 被委派执行的专家角色名称（UI 展示用） */
  targetRoleName?: string
  status: CloudSubagentStatus
  currentTool?: string
  turnsCount?: number
  toolCallsCount: number
  steps?: CloudSubagentStepSnapshot[]
  summary?: string
  report?: string
  error?: string
  knowledgeDocId?: string
  scheduleId?: string
  createdAt: number
  startedAt?: number
  finishedAt?: number
}

/** 多角色列表与运行状态摘要（WS 快照与 roles_updated 事件下发） */
export interface CloudRoleSummary {
  id: string
  slug: string
  name: string
  avatar: CloudRoleAvatar
  description: string
  isDefault: boolean
  archived: boolean
  sortOrder: number
  modelId: string | null
  thinkingLevel: string | null
  capabilities: CloudRoleCapabilities
  memoryPolicy: CloudRoleMemoryPolicy
  knowledgeTags: string[]
  /** 是否读取全局用户档案 memory/USER.md（缺省按 true 处理） */
  useGlobalUserProfile?: boolean
  /** 角色级持久化陪伴模式配置（缺省按 assistant 助理模式处理） */
  companionConfig?: CloudRoleCompanionConfig
  status: CloudAgentStatus
  canStopReply: boolean
  unreadCount: number
  lastMessagePreview?: string
  lastMessageAt?: number
  createdAt: number
  updatedAt: number
}

export interface CloudSnapshot {
  serverVersion: string
  protocol: typeof CLOUD_PROTOCOL_VERSION
  /** 服务端进程本次启动的唯一标识；重连续传时若不匹配必须回发全量快照 */
  bootId?: string
  lastSeq: number
  /** 服务端持久化的最后已读游标（F-52 / C-03c） */
  lastReadSeq?: number
  /** 未读数：助手回复、工单终态或需决定通知（F-52 / C-03c） */
  unreadCount?: number
  /** 快照默认激活角色 ID（缺省 'default'） */
  activeRoleId?: string
  /** 全部可用角色摘要列表（多角色通讯录） */
  roles?: CloudRoleSummary[]
  cloud: CloudRuntimeState
  messages: CloudChatMessage[]
  tasks: CloudTaskSnapshot[]
  devices: CloudDeviceSnapshot[]
  /** 工作单元：一个单元一个工作树（F-19a），UI 据此提供「结束工作单元」 */
  units: CloudUnitView[]
  /** 当前有效的授权（UI 用来显示「已授权 N 张 / 剩 M 张」） */
  authorizations: CloudAuthorizationView[]
  /** 当前等待用户确认的云端工具调用（P0-1 分级审批） */
  pendingApprovals?: CloudPendingApproval[]
  /** 最近后台 Sub-Agent 任务快照（P0-2） */
  subagentRuns?: CloudSubagentRunSnapshot[]
  /** 服务端支持的可协商协议能力 */
  capabilities?: CloudProtocolCapability[]
  /** 客户端离线期间的工单汇总（F-51 / A-23）；无变化时省略 */
  awaySummary?: CloudAwaySummary
}

/**
 * 工作单元的对外视图。
 *
 * 回收语义（F-19a / A-43）：工单进终态且该单元无后续工单时，**干净树自动回收**；
 * 脏树保留并在此处标 `dirtyAt`，由用户手动结束。`closedAt` 只在**设备回执后**才写。
 */
export interface CloudUnitView {
  unitId: string
  deviceId: string
  workspacePath: string
  worktreePath?: string
  branch?: string
  createdAt: number
  /** 已回收；脏树保留时保持 null（表示“还在等用户处理”） */
  closedAt: number | null
  /** 已发出回收请求、还没收到设备回执 */
  closeRequestedAt?: number
  /** 最近一次回收因脏树被拒的时间（UI 标「待清理」） */
  dirtyAt?: number
}

/** 对客户端只暴露授权范围与额度，不暴露内部实现 */
export interface CloudAuthorizationView {
  id: string
  /** 授予该派活方案的角色 ID（历史老数据缺省视为 'default'） */
  roleId?: string
  items: Array<{ deviceId: string; workspacePath: string }>
  quota: number
  used: number
  confirmedAt: number
  confirmedSummary: string
  expiresAt: number
}

/** 服务端 → 客户端的增量事件 */
export type CloudEvent =
  | { type: 'message_start'; roleId?: string; messageId: string; role: CloudChatRole; at: number }
  | { type: 'text_delta'; roleId?: string; messageId: string; delta: string }
  | {
      type: 'message_end'
      roleId?: string
      messageId: string
      text: string
      at: number
      error?: string
      attachments?: CloudAttachmentMeta[]
    }
  | { type: 'trace'; roleId?: string; messageId?: string; trace: AgentTraceEvent }
  | { type: 'cloud_status'; roleId?: string; status: CloudAgentStatus; error?: string }
  | { type: 'task'; task: CloudTaskSnapshot }
  | { type: 'device'; device: CloudDeviceSnapshot }
  | { type: 'unit'; unit: CloudUnitView }
  | {
      type: 'notice'
      level: 'info' | 'warn' | 'error'
      text: string
      at: number
      /** 稳定键：同一件事重复通知时去重（例如“你离开期间…”） */
      key?: string
    }
  /** 已读状态多端同步（F-52 / C-03c；多角色下支持按 roleId 更新单角色未读） */
  | {
      type: 'read_state'
      roleId?: string
      lastReadSeq: number
      unreadCount: number
      roleUnreadCount?: number
      at: number
    }
  /** 云端外部写操作审批请求（P0-1） */
  | {
      type: 'approval_request'
      approval: CloudPendingApproval
    }
  /** 云端审批解除（任一端确认 / 拒绝 / 超时 / 中止后同步消卡） */
  | {
      type: 'approval_resolved'
      requestId: string
      toolName: string
      action: CloudToolApprovalAction
      reason?: string
      at: number
    }
  /** 后台 Sub-Agent 任务状态/进度更新（P0-2） */
  | {
      type: 'subagent_run'
      run: CloudSubagentRunSnapshot
    }
  /** 角色列表变更广播（创建 / 编辑 / 归档 / 删除 / 未读变更） */
  | {
      type: 'roles_updated'
      roles: CloudRoleSummary[]
      at: number
    }
  /** 指定角色分支回退（retry / edit_resend）后的完整消息列表同步 */
  | {
      type: 'role_rewound'
      roleId: string
      messages: CloudChatMessage[]
      at: number
    }
  /** 授权列表变更同步（创建 / 消耗额度 / 撤销后实时刷新 UI） */
  | {
      type: 'authorizations_updated'
      authorizations: CloudAuthorizationView[]
      at: number
    }
  /** 消息轻量反应变更同步（Companion Phase 4） */
  | {
      type: 'reaction_updated'
      roleId: string
      messageId: string
      reactions: string[]
      at: number
    }

// ---------------------------------------------------------------------------
// 客户端通道（桌面端 / Web）
// ---------------------------------------------------------------------------

export type ClientToServerFrame =
  | ({ type: 'resume'; lastAckSeq: number; bootId?: string; capabilities?: string[] } & FrameBase)
  | ({ type: 'ack'; seq: number } & FrameBase)
  | ({
      type: 'say'
      roleId?: string
      text: string
      clientMessageId: string
      attachmentIds?: string[]
    } & FrameBase)
  | ({ type: 'retry'; roleId?: string; clientMessageId?: string } & FrameBase)
  | ({ type: 'edit_resend'; roleId?: string; text: string; clientMessageId?: string } & FrameBase)
  | ({
      type: 'confirm_plan'
      roleId?: string
      /** 方案原文（自然语言，不做结构化编辑） */
      planText: string
      /** 授权范围：设备 × 仓库；用户手选，避免模型自报 */
      items: Array<{ deviceId: string; workspacePath: string }>
      quota: number
    } & FrameBase)
  | ({ type: 'stop_reply'; roleId?: string } & FrameBase)
  | ({ type: 'stop_task'; taskId: string } & FrameBase)
  /** F-19a：结束工作单元（回收工作树）；干净树才会真删，脏树只汇报 */
  | ({ type: 'close_unit'; unitId: string } & FrameBase)
  /** F-52 / C-03c：客户端上报已读游标，多端同步清零未读数（支持按角色单独清零） */
  | ({ type: 'mark_read'; roleId?: string; seq?: number; at?: number } & FrameBase)
  /** C-03d：直接向运行中 / 等待回答的工单发送追加指令或回复 */
  | ({ type: 'task_message'; taskId: string; text: string; at?: number } & FrameBase)
  /** P0-1：响应云端工具审批请求 */
  | ({
      type: 'approval_response'
      requestId: string
      action: CloudToolApprovalAction
      reason?: string
    } & FrameBase)
  /** P0-2：中止运行中的后台 Sub-Agent 任务 */
  | ({ type: 'cancel_subtask'; runId: string } & FrameBase)
  | ({ type: 'ping'; at: number } & FrameBase)

export type ServerToClientFrame =
  | ({ type: 'snapshot'; seq: number; snapshot: CloudSnapshot } & FrameBase)
  | ({ type: 'event'; seq: number; event: CloudEvent } & FrameBase)
  | ({ type: 'ack'; seq: number } & FrameBase)
  | ({ type: 'pong'; at: number } & FrameBase)
  | ({ type: 'error'; code: CloudErrorCode; message: string; fatal: boolean } & FrameBase)

// ---------------------------------------------------------------------------
// 设备通道（终端执行器）
// ---------------------------------------------------------------------------

export type CloudTaskMilestoneKind =
  | 'accepted'
  | 'first-change'
  | 'tests-done'
  | 'progress'
  | 'uncommitted'

export interface CloudTaskMilestone {
  kind: CloudTaskMilestoneKind
  text: string
  at: number
  changedFiles?: CloudChangedFile[]
}

export type DeviceToServerFrame =
  | ({
      type: 'hello'
      deviceId: string
      workspaces: CloudWorkspaceInfo[]
      /**
       * 终端**认为**还在跑的工单（重连对账用，F-21 / A-13）。
       * 服务端只对已落终态的那些回 `task_cancel`：离线判定、用户停止、超时都发生
       * 在终端掉线期间，终端不知道工单已经结束，不纠正会把“已取消”的活干完。
       */
      runningTasks?: string[]
      /** 终端上次收到的服务端 bootId（用于检测服务端重启游标失效） */
      bootId?: string
      /** 终端上报的可协商协议能力（缺失按基础 v1 兼容） */
      capabilities?: string[]
    } & FrameBase)
  | ({ type: 'resume'; lastAckSeq: number; bootId?: string; capabilities?: string[] } & FrameBase)
  | ({ type: 'ack'; seq: number } & FrameBase)
  | ({ type: 'workspaces'; workspaces: CloudWorkspaceInfo[] } & FrameBase)
  | ({ type: 'heartbeat'; at: number } & FrameBase)
  | ({ type: 'task_status'; taskId: string; status: CloudTaskStatus; at: number } & FrameBase)
  | ({
      type: 'task_worktree'
      taskId: string
      unitId: string
      path: string
      branch?: string
      at: number
    } & FrameBase)
  | ({ type: 'task_milestone'; taskId: string; milestone: CloudTaskMilestone } & FrameBase)
  | ({ type: 'task_question'; taskId: string; questionId: string; text: string; at: number } & FrameBase)
  | ({
      type: 'task_stalled'
      taskId: string
      toolName?: string
      idleMs: number
      at: number
    } & FrameBase)
  | ({ type: 'task_heartbeat'; taskId: string; at: number } & FrameBase)
  | ({ type: 'task_result'; taskId: string; result: CloudTaskResult; at: number } & FrameBase)
  | ({
      type: 'task_failed'
      taskId: string
      error: string
      changedFiles?: CloudChangedFile[]
      secretHits?: CloudSecretHit[]
      /** 同 `CloudTaskResult.worktreeClean`：干净才可以自动回收（F-19a） */
      worktreeClean?: boolean
      at: number
    } & FrameBase)
  | ({
      type: 'task_interrupted'
      taskId: string
      reason: string
      /** 停止/退出时的工作树状态；干净则服务端可立即自动回收 */
      worktreeClean?: boolean
      at: number
    } & FrameBase)
  | ({
      type: 'unit_closed'
      unitId: string
      /** 工作树是否真的被删了（脏树保留时为 false） */
      removed: boolean
      dirty: boolean
      worktreePath?: string
      /** 有提交时分支保留，commit 存活 */
      branch?: string
      error?: string
      at: number
    } & FrameBase)
  /** 启动/重连时的兜底上报：让云端能对上“已收敛但树还留着”的单元（A-43） */
  | ({
      type: 'unit_state'
      unitId: string
      clean: boolean
      worktreePath?: string
      at: number
    } & FrameBase)
  | ({ type: 'ping'; at: number } & FrameBase)

export type ServerToDeviceFrame =
  | ({ type: 'ack'; seq: number; bootId?: string; capabilities?: string[] } & FrameBase)
  | ({ type: 'task'; seq: number; task: CloudTaskSnapshot } & FrameBase)
  | ({ type: 'task_cancel'; seq: number; taskId: string; reason: string } & FrameBase)
  | ({ type: 'task_answer'; seq?: number; taskId: string; questionId: string; text: string; at: number } & FrameBase)
  | ({ type: 'task_message'; seq: number; taskId: string; text: string; at: number } & FrameBase)
  | ({
      type: 'close_unit'
      seq: number
      unitId: string
      reason: 'converged' | 'user-close' | 'sweep'
    } & FrameBase)
  | ({ type: 'pong'; at: number } & FrameBase)
  | ({ type: 'error'; code: CloudErrorCode; message: string; fatal: boolean } & FrameBase)

// ---------------------------------------------------------------------------
// 事件唤醒载荷（投进云端会话的 custom message）
// ---------------------------------------------------------------------------

export type CloudTaskEventKind =
  | 'accepted'
  | 'milestone'
  | 'question'
  | 'stalled'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'expired'
  | 'interrupted'
  | 'device-offline'

export interface CloudTaskEventPayload {
  /** SDK 的 sendCustomMessage 返回 void，回执与去重靠这个自造 id */
  eventId: string
  kind: CloudTaskEventKind
  taskId: string
  /** 归属角色 ID（路由到对应角色会话） */
  roleId?: string
  deviceId: string
  at: number
  summary: string
  status?: CloudTaskStatus
  terminalReason?: CloudTaskTerminalReason
  /** 改动清单（按 attention 分组汇报，F-36） */
  changedFiles?: CloudChangedFile[]
  /** 疑似密钥命中（只报位置与类型，绝不带值，F-36） */
  secretHits?: CloudSecretHit[]
}

/** 事件 message 的完整形状，直接喂给 `AgentManager.sendCustomMessage` */
export interface CloudTaskEventMessage {
  customType: typeof CLOUD_TASK_EVENT_CUSTOM_TYPE
  content: string
  display: boolean
  details: CloudTaskEventPayload
}

/**
 * 把事件载荷包成 custom message。
 *
 * `display: false` 是刻意的：事件不是人说的话，UI 的对话流里只显示云端据此产出的
 * 汇报；`details` 保留结构化载荷供云端在下一轮里读到“origin”。
 */
export function buildTaskEventMessage(payload: CloudTaskEventPayload): CloudTaskEventMessage {
  const lines = [`[task-event] ${payload.kind} ${payload.taskId}`, payload.summary]
  if (payload.status) lines.push(`status: ${payload.status}`)
  if (payload.terminalReason) lines.push(`reason: ${payload.terminalReason}`)
  if (payload.changedFiles?.length) {
    const attention = payload.changedFiles.filter((file) => Boolean(file.attention))
    const normal = payload.changedFiles.filter((file) => !file.attention)
    if (attention.length > 0) {
      lines.push(
        `attention-files: ${attention.map((file) => `${file.path} (${file.attention})`).join(', ')}`
      )
    }
    if (normal.length > 0) {
      lines.push(`changed-files: ${normal.map((file) => file.path).join(', ')}`)
    }
  }
  if (payload.secretHits?.length) {
    lines.push(
      `secret-hits (locations only): ${payload.secretHits.map((hit) => `${hit.path}:${hit.line} (${hit.kind})`).join(', ')}`
    )
  }
  return {
    customType: CLOUD_TASK_EVENT_CUSTOM_TYPE,
    content: lines.join('\n'),
    display: false,
    details: payload,
  }
}
