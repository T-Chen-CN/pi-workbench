/**
 * 云端页状态（全局单例：云端只有一个会话，与工作区无关，F-27）。
 *
 * 协议帧投影与状态归并统一复用 `@pi-workbench/cloud-ui` 的 `applyCloudFrame`，
 * 保证桌面端与云端 Web 共享同一份思考流 / 工具轨迹 / 未读游标 / 工单状态机逻辑。
 */

import { create } from 'zustand'
import {
  CLOUD_DEFAULT_ROLE_ID,
  INITIAL_CLOUD_SESSION_STATE,
  appendCloudRoleOptimisticMessage,
  applyCloudFrame,
  hydrateCloudRoleHistory,
  hydrateCloudRoleReactions,
  prependCloudRoleHistory,
  setCloudMessageReactions,
  switchCloudActiveRole,
  type CloudSessionState,
} from '@pi-workbench/cloud-ui'
import { api } from '../api'
import { CLOUD_PROTOCOL_VERSION } from '../types/cloud'
import type {
  CloudAttachmentRow,
  CloudAuthorizationRow,
  CloudAwaySummaryRow,
  CloudChatRow,
  CloudClientState,
  CloudDeviceRow,
  CloudDeviceState,
  CloudLinkView,
  CloudNotice,
  CloudTaskRow,
  CloudToolApprovalAction,
  CloudTraceRow,
  CloudUnitRow,
} from '../types/cloud'

interface CloudState extends CloudSessionState {
  link: CloudLinkView
  deviceState: CloudDeviceState
  clientState: CloudClientState
  linking: boolean
  error: string | null
  initialized: boolean
  /** 外部事件（如原生通知点击）请求云端页打开的弹窗 */
  pendingModal: 'subtasks' | null

  init: () => Promise<void>
  refreshStatus: () => Promise<void>
  refreshWorkspaces: () => Promise<number>
  pair: (input: { baseUrl: string; code: string; deviceName?: string }) => Promise<boolean>
  unlink: () => Promise<void>
  reconnect: () => Promise<void>
  openClient: () => Promise<void>
  say: (text: string, attachments?: CloudAttachmentRow[]) => Promise<boolean>
  retryLast: () => Promise<boolean>
  editResendLast: (text: string) => Promise<boolean>
  stopReply: () => Promise<void>
  stopTask: (taskId: string) => Promise<void>
  /** P0-1：响应云端工具审批请求（WS 断线时自动回落 REST IPC） */
  respondApproval: (
    requestId: string,
    action: CloudToolApprovalAction,
    reason?: string
  ) => Promise<boolean>
  /** P0-2：中止运行中的后台 Sub-Agent 任务（WS 断线时自动回落 REST IPC） */
  cancelSubtask: (runId: string) => Promise<boolean>
  /** 结束工作单元（F-19a 的人工入口，脏树 / 用户放弃时用）；false = 没送到，调用方要提示 */
  closeUnit: (unitId: string) => Promise<boolean>
  answerQuestion: (taskId: string, text: string) => Promise<boolean>
  /** 向运行中/等待回答的工单直接发送追加指令或回复（C-03d） */
  sendTaskMessage: (taskId: string, text: string) => Promise<boolean>
  /** 上报已读游标并多端清零未读数（F-52 / C-03c + Multi-Role 分角色已读） */
  markRead: (roleId?: string) => Promise<void>
  /** 切换当前激活角色 */
  selectRole: (roleId: string) => void
  /** 将按需拉回的角色历史写入对应角色切片 */
  hydrateRoleHistory: (roleId: string, messages: CloudChatRow[]) => void
  /** 将服务端拉取的反应列表统一写入 CloudSessionState.reactionsByRole */
  hydrateRoleReactions: (
    roleId: string,
    items: ReadonlyArray<{ messageId: string; reactionKey: string }>
  ) => void
  /** 更新单条消息的反应键集合 */
  setMessageReactions: (roleId: string, messageId: string, reactions: readonly string[]) => void
  confirmPlan: (input: {
    planText: string
    items: Array<{ deviceId: string; workspacePath: string }>
    quota: number
  }) => Promise<boolean>
  requestOpenModal: (modal: 'subtasks') => void
  clearPendingModal: () => void
  clearError: () => void
  applyFrame: (frame: unknown) => void
  prependHistory: (older: CloudChatRow[], roleId?: string) => void
  applyDeviceState: (state: CloudDeviceState) => void
  applyClientState: (state: CloudClientState) => void
}

let listenersAttached = false
let initInFlight: Promise<void> | null = null
const listenerUnsubs: Array<() => void> = []
let lastMarkReadAttempt: {
  roleId: string
  unreadCount: number
  activeRoleUnread: number
  at: number
} | null = null

