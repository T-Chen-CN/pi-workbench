/**
 * 对话式新建角色临时会话向导（方案 B）。
 *
 * 架构与隔离铁律：
 * - 纯内存临时会话，绝不写入 `cloud.db` 角色表、不落盘 `roles/` 或 `sessions/*.jsonl`、不碰 `memories` / 日记 / 近期状态；
 * - 零工具权限（不挂载 fs / bash / MCP / 派活 / 定时 / 记忆 / 建角色工具），仅输出自然对话 + 可选 `<role-draft-json>` 增量草稿；
 * - 面向 10–30+ 轮长对话打磨：超长时自动滚动摘要早期决策并保留最新结构化草稿与最近对话窗口；
 * - 60 分钟空闲 TTL + 最多 4 并发 LRU 回收，不泄漏 VPS 内存；创建或重置后立即销毁。
 */

import { randomBytes } from 'node:crypto'
import {
  DEFAULT_CLOUD_ROLE_CAPABILITIES,
  DEFAULT_CLOUD_ROLE_COMPANION_CONFIG,
  DEFAULT_COMPANION_MODE_CONFIG,
  isCloudRoleAvatar,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
  type AuxiliaryChatMessage,
  type CloudRoleAvatar,
  type CloudRoleCapabilities,
  type CloudRoleCompanionConfig,
  type CloudRoleMemoryPolicy,
} from 'pi-bridge'
import { sanitizeRoleSlug } from './role-policy.js'

export const WIZARD_IDLE_TTL_MS = 60 * 60 * 1000
export const WIZARD_MAX_CONCURRENT_SESSIONS = 4
export const WIZARD_MAX_HISTORY_MESSAGES = 80
export const WIZARD_COMPRESS_THRESHOLD_MESSAGES = 24
export const WIZARD_COMPRESS_THRESHOLD_CHARS = 16_000
export const WIZARD_KEEP_RECENT_MESSAGES = 16

const DRAFT_TAG_OPEN = '<role-draft-json>'
const DRAFT_TAG_CLOSE = '</role-draft-json>'
const DRAFT_BLOCK_RE = /<role-draft-json>\s*([\s\S]*?)\s*<\/role-draft-json>/gi

export interface CloudRoleWizardDraft {
  name?: string
  slug?: string
  avatar?: CloudRoleAvatar
  description?: string
  systemPrompt?: string
  userProfile?: string
  examples?: string
  memoryPolicy?: CloudRoleMemoryPolicy
  knowledgeTags?: string[]
  useGlobalUserProfile?: boolean
  capabilities?: Partial<CloudRoleCapabilities>
  companionConfig?: Partial<CloudRoleCompanionConfig>
  readyToCreate?: boolean
  missingHints?: string[]
}

export interface CloudRoleWizardTurnInput {
  wizardId?: string
  message: string
  currentDraft?: CloudRoleWizardDraft | null
  language?: 'zh' | 'en'
  signal?: AbortSignal
}

export interface CloudRoleWizardTurnResult {
  wizardId: string
  reply: string
  draft: CloudRoleWizardDraft
  draftUpdated: boolean
  turnCount: number
  hasGlobalUserProfile: boolean
}

export type WizardChatCompleter = (
  systemPrompt: string,
  messages: ReadonlyArray<AuxiliaryChatMessage>,
  options?: { maxTokens?: number; temperature?: number; timeoutMs?: number; signal?: AbortSignal }
) => Promise<string | null>

