/**
 * Agent Manager（工作区级 Agent 运行时宿主）
 *
 * 负责协调工作区级模型运行时（`ModelRuntime` / `AgentCatalogService`）、
 * 会话仓储（`SessionRepository`）、标题服务（`AgentTitleService`）与各活跃会话的
 * `SessionController` 实例（并发创建去重、轮次边界工作树重建与资源回收）。
 */

import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createBashToolDefinition,
  type ExtensionFactory,
  type ResourceDiagnostic,
  type Skill,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { mkdir } from 'fs/promises'
import * as path from 'path'
import { AgentCatalogService, isPiOffline, normalizePiOfflineEnv } from './agent-catalog.js'
import {
  ABORT_GRACE_MS,
  APPROVAL_TIMEOUT_MS,
  INIT_TIMEOUT_MS,
  STALL_TIMEOUT_MS,
  consoleAgentLogger,
  effectiveLimits,
  normalizePathForCompare,
  sanitizeAgentShellEnv,
  thinkingLevelsOf,
  type SessionRuntime,
} from './agent-runtime-types.js'
import { AgentTitleService } from './agent-title-service.js'
import {
  normalizeSessionPermission,
  type ApprovalDecision,
  type ApprovalRequestPayload,
  type PermissionLevel,
  type SessionMode,
  type SessionPermission,
} from './approval-policy.js'
import { withTimeout, withTimeoutResult } from './async-utils.js'
import { ensureBashOnPath } from './environment.js'
import { validateChatImages, type ChatImageInput } from './images.js'
import { createMcpExtension } from './mcp-extension.js'
import { McpClientHost } from './mcp-host.js'
import type { McpServerConfig, McpServerStatus, McpToolInfo } from './mcp-types.js'
import { writeCompactionSettings, writeModelsConfig } from './model-config.js'
import {
  type PlanStatus,
  type PlanStep,
  type PlanStepStatus,
  type StructuredPlan,
} from './plan.js'
import { type ModelLimits } from './provider-presets.js'
import {
  SessionController,
  createSessionController,
  type SessionControllerDeps,
} from './session-controller.js'
import { type ExportLanguage } from './session-export.js'
import { SessionExtrasStore } from './session-extras.js'
import { SessionRepository } from './session-repository.js'
import { StallWatchdog } from './stall-watchdog.js'
import { summarizeToolArgs, summarizeToolResult } from './text-utils.js'
import type {
  AgentChatOptions,
  AgentChatResult,
  AgentConfig,
  AgentLogger,
  AgentMessage,
  AgentTraceEvent,
  ConversationBranchGroup,
  MessageContext,
  ModelCapabilityInfo,
  PromptTemplateInfo,
  SessionOpenResult,
  SessionSummary,
  SkillInfo,
  ToolResultMeta,
} from './types.js'

export type { PlanStep, PlanStepStatus, PlanStatus, StructuredPlan }
export { ABORT_GRACE_MS, APPROVAL_TIMEOUT_MS, STALL_TIMEOUT_MS, sanitizeAgentShellEnv }
export type {
  AgentChatOptions,
  AgentChatResult,
  AgentConfig,
  AgentExtensionToggles,
  AgentLogger,
  AgentMessage,
  AgentTraceEvent,
  AgentTracePart,
  AgentUsage,
  ConversationBranchGroup,
  FileEdit,
  MessageContext,
  MessageContextFile,
  MessageContextQuote,
  ModelCapabilityInfo,
  PromptTemplateInfo,
  SessionBeforeCompactInfo,
  SessionOpenResult,
  SessionSummary,
  SessionToolPolicy,
  SkillInfo,
  ToolResultMeta,
} from './types.js'
export type { SessionMode }

export type EphemeralPromptStepStatus = 'running' | 'done' | 'error' | 'blocked'

export interface AuxiliaryChatMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface EphemeralPromptStep {
  toolName: string
  argsPreview?: string
  status: EphemeralPromptStepStatus
  durationMs?: number
  startedAt: number
}

export interface EphemeralPromptProgress {
  currentTool?: string
  turnsCount: number
  toolCallsCount: number
  steps: EphemeralPromptStep[]
}

export interface EphemeralPromptOptions {
  prompt: string
  systemPrompt?: string
  /** 可选覆盖模型 ID（必须在当前已配置供应商下可用；不可用时静默回落全局默认模型） */
  modelId?: string
  /** 可选覆盖思考档位（模型支持时生效） */
  thinkingLevel?: string
  /** 严格允许暴露并执行的内置工具名白名单（子 Agent 不允许递归或写操作） */
  allowedToolNames: readonly string[]
  /** 是否同时注入当前已连接的只读 MCP 工具（仅 readOnly === true） */
  includeReadOnlyMcp?: boolean
  /** 当 includeReadOnlyMcp 为 true 时，可选按 serverId 白名单进一步收敛只读 MCP 工具 */
  allowedMcpServerIds?: readonly string[]
  /** 附加扩展工厂（如云端只读知识库/记忆/设备查询工具与 URL 守卫） */
  extensionFactories?: ExtensionFactory[]
  /** 覆盖联网扩展路径；未传时复用主配置 */
  webAccessExtensionPaths?: string[]
  /** 是否为后台子任务加载原生 Skills（默认 false 保持最小化；开启时需配合 allowedToolNames 包含 `read` 与沙盒守卫） */
  enableSkills?: boolean
  /** 覆盖子任务扫描的 Skill 目录路径；未传且 enableSkills=true 时复用主配置 `additionalSkillPaths` */
  additionalSkillPaths?: string[]
  /** 按目标角色过滤加载到后台子任务的原生 Skill */
  skillsFilter?: (skill: { name: string; filePath: string; baseDir: string }) => boolean
  /** 单次子任务最大 LLM 轮次（主预算，对齐 Claude Code `maxTurns` / OpenAI Agents SDK `max_turns`，默认 12） */
  maxTurns?: number
  /** 单次子任务最大工具调用安全上限（高阈值避免惩罚单轮并行工具调用，默认 40） */
  maxToolCalls?: number
  /** 单次子任务墙钟上限毫秒（默认 10 分钟；真正卡死由 stallTimeoutMs 提前中止） */
  timeoutMs?: number
  /** 无任何模型/工具进展的卡死看门狗超时毫秒（默认 120 秒；<=0 表示关闭） */
  stallTimeoutMs?: number
  /** 外部工具审批策略检查回调（deny / ask 工具绝不在只读子任务放行） */
  isToolPolicyAllowed?: (toolName: string) => { allowed: boolean; reason?: string }
  /** 中止信号触发后的强停宽限毫秒（默认 5000ms，防卡死工具忽略 AbortSignal 永久占槽） */
  abortGraceMs?: number
  /** 外部中止信号（用户停止或服务关闭） */
  signal?: AbortSignal
  /** 工具调用与步骤轨迹进度回调 */
  onProgress?: (progress: EphemeralPromptProgress) => void
}

export interface EphemeralPromptResult {
  success: boolean
  response?: string
  /** 超时/卡死/耗尽轮次时从已收集上下文中保留的降级部分成果，避免丢弃已有调研进展 */
  partialReport?: string
  turnsCount?: number
  toolCallsCount: number
  steps?: EphemeralPromptStep[]
  aborted?: boolean
  error?: string
}

const MAX_EPHEMERAL_STEPS = 60
const MAX_PARTIAL_REPORT_CHARS = 6_000
const MAX_PARTIAL_TOOL_EXCERPTS = 6
const MAX_PARTIAL_TOOL_EXCERPT_CHARS = 700

/** 从未正常收尾的子会话消息中提取已收集的部分结论与工具证据，避免超时后全盘作废 */
function extractPartialSubtaskReport(
  messages: ReadonlyArray<any>,
  steps: ReadonlyArray<EphemeralPromptStep>
): string | undefined {
  let lastSubstantiveAssistantText = ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role !== 'assistant') continue
    let text = ''
    if (typeof msg.content === 'string') {
      text = msg.content
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .filter((part: any) => part?.type === 'text')
        .map((part: any) => String(part.text ?? ''))
        .join('\n')
    }
    const trimmed = text.trim()
    if (trimmed.length >= 40) {
      lastSubstantiveAssistantText = trimmed
      break
    }
  }

  const toolExcerpts: string[] = []
  for (let i = messages.length - 1; i >= 0 && toolExcerpts.length < MAX_PARTIAL_TOOL_EXCERPTS; i -= 1) {
    const msg = messages[i]
    if (msg?.role !== 'toolResult' || msg?.isError) continue
    const raw = summarizeToolResult(msg, false)
    const cleaned = raw.trim()
    if (!cleaned || cleaned.length < 20) continue
    const snippet =
      cleaned.length > MAX_PARTIAL_TOOL_EXCERPT_CHARS
        ? `${cleaned.slice(0, MAX_PARTIAL_TOOL_EXCERPT_CHARS).trimEnd()}…`
        : cleaned
    const label = String(msg.toolName || 'tool')
    toolExcerpts.unshift(`- **${label}**: ${snippet}`)
  }

  if (!lastSubstantiveAssistantText && toolExcerpts.length === 0) return undefined

  const sections: string[] = [
    '## Partial Findings (Preserved Before Interruption)',
  ]
  if (steps.length > 0) {
    const doneSteps = steps.filter((s) => s.status === 'done').length
    const errorSteps = steps.filter((s) => s.status === 'error' || s.status === 'blocked').length
    sections.push(
      `> Recorded ${steps.length} step(s): ${doneSteps} completed, ${errorSteps} failed/blocked.`
    )
  }
  if (lastSubstantiveAssistantText) {
    sections.push('', '### Latest Draft / Notes', lastSubstantiveAssistantText)
  }
  if (toolExcerpts.length > 0) {
    sections.push('', '### Collected Tool Evidence Excerpts', ...toolExcerpts)
  }

  const combined = sections.join('\n').trim()
  return combined.length > MAX_PARTIAL_REPORT_CHARS
    ? `${combined.slice(0, MAX_PARTIAL_REPORT_CHARS).trimEnd()}…`
    : combined
}

