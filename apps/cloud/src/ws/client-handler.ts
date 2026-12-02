/**
 * `/client/ws` 客户端帧处理器与方案确认（派活授权授予）实现。
 */

import { randomBytes } from 'crypto'
import {
  CLOUD_DEFAULT_ROLE_ID,
  isTerminalTaskStatus,
  type ClientToServerFrame,
} from 'pi-bridge'
import { normalizeCloudApprovalDecision, type CloudApprovalBroker } from '../agent/approval-broker.js'
import type { CloudSessionPool } from '../agent/session-pool.js'
import type { CloudStore } from '../store/store.js'
import type { CloudSubagentRunner } from '../subagent/runner.js'
import {
  DEFAULT_AUTHORIZATION_TTL_MS,
  DEFAULT_QUOTA,
  type AuthorizationRecord,
} from '../tasks/authorization.js'
import type { TaskDispatcher } from '../tasks/dispatcher.js'
import type { ClientPeer, Hub } from './hub.js'
import type { CloudUnreadTracker } from './unread-tracker.js'

export interface ClientFrameHandlerDeps {
  store: CloudStore
  hub: Hub
  sessionPool: CloudSessionPool
  dispatcher: TaskDispatcher
  approvalBroker: CloudApprovalBroker
  subagents: CloudSubagentRunner
  unreadTracker: CloudUnreadTracker
  isClosing: () => boolean
  onUserActivity: () => void
  ensureAgent: () => Promise<boolean>
  broadcastAuthorizationsUpdated: () => void
}

