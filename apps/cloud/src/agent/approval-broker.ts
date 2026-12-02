/**
 * 云端外部写操作分级审批代理与拦截扩展（Personal Agent P0-1）。
 *
 * 规则：
 * 1. 云端内置受控工具（`CLOUD_TOOL_NAMES`）与声明 `readOnlyHint: true` 的 MCP 只读工具默认自动放行；
 * 2. 所有未声明只读的 `mcp__*` 工具默认按 fail-closed 拦截并推送审批卡（可按单工具名持久化覆盖 `allow`/`ask`/`deny`）；
 * 3. “始终信任”严格按单个 `toolName` 持久化，绝不跨工具/跨大类连带放行；
 * 4. 非交互轮次（无人值守的定时任务 / 后台唤醒）命中需确认工具时绝不挂起等待，直接 fail-closed 拒绝并提示 Agent 汇报给用户。
 */

import { randomBytes } from 'node:crypto'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import {
  CLOUD_APPROVAL_TIMEOUT_MS,
  CLOUD_SCHEDULE_EVENT_CUSTOM_TYPE,
  CLOUD_SUBAGENT_EVENT_CUSTOM_TYPE,
  CLOUD_TASK_EVENT_CUSTOM_TYPE,
  buildApprovalDetails,
  isMcpToolName,
  sanitizeApprovalText,
  summarizeToolArgs,
  type CloudPendingApproval,
  type CloudToolApprovalAction,
  type CloudToolApprovalPolicy,
  type McpToolInfo,
} from 'pi-bridge'
import type { CloudStore, CloudToolApprovalPolicyRecord } from '../store/store.js'
import type { Hub } from '../ws/hub.js'

const MAX_REASON_LENGTH = 500
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 15 * 60_000
const NON_INTERACTIVE_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  CLOUD_TASK_EVENT_CUSTOM_TYPE,
  CLOUD_SCHEDULE_EVENT_CUSTOM_TYPE,
  CLOUD_SUBAGENT_EVENT_CUSTOM_TYPE,
])

export interface CloudApprovalDecision {
  action: CloudToolApprovalAction
  reason?: string
}

export type CloudPreparedApproval =
  | {
      ok: false
      blockReason: string
    }
  | {
      ok: true
      rawToolName?: string
      serverName?: string
      summary: string
      argsPreview?: string
      destructive?: boolean
      onceOnly?: boolean
    }

export interface CloudApprovalBrokerDeps {
  store: CloudStore
  hub: Hub
  logger: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
  }
  /** 判断工具是否为已知云端内置免审批受控工具 */
  isBuiltinAllowedTool: (toolName: string) => boolean
  /** 判断工具是否为强制每次单次确认的内置敏感工具（恒定返回 ask，不可被策略表覆盖，禁用始终信任） */
  isAlwaysAskBuiltinTool?: (toolName: string) => boolean
  /** 可选前置校验与自定义审批卡预览（返回 ok:false 直接阻断不弹卡；返回 null/undefined 走默认 MCP 摘要） */
  prepareApproval?: (input: {
    toolName: string
    toolCallId: string
    args: unknown
    roleId?: string
    cwd?: string
  }) => Promise<CloudPreparedApproval | null | undefined>
  /** 查询已发现的 MCP 工具元信息（只读 / 破坏性注解 / 服务器名） */
  getMcpToolInfo: (qualifiedName: string) => McpToolInfo | null
  /** 当前会话轮次是否由在线用户交互发起（false 表示定时/后台唤醒，禁止阻塞等人工确认） */
  isInteractiveTurn: (roleId?: string) => boolean
  /** SDK 轮次消息边界识别到交互/非交互切换时回写会话状态（修正 followUp 队列继承上一轮 interactiveTurn） */
  onInteractiveTurnChange?: (roleId: string | undefined, interactive: boolean) => void
  /** 等待人工审批期间挂起对应会话的 180s 空闲看门狗，避免 5 分钟审批窗口被提前误杀 */
  onApprovalWaitStart?: (roleId?: string) => void
  onApprovalWaitEnd?: (roleId?: string) => void
  timeoutMs?: number
  now?: () => number
}

