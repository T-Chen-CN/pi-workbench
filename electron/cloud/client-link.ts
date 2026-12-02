/**
 * 桌面端云端页的客户端通道（F-34 / D-22）。
 *
 * 渲染层不开 WS：token 在主进程，连接也留在主进程，渲染层只通过 IPC 收帧 / 发帧。
 * 与 Web 客户端走同一套帧格式（`ServerToClientFrame` / `ClientToServerFrame`），
 * 不新增协议。
 */

import { WebSocket } from 'ws'
import {
  CLOUD_PROTOCOL_VERSION,
  CLOUD_WS_PATHS,
  MAX_CLOUD_SNAPSHOT_FRAME_BYTES,
  buildSnapshotRequest,
  clientCursorQuery,
  negotiateProtocolCapabilities,
  parseServerToClientFrame,
  type ClientToServerFrame,
  type CloudProtocolCapability,
  type ServerToClientFrame,
} from 'pi-bridge'
import { readCloudClientToken, readCloudLink, readCloudToken, wsUrl } from './link-store.js'
import { decodeWsRawData } from './ws-raw.js'
import { isSystemProxyActive, resolveWebSocketProxyAgent } from '../system-proxy.js'

const HEARTBEAT_MS = 25_000
const PONG_WATCHDOG_MS = 10_000
const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 30_000

export type CloudClientState =
  | { status: 'closed' }
  | { status: 'connecting' }
  | { status: 'open'; lastSeq: number }
  /**
   * `revoked`：设备已被云端解绑（F-08 / A-15），已停止重连，UI 应引导重新配对。
   * `fatal`：服务端以 `fatal` 错误帧拒绝（协议版本不匹配等，F-47 / A-27），重连也不会成功。
   */
  | { status: 'error'; error: string; revoked?: boolean; fatal?: boolean }

type OutgoingClientFrame = ClientToServerFrame extends infer Frame
  ? Frame extends unknown
    ? Omit<Frame, 'v'>
    : never
  : never

export interface CloudClientBridgeDeps {
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
  onFrame: (frame: ServerToClientFrame) => void
  onState: (state: CloudClientState) => void
}

export class CloudClientBridge {
  private deps: CloudClientBridgeDeps
  private socket: WebSocket | null = null
  private heartbeat: NodeJS.Timeout | null = null
  private pongWatchdog: NodeJS.Timeout | null = null
  private lastInboundAt = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectDelay = RECONNECT_MIN_MS
  private lastAckSeq = 0
  private lastBootId: string | null = null
  private negotiatedCapabilities: CloudProtocolCapability[] = []
  private closed = true
  /** 解绑后永久停手（直到用户重新打开 / 重新配对） */
  private durableStop = false
  /** 递增连接代次：消除异步代理探测（await resolveWebSocketProxyAgent）后的过期 socket 竞态 */
  private connectEpoch = 0
  private state: CloudClientState = { status: 'closed' }

  constructor(deps: CloudClientBridgeDeps) {
    this.deps = deps
  }

  getState(): CloudClientState {
    return this.state
  }

  getLastAckSeq(): number {
    return this.lastAckSeq
  }

  getNegotiatedCapabilities(): readonly CloudProtocolCapability[] {
    return this.negotiatedCapabilities
  }

