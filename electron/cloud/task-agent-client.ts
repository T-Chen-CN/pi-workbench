/**
 * 主进程云端工单执行器 utilityProcess 代理客户端（实现 `TaskAgentManager` 接口）。
 *
 * 职责：
 * - 为 `CloudTaskRunner` 派生独立的 Electron `utilityProcess`（`cloud/task-agent-worker.js`），
 *   将 PID 与派生出的 MCP 子进程一并登记进 `childRegistry`；
 * - 主进程侧承接 safeStorage 凭证、模型目录缓存与 `ask_cloud` 工具回调，流式轨迹与越界拦截经 `host:event` 回传；
 * - 监听子进程 `exit`：异常退出时立即拒绝所有在途 RPC、清杀孤儿 MCP 子进程，并回调 `onCrash` 让上层把活跃工单结算为 `interrupted`。
 */

import * as fs from 'fs'
import { fileURLToPath } from 'url'
import * as electron from 'electron'
import type { AgentConfig, McpServerConfig, ModelOverrides, TrackedModelsStore } from 'pi-bridge'
import type {
  UtilityProcessForkFn,
  UtilityProcessForkOptions,
  UtilityProcessLike,
} from '../agent-host-client.js'
import { childRegistry, killProcessTreeAsync, type ChildRegistry } from '../child-registry.js'
import type {
  AskCloudToolResult,
  CloudTaskAgentCallbackMethod,
  CloudTaskAgentEventName,
  CloudTaskAgentInitPayload,
  CloudTaskAgentRpcMethod,
  CloudTaskAskPayload,
  CloudTaskTraceEventPayload,
  MainToTaskWorkerMessage,
  TaskAgentManager,
  TaskChatOutcome,
  TaskCreateSessionResult,
  TaskGuardInfo,
  TaskTraceEvent,
  TaskWorkerToMainMessage,
} from './task-agent-protocol.js'

type CredentialStoreLike = NonNullable<AgentConfig['credentials']>
type CredentialValue = Awaited<ReturnType<CredentialStoreLike['read']>>
type ModelsStoreWriteEntry = Parameters<TrackedModelsStore['write']>[1]

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | null
}

interface ElectronUtilityNamespace {
  utilityProcess?: {
    fork?: (
      modulePath: string,
      args?: string[],
      options?: UtilityProcessForkOptions
    ) => UtilityProcessLike
  }
}

export interface CloudTaskWorkerCrashInfo {
  exitCode: number
  busySessionIds: string[]
}

export interface CloudTaskAgentClientOptions {
  credentials: CredentialStoreLike
  modelsStore: TrackedModelsStore
  logger: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error: (...args: unknown[]) => void
    debug?: (...args: unknown[]) => void
  }
  getUseSystemProxy?: () => boolean
  getWebSearchEnv?: () => Record<string, string | null>
  onBlocked: (info: TaskGuardInfo) => void
  onAskCloud: (req: CloudTaskAskPayload) => AskCloudToolResult | Promise<AskCloudToolResult>
  onCrash?: (info: CloudTaskWorkerCrashInfo) => void
  workerModulePath?: string
  forkUtilityProcess?: UtilityProcessForkFn
  childRegistry?: ChildRegistry
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DISPOSE_RPC_TIMEOUT_MS = 1_500

function electronUtilityApi(): ElectronUtilityNamespace {
  return electron as unknown as ElectronUtilityNamespace
}

export function defaultCloudTaskWorkerPath(): string {
  return fileURLToPath(new URL('./task-agent-worker.js', import.meta.url))
}

/** 仅在真实 Electron 运行时且编译后的 `dist-electron/cloud/task-agent-worker.js` 存在时启用 utilityProcess 隔离 */
export function isCloudTaskUtilityProcessAvailable(): boolean {
  if (process.env.PI_AGENT_IN_PROCESS === '1') return false
  const api = electronUtilityApi()
  if (typeof api.utilityProcess?.fork !== 'function') return false
  try {
    const workerPath = defaultCloudTaskWorkerPath()
    return workerPath.endsWith('.js') && fs.existsSync(workerPath)
  } catch {
    return false
  }
}

