/**
 * 云端工单执行器 utilityProcess 通信协议（主进程 CloudTaskAgentClient ↔ utilityProcess task-agent-worker）。
 *
 * 约束：零 `electron` 依赖，纯 TypeScript 类型与工具函数，供纯 Node Worker 与 Vitest 单测直接导入。
 */

import type { McpServerConfig, ModelOverrides } from 'pi-bridge'
import type { TaskGuardInfo } from './task-guard.js'

export interface TaskCreateSessionResult {
  success?: boolean
  error?: string
  session?: { id?: string }
  sessionId?: string
  id?: string
}

export interface TaskChatOutcome {
  success?: boolean
  error?: string
  response?: string
}

export interface TaskTraceEvent {
  type?: string
  toolCallId?: string
  toolName?: string
  status?: string
  filePath?: string
  args?: unknown
  argsSummary?: string
  resultPreview?: string
}

export interface AskCloudToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError: boolean
  details: undefined
}

export interface TaskAgentManager {
  initialize: (options: Record<string, unknown>) => Promise<{ success?: boolean; error?: string }>
  createSession: (
    cwd: string,
    options?: { permission?: { mode: 'auto'; grants: never[] } }
  ) => Promise<TaskCreateSessionResult | undefined>
  closeSession?: (sessionId: string) => Promise<unknown>
  subscribeTrace?: (
    sessionId: string,
    listener: (event: TaskTraceEvent) => void
  ) => Promise<(() => void) | undefined> | (() => void) | undefined
  chat: (sessionId: string, prompt: string) => Promise<TaskChatOutcome | undefined>
  abort?: (sessionId: string) => Promise<unknown>
  isSessionBusy?: (sessionId: string) => boolean
  steer?: (sessionId: string, text: string) => Promise<{ success?: boolean; error?: string } | unknown>
  isMcpReadOnlyTool?: (qualifiedName: string) => boolean
  dispose?: () => Promise<unknown>
}

/**
 * 工单执行器 Worker 初始化入参：严禁携带任何明文供应商 API Key / OAuth 凭证
 *（凭证全部经 `host:req` 向主进程 safeStorage 按需读取）。
 */
export interface CloudTaskAgentInitPayload {
  workspaceDir: string
  agentDir: string
  apiConfig: {
    providerId: string
    modelId: string
    overrides?: Record<string, ModelOverrides>
  }
  allowModelNetwork: boolean
  webAccessExtensionPaths: string[]
  toolAllowlist: string[]
  mcpServers: McpServerConfig[]
  mcpCwd?: string
  useSystemProxy: boolean
  webSearchEnv?: Record<string, string | null>
}

export type CloudTaskAgentRpcMethod =
  | 'initialize'
  | 'createSession'
  | 'closeSession'
  | 'chat'
  | 'abort'
  | 'steer'
  | 'dispose'
  | 'credentials:runModify'

export type CloudTaskAgentCallbackMethod =
  | 'credentials:get'
  | 'credentials:list'
  | 'credentials:delete'
  | 'credentials:modify'
  | 'models:read'
  | 'models:write'
  | 'models:delete'
  | 'models:snapshot'
  | 'models:snapshotFor'
  | 'task:askCloud'

export type CloudTaskAgentEventName =
  | 'trace'
  | 'blocked'
  | 'log'
  | 'mcp-child-pid'
  | 'busy-sessions-changed'

export interface CloudTaskAskPayload {
  sessionId?: string
  cwd?: string
  question: string
}

export interface CloudTaskTraceEventPayload {
  sessionId: string
  trace: TaskTraceEvent
}

export type MainToTaskWorkerMessage =
  | {
      type: 'rpc:req'
      id: number
      method: CloudTaskAgentRpcMethod
      args: readonly unknown[]
    }
  | {
      type: 'host:res'
      callId: number
      ok: boolean
      result?: unknown
      error?: string
    }
  | {
      type: 'sync-proxy'
      useSystemProxy: boolean
    }

export type TaskWorkerToMainMessage =
  | {
      type: 'ready'
    }
  | {
      type: 'rpc:res'
      id: number
      ok: boolean
      result?: unknown
      error?: string
      busySessionIds?: string[]
    }
  | {
      type: 'host:req'
      callId: number
      method: CloudTaskAgentCallbackMethod
      payload: unknown
    }
  | {
      type: 'host:event'
      event: CloudTaskAgentEventName
      payload: unknown
    }

export type { TaskGuardInfo }