  /**
   * 打开（或复用）连接；未配对时直接报错，不静默失败。
   *
   * 连接已活着时也要**主动要一份快照**：渲染层重载后 store 是空的，而主进程的
   * socket 与游标都还在。复用它却不补快照，页面就一直白着（历史「消失」）。
   */
  open(): CloudClientState {
    const link = readCloudLink()
    if (!link) {
      this.updateState({ status: 'error', error: 'This device is not paired' })
      return this.state
    }
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.requestSnapshot()
      return this.state
    }
    if (this.socket && this.socket.readyState === WebSocket.CONNECTING) {
      return this.state
    }
    // 必须先清掉挂起的重连定时器，否则手动 open() 与定时器会并发建立两条客户端 WS
    this.clearTimers()
    this.closed = false
    this.durableStop = false
    const resolveToken = typeof readCloudClientToken === 'function' ? readCloudClientToken : readCloudToken
    void this.connect(link.baseUrl, resolveToken(link))
    return this.state
  }

  /** 让服务端重发整份快照：`resume(0)` 就是「游标为空」；连接没起来时什么也不做 */
  requestSnapshot(): boolean {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify({ v: CLOUD_PROTOCOL_VERSION, ...buildSnapshotRequest() }))
      return true
    } catch (error) {
      this.deps.logger.warn('[Cloud Client] snapshot request failed:', error)
      return false
    }
  }

  send(frame: OutgoingClientFrame): { success: boolean; error?: string } {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return { success: false, error: 'Cloud connection is not ready' }
    }
    try {
      // 必须把 v 放在展开之后，防止渲染层传入自定义 v 字段覆盖协议版本号
      socket.send(JSON.stringify({ ...frame, v: CLOUD_PROTOCOL_VERSION }))
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  close(): void {
    this.connectEpoch += 1
    this.closed = true
    this.lastAckSeq = 0
    this.lastBootId = null
    this.reconnectDelay = RECONNECT_MIN_MS
    this.clearTimers()
    const prev = this.socket
    this.socket = null
    try {
      prev?.close()
    } catch {
      // ignore
    }
    this.updateState({ status: 'closed' })
  }

  /** 系统代理设置切换后热重连客户端通道（仅在已打开且未被吊销时触发） */
  reconnectForProxyChange(): void {
    if (this.closed || this.durableStop) return
    const link = readCloudLink()
    if (!link) return
    this.clearTimers()
    const prev = this.socket
    this.socket = null
    try {
      prev?.close()
    } catch {
      // ignore
    }
    this.reconnectDelay = RECONNECT_MIN_MS
    const resolveToken = typeof readCloudClientToken === 'function' ? readCloudClientToken : readCloudToken
    void this.connect(link.baseUrl, resolveToken(link))
  }

  private async connect(baseUrl: string, token: string): Promise<void> {
    if (this.closed || this.durableStop) return
    if (!token) {
      this.updateState({ status: 'error', error: 'Saved token cannot be decrypted; pair again.' })
      return
    }
    const epoch = ++this.connectEpoch
    this.updateState({ status: 'connecting' })
    // 游标为空时不要拼 `?lastAckSeq=0`：那会让服务端按续传处理、只重放旧事件而不发快照。
    // 归一化规则统一在 cloud-protocol 里（三端共用）。
    let url: string
    try {
      url = `${wsUrl(baseUrl, CLOUD_WS_PATHS.client)}${clientCursorQuery(this.lastAckSeq, this.lastBootId)}`
    } catch (error) {
      this.updateState({
        status: 'error',
        error: error instanceof Error ? error.message : 'Invalid cloud base URL',
      })
      return
    }
    const agent = isSystemProxyActive()
      ? await resolveWebSocketProxyAgent(url).catch(() => undefined)
      : undefined
    if (this.closed || this.durableStop || epoch !== this.connectEpoch) return
    const prev = this.socket
    this.socket = null
    try {
      prev?.close()
    } catch {
      // ignore
    }
    let socket: WebSocket
    try {
      socket = new WebSocket(url, {
        headers: { authorization: `Bearer ${token}` },
        maxPayload: MAX_CLOUD_SNAPSHOT_FRAME_BYTES,
        ...(agent ? { agent } : {}),
      })
    } catch (error) {
      this.scheduleReconnect(error)
      return
    }
    this.socket = socket

    socket.on('open', () => {
      if (this.socket !== socket) return
      this.lastInboundAt = Date.now()
      this.reconnectDelay = RECONNECT_MIN_MS
      this.updateState({ status: 'open', lastSeq: this.lastAckSeq })
      this.startHeartbeat()
    })
    socket.on('pong', () => {
      if (this.socket !== socket) return
      this.lastInboundAt = Date.now()
      this.clearPongWatchdog()
    })
    socket.on('message', (raw) => {
      if (this.socket !== socket) return
      this.lastInboundAt = Date.now()
      this.clearPongWatchdog()
      const decoded = parseServerToClientFrame(decodeWsRawData(raw))
      if (!decoded.ok) {
        if (decoded.code === 'protocol-version') {
          this.deps.logger.warn('[Cloud Client] protocol version mismatch:', decoded.message)
        }
        return
      }
      const frame = decoded.frame
      if ('seq' in frame && typeof frame.seq === 'number') {
        // 服务端重启后游标可能从 0 重新开始；收到 snapshot 时必须直接重置游标与 bootId，避免被旧大值钉死
        this.lastAckSeq = frame.type === 'snapshot' ? frame.seq : Math.max(this.lastAckSeq, frame.seq)
      }
      if (frame.type === 'snapshot') {
        const snapBootId = frame.snapshot.bootId
        if (typeof snapBootId === 'string' && snapBootId.trim()) {
          this.lastBootId = snapBootId.trim()
        }
        this.negotiatedCapabilities = negotiateProtocolCapabilities(frame.snapshot.capabilities)
      }
      try {
        this.deps.onFrame(frame)
      } catch (error) {
        this.deps.logger.warn('[Cloud Client] frame handler failed:', error)
      }
      if (frame.type === 'error' && frame.fatal) {
        this.markRejected(String(frame.message || 'The cloud rejected this client'))
      }
    })
    socket.on('close', (code) => {
      if (this.socket !== socket) return
      this.socket = null
      this.stopHeartbeat()
      if (this.closed || this.durableStop) return
      if (code === 1008 || code === 4401) {
        this.markRevoked()
        return
      }
      this.updateState({ status: 'connecting' })
      this.scheduleReconnect(new Error(`connection closed (${code})`))
    })
    // 升级阶段被拒（解绑后重连）：`ws` 不会发关闭码，只有 HTTP 状态码
    socket.on('unexpected-response', (request, response) => {
      const status = response.statusCode ?? 0
      try {
        response.resume()
        request.destroy()
      } catch {
        // 清理失败不影响结论
      }
      if (this.socket !== socket) return
      this.socket = null
      this.stopHeartbeat()
      if (this.closed || this.durableStop) return
      if (status === 401 || status === 403) {
        this.markRevoked()
        return
      }
      this.updateState({ status: 'connecting' })
      this.scheduleReconnect(new Error(`handshake rejected with ${status}`))
    })
    socket.on('error', (error) => {
      if (this.socket !== socket) return
      this.deps.logger.warn('[Cloud Client] socket error:', error)
    })
  }

  private clearPongWatchdog(): void {
    if (this.pongWatchdog) {
      clearTimeout(this.pongWatchdog)
      this.pongWatchdog = null
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeat = setInterval(() => {
      const socket = this.socket
      if (!socket || socket.readyState !== WebSocket.OPEN) return
      const pingSentAt = Date.now()
      this.send({ type: 'ping', at: pingSentAt })
      if (!this.pongWatchdog) {
        this.pongWatchdog = setTimeout(() => {
          this.pongWatchdog = null
          if (this.socket !== socket || this.closed || this.durableStop) return
          if (this.lastInboundAt >= pingSentAt) return
          // 半开僵尸连接：发 ping 后 10s 未收到任何 pong 或入站帧，主动终止触发退避重连
          this.deps.logger.warn('[Cloud Client] pong timeout; terminating zombie socket')
          try {
            socket.terminate()
          } catch {
            try {
              socket.close()
            } catch {
              // ignore
            }
          }
        }, PONG_WATCHDOG_MS)
        this.pongWatchdog.unref?.()
      }
    }, HEARTBEAT_MS)
    this.heartbeat.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    this.clearPongWatchdog()
  }

  /** 已被云端解绑：停手，等用户重新配对（F-08 / A-15） */
  private markRevoked(): void {
    this.connectEpoch += 1
    this.durableStop = true
    this.closed = true
    this.clearTimers()
    this.updateState({
      status: 'error',
      revoked: true,
      error: 'This device was removed from the cloud; pair it again.',
    })
  }

  /**
   * 服务端以 `fatal` 错误帧拒绝（更新版本不匹配等）：重连永远不会成功，停手并让 UI 明说。
   * 必须停掉退避定时器，否则就是「无限重连 + 提示看不见」的死循环。
   */
  private markRejected(message: string): void {
    this.connectEpoch += 1
    this.durableStop = true
    this.closed = true
    this.clearTimers()
    this.updateState({ status: 'error', fatal: true, error: message })
    const socket = this.socket
    this.socket = null
    socket?.close()
  }

  private scheduleReconnect(_error: unknown): void {
    if (this.closed || this.durableStop || this.reconnectTimer) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(RECONNECT_MAX_MS, Math.round(this.reconnectDelay * 1.8))
    const link = readCloudLink()
    if (!link) {
      this.updateState({ status: 'error', error: 'This device is not paired' })
      return
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      const current = readCloudLink()
      if (!current) return
      const resolveToken = typeof readCloudClientToken === 'function' ? readCloudClientToken : readCloudToken
      void this.connect(current.baseUrl, resolveToken(current))
    }, delay)
    this.reconnectTimer.unref?.()
    this.updateState({ status: 'connecting' })
  }

  private clearTimers(): void {
    this.stopHeartbeat()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private updateState(state: CloudClientState): void {
    this.state = state
    try {
      this.deps.onState(state)
    } catch {
      // ignore
    }
  }
}
