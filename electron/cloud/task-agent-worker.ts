/**
 * 云端工单执行器 utilityProcess 宿主入口（纯 Node / Electron `process.parentPort`，严禁引入 `electron`）。
 *
 * 将 `CloudTaskRunner` 所持有的 Pi SDK `AgentManager`、`createTaskGuardExtension`、`ask_cloud`
 * 工具与 MCP 子进程全部隔离至独立操作系统进程：
 * - 明文供应商 API Key / OAuth 凭证永不下发或落盘在本进程，按需通过 `host:req` 向主进程 safeStorage 读取；
 * - 越界拦截事件（`blocked`）、流式工具轨迹（`trace`）与 `ask_cloud` 提问全部经 `parentPort` 桥接主进程；
 * - 即使第三方 MCP / SDK 发生 OOM 或原生崩溃，主进程可即时感知 `exit` 并将活跃工单结算为 `interrupted` 后自愈。
 */

import {
  AgentRuntimeHost,
  type AgentChatOptions,
  type AgentConfig,
  type AgentLogger,
  type CatalogSnapshot,
  type TrackedModelsStore,
} from 'pi-bridge'
import {
  serializeLogArgs,
  type ParentPortLike,
  type ParentPortMessageEvent,
} from '../agent-host-protocol.js'
import { installUtilitySystemProxy, type NetFetchLike } from '../proxy-fetch.js'
import { createTaskGuardExtension } from './task-guard.js'
import { redactSecrets } from './task-report.js'
import type {
  AskCloudToolResult,
  CloudTaskAgentCallbackMethod,
  CloudTaskAgentEventName,
  CloudTaskAgentInitPayload,
  CloudTaskAgentRpcMethod,
  CloudTaskAskPayload,
  MainToTaskWorkerMessage,
  TaskChatOutcome,
  TaskCreateSessionResult,
  TaskTraceEvent,
  TaskWorkerToMainMessage,
} from './task-agent-protocol.js'

type CredentialStoreLike = NonNullable<AgentConfig['credentials']>
type CredentialValue = Awaited<ReturnType<CredentialStoreLike['read']>>
type CredentialInfoList = Awaited<ReturnType<CredentialStoreLike['list']>>
type ModelsStoreReadValue = Awaited<ReturnType<TrackedModelsStore['read']>>
type ModelsStoreWriteEntry = Parameters<TrackedModelsStore['write']>[1]

export interface CloudTaskRuntimeInstance {
  initialize: (config: Record<string, unknown>) => Promise<{ success?: boolean; error?: string }>
  createSession: (
    cwd: string,
    options?: { permission?: { mode: 'auto'; grants: never[] } }
  ) => Promise<TaskCreateSessionResult | undefined>
  closeSession?: (sessionId: string) => Promise<unknown>
  subscribeTrace?: (
    sessionId: string,
    listener: (event: TaskTraceEvent) => void
  ) => Promise<(() => void) | undefined> | (() => void) | undefined
  chat: (
    sessionId: string,
    prompt: string,
    options?: AgentChatOptions
  ) => Promise<TaskChatOutcome | undefined>
  abort?: (sessionId: string) => Promise<unknown>
  isSessionBusy?: (sessionId: string) => boolean
  steer?: (sessionId: string, text: string) => Promise<{ success?: boolean; error?: string } | unknown>
  isMcpReadOnlyTool?: (qualifiedName: string) => boolean
  dispose?: () => Promise<unknown>
}

export interface CloudTaskAgentWorkerDeps {
  createAgent?: () => CloudTaskRuntimeInstance
  netFetch?: NetFetchLike | null
}

export interface CloudTaskAgentWorkerHandle {
  detach: () => void
}

interface PendingHostCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface AskCloudExtensionHost {
  registerTool: (definition: {
    name: string
    description: string
    parameters: Record<string, unknown>
    execute: (
      toolCallId: string,
      params: { question?: string },
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: { sessionManager?: { getSessionId?: () => string }; cwd?: string }
    ) => Promise<AskCloudToolResult>
  }) => void
}

