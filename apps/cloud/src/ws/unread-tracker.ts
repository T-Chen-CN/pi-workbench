/**
 * 多角色已读/未读游标追踪与跨重启冷盘未读水合（F-52 / C-03c + Multi-Role 严格分角色未读）。
 */

import {
  CLOUD_DEFAULT_ROLE_ID,
  isTerminalTaskStatus,
  type CloudEvent,
  type CloudSnapshot,
  type CloudTaskSnapshot,
} from 'pi-bridge'
import type { CloudSessionPool } from '../agent/session-pool.js'
import type { CloudPushService } from '../notifications/push-service.js'
import type { CloudStore } from '../store/store.js'
import type { Hub } from './hub.js'

function addBoundedSetKey(set: Set<string>, key: string, maxSize = 500): void {
  set.add(key)
  if (set.size > maxSize) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

export interface UnreadTrackerDeps {
  store: CloudStore
  sessionPool: CloudSessionPool
  pushService: CloudPushService
  getHub: () => Hub
  isClosing: () => boolean
  logger: {
    warn: (...args: unknown[]) => void
  }
}

export interface CloudUnreadTracker {
  ensureColdMetadataHydrated: () => Promise<void>
  getPendingHydration: () => Promise<void> | null
  getTaskActivityMetaIfNeeded: () => ReturnType<CloudStore['listTaskActivityMeta']> | undefined
  computeRoleUnreadCount: (
    roleId: string,
    roleMessages?: CloudSnapshot['messages'],
    taskActivityMeta?: ReturnType<CloudStore['listTaskActivityMeta']>
  ) => number
  computeUnreadCount: (messages?: CloudSnapshot['messages']) => number
  recordPublishedEvent: (seq: number, event: CloudEvent) => void
  markRead: (
    requestedSeq?: number,
    roleId?: string
  ) => Promise<{
    lastReadSeq: number
    unreadCount: number
    roleId?: string
    roleUnreadCount?: number
  }>
  getLastReadSeqRuntime: () => number
  clearRoleState: (roleId: string) => void
}

export function createCloudUnreadTracker(deps: UnreadTrackerDeps): CloudUnreadTracker {
  const { store, sessionPool, pushService, getHub, isClosing, logger } = deps

  const unreadSeqsByRole = new Map<string, number[]>()
  const lastReadSeqByRole = new Map<string, number>()
  const seenTaskUnreadKeys = new Set<string>()
  const pushedTaskKeys = new Set<string>()
  const initialReadState = store.getReadState()
  /** 重启后尚未有新事件前，按角色独立恢复上次已读时间戳基线；仅在对应角色 markRead 时清零 */
  const persistedReadAtByRole = new Map<string, number>()
  const persistedRoleUnreadCache = new Map<string, number>()
  for (const row of store.listRoleReadStates()) {
    if (row.lastReadAt > 0) {
      persistedReadAtByRole.set(row.roleId, row.lastReadAt)
    }
  }
  if (!persistedReadAtByRole.has(CLOUD_DEFAULT_ROLE_ID) && initialReadState.lastReadAt !== null) {
    persistedReadAtByRole.set(CLOUD_DEFAULT_ROLE_ID, initialReadState.lastReadAt)
  }
  let lastReadSeqRuntime = 0
  let coldMetadataHydrated = false
  let coldMetadataHydrating: Promise<void> | null = null

  async function ensureColdMetadataHydrated(): Promise<void> {
    if (coldMetadataHydrated || isClosing()) return
    if (coldMetadataHydrating) {
      await coldMetadataHydrating
      return
    }
    coldMetadataHydrating = (async () => {
      try {
        const unreadMap = await sessionPool.hydrateColdRoleMetadata(persistedReadAtByRole)
        if (isClosing()) return
        for (const [rid, count] of unreadMap.entries()) {
          if (persistedReadAtByRole.has(rid)) {
            persistedRoleUnreadCache.set(rid, count)
          }
        }
      } catch (error) {
        logger.warn('[cloud] cold role metadata hydration failed:', error)
      } finally {
        coldMetadataHydrated = true
        coldMetadataHydrating = null
      }
    })()
    await coldMetadataHydrating
  }

  function pushRoleUnreadSeq(roleId: string, seq: number): void {
    const id = roleId || CLOUD_DEFAULT_ROLE_ID
    let list = unreadSeqsByRole.get(id)
    if (!list) {
      list = []
      unreadSeqsByRole.set(id, list)
    }
    list.push(seq)
    if (list.length > 500) list.splice(0, list.length - 500)
  }

  function getTaskActivityMetaIfNeeded():
    | ReturnType<CloudStore['listTaskActivityMeta']>
    | undefined {
    return persistedReadAtByRole.size > 0 ? store.listTaskActivityMeta() : undefined
  }

  function computeRoleUnreadCount(
    roleId: string,
    roleMessages?: CloudSnapshot['messages'],
    taskActivityMeta?: ReturnType<CloudStore['listTaskActivityMeta']>
  ): number {
    const id = roleId || CLOUD_DEFAULT_ROLE_ID
    const lastRead = lastReadSeqByRole.get(id) ?? 0
    const live = (unreadSeqsByRole.get(id) ?? []).filter((seq) => seq > lastRead).length
    const persistedBaseline = persistedReadAtByRole.get(id)
    if (persistedBaseline !== undefined) {
      let persistedChat = persistedRoleUnreadCache.get(id) ?? 0
      if (roleMessages) {
        persistedChat = 0
        for (const message of roleMessages) {
          if (message.role === 'assistant' && message.at > persistedBaseline) persistedChat += 1
        }
        persistedRoleUnreadCache.set(id, persistedChat)
      }
      const metas = taskActivityMeta ?? store.listTaskActivityMeta()
      let persistedTasks = 0
      for (const task of metas) {
        if ((task.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID) !== id) continue
        const status = task.status as CloudTaskSnapshot['status']
        if (
          (status === 'waiting_human' || isTerminalTaskStatus(status)) &&
          task.updatedAt > persistedBaseline
        ) {
          persistedTasks += 1
        }
      }
      return Math.max(live, persistedChat + persistedTasks)
    }
    return live
  }

  function recordPublishedEvent(seq: number, event: CloudEvent): void {
    if (event.type === 'message_end') {
      if (event.messageId.startsWith('u-') || !event.text.trim()) return
      pushRoleUnreadSeq(event.roleId ?? CLOUD_DEFAULT_ROLE_ID, seq)
      return
    } else if (event.type === 'task') {
      const status = event.task.status
      if (status !== 'waiting_human' && !isTerminalTaskStatus(status)) return
      const key = `${event.task.id}:${status}:${event.task.updatedAt}`
      if (seenTaskUnreadKeys.has(key)) return
      addBoundedSetKey(seenTaskUnreadKeys, key, 500)
      const taskRoleId = event.task.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
      pushRoleUnreadSeq(taskRoleId, seq)
      if (status === 'waiting_human' || status === 'done' || status === 'failed') {
        const pushKey = `${event.task.id}:${status}`
        if (!pushedTaskKeys.has(pushKey)) {
          addBoundedSetKey(pushedTaskKeys, pushKey, 500)
          const taskTitle = event.task.spec.title || event.task.id
          const title =
            status === 'waiting_human'
              ? 'Pi Cloud · 工单等待你的决定'
              : status === 'done'
                ? 'Pi Cloud · 工单已完成'
                : 'Pi Cloud · 工单执行失败'
          void pushService
            .notify({
              category: 'taskAttention',
              title,
              body: `${event.task.id} · ${taskTitle}`,
              url: `/?role=${encodeURIComponent(taskRoleId)}`,
              tag: `task-${event.task.id}`,
              urgent: status === 'waiting_human' || status === 'failed',
            })
            .catch(() => undefined)
        }
      }
    } else if (event.type === 'approval_request') {
      const approval = event.approval
      const approvalRoleId = approval.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
      pushRoleUnreadSeq(approvalRoleId, seq)
      const approvalRole = store.getRole(approvalRoleId)
      const rolePrefix =
        approvalRole && !approvalRole.isDefault ? `[${approvalRole.name}] ` : ''
      const label = approval.serverName
        ? `${approval.serverName} · ${approval.rawToolName || approval.toolName}`
        : approval.rawToolName || approval.toolName
      void pushService
        .notify({
          category: 'approvalRequired',
          title: `Pi Cloud · ${rolePrefix}需要确认外部操作`,
          // 锁屏脱敏：仅展示服务与工具名，绝不下发可能含敏感参数的 approval.summary
          body: label,
          url: `/?role=${encodeURIComponent(approvalRoleId)}`,
          tag: `approval-${approval.requestId}`,
          urgent: true,
        })
        .catch(() => undefined)
    } else if (
      event.type === 'subagent_run' &&
      (event.run.status === 'completed' || event.run.status === 'failed')
    ) {
      const subagentRoleId = event.run.callerRoleId?.trim() || CLOUD_DEFAULT_ROLE_ID
      pushRoleUnreadSeq(subagentRoleId, seq)
    }
  }

  function computeUnreadCount(messages?: CloudSnapshot['messages']): number {
    let rolesUnread = 0
    const activeRoles = store.listRoles({ includeArchived: false })
    const taskMeta = getTaskActivityMetaIfNeeded()
    for (const role of activeRoles) {
      rolesUnread += computeRoleUnreadCount(
        role.id,
        role.id === CLOUD_DEFAULT_ROLE_ID ? messages : undefined,
        taskMeta
      )
    }
    return rolesUnread
  }

  async function markRead(
    requestedSeq?: number,
    roleId?: string
  ): Promise<{
    lastReadSeq: number
    unreadCount: number
    roleId?: string
    roleUnreadCount?: number
  }> {
    const hub = getHub()
    const now = Date.now()
    const currentLastSeq = hub.lastClientSeq()
    const targetSeq =
      typeof requestedSeq === 'number' && Number.isFinite(requestedSeq)
        ? Math.min(Math.max(0, Math.floor(requestedSeq)), currentLastSeq)
        : currentLastSeq

    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : undefined

    if (cleanRoleId) {
      if (cleanRoleId !== CLOUD_DEFAULT_ROLE_ID && !store.getRole(cleanRoleId)) {
        return {
          lastReadSeq: lastReadSeqRuntime,
          unreadCount: computeUnreadCount(),
          roleId: cleanRoleId,
          roleUnreadCount: 0,
        }
      }
      const prevRoleSeq = lastReadSeqByRole.get(cleanRoleId) ?? 0
      const nextRoleSeq = Math.max(prevRoleSeq, targetSeq)
      lastReadSeqByRole.set(cleanRoleId, nextRoleSeq)
      const list = unreadSeqsByRole.get(cleanRoleId)
      if (list) {
        while (list.length > 0 && list[0] <= nextRoleSeq) list.shift()
      }
      // 仅清理当前角色的持久化聊天与任务未读基线，绝不误清其他角色未读
      persistedReadAtByRole.delete(cleanRoleId)
      persistedRoleUnreadCache.delete(cleanRoleId)
      lastReadSeqRuntime = Math.max(lastReadSeqRuntime, nextRoleSeq)
      await store.setReadState(lastReadSeqRuntime, now)
      store.setRoleReadState(cleanRoleId, nextRoleSeq, now)
      const roleUnreadCount = computeRoleUnreadCount(cleanRoleId)
      const unreadCount = computeUnreadCount()
      hub.publish({
        type: 'read_state',
        roleId: cleanRoleId,
        lastReadSeq: nextRoleSeq,
        unreadCount,
        roleUnreadCount,
        at: now,
      })
      return { lastReadSeq: nextRoleSeq, unreadCount, roleId: cleanRoleId, roleUnreadCount }
    }

    lastReadSeqRuntime = Math.max(lastReadSeqRuntime, targetSeq)
    persistedReadAtByRole.clear()
    persistedRoleUnreadCache.clear()
    const activeRoles = store.listRoles({ includeArchived: false })
    store.runTransaction(() => {
      for (const role of activeRoles) {
        const nextRoleSeq = Math.max(lastReadSeqByRole.get(role.id) ?? 0, lastReadSeqRuntime)
        lastReadSeqByRole.set(role.id, nextRoleSeq)
        const list = unreadSeqsByRole.get(role.id)
        if (list) {
          while (list.length > 0 && list[0] <= nextRoleSeq) list.shift()
        }
        store.setRoleReadState(role.id, nextRoleSeq, now)
      }
    })
    const unreadCount = computeUnreadCount()
    await store.setReadState(lastReadSeqRuntime, now)
    hub.publish({
      type: 'read_state',
      lastReadSeq: lastReadSeqRuntime,
      unreadCount,
      at: now,
    })
    return { lastReadSeq: lastReadSeqRuntime, unreadCount }
  }

  function clearRoleState(roleId: string): void {
    unreadSeqsByRole.delete(roleId)
    lastReadSeqByRole.delete(roleId)
    persistedReadAtByRole.delete(roleId)
    persistedRoleUnreadCache.delete(roleId)
  }

  return {
    ensureColdMetadataHydrated,
    getPendingHydration: () => coldMetadataHydrating,
    getTaskActivityMetaIfNeeded,
    computeRoleUnreadCount,
    computeUnreadCount,
    recordPublishedEvent,
    markRead,
    getLastReadSeqRuntime: () => lastReadSeqRuntime,
    clearRoleState,
  }
}