export interface CloudRoleWizardServiceDeps {
  completeChat: WizardChatCompleter
  /** 只读探测全局 memory/USER.md 是否已有内容（绝不向向导传入隐私原文） */
  hasGlobalUserProfile: () => Promise<boolean>
  now?: () => number
  idleTtlMs?: number
  maxConcurrent?: number
  compressThresholdMessages?: number
  compressThresholdChars?: number
  logger?: { info?: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}

interface WizardSessionState {
  id: string
  messages: AuxiliaryChatMessage[]
  rollingSummary: string
  draft: CloudRoleWizardDraft
  turnCount: number
  createdAt: number
  updatedAt: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * 归一化向导草稿补丁（严格白名单与安全上限）：
 * 高危能力（`desktopDispatch`、`mcpMode: 'all'`）保持保守默认，除非明确在草稿里给出并由用户最终在表单确认。
 */
export function normalizeWizardDraftPatch(
  raw: unknown,
  base: CloudRoleWizardDraft = {}
): CloudRoleWizardDraft {
  const obj = asRecord(raw)
  if (!obj) return { ...base }

  const next: CloudRoleWizardDraft = { ...base }

  if (typeof obj.name === 'string') {
    const clean = obj.name.trim().slice(0, 80)
    if (clean) next.name = clean
  }
  if (typeof obj.slug === 'string') {
    const clean = sanitizeRoleSlug(obj.slug).slice(0, 48)
    if (clean) next.slug = clean
  }
  if (isCloudRoleAvatar(obj.avatar)) {
    next.avatar = obj.avatar
  }
  if (typeof obj.description === 'string') {
    next.description = obj.description.trim().slice(0, 400)
  }
  if (typeof obj.systemPrompt === 'string') {
    next.systemPrompt = obj.systemPrompt.trim().slice(0, 32_000)
  }
  if (typeof obj.userProfile === 'string') {
    next.userProfile = obj.userProfile.trim().slice(0, 32_000)
  }
  if (typeof obj.examples === 'string') {
    next.examples = obj.examples.trim().slice(0, 16_000)
  }
  if (
    obj.memoryPolicy === 'global_plus_role' ||
    obj.memoryPolicy === 'role_only' ||
    obj.memoryPolicy === 'global_only'
  ) {
    next.memoryPolicy = obj.memoryPolicy
  }
  if (Array.isArray(obj.knowledgeTags)) {
    const seen = new Set<string>()
    const tags: string[] = []
    for (const item of obj.knowledgeTags) {
      if (typeof item !== 'string') continue
      const clean = item.trim().slice(0, 32)
      if (!clean) continue
      const k = clean.toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      tags.push(clean)
      if (tags.length >= 20) break
    }
    next.knowledgeTags = tags
  }
  if (typeof obj.useGlobalUserProfile === 'boolean') {
    next.useGlobalUserProfile = obj.useGlobalUserProfile
  }

  // 支持顶级 mode 简写或完整 companionConfig
  const rawCompanion = asRecord(obj.companionConfig)
  const rawMode =
    obj.mode === 'companion' || obj.mode === 'assistant'
      ? obj.mode
      : rawCompanion?.mode === 'companion' || rawCompanion?.mode === 'assistant'
        ? rawCompanion.mode
        : undefined
  if (rawCompanion || rawMode) {
    const fallbackCfg =
      rawMode === 'companion'
        ? DEFAULT_COMPANION_MODE_CONFIG
        : next.companionConfig
          ? normalizeCloudRoleCompanionConfig(next.companionConfig, DEFAULT_CLOUD_ROLE_COMPANION_CONFIG)
          : DEFAULT_CLOUD_ROLE_COMPANION_CONFIG
    next.companionConfig = normalizeCloudRoleCompanionConfig(
      { ...(rawCompanion ?? {}), ...(rawMode ? { mode: rawMode } : {}) },
      fallbackCfg
    )
  }

  const rawCaps = asRecord(obj.capabilities)
  const isCompanionDraft = next.companionConfig?.mode === 'companion'
  if (rawCaps) {
    const conservativeBase: CloudRoleCapabilities = {
      ...DEFAULT_CLOUD_ROLE_CAPABILITIES,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
      bash: !isCompanionDraft,
      ...(next.capabilities ?? {}),
    }
    const normalizedCaps = normalizeCloudRoleCapabilities(rawCaps, conservativeBase, {
      companion: isCompanionDraft,
    })
    // 陪伴角色严格禁止向导误开桌面派活、MCP 与 bash；助理角色保留向导按用户显式要求生成的草稿（仍由用户在表单二次确认后创建）
    next.capabilities = isCompanionDraft
      ? {
          ...normalizedCaps,
          desktopDispatch:
            base.capabilities?.desktopDispatch === true ? normalizedCaps.desktopDispatch : false,
          mcpMode:
            base.capabilities?.mcpMode && base.capabilities.mcpMode !== 'none'
              ? normalizedCaps.mcpMode
              : 'none',
          bash: base.capabilities?.bash === true ? normalizedCaps.bash : false,
        }
      : normalizedCaps
  } else if (!next.capabilities && isCompanionDraft) {
    next.capabilities = {
      ...DEFAULT_CLOUD_ROLE_CAPABILITIES,
      webSearch: false,
      knowledgeRead: false,
      knowledgeWrite: false,
      memoryReadWrite: true,
      schedules: false,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
      bash: false,
    }
  }

  if (typeof obj.readyToCreate === 'boolean') {
    next.readyToCreate = obj.readyToCreate
  }
  if (Array.isArray(obj.missingHints)) {
    next.missingHints = obj.missingHints
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim().slice(0, 80))
      .slice(0, 6)
  }