const WEB_SEARCH_KEY_ENV_PREFIX = 'PI_WORKBENCH_WEB_SEARCH_KEY_'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.catch(() => undefined)
    throw signal.reason instanceof Error ? signal.reason : new Error('Operation aborted')
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      void promise.catch(() => undefined)
      reject(signal.reason instanceof Error ? signal.reason : new Error('Operation aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

export function attachCloudTaskAgentWorker(
  port: ParentPortLike,
  deps: CloudTaskAgentWorkerDeps = {}
): CloudTaskAgentWorkerHandle {
  const createAgent =
    deps.createAgent ??
    (() => new AgentRuntimeHost() as unknown as CloudTaskRuntimeInstance)
  let agent: CloudTaskRuntimeInstance = createAgent()
  let useSystemProxy = true
  let nextHostCallId = 1
  let nextModifyId = 1
  const pendingHostCalls = new Map<number, PendingHostCall>()
  const pendingModifyFns = new Map<
    string,
    (current: CredentialValue) => Promise<CredentialValue>
  >()
  const sessionTraceUnsubs = new Map<string, () => void>()
  const activeChatRefCounts = new Map<string, number>()

  const post = (message: TaskWorkerToMainMessage): void => {
    try {
      port.postMessage(message)
    } catch {
      // 父进程通道已关闭
    }
  }

  const emitHostEvent = (event: CloudTaskAgentEventName, payload: unknown): void => {
    post({ type: 'host:event', event, payload })
  }

  const workerLogger: AgentLogger = {
    info: (...args: unknown[]) =>
      emitHostEvent('log', { level: 'info', args: serializeLogArgs(args) }),
    warn: (...args: unknown[]) =>
      emitHostEvent('log', { level: 'warn', args: serializeLogArgs(args) }),
    error: (...args: unknown[]) =>
      emitHostEvent('log', { level: 'error', args: serializeLogArgs(args) }),
    debug: (...args: unknown[]) =>
      emitHostEvent('log', { level: 'debug', args: serializeLogArgs(args) }),
  }

  const proxyHandle = installUtilitySystemProxy({
    getEnabled: () => useSystemProxy,
    netFetch: deps.netFetch,
    logger: workerLogger,
    label: '[CloudTaskWorker]',
  })

  const collectBusySessionIds = (): string[] => {
    const ids = new Set<string>()
    for (const [sessionId, count] of activeChatRefCounts.entries()) {
      if (count > 0 && sessionId) ids.add(sessionId)
    }
    return [...ids]
  }

  const notifyBusySessions = (): void => {
    emitHostEvent('busy-sessions-changed', { busySessionIds: collectBusySessionIds() })
  }

  const hostRequest = <T>(
    method: CloudTaskAgentCallbackMethod,
    payload: unknown,
    signal?: AbortSignal
  ): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Operation aborted')
      )
    }
    const callId = nextHostCallId++
    const operation = new Promise<T>((resolve, reject) => {
      pendingHostCalls.set(callId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      post({ type: 'host:req', callId, method, payload })
    })
    return raceWithAbortSignal(operation, signal)
  }

  /** 受控凭证代理：明文加解密与落盘严格留在主进程 safeStorage 中 */
  const credentialProxy: CredentialStoreLike = {
    read: (providerId, options) =>
      hostRequest<CredentialValue>('credentials:get', { providerId }, options?.signal),
    list: (options) =>
      hostRequest<CredentialInfoList>('credentials:list', {}, options?.signal),
    delete: (providerId, options) =>
      hostRequest<void>('credentials:delete', { providerId }, options?.signal),
    modify: async (providerId, fn, options) => {
      const modifyId = `tmod-${nextModifyId++}`
      pendingModifyFns.set(modifyId, fn)
      try {
        return await hostRequest<CredentialValue>(
          'credentials:modify',
          { providerId, modifyId },
          options?.signal
        )
      } finally {
        pendingModifyFns.delete(modifyId)
      }
    },
  }

  /** 受控模型目录代理：复用主进程单文件锁 */
  const modelsStoreProxy: TrackedModelsStore = {
    read: (providerId, options) =>
      hostRequest<ModelsStoreReadValue>('models:read', { providerId }, options?.signal),
    write: (providerId, entry: ModelsStoreWriteEntry, options) =>
      hostRequest<void>('models:write', { providerId, entry }, options?.signal),
    delete: (providerId, options) =>
      hostRequest<void>('models:delete', { providerId }, options?.signal),
    snapshot: () => hostRequest<CatalogSnapshot[]>('models:snapshot', {}),
    snapshotFor: (providerId) =>
      hostRequest<CatalogSnapshot | undefined>('models:snapshotFor', { providerId }),
  }

  /** Worker 侧 `ask_cloud` 工具：将提问经受控 RPC 交回主进程 CloudTaskRunner 状态机 */
  const createWorkerAskCloudExtension = () => (pi: AskCloudExtensionHost) => {
    pi.registerTool({
      name: 'ask_cloud',
      description:
        'Ask the user (through the cloud console) when a decision cannot be made from the task itself. ' +
        'Finish your turn right after calling this; the answer arrives as a follow-up message.',
      parameters: {
        type: 'object',
        properties: { question: { type: 'string', description: 'The question to ask' } },
        required: ['question'],
      },
      execute: async (
        _toolCallId: string,
        params: { question?: string },
        signal?: AbortSignal,
        _onUpdate?: unknown,
        ctx?: { sessionManager?: { getSessionId?: () => string }; cwd?: string }
      ): Promise<AskCloudToolResult> => {
        const req: CloudTaskAskPayload = {
          sessionId: ctx?.sessionManager?.getSessionId?.(),
          cwd: ctx?.cwd,
          question: String(params?.question ?? ''),
        }
        try {
          return await hostRequest<AskCloudToolResult>('task:askCloud', req, signal)
        } catch (error) {
          return {
            content: [{ type: 'text', text: errorMessage(error) }],
            isError: true,
            details: undefined,
          }
        }
      },
    })
  }

  const clearSessionTraceSub = (sessionId: string): void => {
    const unsub = sessionTraceUnsubs.get(sessionId)
    if (!unsub) return
    sessionTraceUnsubs.delete(sessionId)
    try {
      unsub()
    } catch {
      // ignore
    }
  }

  const clearAllTraceSubs = (): void => {
    for (const sessionId of [...sessionTraceUnsubs.keys()]) {
      clearSessionTraceSub(sessionId)
    }
  }

  const rejectPendingHostCalls = (reason: string): void => {
    for (const [callId, entry] of [...pendingHostCalls.entries()]) {
      pendingHostCalls.delete(callId)
      entry.reject(new Error(reason))
    }
    pendingModifyFns.clear()
  }

  const handleRpc = async (
    method: CloudTaskAgentRpcMethod,
    args: readonly unknown[]
  ): Promise<unknown> => {
    switch (method) {
      case 'initialize': {
        const init = args[0] as CloudTaskAgentInitPayload
        useSystemProxy = init.useSystemProxy !== false
        if (init.webSearchEnv && typeof init.webSearchEnv === 'object') {
          for (const [envKey, value] of Object.entries(init.webSearchEnv)) {
            if (!envKey.startsWith(WEB_SEARCH_KEY_ENV_PREFIX)) continue
            if (typeof value === 'string' && value.length > 0) {
              process.env[envKey] = value
            } else {
              delete process.env[envKey]
            }
          }
        }
        proxyHandle.refresh()
        clearAllTraceSubs()
        agent = createAgent()
        const initRes = await agent.initialize({
          workspaceDir: init.workspaceDir,
          agentDir: init.agentDir,
          apiConfig: init.apiConfig,
          credentials: credentialProxy,
          modelsStore: modelsStoreProxy,
          allowModelNetwork: init.allowModelNetwork,
          logger: workerLogger,
          builtinExtensions: { plan: false, worktree: false },
          ...(init.webAccessExtensionPaths.length > 0
            ? { webAccessExtensionPaths: init.webAccessExtensionPaths }
            : {}),
          toolAllowlist: init.toolAllowlist,
          allowMcpTools: true,
          mcpServers: init.mcpServers,
          ...(init.mcpCwd ? { mcpCwd: init.mcpCwd } : {}),
          mcpOutputRedactor: (text: string) => redactSecrets(text),
          onMcpChildPid: (pid: number) => {
            emitHostEvent('mcp-child-pid', { action: 'register', pid })
            let unregistered = false
            return () => {
              if (unregistered) return
              unregistered = true
              emitHostEvent('mcp-child-pid', { action: 'unregister', pid })
            }
          },
          getDefaultPermissionLevel: () => 'auto',
          extensionFactories: [
            createTaskGuardExtension({
              logger: workerLogger,
              onBlocked: (info) => emitHostEvent('blocked', info),
              isReadOnlyMcpTool: (toolName) => agent.isMcpReadOnlyTool?.(toolName) === true,
            }),
            createWorkerAskCloudExtension(),
          ],
        })
        notifyBusySessions()
        return initRes
      }

      case 'createSession': {
        const cwd = String(args[0] ?? '')
        const options = args[1] as { permission?: { mode: 'auto'; grants: never[] } } | undefined
        const created = await agent.createSession(cwd, options)
        const sessionId = String(created?.session?.id ?? created?.sessionId ?? created?.id ?? '')
        if (sessionId && created?.success !== false && typeof agent.subscribeTrace === 'function') {
          clearSessionTraceSub(sessionId)
          const unsub = await agent.subscribeTrace(sessionId, (trace) => {
            emitHostEvent('trace', { sessionId, trace })
          })
          if (typeof unsub === 'function') {
            sessionTraceUnsubs.set(sessionId, unsub)
          }
        }
        return created
      }

      case 'closeSession': {
        const sessionId = String(args[0] ?? '')
        clearSessionTraceSub(sessionId)
        activeChatRefCounts.delete(sessionId)
        notifyBusySessions()
        return await agent.closeSession?.(sessionId)
      }

      case 'chat': {
        const sessionId = String(args[0] ?? '')
        const prompt = String(args[1] ?? '')
        activeChatRefCounts.set(sessionId, (activeChatRefCounts.get(sessionId) ?? 0) + 1)
        notifyBusySessions()
        const hasSubscribedTrace = sessionTraceUnsubs.has(sessionId)
        const chatOptions: AgentChatOptions | undefined = hasSubscribedTrace
          ? undefined
          : {
              onTrace: (trace) => emitHostEvent('trace', { sessionId, trace }),
            }
        try {
          return chatOptions
            ? await agent.chat(sessionId, prompt, chatOptions)
            : await agent.chat(sessionId, prompt)
        } finally {
          const remaining = (activeChatRefCounts.get(sessionId) ?? 1) - 1
          if (remaining <= 0) activeChatRefCounts.delete(sessionId)
          else activeChatRefCounts.set(sessionId, remaining)
          notifyBusySessions()
        }
      }

      case 'abort': {
        const sessionId = String(args[0] ?? '')
        return await agent.abort?.(sessionId)
      }

      case 'steer': {
        const sessionId = String(args[0] ?? '')
        const text = String(args[1] ?? '')
        return await agent.steer?.(sessionId, text)
      }

      case 'dispose': {
        clearAllTraceSubs()
        activeChatRefCounts.clear()
        await agent.dispose?.()
        rejectPendingHostCalls('Cloud task agent worker disposed')
        notifyBusySessions()
        return { success: true }
      }

      case 'credentials:runModify': {
        const req = args[0] as { modifyId: string; current: CredentialValue }
        const fn = pendingModifyFns.get(req.modifyId)
        if (!fn) {
          throw new Error(`No pending credential modify callback for ${req.modifyId}`)
        }
        return await fn(req.current)
      }
    }
  }

  const onMessage = (event: ParentPortMessageEvent): void => {
    const raw = event?.data
    if (!raw || typeof raw !== 'object') return
    const msg = raw as MainToTaskWorkerMessage

    if (msg.type === 'sync-proxy') {
      useSystemProxy = msg.useSystemProxy !== false
      proxyHandle.refresh()
      return
    }

    if (msg.type === 'host:res') {
      const pending = pendingHostCalls.get(msg.callId)
      if (!pending) return
      pendingHostCalls.delete(msg.callId)
      if (msg.ok) pending.resolve(msg.result)
      else pending.reject(new Error(msg.error || 'Host callback failed'))
      return
    }

    if (msg.type === 'rpc:req') {
      void (async () => {
        try {
          const result = await handleRpc(msg.method, msg.args)
          post({
            type: 'rpc:res',
            id: msg.id,
            ok: true,
            result,
            busySessionIds: collectBusySessionIds(),
          })
        } catch (error) {
          post({
            type: 'rpc:res',
            id: msg.id,
            ok: false,
            error: errorMessage(error),
            busySessionIds: collectBusySessionIds(),
          })
        }
      })()
    }
  }

  port.on('message', onMessage)
  post({ type: 'ready' })

  return {
    detach: () => {
      port.off?.('message', onMessage)
      port.removeListener?.('message', onMessage)
      proxyHandle.uninstall()
      clearAllTraceSubs()
      rejectPendingHostCalls('Cloud task agent worker detached')
    },
  }
}

const procParentPort = (process as NodeJS.Process & { parentPort?: ParentPortLike }).parentPort
if (procParentPort) {
  attachCloudTaskAgentWorker(procParentPort)
}