export function createClientFrameHandler(deps: ClientFrameHandlerDeps) {
  const {
    store,
    hub,
    sessionPool,
    dispatcher,
    approvalBroker,
    subagents,
    unreadTracker,
    isClosing,
    onUserActivity,
    ensureAgent,
    broadcastAuthorizationsUpdated,
  } = deps

  async function confirmPlan(
    planText: string,
    items: Array<{ deviceId: string; workspacePath: string }>,
    quota: number,
    roleId: string = CLOUD_DEFAULT_ROLE_ID
  ): Promise<void> {
    const now = Date.now()
    const cleanRoleId = sessionPool.normalizeRoleId(roleId)
    const role = store.getRole(cleanRoleId)
    if (!role || role.archived) {
      hub.publish({
        type: 'notice',
        level: 'warn',
        text: '目标角色不存在或已归档，无法授予派活授权',
        at: now,
        key: `confirm-role-unavailable-${cleanRoleId}`,
      })
      return
    }
    if (!role.capabilities.desktopDispatch) {
      hub.publish({
        type: 'notice',
        level: 'warn',
        text: `角色「${role.name}」未开启终端派活能力，无法授予派活授权`,
        at: now,
        key: `confirm-no-dispatch-${cleanRoleId}`,
      })
      return
    }
    const record: AuthorizationRecord = {
      id: `auth-${randomBytes(4).toString('hex')}`,
      roleId: role.id,
      items: items.filter((item) => item.deviceId && item.workspacePath),
      quota: Math.max(1, Math.min(50, Number(quota) || DEFAULT_QUOTA)),
      used: 0,
      confirmedAt: now,
      confirmedSummary: planText.slice(0, 400),
      expiresAt: now + DEFAULT_AUTHORIZATION_TTL_MS,
      revokedAt: null,
    }
    if (record.items.length === 0) {
      hub.publish({
        type: 'notice',
        level: 'warn',
        text: '确认方案时必须至少选择一个设备与仓库',
        at: now,
        key: 'confirm-no-target',
      })
      return
    }
    const opened = await sessionPool.ensureOpen(role.id)
    if (!opened.ok) {
      hub.publish({
        type: 'notice',
        level: 'warn',
        text: `无法打开角色「${role.name}」会话：${opened.error}`,
        at: now,
        key: `confirm-open-fail-${role.id}`,
      })
      return
    }
    await store.saveAuthorization(record)
    broadcastAuthorizationsUpdated()
    hub.publish({
      type: 'notice',
      level: 'info',
      text: `已授权 ${record.items.length} 个目标、${record.quota} 张工单（${record.id}）`,
      at: now,
      key: `confirm-${record.id}`,
    })
    // 确认动作落进所属角色会话记录（F-18）：绝不回落到 default
    const targets = record.items
      .map((item) => `${item.deviceId} → ${item.workspacePath}`)
      .join('\n')
    await opened.session.say(
      [
        '【已确认方案 / 授权派活】',
        planText.trim(),
        `授权范围（设备 → 仓库）：\n${targets}`,
        `工单额度：${record.quota} 张；authorizationId: ${record.id}`,
        '在同一范围内可以连续派活，不需要再征求确认；换设备、换仓库或明显加码必须先问我。',
      ].join('\n\n'),
      `confirm-${record.id}`
    )
  }

  async function onClientFrame(peer: ClientPeer, frame: ClientToServerFrame): Promise<void> {
    if (isClosing()) return
    switch (frame.type) {
      case 'resume':
        await hub.resumeClient(peer, frame.lastAckSeq, frame.bootId)
        return
      case 'ack':
        return
      case 'ping':
        hub.sendPong(peer, frame.at)
        return
      case 'say': {
        if (typeof frame.text !== 'string') return
        const targetRoleId = sessionPool.normalizeRoleId(frame.roleId)
        onUserActivity()
        await unreadTracker.markRead(undefined, targetRoleId)
        const opened = await sessionPool.ensureOpen(targetRoleId)
        if (!opened.ok) {
          hub.sendError(peer, 'unknown-target', opened.error, false)
          return
        }
        await opened.session.say(
          frame.text,
          typeof frame.clientMessageId === 'string' ? frame.clientMessageId : `say-${Date.now()}`,
          Array.isArray(frame.attachmentIds) ? frame.attachmentIds : undefined
        )
        return
      }
      case 'retry': {
        const targetRoleId = sessionPool.normalizeRoleId(frame.roleId)
        onUserActivity()
        await unreadTracker.markRead(undefined, targetRoleId)
        const opened = await sessionPool.ensureOpen(targetRoleId)
        if (!opened.ok) {
          hub.sendError(peer, 'unknown-target', opened.error, false)
          return
        }
        const outcome = await opened.session.retry(
          typeof frame.clientMessageId === 'string' ? frame.clientMessageId : undefined
        )
        if (!outcome.success) {
          hub.sendError(peer, outcome.code ?? 'server-error', outcome.error ?? 'Retry failed', false)
        }
        return
      }
      case 'edit_resend': {
        if (typeof frame.text !== 'string') return
        const targetRoleId = sessionPool.normalizeRoleId(frame.roleId)
        onUserActivity()
        await unreadTracker.markRead(undefined, targetRoleId)
        const opened = await sessionPool.ensureOpen(targetRoleId)
        if (!opened.ok) {
          hub.sendError(peer, 'unknown-target', opened.error, false)
          return
        }
        const outcome = await opened.session.editResend(
          frame.text,
          typeof frame.clientMessageId === 'string' ? frame.clientMessageId : undefined
        )
        if (!outcome.success) {
          hub.sendError(
            peer,
            outcome.code ?? 'server-error',
            outcome.error ?? 'Edit and resend failed',
            false
          )
        }
        return
      }
      case 'confirm_plan': {
        if (typeof frame.planText !== 'string' || !Array.isArray(frame.items)) return
        const targetRoleId = sessionPool.normalizeRoleId(frame.roleId)
        await unreadTracker.markRead(undefined, targetRoleId)
        await ensureAgent()
        await confirmPlan(frame.planText, frame.items, frame.quota, targetRoleId)
        return
      }
      case 'mark_read':
        await unreadTracker.markRead(
          typeof frame.seq === 'number' ? frame.seq : undefined,
          typeof frame.roleId === 'string' && frame.roleId.trim() ? frame.roleId.trim() : undefined
        )
        return
      case 'task_message': {
        if (typeof frame.taskId !== 'string' || typeof frame.text !== 'string') return
        const text = frame.text.trim()
        if (!frame.taskId || !text) return
        const task = store.findTask(frame.taskId)
        if (!task || isTerminalTaskStatus(task.status)) {
          hub.publish({
            type: 'notice',
            level: 'warn',
            text: `工单 ${frame.taskId} 已结束或不存在，补充指令未送达`,
            at: Date.now(),
            key: `task-msg-${frame.taskId}`,
          })
          return
        }
        if (task.status === 'queued') {
          hub.publish({
            type: 'notice',
            level: 'warn',
            text: `工单 ${task.id} 尚在排队未开始执行，请稍后再发送补充指令`,
            at: Date.now(),
            key: `task-msg-queued-${task.id}`,
          })
          return
        }
        if (!hub.isDeviceOnline(task.spec.deviceId)) {
          hub.publish({
            type: 'notice',
            level: 'warn',
            text: `设备离线，补充指令未能送达 ${task.id}`,
            at: Date.now(),
            key: `task-msg-offline-${task.id}`,
          })
          return
        }
        let delivered = false
        if (task.status === 'waiting_human') {
          delivered = await dispatcher.answerTask(task.id, text, task.question?.id)
        } else {
          delivered = hub.sendToDevice(
            task.spec.deviceId,
            { v: 1, type: 'task_message', seq: 0, taskId: task.id, text, at: Date.now() },
            task.id
          )
        }
        if (!delivered) {
          hub.publish({
            type: 'notice',
            level: 'warn',
            text: `补充指令未能送达 ${task.id}，请确认设备在线与工单状态后重试`,
            at: Date.now(),
            key: `task-msg-fail-${task.id}`,
          })
          return
        }
        await unreadTracker.markRead(undefined, task.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID)
        hub.publish({
          type: 'notice',
          level: 'info',
          text:
            task.status === 'waiting_human'
              ? `已向 ${task.id} 回复提问`
              : `已向 ${task.id} 发送补充指令`,
          at: Date.now(),
          key: `task-msg-ok-${task.id}-${Date.now()}`,
        })
        return
      }
      case 'stop_reply': {
        const targetRoleId = sessionPool.normalizeRoleId(frame.roleId)
        await sessionPool.getOrCreate(targetRoleId).stopReply()
        return
      }
      case 'stop_task': {
        if (typeof frame.taskId !== 'string' || !frame.taskId) return
        const cancelled = await dispatcher.cancelTask(frame.taskId, 'user-cancel')
        if (!cancelled) {
          hub.publish({
            type: 'notice',
            level: 'warn',
            text: '工单已结束或不存在，停止指令未下发',
            at: Date.now(),
            key: `stop-${frame.taskId}`,
          })
        }
        return
      }
      case 'close_unit': {
        if (typeof frame.unitId !== 'string' || !frame.unitId) return
        const result = await dispatcher.requestUnitClose(frame.unitId, 'user-close')
        if (!result.ok) {
          hub.publish({
            type: 'notice',
            level: 'warn',
            text:
              result.code === 'task-running'
                ? '这个工作单元还有工单在跑，先停止工单再结束单元'
                : result.code === 'already-closed'
                  ? '这个工作单元已经结束了'
                  : '工作单元不存在',
            at: Date.now(),
            key: `close-unit-${frame.unitId}`,
          })
        }
        return
      }
      case 'approval_response': {
        const decision = normalizeCloudApprovalDecision({
          action: frame.action,
          reason: frame.reason,
        })
        if (!decision) {
          hub.sendError(peer, 'invalid-frame', 'Invalid approval decision.', false)
          return
        }
        const handled = approvalBroker.respond(frame.requestId, decision)
        if (!handled) {
          hub.publish({
            type: 'notice',
            level: 'info',
            text: '该操作确认请求已处理或已超时',
            at: Date.now(),
            key: `approval-miss-${frame.requestId}`,
          })
        }
        return
      }
      case 'cancel_subtask': {
        if (typeof frame.runId !== 'string' || !frame.runId) return
        const cancelled = subagents.cancel(frame.runId)
        if (!cancelled) {
          hub.publish({
            type: 'notice',
            level: 'info',
            text: '该后台任务已结束或不存在',
            at: Date.now(),
            key: `cancel-subtask-${frame.runId}`,
          })
        }
        return
      }
      default:
        return
    }
  }

  return {
    onClientFrame,
    confirmPlan,
  }
}