  return next
}

/**
 * 从向导模型回复中提取并剥离 `<role-draft-json>...</role-draft-json>` 块。
 * 无论 JSON 是否完整合法，都将标签彻底从可见回复中清除，绝不把协议标签露给用户。
 */
export function extractWizardDraftFromReply(rawReply: string): {
  reply: string
  draftPatch: Record<string, unknown> | null
} {
  let draftPatch: Record<string, unknown> | null = null
  DRAFT_BLOCK_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = DRAFT_BLOCK_RE.exec(rawReply)) !== null) {
    const body = match[1]?.trim() ?? ''
    if (!body) continue
    const strippedFence = body
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim()
    try {
      const parsed = JSON.parse(strippedFence) as unknown
      const rec = asRecord(parsed)
      if (rec) draftPatch = rec
    } catch {
      // Ignore malformed JSON patch; still strip tags from visible reply
    }
  }

  let visible = rawReply.replace(DRAFT_BLOCK_RE, '')
  const strayOpen = visible.toLowerCase().indexOf(DRAFT_TAG_OPEN)
  if (strayOpen >= 0) {
    visible = visible.slice(0, strayOpen)
  }
  visible = visible.replace(new RegExp(DRAFT_TAG_CLOSE, 'gi'), '').trim()
  return { reply: visible, draftPatch }
}

