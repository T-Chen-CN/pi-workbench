/**
 * 桌面端与云端 Web 共享的 WS 协议帧归并器（纯函数、无副作用、零 Electron / zustand 依赖）。
 */

import {
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_PROTOCOL_VERSION,
  CLOUD_ROLE_AVATAR_KEYS,
  DEFAULT_ASSISTANT_COMPANION_CONFIG,
  DEFAULT_COMPANION_CONFIG,
  isCloudTaskActiveStatus,
  stripCompanionSplitMarkers,
  type CloudAgentStatusName,
  type CloudAttachmentRow,
  type CloudAuthorizationRow,
  type CloudAwaySummaryRow,
  type CloudChangedFileRow,
  type CloudChatRow,
  type CloudDeviceRow,
  type CloudNotice,
  type CloudPendingApprovalRow,
  type CloudRoleAvatarName,
  type CloudRoleCapabilitiesRow,
  type CloudRoleChatSlice,
  type CloudRoleCompanionConfigRow,
  type CloudRoleMemoryPolicyName,
  type CloudRoleSummaryRow,
  type CloudSecretHitRow,
  type CloudSessionState,
  type CloudSubagentRunRow,
  type CloudSubagentStatusName,
  type CloudSubagentStepRow,
  type CloudSubagentStepStatusName,
  type CloudTaskRow,
  type CloudTaskStatusName,
  type CloudTraceRow,
  type CloudUnitRow,
} from './types'

const USER_ECHO_PREFIX = 'u-'
const MAX_CLOUD_CHAT_ROWS = 2_000

/** 提取当前已加载历史消息里最早的 `h-<index>` 索引；返回 `> 0` 说明服务端仍有更早历史可向前翻页 */
export function extractEarliestHistoryIndex(messages: readonly CloudChatRow[]): number | null {
  // 已触达客户端消息上限时停止暴露向前翻页，否则 prepend 后 slice(-MAX_CLOUD_CHAT_ROWS) 会丢弃新页导致死循环
  if (messages.length >= MAX_CLOUD_CHAT_ROWS) return null
  for (const row of messages) {
    const match = /^h-(\d+)$/.exec(row.id)
    if (match) return Number(match[1])
  }
  return null
}

function finalizeLingeringTraces(
  traces: readonly CloudTraceRow[],
  terminalStatus: 'ok' | 'error'
): CloudTraceRow[] {
  let changed = false
  const next = traces.map((item) => {
    if (item.status !== 'running') return item
    changed = true
    return { ...item, status: terminalStatus }
  })
  return changed ? next : (traces as CloudTraceRow[])
}

function finalizeLingeringMessages(
  messages: readonly CloudChatRow[],
  now: number,
  options: { errorText?: string; traceStatus?: 'ok' | 'error' } = {}
): { messages: CloudChatRow[]; changed: boolean; attachedError: boolean } {
  const traceStatus = options.traceStatus ?? (options.errorText ? 'error' : 'ok')
  let changed = false
  let attachedError = false
  const next = messages.map((row) => {
    const hasRunningTrace = row.traces.some((t) => t.status === 'running')
    if (!row.streaming && !row.pendingTrace && !hasRunningTrace) return row
    changed = true
    const thinkingDurationMs =
      row.thinkingStartedAt && row.thinkingDurationMs === undefined
        ? Math.max(0, now - row.thinkingStartedAt)
        : row.thinkingDurationMs
    const shouldAttachError = Boolean(options.errorText && row.role === 'assistant' && !row.error)
    if (shouldAttachError) attachedError = true
    return {
      ...row,
      streaming: false,
      pendingTrace: false,
      thinkingStartedAt: undefined,
      ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
      traces: finalizeLingeringTraces(row.traces, traceStatus),
      ...(shouldAttachError ? { error: options.errorText } : {}),
    }
  })
  return { messages: changed ? next : (messages as CloudChatRow[]), changed, attachedError }
}

/** 获取指定角色的本地聊天切片（若无缓存且为当前激活角色，则回落顶层投影） */
export function getCloudRoleChatSlice(
  state: CloudSessionState,
  roleId: string
): CloudRoleChatSlice {
  const id = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
  const cached = state.roleChats[id]
  if (cached) {
    // 若外部（如旧单测或状态重置）直接覆写了顶层 messages/agentStatus，与激活角色切片对齐避免陈旧缓存回流
    if (
      id === state.activeRoleId &&
      (cached.messages !== state.messages ||
        cached.agentStatus !== state.agentStatus ||
        cached.canStopReply !== state.canStopReply)
    ) {
      return {
        ...cached,
        messages: state.messages,
        agentStatus: state.agentStatus,
        canStopReply: state.canStopReply,
      }
    }
    return cached
  }
  if (id === state.activeRoleId) {
    return {
      messages: state.messages,
      loadedHistory: state.messages.length > 0 || id === CLOUD_DEFAULT_ROLE_ID,
      agentStatus: state.agentStatus,
      canStopReply: state.canStopReply,
    }
  }
  const summary = state.roles.find((r) => r.id === id)
  return {
    messages: [],
    loadedHistory: false,
    agentStatus: summary?.status ?? 'idle',
    canStopReply: summary?.canStopReply ?? false,
  }
}

function commitCloudRoleSlice(
  state: CloudSessionState,
  roleId: string,
  slice: CloudRoleChatSlice,
  rolePatch?: Partial<CloudRoleSummaryRow>
): CloudSessionState {
  const id = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
  const roleChats: Record<string, CloudRoleChatSlice> = {
    ...state.roleChats,
    [id]: slice,
  }
  const roleIdx = state.roles.findIndex((r) => r.id === id)
  let roles = state.roles
  if (roleIdx >= 0) {
    const prevRole = state.roles[roleIdx]
    const patchChanged =
      rolePatch !== undefined &&
      Object.entries(rolePatch).some(
        ([key, val]) => prevRole[key as keyof CloudRoleSummaryRow] !== val
      )
    // 高频 text_delta 帧通常不改变角色摘要字段，保持 state.roles 引用稳定以避免侧边栏全量重渲染
    if (
      prevRole.status !== slice.agentStatus ||
      prevRole.canStopReply !== slice.canStopReply ||
      patchChanged
    ) {
      roles = state.roles.slice()
      roles[roleIdx] = {
        ...prevRole,
        status: slice.agentStatus,
        canStopReply: slice.canStopReply,
        ...(rolePatch ?? {}),
      }
    }
  }
  const isActive = state.activeRoleId === id
  return {
    ...state,
    roles,
    roleChats,
    ...(isActive
      ? {
          messages: slice.messages,
          agentStatus: slice.agentStatus,
          canStopReply: slice.canStopReply,
        }
      : {}),
  }
}

/** 切换当前激活角色，立即将顶层投影切到对应角色切片 */
export function switchCloudActiveRole(
  state: CloudSessionState,
  roleId: string
): CloudSessionState {
  const targetId = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
  if (targetId === state.activeRoleId) return state
  const slice = getCloudRoleChatSlice(state, targetId)
  return {
    ...state,
    activeRoleId: targetId,
    roleChats: {
      ...state.roleChats,
      [targetId]: slice,
    },
    messages: slice.messages,
    agentStatus: slice.agentStatus,
    canStopReply: slice.canStopReply,
  }
}

/** 将服务端返回的某角色轻量反应清单统一回填至 CloudSessionState.reactionsByRole */
export function hydrateCloudRoleReactions(
  state: CloudSessionState,
  roleId: string,
  items: ReadonlyArray<{ messageId: string; reactionKey: string }>
): CloudSessionState {
  const id = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
  const nextRoleMap: Record<string, string[]> = {}
  for (const item of items) {
    const mid = typeof item.messageId === 'string' ? item.messageId.trim() : ''
    const key = typeof item.reactionKey === 'string' ? item.reactionKey.trim() : ''
    if (!mid || !key) continue
    const list = nextRoleMap[mid] ?? (nextRoleMap[mid] = [])
    if (!list.includes(key)) list.push(key)
  }
  return {
    ...state,
    reactionsByRole: {
      ...(state.reactionsByRole ?? {}),
      [id]: nextRoleMap,
    },
  }
}

