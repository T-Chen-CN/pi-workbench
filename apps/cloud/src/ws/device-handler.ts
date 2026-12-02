/**
 * `/device/ws` 设备帧处理器、重连工单对账与设备上下线广播。
 */

import {
  CLOUD_PROTOCOL_VERSION,
  isTerminalTaskStatus,
  type DeviceToServerFrame,
} from 'pi-bridge'
import type { CloudStore } from '../store/store.js'
import type { TaskDispatcher } from '../tasks/dispatcher.js'
import { sanitizeWorkspaces } from '../utils/workspaces.js'
import type { DevicePeer, Hub } from './hub.js'

export interface DeviceFrameHandlerDeps {
  store: CloudStore
  hub: Hub
  dispatcher: TaskDispatcher
  isClosing: () => boolean
  touchDeviceLastSeenThrottled: (deviceId: string) => void
  logger: {
    info: (...args: unknown[]) => void
  }
}

export function createDeviceFrameHandler(deps: DeviceFrameHandlerDeps) {
  const { store, hub, dispatcher, isClosing, touchDeviceLastSeenThrottled, logger } = deps

  function publishDevice(deviceId: string): void {
    const device = store.findDevice(deviceId)
    if (!device || device.revokedAt !== null) return
    hub.publish({ type: 'device', device: dispatcher.deviceSnapshot(device) })
  }

  /**
   * 重连对账（F-21 / A-13 / A-41）：终端把自己认为还在跑的工单报上来，
   * 服务端只纠正**不该继续跑**的那些——掉线期间已落终态（离线判定 / 用户停止 /
   * 超时），以及服务端根本没有记录的孤儿（它已经无法汇报，留着只会堵住 FIFO）。
   */
  async function reconcileTasksOnHello(deviceId: string, running: unknown): Promise<void> {
    if (!Array.isArray(running)) return
    for (const raw of running) {
      if (typeof raw !== 'string' || !raw.trim()) continue
      const taskId = raw.trim()
      const task = store.findTask(taskId)
      // 别的设备的工单：不认，避免用一台设备停掉另一台的活
      if (task && task.spec.deviceId !== deviceId) continue
      if (task && !isTerminalTaskStatus(task.status)) continue
      hub.sendToDevice(
        deviceId,
        {
          v: CLOUD_PROTOCOL_VERSION,
          type: 'task_cancel',
          seq: 0,
          taskId,
          reason: task ? (task.terminalReason ?? 'server-terminal') : 'unknown-task',
        },
        taskId
      )
      logger.info(
        `[cloud] reconcile: asked ${deviceId} to stop ${taskId} (${task ? task.status : 'unknown'})`
      )
    }
  }

  async function onDeviceFrame(peer: DevicePeer, frame: DeviceToServerFrame): Promise<void> {
    if (isClosing()) return
    touchDeviceLastSeenThrottled(peer.deviceId)
    if (frame.type === 'hello') {
      await store.updateDevice(peer.deviceId, { workspaces: sanitizeWorkspaces(frame.workspaces) })
      await reconcileTasksOnHello(peer.deviceId, frame.runningTasks)
      // 必须等设备首帧 hello 与运行中工单对账全部完成后，再重放离线期间积压的待投递帧并标记就绪（触发 onDeviceOnline）
      hub.replayDevicePending(peer.deviceId, {
        bootId: frame.bootId,
        announceBootId: Boolean(frame.bootId || frame.capabilities),
      })
      publishDevice(peer.deviceId)
      return
    }
    if (frame.type === 'resume') {
      hub.replayDevice(peer, frame.lastAckSeq, frame.bootId)
      return
    }
    if (frame.type === 'workspaces') {
      await store.updateDevice(peer.deviceId, { workspaces: sanitizeWorkspaces(frame.workspaces) })
      publishDevice(peer.deviceId)
      return
    }
    if (frame.type === 'heartbeat' || frame.type === 'ack' || frame.type === 'ping') {
      if (frame.type === 'ping') {
        hub.sendPong(peer, frame.at)
      }
      return
    }
    await dispatcher.handleDeviceFrame(peer.deviceId, frame)
    // 高频进度帧（heartbeat / milestone / unit_state）不改变设备汇总，跳过冗余 device 广播
    if (
      frame.type !== 'task_heartbeat' &&
      frame.type !== 'task_milestone' &&
      frame.type !== 'unit_state'
    ) {
      publishDevice(peer.deviceId)
    }
  }

  async function onDeviceOffline(deviceId: string): Promise<void> {
    publishDevice(deviceId)
    await dispatcher.onDeviceOffline(deviceId)
  }

  async function onDeviceOnline(deviceId: string): Promise<void> {
    publishDevice(deviceId)
    await dispatcher.onDeviceOnline(deviceId)
  }

  return {
    onDeviceFrame,
    publishDevice,
    reconcileTasksOnHello,
    onDeviceOffline,
    onDeviceOnline,
  }
}