/** 保持静态系统提示跨轮字节稳定（利于 Prompt Cache 命中）；易变草稿快照与滚动摘要改由本轮末条消息动态注入 */
function buildWizardSystemPrompt(options: {
  language: 'zh' | 'en'
  hasGlobalUserProfile: boolean
}): string {
  const isEn = options.language === 'en'

  if (isEn) {
    return [
      'You are an interactive Role Design Coach running inside an ephemeral, isolated sandbox session.',
      'Your sole job is to co-create a thoughtful, vivid Cloud Agent role with the user through natural multi-turn conversation — whether it takes 3 turns or 30 turns.',
      '',
      '## Coaching Principles',
      '- Never rush the user to finish in 3–5 turns. Pace naturally, ask 1–2 focused questions at a time, and welcome iterative refinement.',
      '- Help shape both Assistant roles (mode="assistant") and Companion roles (mode="companion"): name, persona (systemPrompt / SOUL.md), how this role sees the user (userProfile / role USER.md), whether to use the global user profile (useGlobalUserProfile), tone examples (examples / EXAMPLES.md for companions), relationship, replyLength, splitReplies, proactive level, and memoryPolicy.',
      `- Global USER.md status: the user ${options.hasGlobalUserProfile ? 'ALREADY has' : 'has NOT yet filled'} a global memory/USER.md profile (you cannot read its private contents; ask whether this role should inherit it or stay completely separate).`,
      '- If the user asks to "test chat" / role-play a few lines with the current draft, briefly respond in-character to preview the vibe, then check what they want to tweak.',
      '- Keep capabilities conservative by default (do not enable desktopDispatch or MCP unless explicitly requested; the user can review all toggles in the form before creating).',
      '- Never claim you have already created or saved the role — remind them gently they can click "Apply to form" or "Create role" whenever satisfied.',
      '',
      '## Live Draft Output Protocol',
      'Whenever new role details are established or refined, append ONE structured JSON patch at the very end of your reply wrapped strictly in:',
      '<role-draft-json>',
      '{"name":"...","mode":"companion","description":"...","useGlobalUserProfile":true,"systemPrompt":"...","userProfile":"...","examples":"...","memoryPolicy":"role_only","companionConfig":{"mode":"companion","relationship":"...","userNickname":"...","antiSlop":true,"replyLength":"short","burstCoalesceMs":2000,"splitReplies":true,"proactive":{"level":"events_only","maxPerDay":1,"minGapHours":6}},"readyToCreate":false,"missingHints":["..."]}',
      '</role-draft-json>',
      '- Only include fields that are known or updated; omit unchanged fields if you prefer, or provide the full clean text for updated long fields (systemPrompt / userProfile / examples).',
      '- Valid avatars: sparkles, code, book-open, calendar, pen-tool, compass, briefcase, heart, cpu, shield, globe, layers.',
      '- If this turn is purely a quick chat/test exchange with no draft changes, omit the <role-draft-json> block.',
    ].join('\n')
  }

  return [
    '你是一个运行在独立临时沙盒里的「角色共创引导助手」。',
    '你的唯一职责是通过自然、松弛的多轮对话，陪用户一点点把想要的新角色打磨成型——聊 3 轮还是聊 30 轮都完全跟着用户节奏走，绝不催促草草收尾。',
    '',
    '## 引导原则',
    '- 每次只聚焦追问 1–2 个关键点，别一次甩出 10 个表单式问题让人压力大。',
    '- 引导维度覆盖：定位（助理 mode="assistant" 还是陪伴 mode="companion"）、角色性格与说话气质（systemPrompt / SOUL.md）、在这个角色眼里用户是谁（userProfile / 角色 USER.md）、是否读取全局用户档案（useGlobalUserProfile）、对话口吻范例（examples / EXAMPLES.md，尤其陪伴角色 3–5 组短示范非常关键）、称呼与关系、篇幅与分气泡（splitReplies）、主动关心频率与记忆隔离（memoryPolicy）。',
    `- 全局用户档案状态：用户目前${options.hasGlobalUserProfile ? '已经填写了' : '尚未填写'}全局 memory/USER.md（出于隐私保护你看不到其中的原文；请顺口询问这个角色要叠加使用全局档案，还是完全忽略全局、只看本角色专属用户设定）。`,
    '- 如果用户提出「按当前设定试聊两句 / 演一下看看感觉」，就先带入当前草稿的口吻简短示范 1–2 句，并问用户哪里太客气、太端着或需要微调。',
    '- 安全与权限：工具能力默认保守（不主动打开桌面派活或 MCP，用户可在最终表单自行勾选）；你绝不能假称“已经帮你创建好了”，只在草稿成熟时提醒用户随时可点「填入表单细调」或「立即创建角色」。',
    '',
    '## 实时草稿同步协议',
    '只要本轮聊出了新的角色设定或修改了既有草稿，请在回复最末尾附带一个结构化草稿补丁块（该块会被系统自动解析并隐藏，用户看不到原始 JSON）：',
    '<role-draft-json>',
    '{"name":"角色名","mode":"companion","avatar":"heart","description":"一句话简介","useGlobalUserProfile":true,"systemPrompt":"完整人设 SOUL.md","userProfile":"本角色眼中的我 USER.md","examples":"3-5 组理想口吻短对话 EXAMPLES.md","memoryPolicy":"role_only","companionConfig":{"mode":"companion","relationship":"关系定位","userNickname":"称呼","antiSlop":true,"replyLength":"short","burstCoalesceMs":2000,"splitReplies":true,"proactive":{"level":"events_only","maxPerDay":1,"minGapHours":6}},"readyToCreate":false,"missingHints":["还可补充的项"]}',
    '</role-draft-json>',
    '- 只填本轮新确定或更新的字段即可；更新 `systemPrompt` / `userProfile` / `examples` 时请给出完整的最新文本（不要写“同上”）。',
    '- 允许的 avatar：sparkles, code, book-open, calendar, pen-tool, compass, briefcase, heart, cpu, shield, globe, layers。',
    '- 若本轮纯属试聊或闲聊未改动任何设定，可以不输出 `<role-draft-json>` 块。',
  ].join('\n')
}

function buildWizardTurnStateBlock(options: {
  language: 'zh' | 'en'
  currentDraft: CloudRoleWizardDraft
  rollingSummary: string
}): string {
  const isEn = options.language === 'en'
  const draftJson =
    Object.keys(options.currentDraft).length > 0
      ? JSON.stringify(options.currentDraft, null, 2)
      : '{}'
  const parts: string[] = [
    isEn ? `[Current Draft Snapshot]\n${draftJson}` : `[当前草稿快照]\n${draftJson}`,
  ]
  if (options.rollingSummary.trim()) {
    parts.push(
      isEn
        ? `[Earlier Decisions Summary]\n${options.rollingSummary.trim()}`
        : `[较早轮次共识摘要]\n${options.rollingSummary.trim()}`
    )
  }
  return parts.join('\n\n')
}

export class CloudRoleWizardService {
  private readonly sessions = new Map<string, WizardSessionState>()
  private readonly sessionLocks = new Map<string, Promise<void>>()
  private readonly now: () => number
  private readonly idleTtlMs: number
  private readonly maxConcurrent: number
  private readonly compressThresholdMessages: number
  private readonly compressThresholdChars: number