export function disposeCloudStoreListeners(): void {
  while (listenerUnsubs.length > 0) {
    try {
      listenerUnsubs.pop()?.()
    } catch {
      // ignore
    }
  }
  listenersAttached = false
  initInFlight = null
  lastMarkReadAttempt = null
}

function messageId(): string {
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function pickSessionSlice(state: CloudState): CloudSessionState {
  return {
    bootId: state.bootId,
    roles: state.roles,
    activeRoleId: state.activeRoleId,
    roleChats: state.roleChats,
    messages: state.messages,
    tasks: state.tasks,
    devices: state.devices,
    units: state.units,
    authorizations: state.authorizations,
    pendingApprovals: state.pendingApprovals,
    subagentRuns: state.subagentRuns,
    notices: state.notices,
    awaySummary: state.awaySummary,
    lastSeq: state.lastSeq,
    lastReadSeq: state.lastReadSeq,
    unreadCount: state.unreadCount,
    agentStatus: state.agentStatus,
    canStopReply: state.canStopReply,
    stoppingTaskIds: state.stoppingTaskIds,
    reactionsByRole: state.reactionsByRole,
  }
}

export const useCloudStore = create<CloudState>((set, get) => ({
  ...INITIAL_CLOUD_SESSION_STATE,
  link: { linked: false },
  deviceState: { status: 'unlinked', pending: 0 },
  clientState: { status: 'closed' },
  linking: false,
  error: null,
  initialized: false,
  pendingModal: null,

  init: async () => {
    if (initInFlight) return initInFlight
    initInFlight = (async () => {
      if (!listenersAttached && typeof window !== 'undefined' && window.electronAPI) {
        listenersAttached = true
        listenerUnsubs.push(
          api.onCloudState((state) => get().applyDeviceState(state)),
          api.onCloudClientState((state) => get().applyClientState(state)),
          api.onCloudClientFrame((frame) => get().applyFrame(frame))
        )
      }
      await get().refreshStatus()
      // 通道已打开时不再重复 requestSnapshot()，避免切回云端页时冲掉进行中的工具轨迹与未落盘流式前缀
      if (get().link.linked && get().clientState.status !== 'open') await get().openClient()
      set({ initialized: true })
    })().finally(() => {
      initInFlight = null
    })
    return initInFlight
  },

  refreshStatus: async () => {
    try {
      const result = await api.cloudLinkStatus()
      if (!result.success) {
        set({ error: result.error ?? null })
        return
      }
      set({ link: result.link, deviceState: result.state, error: null })
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) })
    }
  },

  pair: async (input) => {
    set({ linking: true, error: null })
    try {
      const result = await api.cloudPair(input)
      if (!result.success) {
        set({ error: result.error ?? 'Pairing failed' })
        return false
      }
      set({
        link: result.link ?? { linked: true },
        deviceState: result.state ?? { status: 'connecting', pending: 0 },
      })
      await get().openClient()
      return true
    } finally {
      set({ linking: false })
    }
  },

  refreshWorkspaces: async () => {
    try {
      const result = await api.cloudRefreshWorkspaces()
      if (!result.success) {
        set({ error: result.error ?? null })
      }
      return result.workspaces?.length ?? 0
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) })
      return 0
    }
  },

  unlink: async () => {
    let unlinkError: string | null = null
    try {
      await api.cloudClientClose()
      await api.cloudUnlink()
    } catch (error) {
      unlinkError = error instanceof Error ? error.message : String(error)
    }
    set({
      ...INITIAL_CLOUD_SESSION_STATE,
      link: { linked: false },
      deviceState: { status: 'unlinked', pending: 0 },
      clientState: { status: 'closed' },
      error: unlinkError,
    })
  },

  reconnect: async () => {
    try {
      const result = await api.cloudReconnect()
      if (!result.success) {
        set({ error: result.error ?? 'Reconnect failed' })
        return
      }
      if (result.state) set({ deviceState: result.state })
      await get().openClient()
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) })
    }
  },

  openClient: async () => {
    if (!get().link.linked) return
    try {
      const result = await api.cloudClientOpen()
      if (result.state) set({ clientState: result.state })
      if (!result.success) set({ error: result.error ?? null })
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) })
    }
  },

  say: async (text, attachments = []) => {
    const body = text.trim()
    const attachmentIds = attachments.map((item) => item.id).filter(Boolean)
    if (!body && attachmentIds.length === 0) return false
    const id = messageId()
    const roleId = get().activeRoleId || CLOUD_DEFAULT_ROLE_ID
    const displayBody =
      body || (attachments.length > 0 ? attachments.map((a) => `[${a.filename}]`).join(' ') : '')
    const result = await api.cloudClientSend({
      type: 'say',
      text: body,
      clientMessageId: id,
      roleId,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    })
    if (!result.success) {
      set({ error: result.error ?? 'Failed to deliver message' })
      return false
    }
    set((state) => {
      const slice = state.roleChats[roleId]
      const alreadyEchoed = (slice?.messages ?? (state.activeRoleId === roleId ? state.messages : [])).some(
        (row) => row.id === id || row.id === `u-${id}`
      )
      if (alreadyEchoed) {
        return { awaySummary: null, error: null }
      }
      return {
        ...appendCloudRoleOptimisticMessage(pickSessionSlice(state), roleId, {
          id,
          role: 'user' as const,
          text: displayBody,
          at: Date.now(),
          traces: [],
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
        awaySummary: null,
        error: null,
      }
    })
    return true
  },

  retryLast: async () => {
    const id = messageId()
    const roleId = get().activeRoleId || CLOUD_DEFAULT_ROLE_ID
    const result = await api.cloudClientSend({
      type: 'retry',
      clientMessageId: id,
      roleId,
    })
    if (!result.success && result.error) {
      set({ error: result.error })
      return false
    }
    return Boolean(result.success)
  },

  editResendLast: async (text) => {
    const body = text.trim()
    if (!body) return false
    const id = messageId()
    const roleId = get().activeRoleId || CLOUD_DEFAULT_ROLE_ID
    const result = await api.cloudClientSend({
      type: 'edit_resend',
      text: body,
      clientMessageId: id,
      roleId,
    })
    if (!result.success && result.error) {
      set({ error: result.error })
      return false
    }
    return Boolean(result.success)
  },

  stopReply: async () => {
    const roleId = get().activeRoleId || CLOUD_DEFAULT_ROLE_ID
    await api.cloudClientSend({ type: 'stop_reply', roleId })
  },

  stopTask: async (taskId) => {
    set((state) => ({
      stoppingTaskIds: { ...state.stoppingTaskIds, [taskId]: true },
    }))
    const result = await api.cloudClientSend({ type: 'stop_task', taskId })
    if (!result.success) {
      set((state) => {
        const next = { ...state.stoppingTaskIds }
        delete next[taskId]
        return { stoppingTaskIds: next }
      })
    }
  },

  respondApproval: async (requestId, action, reason) => {
    const trimmedReason = reason?.trim() || undefined
    const result = await api.cloudClientSend({
      type: 'approval_response',
      requestId,
      action,
      ...(trimmedReason ? { reason: trimmedReason } : {}),
    })
    if (result.success) return true
    // WS 通道短暂断连时自动回落 REST IPC，避免用户错失审批窗口
    const fallback = await api.cloudApprovalsRespond({
      requestId,
      action,
      ...(trimmedReason ? { reason: trimmedReason } : {}),
    })
    if (!fallback.success) {
      set({ error: fallback.error ?? result.error ?? 'Failed to deliver approval decision' })
      return false
    }
    return true
  },

  cancelSubtask: async (runId) => {
    const result = await api.cloudClientSend({ type: 'cancel_subtask', runId })
    if (result.success) return true
    const fallback = await api.cloudSubtasksCancel(runId)
    if (!fallback.success) {
      set({ error: fallback.error ?? result.error ?? 'Failed to cancel background subtask' })
      return false
    }
    return true
  },

  closeUnit: async (unitId) => {
    const result = await api.cloudClientSend({ type: 'close_unit', unitId })
    if (!result.success) set({ error: result.error ?? 'Failed to close work unit' })
    return result.success
  },

  answerQuestion: async (taskId, text) => {
    const ok = await get().sendTaskMessage(taskId, text)
    if (ok) return true
    return get().say(`Re: ${taskId}: ${text}`)
  },

  sendTaskMessage: async (taskId, text) => {
    const body = text.trim()
    if (!taskId || !body) return false
    const result = await api.cloudClientSend({
      type: 'task_message',
      taskId,
      text: body,
      at: Date.now(),
    })
    if (!result.success) {
      set({ error: result.error ?? 'Failed to send task instruction' })
      return false
    }
    return true
  },

  markRead: async (targetRoleId) => {
    const { lastSeq, unreadCount, lastReadSeq, clientState, roles, activeRoleId } = get()
    if (clientState.status !== 'open') return
    const roleId = targetRoleId?.trim() || activeRoleId || CLOUD_DEFAULT_ROLE_ID
    const otherRolesUnread = roles.reduce(
      (sum, role) => (role.id === roleId ? sum : sum + role.unreadCount),
      0
    )
    const activeRoleUnread = roles.find((role) => role.id === roleId)?.unreadCount ?? 0
    const clearableUnread = Math.max(activeRoleUnread, unreadCount - otherRolesUnread)
    // 只在当前角色或全局非角色事件确实存在未读时上报，避免 read_state 广播自身递增 seq 引发风暴
    if (clearableUnread <= 0) return
    const now = Date.now()
    if (
      lastMarkReadAttempt &&
      lastMarkReadAttempt.roleId === roleId &&
      lastMarkReadAttempt.unreadCount === unreadCount &&
      lastMarkReadAttempt.activeRoleUnread === activeRoleUnread &&
      now - lastMarkReadAttempt.at < 3_000
    ) {
      return
    }
    lastMarkReadAttempt = { roleId, unreadCount, activeRoleUnread, at: now }
    set((state) => ({
      roles: state.roles.map((role) =>
        role.id === roleId ? { ...role, unreadCount: 0 } : role
      ),
      unreadCount: otherRolesUnread,
      lastReadSeq: Math.max(lastReadSeq, lastSeq),
    }))
    await api.cloudClientSend({ type: 'mark_read', seq: lastSeq, roleId, at: now })
  },

  selectRole: (roleId) => {
    set((state) => switchCloudActiveRole(pickSessionSlice(state), roleId))
  },

  hydrateRoleHistory: (roleId, messages) => {
    set((state) => hydrateCloudRoleHistory(pickSessionSlice(state), roleId, messages))
  },

  hydrateRoleReactions: (roleId, items) => {
    set((state) => hydrateCloudRoleReactions(pickSessionSlice(state), roleId, items))
  },

  setMessageReactions: (roleId, messageId, reactions) => {
    set((state) => setCloudMessageReactions(pickSessionSlice(state), roleId, messageId, reactions))
  },

  confirmPlan: async (input) => {
    const roleId = get().activeRoleId || CLOUD_DEFAULT_ROLE_ID
    const result = await api.cloudClientSend({
      type: 'confirm_plan',
      planText: input.planText,
      items: input.items,
      quota: input.quota,
      roleId,
    })
    if (!result.success) {
      set({ error: result.error ?? 'Failed to confirm plan' })
      return false
    }
    return true
  },

  requestOpenModal: (modal) => {
    set({ pendingModal: modal })
  },

  clearPendingModal: () => {
    set({ pendingModal: null })
  },

  clearError: () => {
    set({ error: null })
  },

  applyFrame: (raw) => {
    if (!raw || typeof raw !== 'object') return
    const frame = raw as Record<string, unknown>
    if (frame.v !== CLOUD_PROTOCOL_VERSION) return
    if (frame.type === 'ack') {
      const incomingSeq = Number(frame.seq ?? 0)
      if (!Number.isFinite(incomingSeq) || incomingSeq <= get().lastSeq) return
      set({ lastSeq: incomingSeq })
      return
    }
    set((state) => {
      const applied = applyCloudFrame(pickSessionSlice(state), frame, {
        matchOptimisticUserEcho: true,
        incrementUnreadOnEvents: true,
      })
      if (frame.type === 'snapshot') {
        // 收到整份快照说明连接真的通了：清掉上一轮的失败文案，否则会永久挂在空状态里
        return { ...applied.state, error: null }
      }
      if (applied.frameError) {
        return { ...applied.state, error: applied.frameError }
      }
      return applied.state
    })
  },

  prependHistory: (older, targetRoleId) => {
    set((state) => {
      const roleId = targetRoleId?.trim() || state.activeRoleId || CLOUD_DEFAULT_ROLE_ID
      return prependCloudRoleHistory(pickSessionSlice(state), roleId, older)
    })
  },

  applyDeviceState: (state) => set({ deviceState: state }),
  applyClientState: (state) => set({ clientState: state }),
}))

const runningTasksCache = new WeakMap<CloudTaskRow[], CloudTaskRow[]>()

export function selectRunningTasks(state: CloudState): CloudTaskRow[] {
  const cached = runningTasksCache.get(state.tasks)
  if (cached) return cached
  const running = state.tasks.filter(
    (task) =>
      task.status === 'assigned' || task.status === 'running' || task.status === 'waiting_human'
  )
  runningTasksCache.set(state.tasks, running)
  return running
}

export type {
  CloudAuthorizationRow,
  CloudAwaySummaryRow,
  CloudChatRow,
  CloudDeviceRow,
  CloudNotice,
  CloudTraceRow,
  CloudUnitRow,
}