function defaultForkUtilityProcess(
  modulePath: string,
  args?: string[],
  options?: UtilityProcessForkOptions
): UtilityProcessLike {
  const fork = electronUtilityApi().utilityProcess?.fork
  if (typeof fork !== 'function') {
    throw new Error('Electron utilityProcess.fork is unavailable in this environment')
  }
  return fork(modulePath, args, options)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class CloudTaskAgentClient implements TaskAgentManager {
  private readonly options: CloudTaskAgentClientOptions
  private readonly workerModulePath: string
  private readonly forkUtilityProcess: UtilityProcessForkFn
  private readonly registry: ChildRegistry

  private child: UtilityProcessLike | null = null
  private currentPid: number | null = null
  private unregisterChild: (() => void) | null = null
  private nextRpcId = 1
  private readonly pendingRpcs = new Map<number, PendingRpc>()
  private readonly traceListeners = new Map<string, Set<(event: TaskTraceEvent) => void>>()
  private readonly mcpChildUnregisters = new Map<number, () => void>()
  private readonly busySessions = new Set<string>()
  private disposing = false
  private disposed = false
  private crashed = false

  constructor(options: CloudTaskAgentClientOptions) {
    this.options = options
    this.workerModulePath = options.workerModulePath ?? defaultCloudTaskWorkerPath()
    this.forkUtilityProcess = options.forkUtilityProcess ?? defaultForkUtilityProcess
    this.registry = options.childRegistry ?? childRegistry
  }

  getPid(): number | null {
    return this.currentPid ?? this.child?.pid ?? null
  }

  /** 测试与诊断专用：主动杀掉底层 utilityProcess 以验证崩溃自愈与工单 interrupted 结算路径 */
  killForTest(): boolean {
    if (!this.child) return false
    return this.child.kill()
  }

  pushSystemProxyState(useSystemProxy: boolean): void {
    if (!this.child || this.disposed || this.crashed) return
    try {
      const msg: MainToTaskWorkerMessage = { type: 'sync-proxy', useSystemProxy }
      this.child.postMessage(msg)
    } catch {
      // worker 可能已退出
    }
  }

  private ensureChild(): UtilityProcessLike {
    if (this.disposed) {
      throw new Error('Cloud task agent client is disposed')
    }
    if (this.child) return this.child

    this.crashed = false
    const child = this.forkUtilityProcess(this.workerModulePath, [], {
      serviceName: 'pi-workbench-cloud-task',
      stdio: 'pipe',
    })
    this.child = child

    const trackPid = (): void => {
      if (this.child !== child || this.disposed) return
      const pid = child.pid
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        this.currentPid = pid
        this.unregisterChild?.()
        this.unregisterChild = this.registry.register({
          pid,
          group: 'utility',
          kill: () => {
            try {
              child.kill()
            } catch {
              // ignore
            }
          },
        })
      }
    }
    trackPid()
    child.on('spawn', trackPid)

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = String(chunk).trim()
      if (text) this.options.logger.debug?.('[CloudTaskWorker:stdout]', text.slice(0, 2000))
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = String(chunk).trim()
      if (text) this.options.logger.warn('[CloudTaskWorker:stderr]', text.slice(0, 2000))
    })

    child.on('message', (message: unknown) => {
      if (this.child !== child) return
      this.handleWorkerMessage(child, message)
    })

    child.on('error', (type: string, location: string, report: string) => {
      this.options.logger.error(
        `[CloudTaskWorker] UtilityProcess fatal error (${type}) at ${location}:`,
        report.slice(0, 1000)
      )
    })

    child.on('exit', (code: number) => {
      if (this.child !== child) return
      this.handleProcessExit(code)
    })

    return child
  }

  private clearMcpChildPids(killOrphans: boolean): void {
    for (const [pid, unregister] of [...this.mcpChildUnregisters.entries()]) {
      this.mcpChildUnregisters.delete(pid)
      try {
        unregister()
      } catch {
        // ignore
      }
      if (killOrphans) {
        void killProcessTreeAsync(pid).catch(() => undefined)
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of [...this.pendingRpcs.entries()]) {
      this.pendingRpcs.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  private handleProcessExit(code: number): void {
    this.unregisterChild?.()
    this.unregisterChild = null
    this.child = null
    this.currentPid = null
    this.clearMcpChildPids(!this.disposing && !this.disposed)

    if (this.disposing || this.disposed) {
      this.busySessions.clear()
      this.traceListeners.clear()
      this.rejectAllPending(new Error('Cloud task agent client disposed'))
      return
    }

    const busySessionIds = [...this.busySessions]
    this.crashed = true
    this.busySessions.clear()
    this.traceListeners.clear()

    const crashError = new Error(`Cloud task agent process crashed (exit code ${code})`)
    this.options.logger.error(`[CloudTaskWorker] UtilityProcess exited unexpectedly (code=${code})`)
    this.rejectAllPending(crashError)

    try {
      this.options.onCrash?.({ exitCode: code, busySessionIds })
    } catch (error) {
      this.options.logger.warn('[CloudTaskWorker] onCrash callback threw:', error)
    }
  }

  private callRpc<T>(
    method: CloudTaskAgentRpcMethod,
    args: readonly unknown[],
    timeoutMs: number | null = DEFAULT_RPC_TIMEOUT_MS
  ): Promise<T> {
    const child = this.ensureChild()
    const id = this.nextRpcId++
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs !== null
          ? setTimeout(() => {
              this.pendingRpcs.delete(id)
              reject(new Error(`Cloud task worker RPC timeout (${method})`))
            }, timeoutMs)
          : null
      if (timer) timer.unref?.()
      this.pendingRpcs.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      try {
        const msg: MainToTaskWorkerMessage = { type: 'rpc:req', id, method, args }
        child.postMessage(msg)
      } catch (error) {
        this.pendingRpcs.delete(id)
        if (timer) clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleWorkerMessage(child: UtilityProcessLike, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const msg = raw as TaskWorkerToMainMessage

    if (msg.type === 'ready') return

    if (msg.type === 'rpc:res') {
      if (Array.isArray(msg.busySessionIds)) {
        this.busySessions.clear()
        for (const sid of msg.busySessionIds) {
          if (sid) this.busySessions.add(sid)
        }
      }
      const pending = this.pendingRpcs.get(msg.id)
      if (!pending) return
      this.pendingRpcs.delete(msg.id)
      if (pending.timer) clearTimeout(pending.timer)
      if (msg.ok) pending.resolve(msg.result)
      else pending.reject(new Error(msg.error || 'Cloud task worker RPC failed'))
      return
    }

    if (msg.type === 'host:event') {
      this.handleHostEvent(msg.event, msg.payload)
      return
    }

    if (msg.type === 'host:req') {
      void this.handleHostRequest(child, msg.callId, msg.method, msg.payload)
    }
  }

  private handleHostEvent(event: CloudTaskAgentEventName, payload: unknown): void {
    switch (event) {
      case 'trace': {
        const data = payload as CloudTaskTraceEventPayload
        const listeners = data?.sessionId ? this.traceListeners.get(data.sessionId) : undefined
        if (!listeners || !data.trace) return
        for (const listener of [...listeners]) {
          try {
            listener(data.trace)
          } catch (error) {
            this.options.logger.warn('[CloudTaskWorker] trace listener threw:', error)
          }
        }
        return
      }
      case 'blocked': {
        const info = payload as TaskGuardInfo
        if (info && typeof info === 'object') {
          this.options.onBlocked(info)
        }
        return
      }
      case 'busy-sessions-changed': {
        const data = payload as { busySessionIds?: unknown }
        if (Array.isArray(data?.busySessionIds)) {
          this.busySessions.clear()
          for (const item of data.busySessionIds) {
            if (typeof item === 'string' && item) this.busySessions.add(item)
          }
        }
        return
      }
      case 'mcp-child-pid': {
        const data = payload as { action?: 'register' | 'unregister'; pid?: number }
        const pid = data?.pid
        if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return
        if (data.action === 'register') {
          this.mcpChildUnregisters.get(pid)?.()
          const unregister = this.registry.register({
            pid,
            group: 'utility',
            kill: () => {
              void killProcessTreeAsync(pid).catch(() => undefined)
            },
          })
          this.mcpChildUnregisters.set(pid, unregister)
        } else if (data.action === 'unregister') {
          const unregister = this.mcpChildUnregisters.get(pid)
          if (unregister) {
            this.mcpChildUnregisters.delete(pid)
            unregister()
          }
        }
        return
      }
      case 'log': {
        const data = payload as { level?: 'info' | 'warn' | 'error' | 'debug'; args?: unknown[] }
        const args = Array.isArray(data?.args) ? data.args : []
        if (data?.level === 'error') this.options.logger.error(...args)
        else if (data?.level === 'warn') this.options.logger.warn(...args)
        else if (data?.level === 'debug') this.options.logger.debug?.(...args)
        else this.options.logger.info(...args)
        return
      }
    }
  }

  private async handleHostRequest(
    child: UtilityProcessLike,
    callId: number,
    method: CloudTaskAgentCallbackMethod,
    payload: unknown
  ): Promise<void> {
    const send = (res: MainToTaskWorkerMessage): void => {
      if (this.child !== child) return
      try {
        child.postMessage(res)
      } catch {
        // worker 已退出
      }
    }

    try {
      const result = await this.dispatchHostCallback(method, payload)
      send({ type: 'host:res', callId, ok: true, result })
    } catch (error) {
      send({ type: 'host:res', callId, ok: false, error: errorMessage(error) })
    }
  }

  private async dispatchHostCallback(
    method: CloudTaskAgentCallbackMethod,
    payload: unknown
  ): Promise<unknown> {
    const data = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
    switch (method) {
      case 'credentials:get':
        return await this.options.credentials.read(String(data.providerId ?? ''))
      case 'credentials:list':
        return await this.options.credentials.list()
      case 'credentials:delete':
        await this.options.credentials.delete(String(data.providerId ?? ''))
        return null
      case 'credentials:modify': {
        const providerId = String(data.providerId ?? '')
        const modifyId = String(data.modifyId ?? '')
        return await this.options.credentials.modify(providerId, async (current) => {
          return await this.callRpc<CredentialValue>(
            'credentials:runModify',
            [{ modifyId, current }],
            DEFAULT_RPC_TIMEOUT_MS
          )
        })
      }
      case 'models:read':
        return await this.options.modelsStore.read(String(data.providerId ?? ''))
      case 'models:write':
        await this.options.modelsStore.write(
          String(data.providerId ?? ''),
          data.entry as ModelsStoreWriteEntry
        )
        return null
      case 'models:delete':
        await this.options.modelsStore.delete(String(data.providerId ?? ''))
        return null
      case 'models:snapshot':
        return await this.options.modelsStore.snapshot()
      case 'models:snapshotFor':
        return await this.options.modelsStore.snapshotFor(String(data.providerId ?? ''))
      case 'task:askCloud':
        return await this.options.onAskCloud({
          sessionId: typeof data.sessionId === 'string' ? data.sessionId : undefined,
          cwd: typeof data.cwd === 'string' ? data.cwd : undefined,
          question: String(data.question ?? ''),
        })
    }
  }

  // ------------------------------ TaskAgentManager 接口实现 ------------------------------

  async initialize(options: Record<string, unknown>): Promise<{ success?: boolean; error?: string }> {
    const apiConfig = (options.apiConfig ?? {}) as {
      providerId?: string
      modelId?: string
      overrides?: Record<string, ModelOverrides>
    }
    const payload: CloudTaskAgentInitPayload = {
      workspaceDir: String(options.workspaceDir ?? ''),
      agentDir: String(options.agentDir ?? ''),
      apiConfig: {
        providerId: String(apiConfig.providerId ?? ''),
        modelId: String(apiConfig.modelId ?? ''),
        ...(apiConfig.overrides ? { overrides: apiConfig.overrides } : {}),
      },
      allowModelNetwork: options.allowModelNetwork !== false,
      webAccessExtensionPaths: Array.isArray(options.webAccessExtensionPaths)
        ? (options.webAccessExtensionPaths as string[])
        : [],
      toolAllowlist: Array.isArray(options.toolAllowlist) ? (options.toolAllowlist as string[]) : [],
      mcpServers: Array.isArray(options.mcpServers)
        ? (options.mcpServers as McpServerConfig[])
        : [],
      ...(typeof options.mcpCwd === 'string' && options.mcpCwd ? { mcpCwd: options.mcpCwd } : {}),
      useSystemProxy: this.options.getUseSystemProxy ? this.options.getUseSystemProxy() : true,
      ...(this.options.getWebSearchEnv ? { webSearchEnv: this.options.getWebSearchEnv() } : {}),
    }
    return await this.callRpc<{ success?: boolean; error?: string }>(
      'initialize',
      [payload],
      DEFAULT_RPC_TIMEOUT_MS
    )
  }

  async createSession(
    cwd: string,
    options?: { permission?: { mode: 'auto'; grants: never[] } }
  ): Promise<TaskCreateSessionResult | undefined> {
    return await this.callRpc<TaskCreateSessionResult | undefined>(
      'createSession',
      [cwd, options],
      DEFAULT_RPC_TIMEOUT_MS
    )
  }

  async closeSession(sessionId: string): Promise<unknown> {
    this.traceListeners.delete(sessionId)
    this.busySessions.delete(sessionId)
    if (!this.child || this.disposed || this.crashed) return
    return await this.callRpc('closeSession', [sessionId], DEFAULT_RPC_TIMEOUT_MS).catch(
      () => undefined
    )
  }

  subscribeTrace(
    sessionId: string,
    listener: (event: TaskTraceEvent) => void
  ): () => void {
    let set = this.traceListeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.traceListeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      const current = this.traceListeners.get(sessionId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.traceListeners.delete(sessionId)
    }
  }

  async chat(sessionId: string, prompt: string): Promise<TaskChatOutcome | undefined> {
    this.busySessions.add(sessionId)
    try {
      // 工单单轮执行可能持续数分钟，不设短 RPC 超时，交由 CloudTaskRunner 停滞检测与 abort 控制
      return await this.callRpc<TaskChatOutcome | undefined>('chat', [sessionId, prompt], null)
    } finally {
      this.busySessions.delete(sessionId)
    }
  }

  async abort(sessionId: string): Promise<unknown> {
    if (!this.child || this.disposed || this.crashed) return
    return await this.callRpc('abort', [sessionId], 10_000).catch(() => undefined)
  }

  isSessionBusy(sessionId: string): boolean {
    return this.busySessions.has(sessionId)
  }

  async steer(
    sessionId: string,
    text: string
  ): Promise<{ success?: boolean; error?: string } | unknown> {
    if (!this.child || this.disposed || this.crashed) {
      return { success: false, error: 'Task worker is not running' }
    }
    return await this.callRpc('steer', [sessionId, text], 10_000)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposing = true
    this.disposed = true
    const child = this.child
    const pid = this.currentPid ?? child?.pid ?? null
    if (child) {
      try {
        await this.callRpc('dispose', [], DISPOSE_RPC_TIMEOUT_MS)
      } catch {
        // ignore dispose timeout
      }
      try {
        child.kill()
      } catch {
        // ignore
      }
    }
    this.unregisterChild?.()
    this.unregisterChild = null
    this.child = null
    this.currentPid = null
    this.busySessions.clear()
    this.traceListeners.clear()
    this.clearMcpChildPids(true)
    this.rejectAllPending(new Error('Cloud task agent client disposed'))
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      await killProcessTreeAsync(pid).catch(() => undefined)
    }
  }
}