/** 更新某角色单条消息的反应键集合（不回落旧表，空数组直接删键） */
export function setCloudMessageReactions(
  state: CloudSessionState,
  roleId: string,
  messageId: string,
  reactions: readonly string[]
): CloudSessionState {
  const id = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
  const mid = messageId.trim()
  if (!mid) return state
  const cleaned = Array.from(
    new Set(reactions.filter((k) => typeof k === 'string' && k.trim().length > 0))
  )
  const prevRoleMap = state.reactionsByRole?.[id] ?? {}
  const nextRoleMap = { ...prevRoleMap }
  if (cleaned.length > 0) {
    nextRoleMap[mid] = cleaned
  } else {
    delete nextRoleMap[mid]
  }
  return {
    ...state,
    reactionsByRole: {
      ...(state.reactionsByRole ?? {}),
      [id]: nextRoleMap,
    },
  }
}

/** 按需拉回某个非默认角色的历史后写入该角色缓存（并合并已到达的实时尾巴，按出现次数精确去重乐观气泡） */
export function hydrateCloudRoleHistory(
  state: CloudSessionState,
  roleId: string,
  historyRows: readonly CloudChatRow[]
): CloudSessionState {
  const id = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
  const current = getCloudRoleChatSlice(state, id)
  const historyIds = new Set(historyRows.map((row) => row.id))
  const recentHistory = historyRows.slice(-20)
  const lastHistoryAt = historyRows.reduce((max, row) => Math.max(max, row.at || 0), 0)
  // 使用按出现次数递减的可用池做去重，避免用户连续发两条相同短消息（如两次「好的」）时第二条被误吞
  const availableHistoryBuckets = new Map<string, number[]>()
  for (const h of recentHistory) {
    const trimmed = h.text.trim()
    if (!trimmed) continue
    const key = `${h.role}\0${trimmed}`
    const times = availableHistoryBuckets.get(key) ?? []
    times.push(h.at || 0)
    availableHistoryBuckets.set(key, times)
  }
  const consumeHistoryContentMatch = (row: CloudChatRow): boolean => {
    const trimmed = row.text.trim()
    if (!trimmed) return false
    const key = `${row.role}\0${trimmed}`
    const times = availableHistoryBuckets.get(key)
    if (!times || times.length === 0) return false
    const matchIdx = times.findIndex((at) => Math.abs(at - (row.at || 0)) <= 120_000)
    if (matchIdx < 0) return false
    times.splice(matchIdx, 1)
    return true
  }
  // 保留拉历史期间已到达的实时流式消息、用户回显（u-）、本地乐观气泡（c-）或刚完成的非流式尾巴
  const liveTail = current.messages.filter((row) => {
    if (historyIds.has(row.id)) return false
    if (row.streaming || row.pendingTrace) return true
    if (row.id.startsWith('h-')) return false
    if (consumeHistoryContentMatch(row)) return false
    if (historyRows.length === 0) return true
    return (row.at || 0) >= lastHistoryAt - 15_000
  })
  const merged = [...historyRows, ...liveTail].slice(-MAX_CLOUD_CHAT_ROWS)
  return commitCloudRoleSlice(state, id, {
    ...current,
    messages: merged,
    loadedHistory: true,
  })
}

/** 向前翻页后将更早历史前置到指定角色的消息切片 */
export function prependCloudRoleHistory(
  state: CloudSessionState,
  roleId: string,
  older: readonly CloudChatRow[]
): CloudSessionState {
  const id = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
  const current = getCloudRoleChatSlice(state, id)
  return commitCloudRoleSlice(state, id, {
    ...current,
    messages: prependCloudHistoryMessages(current.messages, older),
  })
}

/** 向指定角色追加乐观用户消息（桌面端发送前即时上屏） */
export function appendCloudRoleOptimisticMessage(
  state: CloudSessionState,
  roleId: string,
  row: CloudChatRow
): CloudSessionState {
  const id = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
  const current = getCloudRoleChatSlice(state, id)
  return commitCloudRoleSlice(state, id, {
    ...current,
    messages: [...current.messages, row].slice(-MAX_CLOUD_CHAT_ROWS),
  })
}

function normalizeRoleAvatar(raw: unknown): CloudRoleAvatarName {
  return typeof raw === 'string' && (CLOUD_ROLE_AVATAR_KEYS as readonly string[]).includes(raw)
    ? (raw as CloudRoleAvatarName)
    : 'sparkles'
}

function normalizeRoleMemoryPolicy(raw: unknown): CloudRoleMemoryPolicyName {
  return raw === 'role_only' || raw === 'global_only' ? raw : 'global_plus_role'
}

function normalizeRoleCapabilities(
  raw: unknown,
  isCompanion = false
): CloudRoleCapabilitiesRow {
  const obj = asRecord(raw) ?? {}
  const mcpMode =
    obj.mcpMode === 'selected' || obj.mcpMode === 'none' ? obj.mcpMode : ('all' as const)
  const mcpServerIds = Array.isArray(obj.mcpServerIds)
    ? obj.mcpServerIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
    : undefined
  const disabledSkillIds = Array.isArray(obj.disabledSkillIds)
    ? Array.from(
        new Set(
          obj.disabledSkillIds
            .map((x) => (typeof x === 'string' ? x.trim().toLowerCase() : ''))
            .filter(Boolean)
        )
      )
    : undefined
  const bash = typeof obj.bash === 'boolean' ? obj.bash : !isCompanion
  return {
    webSearch: obj.webSearch !== false,
    knowledgeRead: obj.knowledgeRead !== false,
    knowledgeWrite: obj.knowledgeWrite !== false,
    memoryReadWrite: obj.memoryReadWrite !== false,
    schedules: obj.schedules !== false,
    desktopDispatch: obj.desktopDispatch !== false,
    subagents: obj.subagents !== false,
    bash,
    mcpMode,
    ...(mcpMode === 'selected' ? { mcpServerIds: mcpServerIds ?? [] } : {}),
    ...(disabledSkillIds && disabledSkillIds.length > 0 ? { disabledSkillIds } : {}),
    allowAsSubagent: Boolean(obj.allowAsSubagent),
  }
}

function normalizeRoleCompanionConfig(raw: unknown): CloudRoleCompanionConfigRow | undefined {
  const obj = asRecord(raw)
  if (!obj) return undefined
  const mode = obj.mode === 'companion' ? 'companion' : 'assistant'
  const defaults =
    mode === 'companion' ? DEFAULT_COMPANION_CONFIG : DEFAULT_ASSISTANT_COMPANION_CONFIG
  const replyLength =
    obj.replyLength === 'short' ||
    obj.replyLength === 'balanced' ||
    obj.replyLength === 'detailed'
      ? obj.replyLength
      : defaults.replyLength
  const burstRaw =
    typeof obj.burstCoalesceMs === 'number' && Number.isFinite(obj.burstCoalesceMs)
      ? Math.floor(obj.burstCoalesceMs)
      : defaults.burstCoalesceMs
  const proactiveObj = asRecord(obj.proactive)
  const proactiveLevel =
    proactiveObj?.level === 'off' ||
    proactiveObj?.level === 'events_only' ||
    proactiveObj?.level === 'gentle'
      ? proactiveObj.level
      : defaults.proactive.level
  const maxPerDayRaw =
    typeof proactiveObj?.maxPerDay === 'number' && Number.isFinite(proactiveObj.maxPerDay)
      ? Math.floor(proactiveObj.maxPerDay)
      : defaults.proactive.maxPerDay
  const minGapRaw =
    typeof proactiveObj?.minGapHours === 'number' && Number.isFinite(proactiveObj.minGapHours)
      ? Math.floor(proactiveObj.minGapHours)
      : defaults.proactive.minGapHours
  const voiceObj = asRecord(obj.voice)
  const voice = voiceObj
    ? {
        enabled: Boolean(voiceObj.enabled),
        ...(typeof voiceObj.voiceId === 'string' && voiceObj.voiceId.trim()
          ? { voiceId: voiceObj.voiceId.trim() }
          : {}),
        ...(typeof voiceObj.speed === 'number' && Number.isFinite(voiceObj.speed)
          ? { speed: Math.max(0.5, Math.min(2.0, voiceObj.speed)) }
          : {}),
        ...(typeof voiceObj.autoPlay === 'boolean' ? { autoPlay: voiceObj.autoPlay } : {}),
      }
    : undefined
  return {
    mode,
    ...(typeof obj.userNickname === 'string' && obj.userNickname.trim()
      ? { userNickname: obj.userNickname.trim() }
      : {}),
    ...(typeof obj.relationship === 'string' && obj.relationship.trim()
      ? { relationship: obj.relationship.trim() }
      : {}),
    antiSlop: typeof obj.antiSlop === 'boolean' ? obj.antiSlop : defaults.antiSlop,
    replyLength,
    burstCoalesceMs: Math.max(0, Math.min(5000, burstRaw)),
    splitReplies: typeof obj.splitReplies === 'boolean' ? obj.splitReplies : defaults.splitReplies,
    showTechnicalDetails:
      typeof obj.showTechnicalDetails === 'boolean'
        ? obj.showTechnicalDetails
        : Boolean(defaults.showTechnicalDetails),
    proactive: {
      level: proactiveLevel,
      maxPerDay: Math.max(1, Math.min(4, maxPerDayRaw)),
      minGapHours: Math.max(2, Math.min(24, minGapRaw)),
    },
    ...(voice ? { voice } : {}),
  }
}