export class AgentManager {
  private config: AgentConfig | null = null
  private logger: AgentLogger = consoleAgentLogger
  private modelRuntime: ModelRuntime | null = null
  private agentDir = ''
  private extrasStore: SessionExtrasStore | null = null
  private sessionDir = ''
  private controllers = new Map<string, SessionController>()
  /** 与 `controllers` 1:1 同步的底层运行时索引，供标题服务与诊断访问 */
  private runtimes = new Map<string, SessionRuntime>()
  private lastSessionId: string | null = null
  private rebinding = new Set<string>()
  private rebindingPromises = new Map<string, Promise<boolean>>()
  private creatingControllers = new Map<string, Promise<SessionController>>()
  private disposingControllers = new Map<string, Promise<void>>()
  private deletedSessions = new Set<string>()
  private lastWebAccessVersion: string | null = null
  private seedPermissions = new Map<string, SessionPermission>()
  private mcpHost: McpClientHost | null = null
  private activeEphemeralAborts = new Set<AbortController>()
  /** 缓存同实例内后台子任务已扫描的原生技能，避免每次派生重复扫盘（重启运行时会建新实例自然失效） */
  private cachedEphemeralSkills = new Map<
    string,
    { skills: Skill[]; diagnostics: ResourceDiagnostic[] }
  >()
  private disposed = false

  private readonly catalogService = new AgentCatalogService({
    getConfig: () => this.config,
    getModelRuntime: () => this.modelRuntime,
    getLogger: () => this.logger,
  })

  private readonly titleService: AgentTitleService = new AgentTitleService({
    getConfig: () => this.config,
    getModelRuntime: () => this.modelRuntime,
    getLogger: () => this.logger,
    getSessionDir: () => this.sessionDir,
    getExtrasStore: () => this.extrasStore,
    getLiveRuntime: (id) => this.runtimes.get(id),
    isDeleted: (id) => this.deletedSessions.has(id),
    findSessionFile: (id): Promise<string | null> => this.repository.findSessionFile(id),
    resolveSessionModel: (runtime) => this.catalogService.resolveSessionModel(runtime),
    persistExtras: (runtime) => {
      this.controllers.get(runtime.id)?.persistExtras()
    },
  })

  private readonly repository: SessionRepository = new SessionRepository({
    getConfig: () => this.config,
    getSessionDir: () => this.sessionDir,
    getExtrasStore: () => this.extrasStore,
    getLogger: () => this.logger,
    getSettledTitle: (id): string | undefined => this.titleService.getSettled(id),
  })

  private controllerDeps(): SessionControllerDeps {
    return {
      getConfig: () => this.config,
      getLogger: () => this.logger,
      saveExtras: (sessionId, extras) => this.repository.saveExtras(sessionId, extras),
      resolveSessionModel: (runtime) => this.catalogService.resolveSessionModel(runtime),
      outputLimit: (runtime) => this.catalogService.outputLimit(runtime),
      getSummaryTitle: (runtime) =>
        this.titleService.sessionTitle(runtime) ?? this.titleService.recordFirstUserText(runtime),
      settleSessionTitle: (runtime, title) => this.titleService.settleSessionTitle(runtime, title),
      maybeGenerateTitle: (runtime) => this.titleService.maybeGenerateTitle(runtime),
      deriveMessages: (runtime) => this.repository.deriveSessionMessages(runtime),
      timelineMessages: (sessionManager) => this.repository.timelineMessages(sessionManager),
      isCurrentController: (controller) => this.controllers.get(controller.id) === controller,
      onPendingRootReady: (controller) => {
        void this.applyPendingRoot(controller)
      },
      onAgentSettled: (sessionId) => {
        this.config?.onAgentSettled?.(sessionId)
      },
      onHardStop: (controller) => this.resetControllerAfterHardStop(controller),
      getMcpHost: () => this.mcpHost,
    }
  }

  /** 向宿主请求审批（委托给对应会话控制器以暂停活跃看门狗，无通道或超时均 fail-closed 拒绝） */
  async requestToolApproval(request: ApprovalRequestPayload): Promise<ApprovalDecision> {
    const controller = this.controllers.get(request.sessionId)
    if (controller) return controller.requestToolApproval(request)
    const handler = this.config?.requestApproval
    if (!handler) {
      return { action: 'deny', reason: 'No approval channel is available in this environment.' }
    }
    try {
      return await withTimeout(handler(request), APPROVAL_TIMEOUT_MS, 'Tool approval')
    } catch (error) {
      this.logger.warn('[Agent Manager] Approval failed or timed out:', error)
      return { action: 'deny', reason: 'The approval request timed out.' }
    }
  }