  constructor(private readonly deps: CloudRoleWizardServiceDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.idleTtlMs = deps.idleTtlMs ?? WIZARD_IDLE_TTL_MS
    this.maxConcurrent = deps.maxConcurrent ?? WIZARD_MAX_CONCURRENT_SESSIONS
    this.compressThresholdMessages =
      deps.compressThresholdMessages ?? WIZARD_COMPRESS_THRESHOLD_MESSAGES
    this.compressThresholdChars = deps.compressThresholdChars ?? WIZARD_COMPRESS_THRESHOLD_CHARS
  }

  /** 按 wizardId 串行化单会话轮次，避免双击或并发请求撕裂历史与草稿 */
  private async withSessionLock<T>(wizardId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(wizardId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.catch(() => undefined).then(() => current)
    this.sessionLocks.set(wizardId, tail)
    await prev.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.sessionLocks.get(wizardId) === tail) {
        this.sessionLocks.delete(wizardId)
      }
    }
  }

  /** 清理超过 TTL 的临时会话 */
  pruneExpired(): number {
    const cutoff = this.now() - this.idleTtlMs
    let removed = 0
    for (const [id, session] of this.sessions.entries()) {
      if (session.updatedAt < cutoff) {
        this.sessions.delete(id)
        removed += 1
      }
    }
    return removed
  }

  /** 按 LRU 淘汰最久未活跃会话，确保并发数不超过上限 */
  private evictIfOverCapacity(keepId?: string): void {
    while (this.sessions.size >= this.maxConcurrent) {
      let oldestId: string | null = null
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [id, s] of this.sessions.entries()) {
        if (id === keepId) continue
        if (s.updatedAt < oldestAt) {
          oldestAt = s.updatedAt
          oldestId = id
        }
      }
      if (!oldestId) break
      this.sessions.delete(oldestId)
    }
  }

  private getOrCreateSession(
    wizardId?: string,
    currentDraft?: CloudRoleWizardDraft | null
  ): WizardSessionState {
    this.pruneExpired()
    const cleanId = typeof wizardId === 'string' ? wizardId.trim() : ''
    if (cleanId && this.sessions.has(cleanId)) {
      const existing = this.sessions.get(cleanId)!
      existing.updatedAt = this.now()
      if (currentDraft) {
        existing.draft = normalizeWizardDraftPatch(currentDraft, existing.draft)
      }
      return existing
    }
    this.evictIfOverCapacity()
    const id = `wiz-${randomBytes(8).toString('hex')}`
    const ts = this.now()
    const created: WizardSessionState = {
      id,
      messages: [],
      rollingSummary: '',
      draft: currentDraft ? normalizeWizardDraftPatch(currentDraft, {}) : {},
      turnCount: 0,
      createdAt: ts,
      updatedAt: ts,
    }
    this.sessions.set(id, created)
    return created
  }

  private async compressHistoryIfNeeded(
    session: WizardSessionState,
    signal?: AbortSignal
  ): Promise<void> {
    const totalChars = session.messages.reduce((sum, m) => sum + m.text.length, 0)
    if (
      session.messages.length <= this.compressThresholdMessages &&
      totalChars <= this.compressThresholdChars
    ) {
      return
    }
    const keepCount = Math.min(WIZARD_KEEP_RECENT_MESSAGES, Math.max(4, this.compressThresholdMessages - 4))
    if (session.messages.length <= keepCount) return
    const toSummarize = session.messages.slice(0, session.messages.length - keepCount)
    const transcript = toSummarize
      .map((m) => `${m.role === 'user' ? '用户' : '向导'}：${m.text.slice(0, 600)}`)
      .join('\n')
    const sumPrompt = [
      '请把以下角色共创对话的早期部分浓缩成 4–6 条要点摘要（≤400 字），保留用户明确提出的性格偏好、称呼、禁忌、否决项和风格要求，忽略寒暄。',
      session.rollingSummary ? `已有摘要：\n${session.rollingSummary}` : '',
      `新增早期对话：\n${transcript}`,
    ]
      .filter(Boolean)
      .join('\n\n')
    try {
      const summary = await this.deps.completeChat(
        '你是精炼的会议记录整理器，只输出简洁要点，不编造事实。',
        [{ role: 'user', text: sumPrompt }],
        { maxTokens: 512, temperature: 0.2, timeoutMs: 25_000, signal }
      )
      if (summary && summary.trim()) {
        session.rollingSummary = summary.trim().slice(0, 1_500)
        session.messages = session.messages.slice(-keepCount)
      }
    } catch (error) {
      this.deps.logger?.warn('[cloud] role wizard history compression failed:', error)
      // Fallback: keep window bounded even if summarization fails
      if (session.messages.length > WIZARD_MAX_HISTORY_MESSAGES) {
        session.messages = session.messages.slice(-WIZARD_MAX_HISTORY_MESSAGES)
      }
    }
  }

  async runTurn(input: CloudRoleWizardTurnInput): Promise<CloudRoleWizardTurnResult> {
    const userText = input.message.trim().slice(0, 4_000)
    if (!userText) {
      throw new Error('Wizard message cannot be empty')
    }
    const language = input.language === 'en' ? 'en' : 'zh'
    const session = this.getOrCreateSession(input.wizardId, input.currentDraft)

    return this.withSessionLock(session.id, async () => {
      // 若等待锁期间该会话已被 reset/dispose，则拒绝写入孤儿轮次
      if (!this.sessions.has(session.id)) {
        throw new Error('Wizard session was reset.')
      }
      if (input.currentDraft) {
        session.draft = normalizeWizardDraftPatch(input.currentDraft, session.draft)
      }
      const hasGlobalUserProfile = await this.deps.hasGlobalUserProfile().catch(() => false)

      session.messages.push({ role: 'user', text: userText })
      if (session.messages.length > WIZARD_MAX_HISTORY_MESSAGES) {
        session.messages = session.messages.slice(-WIZARD_MAX_HISTORY_MESSAGES)
      }

      await this.compressHistoryIfNeeded(session, input.signal)

      const systemPrompt = buildWizardSystemPrompt({
        language,
        hasGlobalUserProfile,
      })
      // 将易变草稿快照与滚动摘要前置到发送给模型的末条消息，不修改持久化历史并保持 systemPrompt 静态可缓存
      const stateBlock = buildWizardTurnStateBlock({
        language,
        currentDraft: session.draft,
        rollingSummary: session.rollingSummary,
      })
      const messagesForModel: AuxiliaryChatMessage[] = session.messages.map((msg, idx) =>
        idx === session.messages.length - 1
          ? { role: msg.role, text: `${stateBlock}\n\n${msg.text}` }
          : msg
      )

      let rawReply: string | null
      try {
        rawReply = await this.deps.completeChat(systemPrompt, messagesForModel, {
          maxTokens: 4096,
          temperature: 0.6,
          timeoutMs: 60_000,
          signal: input.signal,
        })
      } catch (error) {
        // 模型异常/中断时回滚未回复的用户消息，避免下次重试重复堆积
        session.messages.pop()
        throw error
      }

      if (!rawReply || !rawReply.trim()) {
        session.messages.pop()
        throw new Error(
          language === 'en'
            ? 'Cloud model did not return a reply. Check your cloud model configuration and try again.'
            : '云端模型未返回内容，请检查云端模型配置后重试。'
        )
      }

      const { reply, draftPatch } = extractWizardDraftFromReply(rawReply)
      let draftUpdated = false
      if (draftPatch) {
        session.draft = normalizeWizardDraftPatch(draftPatch, session.draft)
        draftUpdated = true
      }

      const visibleReply =
        reply ||
        (draftUpdated
          ? language === 'en'
            ? 'Updated the role draft based on your notes. Take a look on the right and let me know what to refine next.'
            : '已按你的想法更新了角色草稿，你可以看看草稿内容，随时告诉我还要微调哪里。'
          : '')

      session.messages.push({ role: 'assistant', text: visibleReply })
      if (session.messages.length > WIZARD_MAX_HISTORY_MESSAGES) {
        session.messages = session.messages.slice(-WIZARD_MAX_HISTORY_MESSAGES)
      }
      session.turnCount += 1
      session.updatedAt = this.now()

      return {
        wizardId: session.id,
        reply: visibleReply,
        draft: { ...session.draft },
        draftUpdated,
        turnCount: session.turnCount,
        hasGlobalUserProfile,
      }
    })
  }

  reset(wizardId: string): boolean {
    const clean = wizardId.trim()
    if (!clean) return false
    return this.sessions.delete(clean)
  }

  getActiveCount(): number {
    this.pruneExpired()
    return this.sessions.size
  }

  hasSession(wizardId: string): boolean {
    this.pruneExpired()
    return this.sessions.has(wizardId)
  }

  dispose(): void {
    this.sessions.clear()
  }
}