export function normalizeCloudRoleSummary(
  raw: unknown,
  now = Date.now()
): CloudRoleSummaryRow | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const id = String(obj.id ?? '').trim()
  if (!id) return null
  const companionConfig = normalizeRoleCompanionConfig(obj.companionConfig)
  const cleanedPreview =
    typeof obj.lastMessagePreview === 'string' && obj.lastMessagePreview
      ? stripCompanionSplitMarkers(obj.lastMessagePreview).replace(/\s+/g, ' ').trim()
      : ''
  return {
    id,
    slug: String(obj.slug ?? id).trim() || id,
    name: String(obj.name ?? id).trim() || id,
    avatar: normalizeRoleAvatar(obj.avatar),
    description: typeof obj.description === 'string' ? obj.description : '',
    isDefault: Boolean(obj.isDefault) || id === CLOUD_DEFAULT_ROLE_ID,
    archived: Boolean(obj.archived),
    sortOrder: Number(obj.sortOrder ?? 0),
    modelId: typeof obj.modelId === 'string' && obj.modelId.trim() ? obj.modelId.trim() : null,
    thinkingLevel:
      typeof obj.thinkingLevel === 'string' && obj.thinkingLevel.trim()
        ? obj.thinkingLevel.trim()
        : null,
    capabilities: normalizeRoleCapabilities(
      obj.capabilities,
      companionConfig?.mode === 'companion'
    ),
    memoryPolicy: normalizeRoleMemoryPolicy(obj.memoryPolicy),
    knowledgeTags: Array.isArray(obj.knowledgeTags)
      ? obj.knowledgeTags.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
      : [],
    useGlobalUserProfile: obj.useGlobalUserProfile !== false,
    ...(companionConfig ? { companionConfig } : {}),
    status: normalizeAgentStatus(obj.status),
    canStopReply: Boolean(obj.canStopReply),
    unreadCount: Math.max(0, Number(obj.unreadCount ?? 0)),
    ...(cleanedPreview ? { lastMessagePreview: cleanedPreview } : {}),
    ...(typeof obj.lastMessageAt === 'number' && Number.isFinite(obj.lastMessageAt)
      ? { lastMessageAt: obj.lastMessageAt }
      : {}),
    createdAt: Number(obj.createdAt ?? now),
    updatedAt: Number(obj.updatedAt ?? now),
  }
}

/** 将向前翻页拉回的较早历史消息去重并前置拼接到当前消息列表（保持原有顺序与最新消息上限） */
export function prependCloudHistoryMessages(
  existing: readonly CloudChatRow[],
  older: readonly CloudChatRow[]
): CloudChatRow[] {
  if (older.length === 0 || existing.length >= MAX_CLOUD_CHAT_ROWS) return existing.slice()
  const existingIds = new Set(existing.map((row) => row.id))
  const uniqueOlder = older.filter((row) => !existingIds.has(row.id))
  if (uniqueOlder.length === 0) return existing.slice()
  return [...uniqueOlder, ...existing].slice(-MAX_CLOUD_CHAT_ROWS)
}