  /** 统一捕获单会话控制器获取与执行异常，返回标准 `{ success, error }` 形态 */
  private async withController<T extends { success: boolean; error?: string }>(
    sessionId: string,
    fn: (controller: SessionController) => T | Promise<T>
  ): Promise<T> {
    try {
      const controller = await this.ensureController(sessionId)
      return await fn(controller)
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      } as T
    }
  }

  /** 初始化共享运行时（models.json / ModelRuntime / 环境租约），并打开最近会话 */
  async initialize(config: AgentConfig): Promise<{ success: boolean; error?: string }> {
    let initialized = false
    this.disposed = false
    this.logger = config.logger ?? consoleAgentLogger
    try {
      await this.disposeAllControllers()
      await this.disposeMcpHost()
      this.lastWebAccessVersion = null
      this.config = config
      const { providerId, modelId, overrides } = config.apiConfig

      this.logger.info('[Agent Manager] Initializing agent...')
      this.logger.info('[Agent Manager] Workspace:', config.workspaceDir)
      this.logger.info('[Agent Manager] Provider:', providerId)
      this.logger.info('[Agent Manager] Model:', modelId)

      this.agentDir = config.agentDir || path.join(config.workspaceDir, '.pi-workbench', 'agent')
      this.extrasStore = new SessionExtrasStore(path.join(this.agentDir, 'session-extras'))
      const modelsPath = await writeModelsConfig(this.agentDir, { providerId, overrides })
      ensureBashOnPath(this.logger)

      this.catalogService.resetSnapshot()
      normalizePiOfflineEnv()
      this.modelRuntime = await withTimeout(
        ModelRuntime.create({
          modelsPath,
          credentials: config.credentials,
          modelsStore: config.modelsStore,
          refreshOnCreate: false,
          allowModelNetwork: false,
        }),
        INIT_TIMEOUT_MS,
        'Agent model runtime'
      )

      if (typeof this.modelRuntime.refresh === 'function') {
        await this.modelRuntime.refresh({ allowNetwork: false, providers: [providerId] })
      }
      await this.catalogService.syncRemoteCatalogSnapshot(providerId)

      const providerModels = this.catalogService
        .catalogModels()
        .map((entry) => ({ id: entry.id, contextWindow: effectiveLimits(entry).contextWindow }))
        .filter((entry) => entry.contextWindow > 0)
      if (providerModels.length > 0) {
        await writeCompactionSettings(this.agentDir, providerId, providerModels)
      }

      const model = this.catalogService.resolveActiveModel()
      if (!model) {
        throw new Error(
          `Provider "${providerId}" has no available model. Pick another provider in Settings.`
        )
      }

      if (config.allowModelNetwork && !isPiOffline()) void this.refreshCatalog()

      await this.initializeMcpHost(config)

      this.sessionDir = path.join(this.agentDir, 'sessions')
      const sessionManager = SessionManager.continueRecent(config.workspaceDir, this.sessionDir)
      const controller = await this.createController(sessionManager)
      this.lastSessionId = controller.id

      this.logger.info('[Agent Manager] Agent initialized successfully')
      this.logger.info('[Agent Manager] Using model:', `${model.provider}/${model.id}`)
      this.logger.info(
        '[Agent Manager] Session file:',
        sessionManager.getSessionFile() ?? '(new, not persisted yet)'
      )

      initialized = true
      return { success: true }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      this.logger.error('[Agent Manager] Initialization failed:', errorMessage)
      this.logger.error('[Agent Manager] Stack:', error instanceof Error ? error.stack : '')
      return { success: false, error: `Failed to initialize agent: ${errorMessage}` }
    } finally {
      if (!initialized) {
        this.controllers.clear()
        this.runtimes.clear()
        this.modelRuntime = null
        void this.disposeMcpHost()
      }
    }
  }

  private async requestWorktreeSwitch(sessionId: string, target: string, base?: string) {
    if (!this.config?.onWorktreeSwitch) {
      return { success: false, error: 'Worktree switching is unavailable.' }
    }
    try {
      return await this.config.onWorktreeSwitch(sessionId, target, base)
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async createController(sessionManager: SessionManager): Promise<SessionController> {
    const config = this.config
    const modelRuntime = this.modelRuntime
    if (!config || !modelRuntime) throw new Error('Agent not initialized.')

    const id = sessionManager.getSessionId()
    const existing = this.controllers.get(id)
    if (existing) return existing

    const model = this.catalogService.resolveSessionInitialModel(sessionManager)
    if (!model) throw new Error('Selected model is unavailable.')

    const controller = await createSessionController({
      config,
      agentDir: this.agentDir,
      modelRuntime,
      model,
      sessionManager,
      logger: this.logger,
      mcpHost: this.mcpHost,
      loadExtras: (sessionId) => this.repository.loadExtrasWithStatus(sessionId),
      takeSeedPermission: (sessionId) => {
        const seed = this.seedPermissions.get(sessionId)
        this.seedPermissions.delete(sessionId)
        return seed
      },
      onTitleRestored: (sessionId, title) => this.titleService.setSettled(sessionId, title),
      getLastWebAccessVersion: () => this.lastWebAccessVersion,
      setLastWebAccessVersion: (version) => {
        this.lastWebAccessVersion = version
      },
      isCancelled: () =>
        this.disposed
          ? 'Agent manager was disposed.'
          : this.deletedSessions.has(id)
            ? 'Session was deleted.'
            : null,
      onWorktreeSwitch: (sessionId, target, base) =>
        this.requestWorktreeSwitch(sessionId, target, base),
      controllerDeps: this.controllerDeps(),
    })

    const superseded = this.controllers.get(id)
    if (superseded && superseded !== controller) {
      await superseded.dispose({ skipAbort: true })
    }
    this.controllers.set(id, controller)
    this.runtimes.set(id, controller.runtime)
    return controller
  }

  private async disposeController(
    controller: SessionController,
    options?: { skipAbort?: boolean }
  ): Promise<void> {
    const id = controller.id
    // 必须先同步移出索引并登记 disposingControllers 屏障，否则并发 ensureController 会取到正在销毁的控制器
    if (this.controllers.get(id) === controller) this.controllers.delete(id)
    if (this.runtimes.get(id) === controller.runtime) this.runtimes.delete(id)
    if (this.lastSessionId === id) this.lastSessionId = null

    const prev = this.disposingControllers.get(id)
    const task = (async () => {
      if (prev) await prev.catch(() => undefined)
      await controller.dispose(options)
    })()
    this.disposingControllers.set(id, task)
    try {
      await task
    } finally {
      if (this.disposingControllers.get(id) === task) {
        this.disposingControllers.delete(id)
      }
    }
  }

  private async disposeAllControllers(): Promise<void> {
    for (const controller of [...this.controllers.values()]) {
      await this.disposeController(controller)
    }
    this.controllers.clear()
    this.runtimes.clear()
    this.lastSessionId = null
  }

  private trackControllerCreation(
    sessionId: string,
    factory: () => Promise<SessionController>
  ): Promise<SessionController> {
    const existing = this.controllers.get(sessionId)
    if (existing && !existing.isDisposed()) return Promise.resolve(existing)
    const inflight = this.creatingControllers.get(sessionId)
    if (inflight) return inflight

    const creation = (async () => {
      const disposing = this.disposingControllers.get(sessionId)
      if (disposing) await disposing.catch(() => undefined)
      const afterDispose = this.controllers.get(sessionId)
      if (afterDispose && !afterDispose.isDisposed()) return afterDispose
      return await factory()
    })()
    this.creatingControllers.set(sessionId, creation)
    const cleanup = () => {
      if (this.creatingControllers.get(sessionId) === creation) {
        this.creatingControllers.delete(sessionId)
      }
    }
    void creation.then(cleanup, cleanup)
    return creation
  }

  private async ensureController(
    sessionId: string,
    preferredSessionDir?: string
  ): Promise<SessionController> {
    const rebinding = this.rebindingPromises.get(sessionId)
    if (rebinding) await rebinding.catch(() => undefined)
    return this.trackControllerCreation(sessionId, async () => {
      const config = this.config
      if (!config) throw new Error('Agent not initialized.')
      const root = config.resolveSessionRoot?.(sessionId) ?? config.workspaceDir
      const targetSessionDir = this.repository.resolveSessionDir(sessionId, preferredSessionDir)
      const file = await this.repository.findSessionFile(sessionId, root, targetSessionDir)
      if (!file) throw new Error('Session not found.')
      const manager = SessionManager.open(file, targetSessionDir, root)
      return await this.createController(manager)
    })
  }

  /** 在轮次边界应用待切换的工作树，保持 sessionId 与常驻 trace 订阅不变，失败时回退旧根 */
  private async applyPendingRoot(controller: SessionController): Promise<boolean> {
    if (this.disposed) return false
    const pending = controller.peekPendingRoot()
    if (!pending) return false
    if (this.controllers.get(controller.id) !== controller) return false
    if (this.rebinding.has(controller.id) || controller.isBusy()) return false

    const id = controller.id
    const oldRoot = controller.runtime.sessionManager.getCwd()
    if (normalizePathForCompare(oldRoot) === normalizePathForCompare(pending.root)) {
      controller.clearPendingRoot()
      return true
    }

    // 必须在首个 await 前同步加锁并登记 rebindingPromises，防止排队中的 chat() 在间隙启动并被中途 dispose
    this.rebinding.add(id)
    controller.consumePendingRoot()
    const pendingTitle = controller.runtime.pendingTitle
    const sessionName = controller.runtime.sessionManager.getSessionName()
    const preservedSinks = [...controller.runtime.traceSinks]

    const task = (async (): Promise<boolean> => {
      let file: string | null = null
      try {
        file = await this.repository.resolvePersistedSessionFile(
          controller.runtime.sessionManager,
          id
        )
        await this.disposeController(controller)
        const manager = this.repository.openManagerForRoot(id, file, pending.root)
        if (manager.getSessionId() !== id) {
          throw new Error(
            `Session id changed while switching worktrees (${id} -> ${manager.getSessionId()}).`
          )
        }
        const next = await this.createController(manager)
        for (const sink of preservedSinks) next.runtime.traceSinks.add(sink)
        this.carrySessionIdentity(next.runtime, file, pendingTitle, sessionName)
        this.lastSessionId = next.id
        this.config?.onSessionRootChanged?.(next.id, pending.root)
        this.logger.info(`[Agent Manager] Session ${next.id} switched to worktree: ${pending.root}`)
        return true
      } catch (error) {
        if (this.disposed) return false
        this.logger.error('[Agent Manager] Failed to apply worktree switch:', error)
        try {
          const manager = this.repository.openManagerForRoot(id, file, oldRoot)
          const restored = await this.createController(manager)
          for (const sink of preservedSinks) restored.runtime.traceSinks.add(sink)
          this.carrySessionIdentity(restored.runtime, file, pendingTitle, sessionName)
          this.lastSessionId = restored.id
          this.config?.onSessionRootChanged?.(restored.id, oldRoot)
        } catch (restoreError) {
          this.logger.error('[Agent Manager] Failed to restore previous worktree:', restoreError)
        }
        return false
      } finally {
        this.rebinding.delete(id)
      }
    })()

    this.rebindingPromises.set(id, task)
    const cleanupRebind = () => {
      if (this.rebindingPromises.get(id) === task) this.rebindingPromises.delete(id)
    }
    void task.then(cleanupRebind, cleanupRebind)
    return task
  }

  private carrySessionIdentity(
    runtime: SessionRuntime,
    persistedFile: string | null,
    pendingTitle: string | null,
    sessionName: string | undefined
  ): void {
    if (pendingTitle) runtime.pendingTitle = pendingTitle
    else if (!persistedFile && sessionName && !runtime.sessionManager.getSessionName()) {
      runtime.sessionManager.appendSessionInfo(sessionName)
    }
    if (pendingTitle) this.titleService.setSettled(runtime.id, pendingTitle)
    else if (sessionName) this.titleService.settleSessionTitle(runtime, sessionName)
  }

  private async resetControllerAfterHardStop(controller: SessionController): Promise<void> {
    const id = controller.id
    const root = controller.runtime.sessionManager.getCwd()
    const preservedSinks = [...controller.runtime.traceSinks]
    await this.disposeController(controller, { skipAbort: true })
    if (!this.config || this.disposed || this.deletedSessions.has(id)) return
    try {
      const next = await this.trackControllerCreation(id, async () => {
        const file = await this.repository.findSessionFile(id, root)
        return await this.createController(this.repository.openManagerForRoot(id, file, root))
      })
      for (const sink of preservedSinks) next.runtime.traceSinks.add(sink)
      this.lastSessionId = next.id
    } catch (error) {
      this.logger.error('[Agent Manager] Failed to reinitialize after hard stop:', error)
    }
  }

  // ---------------------------------------------------------------------------
  // 会话生命周期 API
  // ---------------------------------------------------------------------------

  async openSession(
    sessionId?: string,
    options?: { sessionDir?: string }
  ): Promise<SessionOpenResult> {
    try {
      if (!this.modelRuntime || !this.config) {
        return { success: false, error: 'Agent not initialized.' }
      }
      let controller: SessionController
      if (sessionId) {
        controller = await this.ensureController(sessionId, options?.sessionDir)
      } else if (!options?.sessionDir && this.lastSessionId && this.controllers.has(this.lastSessionId)) {
        controller = this.controllers.get(this.lastSessionId)!
      } else {
        const targetSessionDir = options?.sessionDir?.trim()
          ? path.resolve(options.sessionDir)
          : this.sessionDir
        if (options?.sessionDir?.trim()) {
          await mkdir(targetSessionDir, { recursive: true })
        }
        const manager = SessionManager.continueRecent(this.config.workspaceDir, targetSessionDir)
        const recentId = manager.getSessionId()
        const rebinding = this.rebindingPromises.get(recentId)
        if (rebinding) await rebinding.catch(() => undefined)
        controller = await this.trackControllerCreation(recentId, () =>
          this.createController(manager)
        )
      }
      this.lastSessionId = controller.id
      return { success: true, session: controller.getSummary(), history: controller.getMessages() }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async createSession(
    root?: string,
    options?: { permission?: SessionPermission; sessionDir?: string; sessionId?: string }
  ): Promise<SessionOpenResult> {
    try {
      if (!this.modelRuntime || !this.config) {
        return { success: false, error: 'Agent not initialized.' }
      }
      const targetRoot =
        typeof root === 'string' && root.trim() ? path.resolve(root) : this.config.workspaceDir
      const targetSessionDir = options?.sessionDir?.trim()
        ? path.resolve(options.sessionDir)
        : this.sessionDir
      if (options?.sessionDir?.trim()) {
        await mkdir(targetSessionDir, { recursive: true })
      }
      const manager = options?.sessionId?.trim()
        ? SessionManager.create(targetRoot, targetSessionDir, { id: options.sessionId.trim() })
        : SessionManager.create(targetRoot, targetSessionDir)
      if (options?.permission) {
        this.seedPermissions.set(
          manager.getSessionId(),
          normalizeSessionPermission(options.permission)
        )
      }
      const controller = await this.createController(manager)
      this.lastSessionId = controller.id
      return { success: true, session: controller.getSummary(), history: [] }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async listSessions(): Promise<SessionSummary[]> {
    return this.repository.listSessions(
      [...this.controllers.values()].map((controller) => controller.getSummary())
    )
  }

  async closeSession(sessionId: string): Promise<void> {
    const controller = this.controllers.get(sessionId)
    if (controller) await this.disposeController(controller)
  }

  async renameSession(
    sessionId: string,
    name: string
  ): Promise<{ success: boolean; error?: string }> {
    const title = name.trim().slice(0, 80)
    if (!title) return { success: false, error: 'Session name cannot be empty.' }
    try {
      const controller = this.controllers.get(sessionId)
      const current = controller
        ? this.titleService.sessionTitle(controller.runtime)
        : this.titleService.getSettled(sessionId) ?? null
      if (current === title) {
        this.titleService.setSettled(sessionId, title)
        return { success: true }
      }
      if (controller) {
        controller.runtime.pendingTitle = title
        if (controller.runtime.sessionManager.isPersisted()) {
          controller.runtime.sessionManager.appendSessionInfo(title)
          controller.runtime.pendingTitle = null
        }
        this.titleService.settleSessionTitle(controller.runtime, title)
        controller.runtime.updatedAt = Date.now()
        return { success: true }
      }
      const res = await this.repository.renameSessionOnDisk(sessionId, title)
      if (!res.success) return res
      this.titleService.setSettled(sessionId, title)
      void this.titleService.saveSessionTitleExtra(sessionId, title)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async deleteSession(sessionId: string): Promise<{ success: boolean; error?: string }> {
    const hadLocalRuntime =
      this.controllers.has(sessionId) || this.creatingControllers.has(sessionId)
    return this.repository.deleteSessionFiles(sessionId, {
      hadLocalRuntime,
      onBeforeCleanup: async () => {
        this.deletedSessions.add(sessionId)
        if (this.deletedSessions.size > 500) {
          const oldest = this.deletedSessions.values().next().value
          if (oldest !== undefined) this.deletedSessions.delete(oldest)
        }
        const inflight = this.creatingControllers.get(sessionId)
        if (inflight) await inflight.catch(() => undefined)
        await this.closeSession(sessionId)
        this.titleService.delete(sessionId)
        this.creatingControllers.delete(sessionId)
        this.seedPermissions.delete(sessionId)
      },
    })
  }

  async requestSessionRoot(
    sessionId: string,
    root: string
  ): Promise<{ success: boolean; scheduled?: boolean; error?: string }> {
    const controller = this.controllers.get(sessionId)
    if (!controller) return { success: true }
    controller.schedulePendingRoot(root)
    if (controller.isBusy() || this.rebinding.has(sessionId)) {
      return { success: true, scheduled: true }
    }
    return (await this.applyPendingRoot(controller))
      ? { success: true }
      : { success: false, error: 'Failed to switch the session worktree.' }
  }

  // ---------------------------------------------------------------------------
  // 对话、控制与单会话委托
  // ---------------------------------------------------------------------------

  async chat(message: string, options?: AgentChatOptions): Promise<AgentChatResult>
  async chat(
    sessionId: string,
    message: string,
    options?: AgentChatOptions
  ): Promise<AgentChatResult>
  async chat(
    sessionIdOrMessage: string,
    messageOrOptions?: string | AgentChatOptions,
    maybeOptions?: AgentChatOptions
  ): Promise<AgentChatResult> {
    const hasSessionId = typeof messageOrOptions === 'string'
    const sessionId = hasSessionId ? sessionIdOrMessage : this.lastSessionId
    const message = hasSessionId ? (messageOrOptions as string) : sessionIdOrMessage
    const options = hasSessionId
      ? maybeOptions
      : (messageOrOptions as AgentChatOptions | undefined)

    // 先做图像附件前置校验，非法载荷在未初始化 / 打开会话前即快速失败
    const imageCheck = validateChatImages(options?.images)
    if (imageCheck.error) return { success: false, error: imageCheck.error }

    const targetId = sessionId ?? this.lastSessionId
    if (targetId) {
      const rebinding = this.rebindingPromises.get(targetId)
      if (rebinding) await rebinding.catch(() => undefined)
      const existingBeforeTurn = this.controllers.get(targetId)
      if (existingBeforeTurn?.hasPendingRoot() && !existingBeforeTurn.isBusy()) {
        await this.applyPendingRoot(existingBeforeTurn).catch(() => undefined)
      }
    }

    let controller =
      (sessionId ? this.controllers.get(sessionId) : null) ??
      (this.lastSessionId ? this.controllers.get(this.lastSessionId) : null) ??
      null
    if (!controller) {
      try {
        if (sessionId) {
          controller = await this.ensureController(sessionId)
        } else {
          const opened = await this.openSession()
          if (!opened.success) {
            return { success: false, error: opened.error || 'Agent not initialized.' }
          }
          controller = this.controllers.get(this.lastSessionId ?? '') ?? null
        }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
      if (!controller) {
        return { success: false, error: 'Agent not initialized. Please initialize first.' }
      }
    }

    this.lastSessionId = controller.id
    return controller.chat(message, options)
  }

  async steer(
    sessionId: string,
    message: string,
    images?: Array<{ data: string; mimeType: string }>
  ): Promise<{ success: boolean; error?: string }> {
    const imageCheck = validateChatImages(images)
    if (imageCheck.error) return { success: false, error: imageCheck.error }
    if (!message.trim() && imageCheck.images.length === 0) {
      return { success: false, error: 'Message is empty.' }
    }
    return this.withController(sessionId, (c) => c.steer(message, images))
  }

  async abort(sessionId?: string): Promise<void> {
    const targets = sessionId
      ? [this.controllers.get(sessionId)].filter((c): c is SessionController => Boolean(c))
      : [...this.controllers.values()]
    for (const controller of targets) await controller.abort()
  }

  async subscribeTrace(
    sessionId: string,
    sink: (event: AgentTraceEvent) => void
  ): Promise<() => void> {
    return (await this.ensureController(sessionId)).subscribeTrace(sink)
  }

  /** 云端自定义审批扩展等待用户确认期间暂停空闲看门狗（防 180s 看门狗误杀 5 分钟审批） */
  pauseWatchdogForApproval(sessionId: string): void {
    this.controllers.get(sessionId)?.pauseWatchdogForApproval()
  }

  resumeWatchdogForApproval(sessionId: string): void {
    this.controllers.get(sessionId)?.resumeWatchdogForApproval()
  }

  isSessionBusy(sessionId?: string): boolean {
    const id = sessionId ?? this.lastSessionId
    return id ? (this.controllers.get(id)?.isBusy() ?? false) : false
  }

  hasRunningSessions(): string[] {
    return [...this.controllers.values()].filter((c) => c.isBusy()).map((c) => c.id)
  }

  sendCustomMessage(
    sessionId: string,
    message: {
      customType: string
      content: string | Array<{ type: 'text'; text: string }>
      display?: boolean
      details?: unknown
    },
    options?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' }
  ) {
    if (!message.customType.trim()) {
      return Promise.resolve({ success: false, error: 'customType is required.' })
    }
    return this.withController(sessionId, (c) => c.sendCustomMessage(message, options))
  }

  getContextUsage(sessionId: string) {
    return this.withController(sessionId, (c) => c.getContextUsage())
  }

  compactContext(sessionId: string) {
    return this.withController(sessionId, (c) => c.compactContext())
  }

  rewindToLastUser(
    sessionId: string,
    newText?: string
  ): Promise<{
    success: boolean
    text?: string
    rawText?: string
    context?: MessageContext
    images?: ChatImageInput[]
    error?: string
  }> {
    return this.withController(sessionId, (c) => c.rewindToLastUser(newText))
  }

  listBranches(
    sessionId: string
  ): Promise<{ success: boolean; groups?: ConversationBranchGroup[]; error?: string }> {
    return this.withController(sessionId, (c) => c.listBranches())
  }

  switchBranch(
    sessionId: string,
    entryId: string
  ): Promise<{ success: boolean; history?: AgentMessage[]; error?: string }> {
    return this.withController(sessionId, (c) => c.switchBranch(entryId))
  }

  getPlan(
    sessionId: string
  ): Promise<{ success: boolean; plan?: StructuredPlan | null; error?: string }> {
    return this.withController(sessionId, (c) => c.getPlan())
  }

  approvePlan(
    sessionId: string,
    planId: string,
    targetMode: PermissionLevel
  ): Promise<{
    success: boolean
    plan?: StructuredPlan
    permission?: SessionPermission
    error?: string
  }> {
    if (targetMode !== 'ask' && targetMode !== 'auto') {
      return Promise.resolve({ success: false, error: 'Invalid execute mode.' })
    }
    return this.withController(sessionId, (c) => c.approvePlan(planId, targetMode))
  }

  rejectPlan(sessionId: string, planId: string) {
    return this.withController(sessionId, (c) => c.rejectPlan(planId))
  }

  getToolResultMeta(
    sessionId: string,
    toolCallId: string
  ): Promise<{ success: boolean; meta?: ToolResultMeta; error?: string }> {
    return this.withController(sessionId, (c) =>
      this.repository.getToolResultMeta(
        c.runtime.sessionManager,
        c.runtime.session.messages ?? [],
        toolCallId
      )
    )
  }

  readToolResultChunk(sessionId: string, toolCallId: string, offset = 0, limit = 65_536) {
    return this.withController(sessionId, (c) =>
      this.repository.readToolResultChunk(
        c.runtime.sessionManager,
        c.runtime.session.messages ?? [],
        toolCallId,
        offset,
        limit
      )
    )
  }

  getToolResultImage(sessionId: string, toolCallId: string, index = 0) {
    return this.withController(sessionId, (c) =>
      this.repository.getToolResultImage(
        c.runtime.sessionManager,
        c.runtime.session.messages ?? [],
        toolCallId,
        index
      )
    )
  }

  getToolResultText(sessionId: string, toolCallId: string) {
    return this.withController(sessionId, (c) =>
      this.repository.getToolResultText(
        c.runtime.sessionManager,
        c.runtime.session.messages ?? [],
        toolCallId
      )
    )
  }

  exportSessionMarkdown(sessionId: string, language: ExportLanguage = 'zh') {
    return this.withController(sessionId, (c) =>
      this.repository.exportMarkdown(
        c.runtime.sessionManager,
        c.getSummary().title || c.id,
        language
      )
    )
  }

  /**
   * 无副作用只读拉取会话历史：内存已有活跃控制器则直读，否则直读磁盘 JSONL，
   * 绝不创建新控制器、不触发配置重建、不挤占多角色 LRU 缓存。
   */
  async readSessionHistoryReadOnly(
    sessionId: string,
    options?: { sessionDir?: string; workspaceDir?: string }
  ): Promise<{ success: boolean; history?: AgentMessage[]; title?: string; error?: string }> {
    const controller = this.controllers.get(sessionId)
    if (controller) {
      return {
        success: true,
        history: controller.getMessages(),
        title: controller.getSummary().title || controller.id,
      }
    }
    return this.repository.readSessionHistoryFromDisk(sessionId, options)
  }

  /** 无副作用只读导出 Markdown：已加载直读内存，未加载/归档直读磁盘 JSONL */
  async exportSessionMarkdownReadOnly(
    sessionId: string,
    language: ExportLanguage = 'zh',
    options?: { sessionDir?: string; workspaceDir?: string }
  ): Promise<{ success: boolean; title?: string; content?: string; error?: string }> {
    const controller = this.controllers.get(sessionId)
    if (controller) {
      return this.repository.exportMarkdown(
        controller.runtime.sessionManager,
        controller.getSummary().title || controller.id,
        language
      )
    }
    return this.repository.exportSessionMarkdownFromDisk(sessionId, language, options)
  }

  exportSessionHtml(sessionId: string, language: ExportLanguage = 'zh') {
    return this.withController(sessionId, (c) =>
      this.repository.exportHtml(c.runtime.sessionManager, c.getSummary().title || c.id, language)
    )
  }

  getSessionJsonlPath(sessionId: string) {
    return this.withController(sessionId, (c) =>
      this.repository.getSessionJsonlPath(c.runtime.sessionManager, c.getSummary().title || c.id)
    )
  }

  getSessionStats(sessionId: string) {
    return this.withController(sessionId, (c) => c.getSessionStats())
  }

  getSessionSettings(sessionId: string) {
    return this.withController(sessionId, (c) => c.getSessionSettings())
  }

  setSessionPermission(sessionId: string, permission: unknown) {
    return this.withController(sessionId, (c) => c.setSessionPermission(permission))
  }

  async setSessionModel(
    sessionId: string,
    modelId: string
  ): Promise<{ success: boolean; error?: string }> {
    const providerId = this.config?.apiConfig.providerId
    if (!this.modelRuntime || !providerId) return { success: false, error: 'Agent not initialized.' }
    const model = this.modelRuntime.getModel(providerId, modelId)
    if (!model) return { success: false, error: `Model "${modelId}" is unavailable.` }
    return this.withController(sessionId, (c) => c.setSessionModel(model))
  }

  setSessionThinking(
    sessionId: string,
    level: string
  ): Promise<{ success: boolean; error?: string }> {
    const allowed = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    if (!allowed.includes(level)) {
      return Promise.resolve({ success: false, error: `Unknown thinking level "${level}".` })
    }
    return this.withController(sessionId, (c) => c.setSessionThinking(level))
  }

  /** 对已打开的活跃会话立即刷新按会话工具与 MCP 白名单策略（未打开的会话下次打开时自动应用） */
  applySessionToolPolicy(sessionId: string): { success: boolean; error?: string } {
    const controller = this.controllers.get(sessionId)
    if (!controller) return { success: true }
    controller.refreshToolPolicy()
    return { success: true }
  }

  listPromptResources(
    sessionId: string
  ): Promise<{
    success: boolean
    templates?: PromptTemplateInfo[]
    skills?: SkillInfo[]
    error?: string
  }> {
    return this.withController(sessionId, (c) => c.listPromptResources())
  }

  // ---------------------------------------------------------------------------
  // 模型目录与轻量辅助请求
  // ---------------------------------------------------------------------------

  getModelCapabilities(): Promise<{
    success: boolean
    models?: ModelCapabilityInfo[]
    selected?: string
    error?: string
  }> {
    return this.catalogService.getModelCapabilities()
  }

  getProviderCatalog(): Promise<{
    success: boolean
    providerId?: string
    models?: Array<{ id: string; name: string; limits: ModelLimits; reasoning: boolean }>
    error?: string
  }> {
    return this.catalogService.getProviderCatalog()
  }

  refreshCatalog(options: { force?: boolean } = {}): Promise<{
    success: boolean
    added: number
    removed: number
    checkedAt?: number
    error?: string
  }> {
    return this.catalogService.refreshCatalog(options)
  }

  /**
   * 复用当前已初始化的模型与凭证做一次轻量辅助请求（云端记忆抽取 / 梦境整理用）。
   * 走 SDK 原生 `completeSimple`，绝不另起请求层或碰明文 Key；默认失败返回 null，设 `throwOnError: true` 时透传异常。
   */
  async completeAuxiliaryPrompt(
    systemPrompt: string,
    userPrompt: string,
    options?: {
      maxTokens?: number
      timeoutMs?: number
      signal?: AbortSignal
      throwOnError?: boolean
    }
  ): Promise<string | null> {
    return this.completeAuxiliaryChat(
      systemPrompt,
      [{ role: 'user', text: userPrompt }],
      { ...options, temperature: 0.2 }
    )
  }

  /**
   * 复用当前已初始化的模型与凭证进行纯内存多轮轻量对话（无工具、不落盘；供云端角色向导等临时会话使用）。
   * 走 SDK 原生 `completeSimple`，绝不另起请求层或碰明文 Key；默认失败返回 null，设 `throwOnError: true` 时透传异常。
   */
  async completeAuxiliaryChat(
    systemPrompt: string,
    messages: ReadonlyArray<AuxiliaryChatMessage>,
    options?: {
      maxTokens?: number
      temperature?: number
      timeoutMs?: number
      signal?: AbortSignal
      throwOnError?: boolean
    }
  ): Promise<string | null> {
    const runtime = this.modelRuntime
    const config = this.config
    if (!runtime || !config) {
      if (options?.throwOnError) throw new Error('Agent runtime is not initialized')
      return null
    }
    if (options?.signal?.aborted) {
      if (options?.throwOnError) throw new Error('Auxiliary chat aborted')
      return null
    }
    const cleaned = messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text.trim().length > 0)
      .map((m) => ({ role: m.role, text: m.text }))
    if (cleaned.length === 0) return null
    const model =
      this.catalogService.resolveActiveModel() ??
      runtime.getModel(config.apiConfig.providerId as never, config.apiConfig.modelId as never)
    if (!model) {
      if (options?.throwOnError) throw new Error('No active model resolved for auxiliary chat')
      return null
    }
    const controller = new AbortController()
    const onExternalAbort = () => controller.abort()
    options?.signal?.addEventListener('abort', onExternalAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 60_000)
    timer.unref?.()
    try {
      const now = Date.now()
      const sdkMessages = cleaned.map((msg, idx) =>
        msg.role === 'user'
          ? ({
              role: 'user',
              content: [{ type: 'text', text: msg.text }],
              timestamp: now + idx,
            } as never)
          : ({
              role: 'assistant',
              content: [{ type: 'text', text: msg.text }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: 'stop',
              timestamp: now + idx,
            } as never)
      )
      const response = await runtime.completeSimple(
        model,
        {
          systemPrompt,
          messages: sdkMessages,
        },
        {
          maxTokens: options?.maxTokens ?? 1024,
          temperature: options?.temperature ?? 0.5,
          signal: controller.signal,
        }
      )
      const text = (response.content ?? [])
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('')
        .trim()
      return text || null
    } catch (error) {
      this.logger.warn('[Agent Manager] Auxiliary chat failed:', error)
      if (options?.throwOnError) throw error
      return null
    } finally {
      clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  // ---------------------------------------------------------------------------
  // MCP 服务器生命周期与状态查询
  // ---------------------------------------------------------------------------

  private createMcpHost(config: AgentConfig | null): McpClientHost {
    return new McpClientHost({
      logger: this.logger,
      defaultCwd: config?.mcpCwd ?? config?.workspaceDir,
      onChildPid: config?.onMcpChildPid,
      outputRedactor: config?.mcpOutputRedactor,
    })
  }

  /** 安全初始化 MCP 宿主：任何单台或配置加载错误仅告警，绝不阻断 AgentManager.initialize() */
  private async initializeMcpHost(config: AgentConfig): Promise<void> {
    if (!config.getMcpServers && (!config.mcpServers || config.mcpServers.length === 0)) {
      return
    }
    try {
      const servers = config.getMcpServers
        ? await config.getMcpServers()
        : (config.mcpServers ?? [])
      if (this.disposed || !Array.isArray(servers) || servers.length === 0) return
      this.mcpHost = this.createMcpHost(config)
      await this.mcpHost.syncServers(servers)
    } catch (error) {
      this.logger.warn('[Agent Manager] MCP initialization failed (continuing without MCP):', error)
    }
  }

  private async disposeMcpHost(): Promise<void> {
    const host = this.mcpHost
    this.mcpHost = null
    if (!host) return
    try {
      await host.dispose()
    } catch (error) {
      this.logger.warn('[Agent Manager] Failed to dispose MCP host:', error)
    }
  }

  getMcpStatuses(): McpServerStatus[] {
    return this.mcpHost?.getStatuses() ?? []
  }

  getMcpTools(): McpToolInfo[] {
    return this.mcpHost?.getTools() ?? []
  }

  getMcpToolInfo(qualifiedName: string): McpToolInfo | null {
    return this.mcpHost?.getToolInfo(qualifiedName) ?? null
  }

  isMcpReadOnlyTool(qualifiedName: string): boolean {
    return this.mcpHost?.isReadOnlyTool(qualifiedName) ?? false
  }

  getActiveEphemeralCount(): number {
    return this.activeEphemeralAborts.size
  }

  /**
   * 复用当前共享的 ModelRuntime 与 McpClientHost，在纯内存隔离会话（`SessionManager.inMemory()`）
   * 中运行一次受限子任务。不落盘主会话 JSONL、不污染主会话历史，并在结束时彻底释放会话。
   *
   * 成熟架构对齐（Anthropic Multi-Agent / Claude Code / OpenAI Agents SDK）：
   * - 以 `maxTurns`（LLM 轮次）为主预算而非惩罚单轮并行工具调用；
   * - 达到预算时绝不中途变更工具列表（保住 Prompt Cache 前缀），仅在 `tool_call` 返回收敛指令；
   * - 用 `StallWatchdog`（无进展卡死看门狗）与宽松墙钟上限分离控制，避免误杀健康深度调研；
   * - 记录独立步骤轨迹，并在超时/卡死/轮次耗尽时从已收集上下文提取 `partialReport` 优雅降级。
   */
  async runEphemeralPrompt(options: EphemeralPromptOptions): Promise<EphemeralPromptResult> {
    const runtime = this.modelRuntime
    const config = this.config
    if (this.disposed || !runtime || !config) {
      return { success: false, turnsCount: 0, toolCallsCount: 0, steps: [], error: 'Agent is not initialized.' }
    }
    const requestedModel = options.modelId?.trim()
      ? runtime.getModel(config.apiConfig.providerId as never, options.modelId.trim() as never)
      : undefined
    const model =
      requestedModel ??
      this.catalogService.resolveActiveModel() ??
      runtime.getModel(config.apiConfig.providerId as never, config.apiConfig.modelId as never)
    if (!model) {
      return { success: false, turnsCount: 0, toolCallsCount: 0, steps: [], error: 'Active model is unavailable.' }
    }

    const combined = new AbortController()
    this.activeEphemeralAborts.add(combined)
    let timedOut = false
    let stalled = false
    let budgetExhausted = false
    let stalledIdleSec = 0
    const timeoutMs = Math.max(5_000, options.timeoutMs ?? 10 * 60_000)
    const stallTimeoutMs =
      options.stallTimeoutMs === undefined ? 120_000 : Math.max(0, options.stallTimeoutMs)
    const timer = setTimeout(() => {
      timedOut = true
      combined.abort()
    }, timeoutMs)
    timer.unref?.()

    const onExternalAbort = () => combined.abort()
    if (options.signal) {
      if (options.signal.aborted) {
        combined.abort()
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    let turnsCount = 0
    let toolCallsCount = 0
    let blockedAfterBudgetCount = 0
    let budgetHitTurn: number | null = null
    const maxTurns = Math.max(1, options.maxTurns ?? 12)
    const maxToolCalls = Math.max(1, options.maxToolCalls ?? 40)
    const abortGraceMs = Math.max(200, options.abortGraceMs ?? 5_000)
    const steps: EphemeralPromptStep[] = []
    const runningStepIndexById = new Map<string, number>()
    const blockedCallIds = new Set<string>()
    const runningToolTimers = new Map<string, NodeJS.Timeout>()
    const runningToolNames = new Map<string, string>()

    const recordStep = (step: EphemeralPromptStep): number => {
      if (steps.length >= MAX_EPHEMERAL_STEPS) return -1
      steps.push(step)
      return steps.length - 1
    }

    const markBlockedStep = (callId: string, toolName: string, argsPreview?: string) => {
      if (callId) blockedCallIds.add(callId)
      const existingIdx = callId ? runningStepIndexById.get(callId) : undefined
      if (existingIdx !== undefined && steps[existingIdx]) {
        steps[existingIdx].status = 'blocked'
        steps[existingIdx].durationMs = Math.max(0, Date.now() - steps[existingIdx].startedAt)
        return
      }
      recordStep({
        toolName,
        ...(argsPreview ? { argsPreview } : {}),
        status: 'blocked',
        startedAt: Date.now(),
        durationMs: 0,
      })
    }

    const emitProgress = (currentTool?: string) => {
      try {
        options.onProgress?.({
          currentTool,
          turnsCount: Math.max(1, turnsCount),
          toolCallsCount,
          steps: steps.map((s) => ({ ...s })),
        })
      } catch {
        // ignore progress listener errors
      }
    }

    const clearAllToolTimers = () => {
      for (const handle of runningToolTimers.values()) clearTimeout(handle)
      runningToolTimers.clear()
    }

    const allowedSet = new Set<string>(options.allowedToolNames)
    const allowedMcpServerSet = Array.isArray(options.allowedMcpServerIds)
      ? new Set(options.allowedMcpServerIds)
      : null
    const readOnlyMcpNames: string[] = []
    if (options.includeReadOnlyMcp && this.mcpHost) {
      for (const tool of this.mcpHost.getTools()) {
        if (!tool.readOnly) continue
        if (allowedMcpServerSet && !allowedMcpServerSet.has(tool.serverId)) continue
        if (options.isToolPolicyAllowed && !options.isToolPolicyAllowed(tool.qualifiedName).allowed) {
          continue
        }
        allowedSet.add(tool.qualifiedName)
        readOnlyMcpNames.push(tool.qualifiedName)
      }
    }

    let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | null = null
    let detachSessionAbort: (() => void) | null = null
    let unsubscribeSession: (() => void) | null = null
    let watchdog: StallWatchdog | null = null

    const abortReason = (): string => {
      if (stalled) {
        return stalledIdleSec > 0
          ? `Subtask stalled with no progress for ${stalledIdleSec}s.`
          : 'Subtask stalled with no progress.'
      }
      if (budgetExhausted) {
        return `Subtask exhausted its turn budget (${maxTurns} turns) without finalizing.`
      }
      if (timedOut) return 'Subtask timed out.'
      return 'Subtask was cancelled.'
    }

    const buildAbortedResult = (): EphemeralPromptResult => {
      const userCancelled = Boolean(options.signal?.aborted) && !timedOut && !stalled && !budgetExhausted
      const partialReport =
        !userCancelled && session
          ? extractPartialSubtaskReport(session.messages ?? [], steps)
          : undefined
      return {
        success: false,
        ...(partialReport ? { partialReport } : {}),
        turnsCount,
        toolCallsCount,
        steps: steps.map((s) => ({ ...s })),
        aborted: true,
        error: abortReason(),
      }
    }

    try {
      if (combined.signal.aborted) {
        return buildAbortedResult()
      }

      const sessionManager = SessionManager.inMemory(config.workspaceDir)
      const settingsManager = SettingsManager.create(config.workspaceDir, this.agentDir, {
        projectTrusted: false,
      })

      const factories: ExtensionFactory[] = []
      if (options.systemPrompt?.trim()) {
        const extraSystem = options.systemPrompt.trim()
        factories.push((pi) => {
          pi.on('before_agent_start', (event: any) => ({
            systemPrompt: event?.systemPrompt
              ? `${String(event.systemPrompt)}\n\n${extraSystem}`
              : extraSystem,
          }))
        })
      }

      // 纵深防线：白名单校验 + 轮次/工具预算保缓存收口（绝不中途改写工具列表，保住 Prompt Cache）
      factories.push((pi) => {
        pi.on('tool_call', (event: any) => {
          const toolName = String(event?.toolName ?? '')
          const callId = String(event?.toolCallId ?? '')
          const argsPreview = summarizeToolArgs(toolName, event?.input ?? event?.args ?? {}) || undefined
          if (combined.signal.aborted) {
            markBlockedStep(callId, toolName, argsPreview)
            return { block: true, reason: 'Subtask was cancelled or timed out.' }
          }
          if (!allowedSet.has(toolName)) {
            markBlockedStep(callId, toolName, argsPreview)
            return {
              block: true,
              reason: `Tool "${toolName}" is not permitted inside a read-only background subtask.`,
            }
          }
          if (options.isToolPolicyAllowed) {
            const policyCheck = options.isToolPolicyAllowed(toolName)
            if (!policyCheck.allowed) {
              markBlockedStep(callId, toolName, argsPreview)
              return {
                block: true,
                reason:
                  policyCheck.reason ||
                  `Tool "${toolName}" is blocked by the tool approval policy inside a background subtask.`,
              }
            }
          }
          const currentTurn = Math.max(1, turnsCount)
          const hitTurnBudget = currentTurn >= maxTurns
          const hitToolBudget = toolCallsCount >= maxToolCalls
          if (hitTurnBudget || hitToolBudget) {
            markBlockedStep(callId, toolName, argsPreview)
            blockedAfterBudgetCount += 1
            if (budgetHitTurn === null) budgetHitTurn = currentTurn
            // 同轮并行工具调用批量拒绝但不误杀，给模型一整轮收口写最终报告；仅跨轮仍顽固调用或超硬上限时强停
            if (
              (hitTurnBudget && currentTurn > maxTurns) ||
              currentTurn > budgetHitTurn ||
              blockedAfterBudgetCount > 20
            ) {
              budgetExhausted = true
              combined.abort()
            }
            return {
              block: true,
              reason: hitTurnBudget
                ? `Background subtask reached the turn budget (${currentTurn}/${maxTurns}). Do NOT call any more tools; synthesize and present your complete final report now from the evidence already gathered.`
                : `Background subtask reached the maximum tool call budget (${maxToolCalls}). Summarize your findings now.`,
            }
          }
          toolCallsCount += 1
          return undefined
        })
      })

      if (readOnlyMcpNames.length > 0 && this.mcpHost) {
        factories.push(createMcpExtension(this.mcpHost))
      }
      for (const factory of options.extensionFactories ?? []) {
        factories.push(factory)
      }

      const webPaths = options.webAccessExtensionPaths ?? config.webAccessExtensionPaths
      const enableSkills = options.enableSkills === true
      const ephemeralSkillPaths = enableSkills
        ? (options.additionalSkillPaths ?? config.additionalSkillPaths)
        : undefined
      const ephemeralSkillsFilter = enableSkills ? options.skillsFilter : undefined
      const skillCacheKey =
        enableSkills && ephemeralSkillPaths?.length
          ? `${config.workspaceDir}\0${this.agentDir}\0${ephemeralSkillPaths.join('\0')}`
          : null
      const cachedSkills = skillCacheKey ? this.cachedEphemeralSkills.get(skillCacheKey) : undefined
      const filterAndSortSkills = (base: {
        skills: Skill[]
        diagnostics: ResourceDiagnostic[]
      }) => ({
        skills: (ephemeralSkillsFilter
          ? base.skills.filter((skill) =>
              ephemeralSkillsFilter({
                name: skill.name,
                filePath: skill.filePath,
                baseDir: skill.baseDir,
              })
            )
          : [...base.skills]
        ).sort((a, b) => a.name.localeCompare(b.name)),
        diagnostics: base.diagnostics,
      })

      const resourceLoader = new DefaultResourceLoader({
        cwd: config.workspaceDir,
        agentDir: this.agentDir,
        settingsManager,
        noExtensions: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        noSkills: !enableSkills || Boolean(cachedSkills),
        additionalExtensionPaths: webPaths?.length ? webPaths : undefined,
        additionalSkillPaths:
          enableSkills && !cachedSkills && ephemeralSkillPaths?.length
            ? ephemeralSkillPaths
            : undefined,
        skillsOverride: enableSkills
          ? (base) => {
              const source = cachedSkills ?? base
              if (skillCacheKey && !cachedSkills) {
                this.cachedEphemeralSkills.set(skillCacheKey, {
                  skills: [...base.skills],
                  diagnostics: [...base.diagnostics],
                })
              }
              return filterAndSortSkills(source)
            }
          : undefined,
        extensionFactories: factories,
      })
      await resourceLoader.reload()

      // 与主会话 SessionController 保持一致：直接使用 SDK 原生 bash（带通用敏感环境变量清洗），按 allowedToolNames 启停
      const sanitizeShellSpawn = <T extends { env: NodeJS.ProcessEnv }>(ctx: T): T => ({
        ...ctx,
        env: sanitizeAgentShellEnv(ctx.env),
      })
      const customTools: ToolDefinition<any, any>[] = [
        createBashToolDefinition(config.workspaceDir, {
          spawnHook: sanitizeShellSpawn,
        }) as unknown as ToolDefinition<any, any>,
      ]

      const sessionPromise = createAgentSession({
        cwd: config.workspaceDir,
        agentDir: this.agentDir,
        modelRuntime: runtime,
        model,
        sessionManager,
        settingsManager,
        resourceLoader,
        customTools,
      })
      const created = await withTimeoutResult(
        sessionPromise,
        INIT_TIMEOUT_MS,
        'Ephemeral subtask session creation',
        this.logger
      )
      if (!created) {
        void sessionPromise
          .then((late) => {
            try {
              late.session?.dispose()
            } catch {
              // ignore
            }
          })
          .catch(() => undefined)
        return {
          success: false,
          turnsCount,
          toolCallsCount,
          steps: [],
          error: `Subtask session creation timed out after ${INIT_TIMEOUT_MS}ms`,
        }
      }
      session = created.value.session

      if (typeof session.bindExtensions === 'function') {
        await session.bindExtensions({
          onError: (err) => {
            this.logger.warn(
              `[Agent Manager] Ephemeral extension error (${err.extensionPath}/${err.event}):`,
              err.error
            )
          },
        })
      }

      const registeredNames = session
        .getAllTools()
        .filter((tool) => tool.exposure !== 'hidden')
        .map((tool) => tool.name)
      const activeToolNames = registeredNames.filter((name) => allowedSet.has(name))
      session.setActiveToolsByName(activeToolNames)

      if (options.thinkingLevel?.trim()) {
        try {
          const supported = thinkingLevelsOf(model)
          const requested = options.thinkingLevel.trim()
          if (supported.includes(requested)) {
            session.setThinkingLevel(requested as any)
          }
        } catch {
          // 模型不支持思考档位时忽略
        }
      }

      const abortSession = () => {
        if (!session) return
        void Promise.resolve(session.abort()).catch(() => undefined)
      }
      if (combined.signal.aborted) {
        abortSession()
        return buildAbortedResult()
      }
      combined.signal.addEventListener('abort', abortSession, { once: true })
      detachSessionAbort = () => combined.signal.removeEventListener('abort', abortSession)

      if (stallTimeoutMs > 0) {
        watchdog = new StallWatchdog({
          timeoutMs: stallTimeoutMs,
          logger: this.logger,
          onStall: (idleMs) => {
            stalled = true
            stalledIdleSec = Math.round(idleMs / 1000)
            this.logger.warn(
              `[Agent Manager] Ephemeral subtask stalled for ${stalledIdleSec}s; aborting.`
            )
            combined.abort()
          },
        })
      }

      if (typeof session.subscribe === 'function') {
        const singleToolStallMs = stallTimeoutMs > 0 ? Math.max(90_000, stallTimeoutMs) : 0
        const armToolStallTimer = (callId: string, toolName: string) => {
          if (singleToolStallMs <= 0) return
          const existing = runningToolTimers.get(callId)
          if (existing) clearTimeout(existing)
          const toolTimer = setTimeout(() => {
            stalled = true
            stalledIdleSec = Math.round(singleToolStallMs / 1000)
            this.logger.warn(
              `[Agent Manager] Ephemeral subtask tool "${toolName}" stalled for ${stalledIdleSec}s; aborting.`
            )
            combined.abort()
          }, singleToolStallMs)
          toolTimer.unref?.()
          runningToolTimers.set(callId, toolTimer)
        }
        unsubscribeSession = session.subscribe((event: any) => {
          try {
            if (event.type === 'turn_start') {
              turnsCount += 1
              watchdog?.touch()
              return
            }
            if (
              event.type === 'message_start' ||
              event.type === 'message_update' ||
              event.type === 'auto_retry_start' ||
              event.type === 'auto_retry_end'
            ) {
              watchdog?.touch()
              return
            }
            if (event.type === 'compaction_start') {
              watchdog?.beginCompaction()
              return
            }
            if (event.type === 'compaction_end') {
              watchdog?.endCompaction()
              return
            }
            if (event.type === 'tool_execution_start') {
              const callId = String(event.toolCallId ?? `call-${steps.length}`)
              const toolName = String(event.toolName ?? 'tool')
              const argsPreview = summarizeToolArgs(toolName, event.args ?? {}) || undefined
              const permitted = allowedSet.has(toolName)
              watchdog?.beginTool(callId)
              const idx = recordStep({
                toolName,
                ...(argsPreview ? { argsPreview } : {}),
                status: permitted ? 'running' : 'blocked',
                startedAt: Date.now(),
              })
              if (idx >= 0) runningStepIndexById.set(callId, idx)
              if (permitted) {
                runningToolNames.set(callId, toolName)
                armToolStallTimer(callId, toolName)
                emitProgress(toolName)
              }
              return
            }
            if (event.type === 'tool_execution_update') {
              watchdog?.touch()
              const callId = String(event.toolCallId ?? '')
              if (callId && runningToolTimers.has(callId)) {
                armToolStallTimer(callId, runningToolNames.get(callId) ?? String(event.toolName ?? 'tool'))
              }
              return
            }
            if (event.type === 'tool_execution_end') {
              const callId = String(event.toolCallId ?? '')
              watchdog?.endTool(callId)
              runningToolNames.delete(callId)
              const existingTimer = runningToolTimers.get(callId)
              if (existingTimer) {
                clearTimeout(existingTimer)
                runningToolTimers.delete(callId)
              }
              const wasBlocked = blockedCallIds.delete(callId)
              const idx = runningStepIndexById.get(callId)
              if (idx !== undefined && steps[idx]) {
                steps[idx].status = wasBlocked || steps[idx].status === 'blocked'
                  ? 'blocked'
                  : event.isError
                    ? 'error'
                    : 'done'
                steps[idx].durationMs = Math.max(0, Date.now() - steps[idx].startedAt)
                runningStepIndexById.delete(callId)
              }
              emitProgress(undefined)
              return
            }
            if (event.type === 'turn_end') {
              watchdog?.resetTools()
              return
            }
          } catch {
            // ignore trace listener errors
          }
        })
      }

      watchdog?.start()
      // 若卡死工具无视 AbortSignal，abort 后经过宽限窗强制结算防止永久泄漏并发槽位与死锁重载
      let hardStopTimer: NodeJS.Timeout | null = null
      let hardStopListener: (() => void) | null = null
      const hardStopPromise = new Promise<'hard-stopped'>((resolve) => {
        const armHardStop = () => {
          if (hardStopTimer) return
          hardStopTimer = setTimeout(() => resolve('hard-stopped'), abortGraceMs)
          hardStopTimer.unref?.()
        }
        if (combined.signal.aborted) {
          armHardStop()
        } else {
          hardStopListener = armHardStop
          combined.signal.addEventListener('abort', armHardStop, { once: true })
        }
      })
      const promptPromise = Promise.resolve(session.prompt(options.prompt))
      // 防止 hard-stopped 胜出后迟到的 prompt rejection 变成 unhandledRejection
      promptPromise.catch(() => undefined)
      try {
        const raced = await Promise.race([
          promptPromise.then(() => 'completed' as const),
          hardStopPromise,
        ])
        if (raced === 'hard-stopped' || combined.signal.aborted) {
          return buildAbortedResult()
        }
      } finally {
        if (hardStopTimer) clearTimeout(hardStopTimer)
        if (hardStopListener) combined.signal.removeEventListener('abort', hardStopListener)
      }

      const messages = session.messages ?? []
      let lastAssistant: any = null
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if ((messages[i] as any)?.role === 'assistant') {
          lastAssistant = messages[i]
          break
        }
      }
      if (!lastAssistant) {
        return {
          success: false,
          turnsCount,
          toolCallsCount,
          steps: steps.map((s) => ({ ...s })),
          error: 'Background subtask produced no response.',
        }
      }
      if (lastAssistant.stopReason === 'aborted') {
        return buildAbortedResult()
      }
      if (lastAssistant.stopReason === 'error') {
        const partialReport = extractPartialSubtaskReport(messages, steps)
        return {
          success: false,
          ...(partialReport ? { partialReport } : {}),
          turnsCount,
          toolCallsCount,
          steps: steps.map((s) => ({ ...s })),
          error: String(lastAssistant.errorMessage || 'Background subtask failed.'),
        }
      }
      let responseText = ''
      if (typeof lastAssistant.content === 'string') {
        responseText = lastAssistant.content
      } else if (Array.isArray(lastAssistant.content)) {
        responseText = lastAssistant.content
          .filter((part: any) => part?.type === 'text')
          .map((part: any) => String(part.text ?? ''))
          .join('\n')
      }
      const finalResponse =
        responseText.trim() || extractPartialSubtaskReport(messages, steps) || ''
      return {
        success: true,
        response: finalResponse,
        turnsCount: Math.max(1, turnsCount),
        toolCallsCount,
        steps: steps.map((s) => ({ ...s })),
      }
    } catch (error) {
      if (combined.signal.aborted) {
        return buildAbortedResult()
      }
      const partialReport = session
        ? extractPartialSubtaskReport(session.messages ?? [], steps)
        : undefined
      return {
        success: false,
        ...(partialReport ? { partialReport } : {}),
        turnsCount,
        toolCallsCount,
        steps: steps.map((s) => ({ ...s })),
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      watchdog?.stop()
      clearAllToolTimers()
      unsubscribeSession?.()
      clearTimeout(timer)
      detachSessionAbort?.()
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort)
      }
      this.activeEphemeralAborts.delete(combined)
      if (session) {
        try {
          session.dispose()
        } catch {
          // ignore
        }
      }
    }
  }

  async refreshMcpServers(servers: McpServerConfig[]): Promise<McpServerStatus[]> {
    if (this.disposed) return []
    if (!this.mcpHost) {
      this.mcpHost = this.createMcpHost(this.config)
    }
    return this.mcpHost.syncServers(servers)
  }

  // ---------------------------------------------------------------------------
  // 状态查询与清理
  // ---------------------------------------------------------------------------

  getCurrentSessionId(): string | null {
    return this.lastSessionId
  }

  getSessionController(sessionId?: string): SessionController | undefined {
    const id = sessionId ?? this.lastSessionId
    return id ? this.controllers.get(id) : undefined
  }

  getSessionRepository(): SessionRepository {
    return this.repository
  }

  getMessageHistory(sessionId?: string): AgentMessage[] {
    return this.getSessionController(sessionId)?.getMessageHistory() ?? []
  }

  getSessionMessages(sessionId?: string): AgentMessage[] {
    return this.getSessionController(sessionId)?.getMessages() ?? []
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const controller of this.activeEphemeralAborts) {
      controller.abort()
    }
    this.activeEphemeralAborts.clear()
    const inflight = [...this.creatingControllers.values(), ...this.rebindingPromises.values()]
    if (inflight.length > 0) await Promise.allSettled(inflight)
    await this.disposeAllControllers()
    await this.disposeMcpHost()
    this.titleService.clear()
    this.catalogService.resetSnapshot()
    this.creatingControllers.clear()
    this.rebindingPromises.clear()
    this.rebinding.clear()
    this.deletedSessions.clear()
    this.seedPermissions.clear()
    this.cachedEphemeralSkills.clear()
    this.config = null
    this.modelRuntime = null
    this.sessionDir = ''
    this.agentDir = ''
    this.lastSessionId = null
  }

  isInitialized(): boolean {
    return this.modelRuntime !== null
  }

  getConfig(): AgentConfig | null {
    return this.config
  }
}

export { AgentManager as AgentRuntimeHost }