interface PendingEntry {
  approval: CloudPendingApproval
  resolve: (decision: CloudApprovalDecision) => void
  timer: NodeJS.Timeout
}

export function normalizeCloudApprovalDecision(input: unknown): CloudApprovalDecision | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  const action = record.action
  if (action !== 'allow-once' && action !== 'allow-tool' && action !== 'deny') return null
  const reason =
    typeof record.reason === 'string' && record.reason.trim()
      ? sanitizeApprovalText(record.reason.trim()).slice(0, MAX_REASON_LENGTH)
      : undefined
  return { action, ...(reason ? { reason } : {}) }
}

export class CloudApprovalBroker {
  private readonly pending = new Map<string, PendingEntry>()

  constructor(private readonly deps: CloudApprovalBrokerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private effectiveTimeoutMs(): number {
    const raw = this.deps.timeoutMs ?? CLOUD_APPROVAL_TIMEOUT_MS
    return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(raw)))
  }

  listPending(): CloudPendingApproval[] {
    return [...this.pending.values()].map((entry) => ({ ...entry.approval }))
  }

  listPolicies(): CloudToolApprovalPolicyRecord[] {
    return this.deps.store.listToolApprovalPolicies()
  }

  setPolicy(toolName: string, policy: CloudToolApprovalPolicy): CloudToolApprovalPolicyRecord {
    const cleaned = toolName.trim()
    return this.deps.store.upsertToolApprovalPolicy(cleaned, policy, this.now())
  }

  deletePolicy(toolName: string): boolean {
    return this.deps.store.deleteToolApprovalPolicy(toolName.trim())
  }

  /** 解析指定工具当前应采取的审批策略：allow / ask / deny */
  resolvePolicy(toolName: string): CloudToolApprovalPolicy {
    if (this.deps.isAlwaysAskBuiltinTool?.(toolName)) {
      return 'ask'
    }
    if (this.deps.isBuiltinAllowedTool(toolName)) {
      return 'allow'
    }
    if (isMcpToolName(toolName)) {
      const override = this.deps.store.getToolApprovalPolicy(toolName)
      if (override) return override.policy
      const info = this.deps.getMcpToolInfo(toolName)
      return info?.readOnly === true ? 'allow' : 'ask'
    }
    return 'deny'
  }

  /** 发起审批并广播至所有已连接客户端；超时 / 中止 / 关闭均按 fail-closed 拒绝 */
  request(
    toolName: string,
    toolCallId: string,
    args: unknown,
    signal?: AbortSignal,
    roleId?: string,
    prepared?: Extract<CloudPreparedApproval, { ok: true }> | null
  ): Promise<CloudApprovalDecision> {
    if (signal?.aborted) {
      return Promise.resolve({ action: 'deny', reason: 'Tool call was aborted.' })
    }

    const now = this.now()
    const timeoutMs = this.effectiveTimeoutMs()
    const requestId = `cappr-${now.toString(36)}-${randomBytes(4).toString('hex')}`
    const info = isMcpToolName(toolName) ? this.deps.getMcpToolInfo(toolName) : null
    const details = prepared ? null : buildApprovalDetails(toolName, args)
    const summary = prepared
      ? sanitizeApprovalText(prepared.summary).slice(0, 600)
      : sanitizeApprovalText(summarizeToolArgs(toolName, args)).slice(0, 600)
    const argsPreview = prepared ? prepared.argsPreview : details?.preview
    const destructive = prepared ? prepared.destructive === true : info?.destructive === true
    const onceOnly =
      prepared?.onceOnly === true || this.deps.isAlwaysAskBuiltinTool?.(toolName) === true
    const rawToolName = prepared?.rawToolName
      ? sanitizeApprovalText(prepared.rawToolName)
      : info?.name
        ? sanitizeApprovalText(info.name)
        : undefined
    const serverName = prepared?.serverName
      ? sanitizeApprovalText(prepared.serverName)
      : info?.serverName
        ? sanitizeApprovalText(info.serverName)
        : undefined

    const approval: CloudPendingApproval = {
      requestId,
      ...(roleId ? { roleId } : {}),
      toolCallId,
      toolName,
      ...(info?.serverId ? { serverId: info.serverId } : {}),
      ...(serverName ? { serverName } : {}),
      ...(rawToolName ? { rawToolName } : {}),
      ...(destructive ? { destructive: true } : {}),
      ...(onceOnly ? { onceOnly: true } : {}),
      summary,
      ...(argsPreview ? { argsPreview } : {}),
      createdAt: now,
      expiresAt: now + timeoutMs,
    }

    return new Promise<CloudApprovalDecision>((resolve) => {
      let settled = false
      const settle = (decision: CloudApprovalDecision, emitResolved = true) => {
        if (settled) return
        settled = true
        const entry = this.pending.get(requestId)
        if (entry) {
          this.pending.delete(requestId)
          clearTimeout(entry.timer)
        }
        signal?.removeEventListener('abort', onAbort)
        // onceOnly 工具禁止永久信任：即使客户端伪造 allow-tool 也强制降级为单次允许且绝不写策略表
        const effectiveAction: CloudToolApprovalAction =
          onceOnly && decision.action === 'allow-tool' ? 'allow-once' : decision.action
        const effectiveDecision: CloudApprovalDecision =
          effectiveAction === decision.action
            ? decision
            : { ...decision, action: effectiveAction }
        if (effectiveAction === 'allow-tool' && !onceOnly) {
          try {
            this.deps.store.upsertToolApprovalPolicy(toolName, 'allow', this.now())
          } catch (error) {
            this.deps.logger.warn('[cloud] failed to persist tool approval policy:', error)
          }
        }
        if (emitResolved) {
          this.deps.hub.publish({
            type: 'approval_resolved',
            requestId,
            toolName,
            action: effectiveAction,
            ...(effectiveDecision.reason ? { reason: effectiveDecision.reason } : {}),
            at: this.now(),
          })
        }
        resolve(effectiveDecision)
      }

      const onAbort = () => {
        settle({ action: 'deny', reason: 'Tool call was aborted.' })
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        settle({ action: 'deny', reason: 'The approval request timed out.' })
      }, timeoutMs)
      timer.unref?.()

      this.pending.set(requestId, { approval, resolve: (d) => settle(d), timer })
      this.deps.logger.info(
        `[cloud] approval requested: ${requestId} (${toolName}${destructive ? ', destructive' : ''}${onceOnly ? ', once-only' : ''})`
      )
      this.deps.hub.publish({ type: 'approval_request', approval })
    })
  }

  /** 客户端（WS 或 REST）响应指定审批；重复或已过期返回 false */
  respond(requestId: string, decision: CloudApprovalDecision): boolean {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    this.deps.logger.info(`[cloud] approval resolved: ${requestId} -> ${decision.action}`)
    entry.resolve(decision)
    return true
  }

  /** 中止指定角色的全部待决审批（角色归档或删除时 fail-closed 拒绝） */
  cancelByRole(roleId: string, reason = 'Role was archived or deleted.'): number {
    const clean = roleId.trim()
    if (!clean) return 0
    let count = 0
    for (const entry of [...this.pending.values()]) {
      const owner = entry.approval.roleId?.trim() || 'default'
      if (owner === clean) {
        entry.resolve({ action: 'deny', reason })
        count += 1
      }
    }
    return count
  }

  /** 中止全部待决审批（服务停机或运行时重载） */
  dispose(reason = 'Cloud agent runtime was reloaded or shut down.'): void {
    for (const entry of [...this.pending.values()]) {
      entry.resolve({ action: 'deny', reason })
    }
  }

  /** 构造注册到云端角色会话的 Pi SDK `tool_call` 拦截扩展 */
  createExtension(roleId?: string): ExtensionFactory {
    return (pi) => {
      let turnInteractiveOverride: boolean | null = null

      pi.on('message_start', (event: unknown) => {
        const msg = (event as { message?: { role?: unknown; customType?: unknown } } | undefined)
          ?.message
        if (!msg) return
        if (msg.role === 'user') {
          turnInteractiveOverride = true
          this.deps.onInteractiveTurnChange?.(roleId, true)
        } else if (
          msg.role === 'custom' &&
          typeof msg.customType === 'string' &&
          NON_INTERACTIVE_CUSTOM_TYPES.has(msg.customType)
        ) {
          turnInteractiveOverride = false
          this.deps.onInteractiveTurnChange?.(roleId, false)
        }
      })

      pi.on('agent_settled', () => {
        turnInteractiveOverride = null
      })

      pi.on('tool_call', async (event: unknown, ctx?: { cwd?: string; signal?: AbortSignal }) => {
        try {
          const ev = (event ?? {}) as {
            toolName?: unknown
            toolCallId?: unknown
            input?: unknown
            args?: unknown
          }
          const signal = ctx?.signal
          if (signal?.aborted) {
            return { block: true, reason: 'Tool call was aborted.' }
          }
          const toolName = String(ev.toolName ?? '')
          const policy = this.resolvePolicy(toolName)
          if (policy === 'allow') return undefined
          if (policy === 'deny') {
            this.deps.logger.info(`[cloud] blocked tool by approval policy: ${toolName}`)
            return {
              block: true,
              reason: `Tool "${toolName}" is blocked by the cloud approval policy.`,
            }
          }

          // 非交互轮次（含用户轮次结束后立即衔接的 followUp 定时/后台事件）绝不挂起等待人工审批
          const interactive =
            turnInteractiveOverride !== null
              ? turnInteractiveOverride
              : this.deps.isInteractiveTurn(roleId)
          if (!interactive) {
            this.deps.logger.info(
              `[cloud] blocked tool in non-interactive turn (requires approval): ${toolName}`
            )
            return {
              block: true,
              reason: `Tool "${toolName}" requires interactive user approval and cannot execute autonomously during a background or scheduled turn. Summarize the proposed action for the user so they can confirm it in chat.`,
            }
          }

          const toolCallId = String(ev.toolCallId ?? '')
          const toolArgs = ev.input ?? ev.args ?? {}
          let prepared: Extract<CloudPreparedApproval, { ok: true }> | null = null
          if (this.deps.prepareApproval) {
            const candidate = await this.deps.prepareApproval({
              toolName,
              toolCallId,
              args: toolArgs,
              roleId,
              ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
            })
            if (candidate && !candidate.ok) {
              return { block: true, reason: candidate.blockReason }
            }
            if (candidate && candidate.ok) {
              prepared = candidate
            }
          }

          this.deps.onApprovalWaitStart?.(roleId)
          let decision: CloudApprovalDecision
          try {
            decision = await this.request(
              toolName,
              toolCallId,
              toolArgs,
              signal,
              roleId,
              prepared
            )
          } finally {
            this.deps.onApprovalWaitEnd?.(roleId)
          }
          if (decision.action === 'allow-once' || decision.action === 'allow-tool') {
            return undefined
          }
          const reason = decision.reason?.trim()
          return {
            block: true,
            reason: reason
              ? `The user denied this tool call: ${reason}`
              : 'The user denied this tool call.',
          }
        } catch (error) {
          this.deps.logger.warn('[cloud] tool approval hook error (fail-closed):', error)
          return {
            block: true,
            reason: `Tool approval failed closed: ${error instanceof Error ? error.message : String(error)}`,
          }
        }
      })
    }
  }
}