function fallbackMessageId(now: number): string {
  return `m-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function normalizeCloudChangedFiles(raw: unknown): CloudChangedFileRow[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      path: String(item.path ?? ''),
      kind: String(item.kind ?? 'modified'),
      ...(typeof item.attention === 'string' && item.attention ? { attention: item.attention } : {}),
    }))
    .filter((item) => Boolean(item.path))
}

export function normalizeCloudSecretHits(raw: unknown): CloudSecretHitRow[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      path: String(item.path ?? ''),
      line: Number(item.line ?? 0),
      kind: String(item.kind ?? ''),
    }))
    .filter((item) => Boolean(item.path) && item.line > 0 && Boolean(item.kind))
}

function normalizeCloudAttachments(raw: unknown): CloudAttachmentRow[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      id: String(item.id ?? ''),
      filename: String(item.filename ?? 'attachment'),
      mimeType: String(item.mimeType ?? 'application/octet-stream'),
      kind: (item.kind === 'image'
        ? 'image'
        : item.kind === 'audio'
          ? 'audio'
          : 'document') as 'image' | 'document' | 'audio',
      sizeBytes: Number(item.sizeBytes ?? 0),
      ...(typeof item.durationSec === 'number' && Number.isFinite(item.durationSec)
        ? { durationSec: item.durationSec }
        : {}),
      ...(typeof item.transcript === 'string' && item.transcript.trim()
        ? { transcript: item.transcript.trim() }
        : {}),
    }))
    .filter((item) => Boolean(item.id))
}

export function hydrateCloudMessage(raw: unknown, now = Date.now()): CloudChatRow {
  const obj = asRecord(raw) ?? {}
  const attachments = normalizeCloudAttachments(obj.attachments)
  return {
    id: String(obj.id ?? fallbackMessageId(now)),
    role: obj.role === 'user' ? 'user' : 'assistant',
    text: String(obj.text ?? ''),
    at: Number(obj.at ?? now),
    streaming: Boolean(obj.streaming),
    ...(typeof obj.thinking === 'string' && obj.thinking ? { thinking: obj.thinking } : {}),
    ...(obj.thinkingRedacted ? { thinkingRedacted: true } : {}),
    ...(typeof obj.thinkingDurationMs === 'number'
      ? { thinkingDurationMs: obj.thinkingDurationMs }
      : {}),
    traces: Array.isArray(obj.traces)
      ? obj.traces.map((item) => {
          const trace = asRecord(item) ?? {}
          return {
            id: String(trace.id ?? ''),
            toolName: String(trace.toolName ?? 'tool'),
            summary: String(trace.summary ?? ''),
            status:
              trace.status === 'error'
                ? 'error'
                : trace.status === 'running'
                  ? 'running'
                  : 'ok',
            ...(typeof trace.durationMs === 'number' ? { durationMs: trace.durationMs } : {}),
            ...(typeof trace.resultPreview === 'string'
              ? { resultPreview: trace.resultPreview }
              : {}),
          }
        })
      : [],
    ...(attachments.length > 0 ? { attachments } : {}),
    error: typeof obj.error === 'string' ? obj.error : undefined,
  }
}

/** 兼容服务端原始 CloudTaskSnapshot（spec/progress）与已规整的 CloudTaskRow */
export function normalizeCloudTask(raw: unknown, now = Date.now()): CloudTaskRow | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const id = String(obj.id ?? '')
  if (!id) return null
  const spec = asRecord(obj.spec) ?? {}
  const specRepo = asRecord(spec.repo) ?? {}
  const resultObj = asRecord(obj.result)
  const progressObj = asRecord(obj.progress)
  const questionObj = asRecord(obj.question)
  const changedFiles = normalizeCloudChangedFiles(
    obj.changedFiles ?? resultObj?.changedFiles ?? progressObj?.changedFiles
  )
  const secretHits = normalizeCloudSecretHits(
    obj.secretHits ?? resultObj?.secretHits ?? progressObj?.secretHits
  )
  const summary =
    resultObj?.summary ?? (obj.status === 'done' ? progressObj?.summary : undefined)
  const question =
    questionObj && typeof questionObj.text === 'string'
      ? {
          id: String(questionObj.id ?? ''),
          text: String(questionObj.text),
          at: Number(questionObj.at ?? now),
        }
      : undefined
  return {
    id,
    ...(typeof obj.roleId === 'string' && obj.roleId.trim() ? { roleId: obj.roleId.trim() } : {}),
    title: String(spec.title ?? obj.title ?? id),
    deviceId: String(spec.deviceId ?? specRepo.deviceId ?? obj.deviceId ?? ''),
    workspacePath: String(specRepo.workspacePath ?? obj.workspacePath ?? ''),
    workUnitId: String(spec.workUnitId ?? obj.workUnitId ?? ''),
    status: String(obj.status ?? 'queued') as CloudTaskStatusName,
    createdAt: Number(obj.createdAt ?? now),
    updatedAt: Number(obj.updatedAt ?? now),
    startedAt: typeof obj.startedAt === 'number' ? obj.startedAt : undefined,
    finishedAt: typeof obj.finishedAt === 'number' ? obj.finishedAt : undefined,
    terminalReason: typeof obj.terminalReason === 'string' ? obj.terminalReason : undefined,
    lastMilestone:
      typeof progressObj?.summary === 'string'
        ? progressObj.summary
        : typeof obj.lastMilestone === 'string'
          ? obj.lastMilestone
          : undefined,
    question,
    worktreePath: typeof obj.worktreePath === 'string' ? obj.worktreePath : undefined,
    branch:
      typeof progressObj?.branch === 'string'
        ? progressObj.branch
        : typeof obj.branch === 'string'
          ? obj.branch
          : undefined,
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(secretHits.length > 0 ? { secretHits } : {}),
    result:
      summary || changedFiles.length > 0 || secretHits.length > 0
        ? {
            summary: String(summary ?? ''),
            changedFiles,
            ...(secretHits.length > 0 ? { secretHits } : {}),
          }
        : undefined,
    error: typeof obj.error === 'string' ? obj.error : undefined,
  }
}

export function normalizeCloudDevice(raw: unknown): CloudDeviceRow | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const id = String(obj.id ?? '')
  if (!id) return null
  return {
    id,
    name: String(obj.name ?? id),
    platform: String(obj.platform ?? ''),
    online: Boolean(obj.online),
    workspaces: Array.isArray(obj.workspaces)
      ? (obj.workspaces as CloudDeviceRow['workspaces'])
      : [],
    lastSeenAt: typeof obj.lastSeenAt === 'number' ? obj.lastSeenAt : undefined,
  }
}

export function normalizeCloudUnit(raw: unknown, now = Date.now()): CloudUnitRow | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const unitId = String(obj.unitId ?? '')
  if (!unitId) return null
  return {
    unitId,
    deviceId: String(obj.deviceId ?? ''),
    workspacePath: String(obj.workspacePath ?? ''),
    worktreePath: typeof obj.worktreePath === 'string' ? obj.worktreePath : undefined,
    branch: typeof obj.branch === 'string' ? obj.branch : undefined,
    createdAt: Number(obj.createdAt ?? now),
    closedAt: typeof obj.closedAt === 'number' ? obj.closedAt : null,
    closeRequestedAt: typeof obj.closeRequestedAt === 'number' ? obj.closeRequestedAt : undefined,
    dirtyAt: typeof obj.dirtyAt === 'number' ? obj.dirtyAt : undefined,
  }
}

export function normalizeCloudAuthorization(raw: unknown): CloudAuthorizationRow | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const id = String(obj.id ?? '')
  if (!id) return null
  return {
    id,
    ...(typeof obj.roleId === 'string' && obj.roleId.trim() ? { roleId: obj.roleId.trim() } : {}),
    items: Array.isArray(obj.items) ? (obj.items as CloudAuthorizationRow['items']) : [],
    quota: Number(obj.quota ?? 0),
    used: Number(obj.used ?? 0),
    confirmedAt: Number(obj.confirmedAt ?? 0),
    expiresAt: Number(obj.expiresAt ?? 0),
    confirmedSummary: String(obj.confirmedSummary ?? ''),
  }
}

function normalizeAgentStatus(raw: unknown): CloudAgentStatusName {
  if (raw === 'thinking' || raw === 'replying' || raw === 'error') return raw
  return 'idle'
}

function normalizePendingApproval(raw: unknown, now = Date.now()): CloudPendingApprovalRow | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const requestId = String(obj.requestId ?? '')
  const toolName = String(obj.toolName ?? '')
  if (!requestId || !toolName) return null
  return {
    requestId,
    ...(typeof obj.roleId === 'string' && obj.roleId.trim() ? { roleId: obj.roleId.trim() } : {}),
    toolCallId: String(obj.toolCallId ?? ''),
    toolName,
    ...(typeof obj.serverId === 'string' && obj.serverId ? { serverId: obj.serverId } : {}),
    ...(typeof obj.serverName === 'string' && obj.serverName ? { serverName: obj.serverName } : {}),
    ...(typeof obj.rawToolName === 'string' && obj.rawToolName
      ? { rawToolName: obj.rawToolName }
      : {}),
    ...(obj.destructive === true ? { destructive: true } : {}),
    ...(obj.onceOnly === true ? { onceOnly: true } : {}),
    summary: String(obj.summary ?? toolName),
    ...(typeof obj.argsPreview === 'string' && obj.argsPreview
      ? { argsPreview: obj.argsPreview }
      : {}),
    createdAt: Number(obj.createdAt ?? now),
    expiresAt: Number(obj.expiresAt ?? now + 5 * 60_000),
  }
}

function normalizeSubagentStatus(raw: unknown): CloudSubagentStatusName {
  if (
    raw === 'running' ||
    raw === 'completed' ||
    raw === 'failed' ||
    raw === 'cancelled' ||
    raw === 'interrupted'
  ) {
    return raw
  }
  return 'failed'
}

function normalizeSubagentStepStatus(raw: unknown): CloudSubagentStepStatusName {
  if (raw === 'running' || raw === 'done' || raw === 'error' || raw === 'blocked') return raw
  return 'done'
}

function normalizeSubagentSteps(raw: unknown): CloudSubagentStepRow[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: CloudSubagentStepRow[] = []
  for (const item of raw) {
    const obj = asRecord(item)
    if (!obj || typeof obj.toolName !== 'string' || !obj.toolName) continue
    out.push({
      toolName: obj.toolName,
      ...(typeof obj.argsPreview === 'string' && obj.argsPreview ? { argsPreview: obj.argsPreview } : {}),
      status: normalizeSubagentStepStatus(obj.status),
      ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
        ? { durationMs: obj.durationMs }
        : {}),
      startedAt: Number(obj.startedAt ?? 0),
    })
  }
  return out.length > 0 ? out : undefined
}

function normalizeSubagentRun(raw: unknown, now = Date.now()): CloudSubagentRunRow | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const id = String(obj.id ?? '')
  if (!id) return null
  const steps = normalizeSubagentSteps(obj.steps)
  return {
    id,
    title: String(obj.title ?? id),
    ...(typeof obj.callerRoleId === 'string' && obj.callerRoleId.trim()
      ? { callerRoleId: obj.callerRoleId.trim() }
      : {}),
    ...(typeof obj.targetRoleId === 'string' && obj.targetRoleId.trim()
      ? { targetRoleId: obj.targetRoleId.trim() }
      : {}),
    ...(typeof obj.targetRoleName === 'string' && obj.targetRoleName.trim()
      ? { targetRoleName: obj.targetRoleName.trim() }
      : {}),
    status: normalizeSubagentStatus(obj.status),
    ...(typeof obj.currentTool === 'string' && obj.currentTool
      ? { currentTool: obj.currentTool }
      : {}),
    ...(typeof obj.turnsCount === 'number' && Number.isFinite(obj.turnsCount) && obj.turnsCount > 0
      ? { turnsCount: obj.turnsCount }
      : {}),
    toolCallsCount: Number(obj.toolCallsCount ?? 0),
    ...(steps ? { steps } : {}),
    ...(typeof obj.summary === 'string' ? { summary: obj.summary } : {}),
    ...(typeof obj.report === 'string' ? { report: obj.report } : {}),
    ...(typeof obj.error === 'string' ? { error: obj.error } : {}),
    ...(typeof obj.knowledgeDocId === 'string' && obj.knowledgeDocId
      ? { knowledgeDocId: obj.knowledgeDocId }
      : {}),
    ...(typeof obj.scheduleId === 'string' && obj.scheduleId ? { scheduleId: obj.scheduleId } : {}),
    createdAt: Number(obj.createdAt ?? now),
    ...(typeof obj.startedAt === 'number' ? { startedAt: obj.startedAt } : {}),
    ...(typeof obj.finishedAt === 'number' ? { finishedAt: obj.finishedAt } : {}),
  }
}

/** 将 HTTP 拉取的子任务列表与实时 WS 状态归并，绝不用陈旧 GET 快照覆写更新的 WS 进展或终态 */
export function mergeCloudSubagentRuns(
  fetched: readonly CloudSubagentRunRow[],
  live: readonly CloudSubagentRunRow[]
): CloudSubagentRunRow[] {
  const byId = new Map<string, CloudSubagentRunRow>()
  const pickNewer = (a: CloudSubagentRunRow, b: CloudSubagentRunRow): CloudSubagentRunRow => {
    const aTerminal = a.status !== 'running'
    const bTerminal = b.status !== 'running'
    let winner: CloudSubagentRunRow
    if (aTerminal !== bTerminal) {
      winner = bTerminal ? b : a
    } else if (aTerminal && bTerminal) {
      winner = (b.finishedAt ?? 0) >= (a.finishedAt ?? 0) ? b : a
    } else {
      const aProgress = (a.toolCallsCount ?? 0) * 1000 + (a.turnsCount ?? 0) * 10 + (a.steps?.length ?? 0)
      const bProgress = (b.toolCallsCount ?? 0) * 1000 + (b.turnsCount ?? 0) * 10 + (b.steps?.length ?? 0)
      winner = bProgress >= aProgress ? b : a
    }
    const loser = winner === b ? a : b
    if (!winner.report && loser.report) {
      return { ...winner, report: loser.report }
    }
    return winner
  }
  for (const run of fetched) {
    const existing = byId.get(run.id)
    byId.set(run.id, existing ? pickNewer(existing, run) : run)
  }
  for (const run of live) {
    const existing = byId.get(run.id)
    byId.set(run.id, existing ? pickNewer(existing, run) : run)
  }
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 50)
}

export interface ApplyCloudFrameOptions {
  /** 桌面端乐观发送 `c-...` 用户消息后，收到服务端回显 `u-c-...` 时原地替换 id 去重 */
  matchOptimisticUserEcho?: boolean
  /** 收到未读价值事件时直接递增 unreadCount（桌面端默认 true；Web 端按当前 tab/可见性自行决定） */
  incrementUnreadOnEvents?: boolean
  now?: number
}

export interface ApplyCloudFrameResult {
  state: CloudSessionState
  unreadWorthy: boolean
  snapshotUnread: boolean
  frameError?: string
}

export function applyCloudFrame(
  prev: CloudSessionState,
  raw: unknown,
  options: ApplyCloudFrameOptions = {}
): ApplyCloudFrameResult {
  const frame = asRecord(raw)
  if (!frame || frame.v !== CLOUD_PROTOCOL_VERSION) {
    return { state: prev, unreadWorthy: false, snapshotUnread: false }
  }

  const now = options.now ?? Date.now()
  const incrementUnread = options.incrementUnreadOnEvents ?? false

  if (frame.type === 'snapshot') {
    const snap = asRecord(frame.snapshot) ?? {}
    const away = asRecord(snap.awaySummary)
    const cloudMeta = asRecord(snap.cloud)
    // 服务重启后 seq 可能归零重计：snapshot 必须重置游标，不能只取 max
    const nextSeq = Number(frame.seq ?? snap.lastSeq ?? 0)
    const unreadCount = Number(snap.unreadCount ?? 0)
    const awaySummary: CloudAwaySummaryRow | null =
      away && typeof away.text === 'string'
        ? {
            since: Number(away.since ?? 0),
            until: Number(away.until ?? 0),
            text: String(away.text),
            items: Array.isArray(away.items)
              ? (away.items as CloudAwaySummaryRow['items'])
              : [],
          }
        : null
    const defaultMessages = Array.isArray(snap.messages)
      ? snap.messages.map((item: unknown) => hydrateCloudMessage(item, now))
      : []
    const defaultStatus = normalizeAgentStatus(cloudMeta?.status)
    const defaultCanStop = Boolean(cloudMeta?.canStopReply)
    const roles = Array.isArray(snap.roles)
      ? snap.roles
          .map((item: unknown) => normalizeCloudRoleSummary(item, now))
          .filter((row: CloudRoleSummaryRow | null): row is CloudRoleSummaryRow => row !== null)
      : prev.roles
    const snapActiveRole =
      typeof snap.activeRoleId === 'string' && snap.activeRoleId.trim()
        ? snap.activeRoleId.trim()
        : CLOUD_DEFAULT_ROLE_ID
    const preferredActiveRole =
      prev.activeRoleId &&
      (roles.length === 0 || roles.some((r) => r.id === prev.activeRoleId && !r.archived))
        ? prev.activeRoleId
        : snapActiveRole
    const snapBootId =
      typeof snap.bootId === 'string' && snap.bootId.trim() ? snap.bootId.trim() : null
    const nextRoleChats: Record<string, CloudRoleChatSlice> = {}
    for (const [rid, slice] of Object.entries(prev.roleChats)) {
      if (rid !== CLOUD_DEFAULT_ROLE_ID && (roles.length === 0 || roles.some((r) => r.id === rid))) {
        const meta = roles.find((r) => r.id === rid)
        // 快照仅携带默认角色历史；非默认角色重连后标记未加载，但若服务端仍在流式回复则保留活跃流式气泡避免被误终结
        const stillStreaming =
          Boolean(meta?.canStopReply) &&
          (meta?.status === 'thinking' || meta?.status === 'replying')
        const nextMessages = stillStreaming
          ? slice.messages
          : finalizeLingeringMessages(slice.messages, now, {
              traceStatus: meta?.status === 'error' ? 'error' : 'ok',
            }).messages
        nextRoleChats[rid] = {
          ...slice,
          messages: nextMessages,
          loadedHistory: false,
          agentStatus: meta?.status ?? slice.agentStatus,
          canStopReply: meta?.canStopReply ?? slice.canStopReply,
        }
      }
    }
    nextRoleChats[CLOUD_DEFAULT_ROLE_ID] = {
      messages: defaultMessages,
      loadedHistory: true,
      agentStatus: defaultStatus,
      canStopReply: defaultCanStop,
    }
    for (const role of roles) {
      if (!nextRoleChats[role.id]) {
        nextRoleChats[role.id] = {
          messages: [],
          loadedHistory: false,
          agentStatus: role.status,
          canStopReply: role.canStopReply,
        }
      }
    }
    const activeSlice = nextRoleChats[preferredActiveRole] ?? nextRoleChats[CLOUD_DEFAULT_ROLE_ID]
    const next: CloudSessionState = {
      ...prev,
      bootId: snapBootId ?? prev.bootId ?? null,
      lastSeq: nextSeq,
      roles,
      activeRoleId: preferredActiveRole,
      roleChats: nextRoleChats,
      messages: activeSlice.messages,
      tasks: Array.isArray(snap.tasks)
        ? snap.tasks
            .map((item: unknown) => normalizeCloudTask(item, now))
            .filter((row: CloudTaskRow | null): row is CloudTaskRow => row !== null)
        : [],
      devices: Array.isArray(snap.devices)
        ? snap.devices
            .map((item: unknown) => normalizeCloudDevice(item))
            .filter((row: CloudDeviceRow | null): row is CloudDeviceRow => row !== null)
        : [],
      units: Array.isArray(snap.units)
        ? snap.units
            .map((item: unknown) => normalizeCloudUnit(item, now))
            .filter((row: CloudUnitRow | null): row is CloudUnitRow => row !== null)
        : [],
      authorizations: Array.isArray(snap.authorizations)
        ? snap.authorizations
            .map((item: unknown) => normalizeCloudAuthorization(item))
            .filter(
              (row: CloudAuthorizationRow | null): row is CloudAuthorizationRow => row !== null
            )
        : [],
      pendingApprovals: Array.isArray(snap.pendingApprovals)
        ? snap.pendingApprovals
            .map((item: unknown) => normalizePendingApproval(item, now))
            .filter(
              (row: CloudPendingApprovalRow | null): row is CloudPendingApprovalRow => row !== null
            )
        : [],
      subagentRuns: Array.isArray(snap.subagentRuns)
        ? snap.subagentRuns
            .map((item: unknown) => normalizeSubagentRun(item, now))
            .filter((row: CloudSubagentRunRow | null): row is CloudSubagentRunRow => row !== null)
        : [],
      awaySummary,
      lastReadSeq: Number(snap.lastReadSeq ?? 0),
      unreadCount,
      stoppingTaskIds: {},
      agentStatus: activeSlice.agentStatus,
      canStopReply: activeSlice.canStopReply,
    }
    return { state: next, unreadWorthy: false, snapshotUnread: unreadCount > 0 }
  }

  const nextSeq =
    typeof frame.seq === 'number' && frame.seq > prev.lastSeq ? frame.seq : prev.lastSeq

  if (frame.type === 'error') {
    const message = String(frame.message || 'cloud error')
    const notices: CloudNotice[] = [
      { level: 'error' as const, text: message, at: now },
      ...prev.notices,
    ].slice(0, 20)
    return {
      state: { ...prev, lastSeq: nextSeq, notices },
      unreadWorthy: false,
      snapshotUnread: false,
      frameError: message,
    }
  }

  if (frame.type !== 'event') {
    return {
      state: nextSeq === prev.lastSeq ? prev : { ...prev, lastSeq: nextSeq },
      unreadWorthy: false,
      snapshotUnread: false,
    }
  }

  const event = asRecord(frame.event) ?? {}
  const base = nextSeq === prev.lastSeq ? prev : { ...prev, lastSeq: nextSeq }
  const eventRoleId =
    typeof event.roleId === 'string' && event.roleId.trim()
      ? event.roleId.trim()
      : CLOUD_DEFAULT_ROLE_ID

  switch (event.type) {
    case 'message': {
      const msg = event.message
      if (!msg) return { state: base, unreadWorthy: false, snapshotUnread: false }
      const hydrated = hydrateCloudMessage(msg, now)
      const slice = getCloudRoleChatSlice(base, eventRoleId)
      const index = slice.messages.findIndex((row) => row.id === hydrated.id)
      const messages = slice.messages.slice()
      if (index >= 0) messages[index] = { ...messages[index], ...hydrated }
      else messages.push(hydrated)
      return {
        state: commitCloudRoleSlice(base, eventRoleId, {
          ...slice,
          messages: messages.slice(-MAX_CLOUD_CHAT_ROWS),
        }),
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'message_start': {
      const id = String(event.messageId || fallbackMessageId(now))
      const slice = getCloudRoleChatSlice(base, eventRoleId)
      if (slice.messages.some((row) => row.id === id)) {
        return { state: base, unreadWorthy: false, snapshotUnread: false }
      }
      const isUser = event.role === 'user'
      const messages = slice.messages.slice()
      if (isUser && options.matchOptimisticUserEcho && id.startsWith(USER_ECHO_PREFIX)) {
        const localId = id.slice(USER_ECHO_PREFIX.length)
        const idx = messages.findIndex((row) => row.id === localId)
        if (idx >= 0) {
          messages[idx] = { ...messages[idx], id }
          return {
            state: commitCloudRoleSlice(base, eventRoleId, { ...slice, messages }),
            unreadWorthy: false,
            snapshotUnread: false,
          }
        }
      }
      if (!isUser) {
        // 工具先于正文到达时会先建一条 pendingTrace 占位行；向后跳过中途 steer 插入的用户气泡原地复用，避免双气泡
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const candidate = messages[i]
          if (candidate.role === 'assistant') {
            if (candidate.pendingTrace && !candidate.text) {
              messages[i] = {
                ...candidate,
                id,
                at: Number(event.at ?? candidate.at),
                streaming: true,
                pendingTrace: false,
              }
              return {
                state: commitCloudRoleSlice(base, eventRoleId, { ...slice, messages }),
                unreadWorthy: false,
                snapshotUnread: false,
              }
            }
            break
          }
        }
      }
      messages.push({
        id,
        role: isUser ? 'user' : 'assistant',
        text: '',
        at: Number(event.at ?? now),
        streaming: !isUser,
        traces: [],
      })
      return {
        state: commitCloudRoleSlice(base, eventRoleId, {
          ...slice,
          messages: messages.slice(-MAX_CLOUD_CHAT_ROWS),
        }),
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'text_delta': {
      const delta = String(event.delta ?? '')
      if (!delta) return { state: base, unreadWorthy: false, snapshotUnread: false }
      const slice = getCloudRoleChatSlice(base, eventRoleId)
      const messages = slice.messages.slice()
      const targetId = String(event.messageId ?? '')
      // 流式期间用户插话会把 user 气泡插在末尾；优先按 messageId 匹配避免复制同 id 气泡
      let targetIndex = -1
      if (targetId) {
        for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
          if (messages[idx].id === targetId) {
            targetIndex = idx
            break
          }
        }
      }
      if (targetIndex < 0) {
        for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
          const candidate = messages[idx]
          if (candidate.role === 'assistant') {
            if (candidate.streaming || candidate.pendingTrace) {
              targetIndex = idx
            }
            break
          }
        }
      }
      if (targetIndex >= 0) {
        const target = messages[targetIndex]
        const thinkingDurationMs =
          target.thinkingStartedAt && target.thinkingDurationMs === undefined
            ? Math.max(0, now - target.thinkingStartedAt)
            : target.thinkingDurationMs
        messages[targetIndex] = {
          ...target,
          text: target.text + delta,
          streaming: true,
          pendingTrace: false,
          thinkingStartedAt: undefined,
          ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
        }
      } else {
        messages.push({
          id: targetId || fallbackMessageId(now),
          role: 'assistant',
          text: delta,
          at: now,
          streaming: true,
          traces: [],
        })
      }
      return {
        state: commitCloudRoleSlice(base, eventRoleId, {
          ...slice,
          messages: messages.slice(-MAX_CLOUD_CHAT_ROWS),
        }),
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'message_end': {
      const targetId = String(event.messageId ?? '')
      const slice = getCloudRoleChatSlice(base, eventRoleId)
      const messages = slice.messages.slice()
      const finalize = (row: CloudChatRow): CloudChatRow => {
        const thinkingDurationMs =
          row.thinkingStartedAt && row.thinkingDurationMs === undefined
            ? Math.max(0, now - row.thinkingStartedAt)
            : row.thinkingDurationMs
        const attachments = normalizeCloudAttachments(event.attachments)
        const errText = typeof event.error === 'string' ? event.error : undefined
        return {
          ...row,
          text: event.text !== undefined ? String(event.text) : row.text,
          streaming: false,
          pendingTrace: false,
          thinkingStartedAt: undefined,
          ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          traces: finalizeLingeringTraces(row.traces, errText ? 'error' : 'ok'),
          error: errText,
        }
      }
      const isUserEcho = targetId.startsWith(USER_ECHO_PREFIX)
      let idx = targetId ? messages.findIndex((item) => item.id === targetId) : -1
      // 用户回显（u-）严禁回退匹配到流式中的助手气泡，否则会用用户文本覆盖正在生成的回复
      if (idx < 0 && !isUserEcho) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i].role === 'assistant' && (messages[i].streaming || messages[i].pendingTrace)) {
            idx = i
            break
          }
        }
      }
      if (idx >= 0) {
        messages[idx] = finalize(messages[idx])
      } else if (!isUserEcho && String(event.text ?? '').trim().length > 0) {
        // message_start 丢失或跳过时兜底补入完成态助手消息，避免最终回复静默丢失
        const attachments = normalizeCloudAttachments(event.attachments)
        const errText = typeof event.error === 'string' ? event.error : undefined
        messages.push({
          id: targetId || fallbackMessageId(now),
          role: 'assistant',
          text: String(event.text ?? ''),
          at: Number(event.at ?? now),
          streaming: false,
          traces: [],
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(errText ? { error: errText } : {}),
        })
      }
      const textStr = String(event.text ?? '')
      const preview = stripCompanionSplitMarkers(textStr).replace(/\s+/g, ' ').trim().slice(0, 140)
      const unreadWorthy =
        !targetId.startsWith(USER_ECHO_PREFIX) && textStr.trim().length > 0
      const roleEntry = base.roles.find((r) => r.id === eventRoleId)
      const bumpRoleUnread =
        unreadWorthy && (incrementUnread || eventRoleId !== base.activeRoleId)
      const committed = commitCloudRoleSlice(
        base,
        eventRoleId,
        { ...slice, messages },
        {
          ...(preview ? { lastMessagePreview: preview, lastMessageAt: Number(event.at ?? now) } : {}),
          ...(bumpRoleUnread && roleEntry ? { unreadCount: roleEntry.unreadCount + 1 } : {}),
        }
      )
      return {
        state: {
          ...committed,
          unreadCount:
            (incrementUnread || eventRoleId !== base.activeRoleId) && unreadWorthy
              ? base.unreadCount + 1
              : base.unreadCount,
        },
        unreadWorthy,
        snapshotUnread: false,
      }
    }
    case 'trace': {
      const trace = asRecord(event.trace) ?? {}
      const traceType = String(trace.type ?? '')
      if (
        traceType !== 'thinking_delta' &&
        traceType !== 'thinking_redacted' &&
        traceType !== 'tool_start' &&
        traceType !== 'tool_update' &&
        traceType !== 'tool_end'
      ) {
        return { state: base, unreadWorthy: false, snapshotUnread: false }
      }
      const slice = getCloudRoleChatSlice(base, eventRoleId)
      const messages = slice.messages.slice()
      const targetId = String(event.messageId ?? '')
      let rowIndex = -1
      if (targetId) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i].id === targetId) {
            rowIndex = i
            break
          }
        }
      }
      if (rowIndex < 0) {
        // 向后跳过中途 steer 插入的用户气泡，定位当前轮次未完成的助手行（含 pendingTrace）
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const candidate = messages[i]
          if (candidate.role === 'assistant') {
            if (candidate.streaming || candidate.pendingTrace) {
              rowIndex = i
            }
            break
          }
        }
      }
      const row: CloudChatRow =
        rowIndex >= 0
          ? messages[rowIndex]
          : {
              id: targetId || fallbackMessageId(now),
              role: 'assistant',
              text: '',
              at: now,
              streaming: true,
              pendingTrace: !targetId,
              traces: [],
            }
      let updated: CloudChatRow = row
      if (traceType === 'thinking_delta') {
        const delta = String(trace.delta ?? '')
        if (!delta) return { state: base, unreadWorthy: false, snapshotUnread: false }
        updated = {
          ...row,
          thinking: (row.thinking ?? '') + delta,
          thinkingStartedAt: row.thinkingStartedAt ?? now,
        }
      } else if (traceType === 'thinking_redacted') {
        updated = { ...row, thinkingRedacted: true }
      } else {
        const traces: CloudTraceRow[] = row.traces.slice()
        const id = String(trace.toolCallId ?? '')
        const index = traces.findIndex((item) => item.id === id)
        const closedDuration =
          row.thinkingStartedAt && row.thinkingDurationMs === undefined
            ? Math.max(0, now - row.thinkingStartedAt)
            : row.thinkingDurationMs
        if (traceType === 'tool_start') {
          const nextTrace: CloudTraceRow = {
            id,
            toolName: String(trace.toolName ?? 'tool'),
            summary: String(trace.argsSummary ?? ''),
            status: 'running',
          }
          if (index >= 0) traces[index] = nextTrace
          else traces.push(nextTrace)
        } else if (traceType === 'tool_update' && index >= 0) {
          traces[index] = {
            ...traces[index],
            resultPreview:
              typeof trace.resultPreview === 'string'
                ? trace.resultPreview
                : traces[index].resultPreview,
          }
        } else if (traceType === 'tool_end' && index >= 0) {
          const preview =
            typeof trace.resultPreview === 'string' && trace.resultPreview.trim().length > 0
              ? trace.resultPreview
              : undefined
          traces[index] = {
            ...traces[index],
            status: trace.status === 'error' ? 'error' : 'ok',
            summary: preview ?? traces[index].summary,
            ...(typeof trace.durationMs === 'number' ? { durationMs: trace.durationMs } : {}),
            ...(preview !== undefined ? { resultPreview: preview } : {}),
          }
        }
        updated = {
          ...row,
          thinkingStartedAt: undefined,
          ...(closedDuration !== undefined ? { thinkingDurationMs: closedDuration } : {}),
          traces: traces.slice(-30),
        }
      }
      if (rowIndex >= 0) messages[rowIndex] = updated
      else messages.push(updated)
      return {
        state: commitCloudRoleSlice(base, eventRoleId, {
          ...slice,
          messages: messages.slice(-MAX_CLOUD_CHAT_ROWS),
        }),
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'cloud_status': {
      const status = normalizeAgentStatus(event.status)
      const slice = getCloudRoleChatSlice(base, eventRoleId)
      const errText =
        status === 'error' && typeof event.error === 'string' && event.error.trim()
          ? event.error.trim()
          : undefined
      let nextMessages = slice.messages
      let nextNotices = base.notices
      if (status === 'idle' || status === 'error') {
        const finalized = finalizeLingeringMessages(slice.messages, now, {
          errorText: errText,
          traceStatus: status === 'error' ? 'error' : 'ok',
        })
        nextMessages = finalized.messages
        if (errText && !finalized.attachedError) {
          const noticeKey = `cloud-status-error:${eventRoleId}`
          const notice: CloudNotice = {
            level: 'error',
            text: errText,
            at: Number(event.at ?? now),
            key: noticeKey,
          }
          nextNotices = [notice, ...base.notices.filter((item) => item.key !== noticeKey)].slice(
            0,
            20
          )
        }
      }
      const committed = commitCloudRoleSlice(base, eventRoleId, {
        ...slice,
        messages: nextMessages,
        agentStatus: status,
        canStopReply: status === 'thinking' || status === 'replying',
      })
      return {
        state: nextNotices === base.notices ? committed : { ...committed, notices: nextNotices },
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'role_rewound': {
      const slice = getCloudRoleChatSlice(base, eventRoleId)
      const messages = Array.isArray(event.messages)
        ? event.messages.map((item: unknown) => hydrateCloudMessage(item, now))
        : []
      const survivingIds = new Set(messages.map((m) => m.id))
      const prevRoleReactions = base.reactionsByRole?.[eventRoleId]
      let nextBase = base
      if (prevRoleReactions && Object.keys(prevRoleReactions).length > 0) {
        const prunedReactions: Record<string, string[]> = {}
        let droppedAny = false
        for (const [mid, keys] of Object.entries(prevRoleReactions)) {
          if (survivingIds.has(mid)) {
            prunedReactions[mid] = keys
          } else {
            droppedAny = true
          }
        }
        if (droppedAny) {
          nextBase = {
            ...base,
            reactionsByRole: {
              ...(base.reactionsByRole ?? {}),
              [eventRoleId]: prunedReactions,
            },
          }
        }
      }
      return {
        state: commitCloudRoleSlice(nextBase, eventRoleId, {
          ...slice,
          messages: messages.slice(-MAX_CLOUD_CHAT_ROWS),
          loadedHistory: true,
        }),
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'authorizations_updated': {
      const authorizations = Array.isArray(event.authorizations)
        ? event.authorizations
            .map((item: unknown) => normalizeCloudAuthorization(item))
            .filter(
              (row: CloudAuthorizationRow | null): row is CloudAuthorizationRow => row !== null
            )
        : []
      return {
        state: { ...base, authorizations },
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'task': {
      const task = normalizeCloudTask(event.task, now)
      if (!task) return { state: base, unreadWorthy: false, snapshotUnread: false }
      const tasks = base.tasks.slice()
      const idx = tasks.findIndex((item) => item.id === task.id)
      const prevStatus = idx >= 0 ? tasks[idx].status : null
      if (idx >= 0) tasks[idx] = task
      else tasks.unshift(task)
      let stoppingTaskIds = base.stoppingTaskIds
      if (!isCloudTaskActiveStatus(task.status) && stoppingTaskIds[task.id]) {
        stoppingTaskIds = { ...stoppingTaskIds }
        delete stoppingTaskIds[task.id]
      }
      const unreadWorthy =
        prevStatus !== task.status &&
        (task.status === 'waiting_human' || !isCloudTaskActiveStatus(task.status))
      return {
        state: {
          ...base,
          tasks: tasks.slice(0, 200),
          stoppingTaskIds,
          unreadCount: incrementUnread && unreadWorthy ? base.unreadCount + 1 : base.unreadCount,
        },
        unreadWorthy,
        snapshotUnread: false,
      }
    }
    case 'device': {
      const device = normalizeCloudDevice(event.device)
      if (!device) return { state: base, unreadWorthy: false, snapshotUnread: false }
      const devices = base.devices.slice()
      const idx = devices.findIndex((item) => item.id === device.id)
      if (idx >= 0) devices[idx] = device
      else devices.push(device)
      return { state: { ...base, devices }, unreadWorthy: false, snapshotUnread: false }
    }
    case 'unit': {
      const unit = normalizeCloudUnit(event.unit, now)
      if (!unit) return { state: base, unreadWorthy: false, snapshotUnread: false }
      const units = base.units.slice()
      const idx = units.findIndex((item) => item.unitId === unit.unitId)
      if (idx >= 0) units[idx] = unit
      else units.unshift(unit)
      return {
        state: { ...base, units: units.slice(0, 200) },
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'notice': {
      const key = typeof event.key === 'string' ? event.key : undefined
      const notice: CloudNotice = {
        level: event.level === 'error' || event.level === 'warn' ? event.level : 'info',
        text: String(event.text ?? ''),
        at: Number(event.at ?? now),
        key,
      }
      const notices = key
        ? [notice, ...base.notices.filter((item) => item.key !== key)].slice(0, 20)
        : [notice, ...base.notices].slice(0, 20)
      return { state: { ...base, notices }, unreadWorthy: false, snapshotUnread: false }
    }
    case 'read_state': {
      const unreadCount = Number(event.unreadCount ?? 0)
      const reportedReadSeq = Number(event.lastReadSeq ?? base.lastReadSeq)
      const nextLastReadSeq =
        unreadCount === 0 && typeof frame.seq === 'number'
          ? Math.max(reportedReadSeq, frame.seq)
          : reportedReadSeq
      const scopedRoleId =
        typeof event.roleId === 'string' && event.roleId.trim() ? event.roleId.trim() : null
      const roleUnreadCount =
        typeof event.roleUnreadCount === 'number' && Number.isFinite(event.roleUnreadCount)
          ? Math.max(0, event.roleUnreadCount)
          : 0
      const roles = scopedRoleId
        ? base.roles.map((r) =>
            r.id === scopedRoleId ? { ...r, unreadCount: roleUnreadCount } : r
          )
        : unreadCount === 0
          ? base.roles.map((r) => (r.unreadCount > 0 ? { ...r, unreadCount: 0 } : r))
          : base.roles
      return {
        state: { ...base, roles, lastReadSeq: nextLastReadSeq, unreadCount },
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'roles_updated': {
      const incoming = Array.isArray(event.roles)
        ? event.roles
            .map((item: unknown) => normalizeCloudRoleSummary(item, now))
            .filter((row: CloudRoleSummaryRow | null): row is CloudRoleSummaryRow => row !== null)
        : []
      const activeStillPresent =
        incoming.length === 0 ||
        incoming.some((r) => r.id === base.activeRoleId && !r.archived)
      // 同步清理已删除角色的 roleChats 缓存，防止重建同 slug 或陈旧切片残留幽灵历史
      let nextRoleChats = base.roleChats
      if (incoming.length > 0) {
        const incomingIds = new Set(incoming.map((r) => r.id))
        const pruned: Record<string, CloudRoleChatSlice> = {}
        for (const [rid, slice] of Object.entries(base.roleChats)) {
          if (rid === CLOUD_DEFAULT_ROLE_ID || incomingIds.has(rid)) {
            pruned[rid] = slice
          }
        }
        nextRoleChats = pruned
      }
      const nextState: CloudSessionState = {
        ...base,
        roles: incoming,
        roleChats: nextRoleChats,
      }
      return {
        state: activeStillPresent
          ? nextState
          : switchCloudActiveRole(nextState, CLOUD_DEFAULT_ROLE_ID),
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'approval_request': {
      const approval = normalizePendingApproval(event.approval, now)
      if (!approval) return { state: base, unreadWorthy: false, snapshotUnread: false }
      const alreadyPending = base.pendingApprovals.some(
        (item) => item.requestId === approval.requestId
      )
      const pendingApprovals = [
        ...base.pendingApprovals.filter((item) => item.requestId !== approval.requestId),
        approval,
      ]
      return {
        state: {
          ...base,
          pendingApprovals,
          unreadCount: incrementUnread && !alreadyPending ? base.unreadCount + 1 : base.unreadCount,
        },
        unreadWorthy: !alreadyPending,
        snapshotUnread: false,
      }
    }
    case 'approval_resolved': {
      const requestId = String(event.requestId ?? '')
      if (!requestId) return { state: base, unreadWorthy: false, snapshotUnread: false }
      return {
        state: {
          ...base,
          pendingApprovals: base.pendingApprovals.filter((item) => item.requestId !== requestId),
        },
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    case 'subagent_run': {
      const run = normalizeSubagentRun(event.run, now)
      if (!run) return { state: base, unreadWorthy: false, snapshotUnread: false }
      const prevRow = base.subagentRuns.find((item) => item.id === run.id)
      const runs = [run, ...base.subagentRuns.filter((item) => item.id !== run.id)]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 50)
      const unreadWorthy =
        prevRow?.status !== run.status && (run.status === 'completed' || run.status === 'failed')
      return {
        state: {
          ...base,
          subagentRuns: runs,
          unreadCount: incrementUnread && unreadWorthy ? base.unreadCount + 1 : base.unreadCount,
        },
        unreadWorthy,
        snapshotUnread: false,
      }
    }
    case 'reaction_updated': {
      const roleId =
        typeof event.roleId === 'string' && event.roleId.trim()
          ? event.roleId.trim()
          : CLOUD_DEFAULT_ROLE_ID
      const messageId = typeof event.messageId === 'string' ? event.messageId.trim() : ''
      if (!messageId) return { state: base, unreadWorthy: false, snapshotUnread: false }
      const list = Array.isArray(event.reactions)
        ? event.reactions.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        : []
      const prevRoleMap = base.reactionsByRole?.[roleId] ?? {}
      const nextRoleMap = { ...prevRoleMap }
      if (list.length > 0) {
        nextRoleMap[messageId] = list
      } else {
        delete nextRoleMap[messageId]
      }
      return {
        state: {
          ...base,
          reactionsByRole: {
            ...(base.reactionsByRole ?? {}),
            [roleId]: nextRoleMap,
          },
        },
        unreadWorthy: false,
        snapshotUnread: false,
      }
    }
    default:
      return { state: base, unreadWorthy: false, snapshotUnread: false }
  }
}
