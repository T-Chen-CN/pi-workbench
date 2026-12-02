/**
 * 服务入口：装配存储、云端会话、派活器与两条 WS 通道。
 *
 * 进程模型（D-13 / §3.5）：只监听 127.0.0.1，TLS 与 WS 升级交给 Caddy；
 * 数据目录 `/var/lib/pi-cloud`，会话 JSONL 在 `agent/sessions`（F-42 的唯一真相源）。
 */

import { createServer, type IncomingMessage, type Server } from 'http'
import { existsSync, promises as fs } from 'fs'
import * as path from 'path'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_PROTOCOL_CAPABILITIES,
  CLOUD_PROTOCOL_VERSION,
  CLOUD_WS_PATHS,
  isCompanionModeConfig,
  isTerminalTaskStatus,
  normalizeResumeCursor,
  type ClientToServerFrame,
  type CloudAwaySummary,
  type CloudAwaySummaryItem,
  type CloudEvent,
  type CloudSkillRuntimeStatus,
  type CloudSnapshot,
  type CloudTaskSnapshot,
  type CloudWorkspaceInfo,
  type DeviceToServerFrame,
} from 'pi-bridge'
import {
  AgentManager,
  createFileModelsStore,
  type EphemeralPromptOptions,
  type EphemeralPromptResult,
} from 'pi-bridge'
import { loadConfig, type CloudConfig } from './config.js'
import { CloudStore } from './store/store.js'
import { AttemptLimiter } from './auth/rate-limit.js'
import { readCookie, SESSION_COOKIE, verifySessionCookie } from './auth/session-cookie.js'
import { decryptSecret } from './secure/config-crypto.js'
import { Hub, type ClientPeer, type DevicePeer } from './ws/hub.js'
import { TaskDispatcher } from './tasks/dispatcher.js'
import {
  CLOUD_TOOL_NAMES,
  CloudSession,
  authorizationView,
} from './agent/cloud-session.js'
import { CloudSessionPool } from './agent/session-pool.js'
import {
  compileRoleToolPolicy,
  resolveEffectiveSubagentMemoryContext,
} from './roles/role-policy.js'
import {
  readRoleExamplesFromDisk,
  readRoleSoulFromDisk,
  readRoleUserProfileFromDisk,
  syncRoleFilesOnStartup,
} from './roles/role-files.js'
import { CloudRoleWizardService, type WizardChatCompleter } from './roles/role-wizard.js'
import {
  CloudApprovalBroker,
  normalizeCloudApprovalDecision,
} from './agent/approval-broker.js'
import {
  CLOUD_FILE_WRITE_TOOL_NAMES,
  CloudDocApprovalGuard,
  createCloudFileWriteToolsExtension,
  isCloudFileWriteToolName,
  prepareCloudFileWriteApproval,
} from './agent/doc-tools.js'
import { CloudBashRuntime, createCloudBashToolExtension } from './agent/bash-tool.js'
import { createCloudReadGuardExtension } from './agent/read-guard.js'
import { CloudSkillService } from './skills/skill-service.js'
import {
  createCloudKnowledgeToolsExtension,
  createCloudMemoryToolsExtension,
  createCloudScheduleToolsExtension,
  createCloudSubagentToolsExtension,
  createCloudToolsExtension,
} from './agent/tools.js'
import { CloudScheduler } from './scheduler/scheduler.js'
import { CloudSubagentRunner } from './subagent/runner.js'
import { CloudAttachmentStore } from './knowledge/attachments.js'
import { CloudKnowledgeService } from './knowledge/knowledge-service.js'
import { CloudPushService } from './notifications/push-service.js'
import {
  applyCloudWebSearchRuntime,
  createCloudWebGuardExtension,
  loadCloudWebSearchConfig,
  resolveCloudWebAccessExtensionPaths,
} from './agent/web-search.js'
import { probeProviderKey } from './agent/provider-models.js'
import { createCloudCredentialStore } from './secure/cloud-credentials.js'
import { CloudMemoryStore } from './memory/memory-store.js'
import { CloudEmbeddingService } from './memory/embedding-service.js'
import { CloudProactiveEngine } from './companion/proactive-engine.js'
import { CloudVoiceService } from './companion/voice-service.js'
import {
  CLOUD_DREAM_IDLE_MS,
  CLOUD_IDLE_EXTRACT_MS,
  createCloudMemoryExtension,
  extractIdleCompanionMemories,
  runDreamConsolidation,
  type AuxiliaryCompleter,
} from './memory/memory-engine.js'
import { buildRouter } from './http/routes.js'
import { defaultWebDir, serveStatic } from './http/static.js'
import { HttpError, isAllowedOrigin, readJsonBody, readRawBody, sendJson, sourceOf } from './http/router.js'
import { loadCloudMcpServers, redactCloudMcpOutput } from './mcp/cloud-mcp.js'
import type { AuthorizationRecord } from './tasks/authorization.js'
import { DEFAULT_AUTHORIZATION_TTL_MS, DEFAULT_QUOTA } from './tasks/authorization.js'
import { randomBytes } from 'crypto'

const logger = {
  info: (...args: unknown[]) => console.log(...args),
  warn: (...args: unknown[]) => console.warn(...args),
  error: (...args: unknown[]) => console.error(...args),
  debug: (...args: unknown[]) => console.debug(...args),
}

export interface CloudServer {
  config: CloudConfig
  store: CloudStore
  memoryStore: CloudMemoryStore
  scheduler: CloudScheduler
  attachments: CloudAttachmentStore
  knowledge: CloudKnowledgeService
  approvalBroker: CloudApprovalBroker
  subagents: CloudSubagentRunner
  pushService: CloudPushService
  embeddingService: CloudEmbeddingService
  proactiveEngine: CloudProactiveEngine
  voiceService: CloudVoiceService
  roleWizard: CloudRoleWizardService
  skillService: CloudSkillService
  restartRuntime: () => Promise<
    | { ok: true; reloaded: boolean; message: string; runtime: CloudSkillRuntimeStatus }
    | { ok: false; busy?: boolean; error: string; runtime: CloudSkillRuntimeStatus }
  >
  hub: Hub
  dispatcher: TaskDispatcher
  session: CloudSession
  sessionPool: CloudSessionPool
  server: Server
  snapshot: () => Promise<CloudSnapshot>
  listen: () => Promise<number>
  close: () => Promise<void>
}

export interface CloudServerHooks {
  /** 保存配置前的 Key 探测（默认打 catalog 的 baseUrl；测试里注入替身，避免外网） */
  probeConfig?: (
    input: { providerId: string; apiKey: string }
  ) => Promise<{ ok: true; warning?: string } | { ok: false; reason: string }>
  /** 覆盖记忆抽取 / 梦境整理的辅助模型调用（测试不走公网） */
  completeAuxiliary?: AuxiliaryCompleter
  /** 覆盖联网扩展路径解析（默认解析内置 pi-web-access；测试可传 [] 隔离加载） */
  webAccessExtensionPaths?: () => string[]
  /** 覆盖后台 Sub-Agent 纯内存执行器（测试注入确定性替身） */
  runEphemeralPrompt?: (options: EphemeralPromptOptions) => Promise<EphemeralPromptResult>
  /** 覆盖云端审批超时窗口（毫秒，测试可缩短） */
  approvalTimeoutMs?: number
  /** 覆盖后台 Sub-Agent 完成事件防抖聚合窗口（毫秒，默认 2500；测试可设为 0 或更短） */
  subagentEventThrottleMs?: number
  /** 覆盖多角色热缓存 LRU 上限（默认 6；测试可调小验证淘汰） */
  maxHotSessions?: number
  /** 覆盖 Web Push HTTP 发送器（测试拦截请求，避免打公网推送网关） */
  pushFetch?: typeof fetch
  /** 覆盖 VAPID subject 标识 */
  vapidSubject?: string
  /** 覆盖启动后的远端模型目录网络刷新（默认 true；测试可设为 false 避免后台外网写盘） */
  allowModelNetwork?: boolean
  /** 覆盖陪伴角色静默记忆增量抽取阈值（毫秒，默认 8 分钟；测试可缩短） */
  companionIdleExtractMs?: number
  /** 覆盖本地 Embedding 空闲卸载时长（毫秒，默认 15 分钟；测试可缩短） */
  embeddingIdleUnloadMs?: number
  /** 测试注入确定性文本向量化函数（跳过真实 ONNX 模型下载） */
  embedTexts?: (texts: string[], model: string) => Promise<Float32Array[]>
  /** 覆盖陪伴主动关怀心跳间隔（毫秒，默认 30 分钟；测试可缩短或调大） */
  proactiveIntervalMs?: number
  /** 覆盖语音服务 STT/TTS 请求（测试避免打公网） */
  voiceFetch?: typeof fetch
  /** 覆盖角色共创向导多轮模型调用（测试注入确定性替身） */
  completeWizardChat?: WizardChatCompleter
}

export async function createCloudServer(
  overrides: Partial<CloudConfig> = {},
  hooks: CloudServerHooks = {}
): Promise<CloudServer> {
  let closing = false
  const config = loadConfig(overrides)
  await fs.mkdir(config.dataDir, { recursive: true })
  await fs.mkdir(config.workspaceDir, { recursive: true })
  await fs.mkdir(config.agentDir, { recursive: true })

  const modelsStore = createFileModelsStore({
    path: path.join(config.dataDir, 'models-store.json'),
    logger,
  })
  const probeConfig =
    hooks.probeConfig ??
    ((input: { providerId: string; apiKey: string }) =>
      probeProviderKey({ ...input, modelsStore }))

  const store = await CloudStore.open(config.dataDir)
  const memoryStore = await CloudMemoryStore.open(config.dataDir, store)
  await syncRoleFilesOnStartup({
    dataDir: config.dataDir,
    agentDir: config.agentDir,
    store,
    memoryStore,
    logger,
  })
  const attachments = new CloudAttachmentStore(config.dataDir, store)
  await attachments.init()
  let activeAttachmentPrune: Promise<void> | null = null
  function runAttachmentPrune(onError?: (error: unknown) => void): void {
    if (closing || activeAttachmentPrune) return
    const task = attachments
      .pruneUnused()
      .then(() => undefined)
      .catch((error) => {
        onError?.(error)
      })
      .finally(() => {
        if (activeAttachmentPrune === task) activeAttachmentPrune = null
      })
    activeAttachmentPrune = task
  }
  runAttachmentPrune()
  const knowledge = new CloudKnowledgeService(store)
  const resolvedVapidSubject = hooks.vapidSubject ?? config.vapidSubject
  const pushService = new CloudPushService({
    store,
    encryptionKey: config.encryptionKey,
    ...(resolvedVapidSubject ? { vapidSubject: resolvedVapidSubject } : {}),
    ...(hooks.pushFetch ? { fetchImpl: hooks.pushFetch } : {}),
    logger,
  })
  const embeddingService = new CloudEmbeddingService({
    dataDir: config.dataDir,
    store,
    memoryStore,
    encryptionKey: config.encryptionKey,
    ...(hooks.embeddingIdleUnloadMs !== undefined
      ? { idleUnloadMs: hooks.embeddingIdleUnloadMs }
      : {}),
    ...(hooks.embedTexts ? { embedTexts: hooks.embedTexts } : {}),
    logger,
  })
  const voiceService = new CloudVoiceService({
    dataDir: config.dataDir,
    store,
    encryptionKey: config.encryptionKey,
    ...(hooks.voiceFetch ? { fetchImpl: hooks.voiceFetch } : {}),
    logger,
  })
  const userSkillsDir = config.userSkillsDir || path.join(config.dataDir, 'skills')
  await fs.mkdir(userSkillsDir, { recursive: true }).catch(() => undefined)
  const skillService = new CloudSkillService({
    store,
    userSkillsDir,
    ...(config.bundledSkillsDir ? { bundledSkillsDir: config.bundledSkillsDir } : {}),
    agentDir: config.agentDir,
  })
  let bashRuntime = new CloudBashRuntime({
    workspaceDir: config.workspaceDir,
    userSkillsDir,
    ...(config.bundledSkillsDir ? { bundledSkillsDir: config.bundledSkillsDir } : {}),
  })
  const resolveSkillPaths = (): string[] =>
    [config.bundledSkillsDir, userSkillsDir].filter((dir): dir is string =>
      Boolean(dir && existsSync(dir))
    )
  const buildReadGuardDeps = () => ({
    store,
    dataDir: config.dataDir,
    agentDir: config.agentDir,
    workspaceDir: config.workspaceDir,
    ...(config.bundledSkillsDir ? { bundledSkillsDir: config.bundledSkillsDir } : {}),
    userSkillsDir,
  })

  // D9：生产环境若尚无管理员账号且未显式提供 PI_CLOUD_SETUP_TOKEN，
  // 启动时自动生成一次性 32 字符随机口令驻留内存并打印一次日志，彻底杜绝公网首启抢注。
  const isProduction = process.env.NODE_ENV === 'production'
  if (isProduction && !store.getAccount() && !config.setupToken?.trim()) {
    const generatedToken = randomBytes(24).toString('base64url')
    config.setupToken = generatedToken
    logger.info(`[cloud] one-time setup token: ${generatedToken}`)
  }

  // 登录限速保留每源 5/5m + 并发 scrypt 上限，但不启用全局熔断（防外部伪造错误请求永久锁死管理员登录）；
  // /v1/pair 保留严格每源 5/5m（IPv6 按 /64 归一化）+ 高滥用天花板 200/5m，避免 4 个 IP 轻易锁死全局配对。
  const loginLimiter = new AttemptLimiter({ globalLimit: Number.POSITIVE_INFINITY })
  const pairLimiter = new AttemptLimiter({
    limit: 5,
    windowMs: 5 * 60 * 1000,
    globalLimit: 200,
    cooldownMs: 5 * 60 * 1000,
  })

  const agent = new AgentManager()
  let subagentsRef: CloudSubagentRunner | null = null
  let hubRef: Hub | null = null
  let dispatcherRef: TaskDispatcher | null = null

  const sessionPool = new CloudSessionPool({
    dataDir: config.dataDir,
    agentDir: config.agentDir,
    workspaceDir: config.workspaceDir,
    agent,
    store,
    getHub: () => hubRef as Hub,
    getDispatcher: () => dispatcherRef as TaskDispatcher,
    attachments,
    transcribeAudio: async ({ bytes, filename, mimeType }) => {
      if (!voiceService.isConfigured()) return null
      return voiceService.transcribeAudio({ bytes, filename, mimeType })
    },
    ensureAgent: () => ensureAgent(),
    getActiveSubagentCount: (roleId) => subagentsRef?.activeCountForRole(roleId) ?? 0,
    ...(hooks.subagentEventThrottleMs !== undefined
      ? { subagentEventThrottleMs: hooks.subagentEventThrottleMs }
      : {}),
    ...(hooks.maxHotSessions !== undefined ? { maxHotSessions: hooks.maxHotSessions } : {}),
    logger,
  })
  let session: CloudSession = null as unknown as CloudSession

  /** 按设备串行化设备帧处理，避免同一设备的 task_worktree 与 unit_closed 跨 await 乱序覆盖 */
  const deviceFrameChains = new Map<string, Promise<void>>()
  const enqueueDeviceFrame = (peer: DevicePeer, frame: DeviceToServerFrame): void => {
    const prev = deviceFrameChains.get(peer.deviceId) ?? Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(() => onDeviceFrame(peer, frame))
      .catch((error) => {
        logger.error('[cloud] device frame handler failed:', error)
      })
    deviceFrameChains.set(peer.deviceId, next)
    void next.then(() => {
      if (deviceFrameChains.get(peer.deviceId) === next) {
        deviceFrameChains.delete(peer.deviceId)
      }
    })
  }

  let activeAwaySummary: CloudAwaySummary | undefined

  function latchAwaySummary(): void {
    const since = store.getLastClientLeftAt()
    if (since === null) return
    const now = Date.now()
    activeAwaySummary = buildAwaySummary(store.listTasks(), since, now)
    void store.setLastClientLeftAt(null).catch(() => undefined)
  }

  // ------------------------------ 已读 / 未读游标（F-52 / C-03c + Multi-Role 严格分角色未读） ------------------------------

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
    if (coldMetadataHydrated || closing) return
    if (coldMetadataHydrating) {
      await coldMetadataHydrating
      return
    }
    coldMetadataHydrating = (async () => {
      try {
        const unreadMap = await sessionPool.hydrateColdRoleMetadata(persistedReadAtByRole)
        if (closing) return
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

  function computeRoleUnreadCount(roleId: string, roleMessages?: CloudSnapshot['messages']): number {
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
      let persistedTasks = 0
      for (const task of store.listTasks()) {
        if ((task.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID) !== id) continue
        const doneAt = task.finishedAt ?? task.updatedAt
        if (
          (task.status === 'waiting_human' || isTerminalTaskStatus(task.status)) &&
          doneAt > persistedBaseline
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
      seenTaskUnreadKeys.add(key)
      if (seenTaskUnreadKeys.size > 500) seenTaskUnreadKeys.clear()
      const taskRoleId = event.task.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
      pushRoleUnreadSeq(taskRoleId, seq)
      if (status === 'waiting_human' || status === 'done' || status === 'failed') {
        const pushKey = `${event.task.id}:${status}`
        if (!pushedTaskKeys.has(pushKey)) {
          pushedTaskKeys.add(pushKey)
          if (pushedTaskKeys.size > 500) pushedTaskKeys.clear()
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
    for (const role of activeRoles) {
      rolesUnread += computeRoleUnreadCount(
        role.id,
        role.id === CLOUD_DEFAULT_ROLE_ID ? messages : undefined
      )
    }
    return rolesUnread
  }

  async function markRead(
    requestedSeq?: number,
    roleId?: string
  ): Promise<{ lastReadSeq: number; unreadCount: number; roleId?: string; roleUnreadCount?: number }> {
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
    for (const role of store.listRoles({ includeArchived: false })) {
      const nextRoleSeq = Math.max(lastReadSeqByRole.get(role.id) ?? 0, lastReadSeqRuntime)
      lastReadSeqByRole.set(role.id, nextRoleSeq)
      const list = unreadSeqsByRole.get(role.id)
      if (list) {
        while (list.length > 0 && list[0] <= nextRoleSeq) list.shift()
      }
      store.setRoleReadState(role.id, nextRoleSeq, now)
    }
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

  const hub = new Hub(
    {
      logger,
      buildSnapshot: () => buildSnapshot(),
      onPublished: (seq, event) => recordPublishedEvent(seq, event),
      onClientFrame: (peer, frame) => {
        void onClientFrame(peer, frame).catch((error) => {
          logger.error('[cloud] client frame handler failed:', error)
        })
      },
      onDeviceFrame: (peer, frame) => enqueueDeviceFrame(peer, frame),
      onDeviceOffline: (deviceId) => {
        void onDeviceOffline(deviceId).catch((error) => {
          logger.error('[cloud] device offline handler failed:', error)
        })
      },
      onDeviceOnline: (deviceId) => {
        void onDeviceOnline(deviceId).catch((error) => {
          logger.error('[cloud] device online handler failed:', error)
        })
      },
      onClientHello: () => undefined,
      onClientConnected: (wasEmpty) => {
        if (wasEmpty) latchAwaySummary()
      },
      onClientsEmpty: () => {
        activeAwaySummary = undefined
        if (!closing) {
          void store.setLastClientLeftAt(Date.now()).catch(() => undefined)
        }
      },
    },
    () => Date.now(),
    {
      ...(config.maxClientConnections !== undefined
        ? { maxClientConnections: config.maxClientConnections }
        : {}),
    }
  )

  const broadcastAuthorizationsUpdated = (): void => {
    hub.publish({
      type: 'authorizations_updated',
      authorizations: store.activeAuthorizations().map(authorizationView),
      at: Date.now(),
    })
  }

  const dispatcher = new TaskDispatcher({
    store,
    hub,
    logger,
    onAuthorizationsChanged: broadcastAuthorizationsUpdated,
    wake: async (payload) => {
      const targetRoleId = payload.roleId || CLOUD_DEFAULT_ROLE_ID
      const opened = await sessionPool.ensureOpen(targetRoleId)
      if (!opened.ok) {
        // 严禁把归档/已删角色的工单事件静默回落到 default 主管家，防止上下文泄露与越权
        logger.warn(
          `[cloud] skipped task wake for unavailable role "${targetRoleId}" (${payload.taskId}): ${opened.error}`
        )
        return
      }
      await opened.session.wake(payload)
    },
    ...(config.worktreeReclaimDelayMs !== undefined
      ? { reclaimDelayMs: config.worktreeReclaimDelayMs }
      : {}),
  })

  hubRef = hub
  dispatcherRef = dispatcher
  session = sessionPool.defaultSession

  const broadcastRolesUpdated = (): void => {
    hub.publish({
      type: 'roles_updated',
      roles: sessionPool.listRoleSummaries((roleId) => computeRoleUnreadCount(roleId)),
      at: Date.now(),
    })
  }

  const docApprovalGuard = new CloudDocApprovalGuard()
  const cloudDocToolsDeps = {
    store,
    memoryStore,
    dataDir: config.dataDir,
    agentDir: config.agentDir,
    workspaceDir: config.workspaceDir,
    onRolesChanged: broadcastRolesUpdated,
  }
  const alwaysAskBuiltinCloudTools = new Set<string>(CLOUD_FILE_WRITE_TOOL_NAMES)
  const builtinCloudToolSet = new Set<string>(
    CLOUD_TOOL_NAMES.filter((name) => !alwaysAskBuiltinCloudTools.has(name))
  )
  const approvalBroker = new CloudApprovalBroker({
    store,
    hub,
    logger,
    isBuiltinAllowedTool: (name) => builtinCloudToolSet.has(name),
    isAlwaysAskBuiltinTool: (name) => alwaysAskBuiltinCloudTools.has(name),
    prepareApproval: async ({ toolName, toolCallId, args, roleId, cwd }) => {
      if (isCloudFileWriteToolName(toolName)) {
        return prepareCloudFileWriteApproval(cloudDocToolsDeps, docApprovalGuard, {
          toolName,
          toolCallId,
          args,
          roleId,
          cwd,
        })
      }
      return null
    },
    getMcpToolInfo: (name) =>
      typeof agent.getMcpToolInfo === 'function' ? agent.getMcpToolInfo(name) : null,
    isInteractiveTurn: (roleId) => sessionPool.isInteractiveTurn(roleId),
    onInteractiveTurnChange: (roleId, interactive) =>
      sessionPool.setInteractiveTurn(roleId, interactive),
    onApprovalWaitStart: (roleId) => sessionPool.pauseWatchdogForApproval(roleId),
    onApprovalWaitEnd: (roleId) => sessionPool.resumeWatchdogForApproval(roleId),
    ...(hooks.approvalTimeoutMs !== undefined ? { timeoutMs: hooks.approvalTimeoutMs } : {}),
  })

  const subagents = new CloudSubagentRunner({
    store,
    hub,
    knowledge,
    logger,
    ensureReady: () => ensureAgent({ applyPendingConfig: false }),
    runPrompt:
      hooks.runEphemeralPrompt ??
      ((options) =>
        agent.runEphemeralPrompt({
          ...options,
          isToolPolicyAllowed: (toolName) => {
            const policy = approvalBroker.resolvePolicy(toolName)
            if (policy === 'allow') return { allowed: true }
            return {
              allowed: false,
              reason: `Tool "${toolName}" has approval policy "${policy}" and cannot run in a read-only background subtask.`,
            }
          },
        })),
    getSkillPaths: resolveSkillPaths,
    buildExtensionFactories: (targetRole, callerRole, opts) => {
      const effectiveMemoryCtx = resolveEffectiveSubagentMemoryContext(
        callerRole ?? null,
        targetRole ?? null
      )
      const effectiveRole = targetRole ?? callerRole ?? null
      const effectiveRoleId = effectiveRole?.id ?? CLOUD_DEFAULT_ROLE_ID
      const factories = [
        createCloudWebGuardExtension(logger),
        createCloudReadGuardExtension(buildReadGuardDeps(), {
          roleId: effectiveRoleId,
          skillsOnly: true,
        }),
        createCloudToolsExtension({
          store,
          hub,
          dispatcher,
          roleId: effectiveRoleId,
        }),
        createCloudMemoryToolsExtension(
          memoryStore,
          {
            scoreQuery: (query) => embeddingService.scoreMemoriesForQuery(query),
            ...(effectiveMemoryCtx
              ? {
                  getRoleContext: () => effectiveMemoryCtx,
                }
              : {}),
          }
        ),
        createCloudKnowledgeToolsExtension(knowledge, {
          allowWrite: false,
          ...(effectiveRole?.knowledgeTags?.length
            ? { getPreferredTags: () => effectiveRole.knowledgeTags }
            : {}),
        }),
      ]
      if (opts?.allowBash) {
        factories.push(
          createCloudBashToolExtension(
            { store, runtime: bashRuntime },
            { roleId: effectiveRoleId, allowOverride: true }
          )
        )
      }
      return factories
    },
    readRoleSoul: (role) => readRoleSoulFromDisk(config.dataDir, role.id, role.systemPrompt),
    onCompleted: async (run) => {
      const callerRoleId = run.callerRoleId || CLOUD_DEFAULT_ROLE_ID
      if (run.status === 'completed' || run.status === 'failed') {
        const specialistPrefix = run.targetRoleName ? `[${run.targetRoleName}] ` : ''
        void pushService
          .notify({
            category: 'subagentFinished',
            title:
              run.status === 'completed'
                ? `Pi Cloud · ${specialistPrefix}后台调研已完成`
                : `Pi Cloud · ${specialistPrefix}后台调研未完成`,
            body: run.summary ? `${run.title}：${run.summary}` : run.title,
            url: `/?role=${encodeURIComponent(callerRoleId)}#subtasks`,
            tag: `subagent-${run.id}`,
          })
          .catch(() => undefined)
      }
      const opened = await sessionPool.ensureOpen(callerRoleId)
      if (!opened.ok) {
        logger.warn(
          `[cloud] skipped subagent report wake for unavailable role "${callerRoleId}" (${run.id}): ${opened.error}`
        )
        return
      }
      await opened.session.triggerSubagentEvent(run)
    },
    onAllIdle: () => {
      if (
        !closing &&
        agentReady &&
        !sessionPool.hasAnyBusy() &&
        (pendingConfigStamp() !== null || hasPendingMcpReload())
      ) {
        void applyConfig().catch((error) => {
          logger.warn('[cloud] deferred config reload after subagents idle failed:', error)
        })
      }
    },
  })
  subagentsRef = subagents
  subagents.recoverStaleRuns()

  const scheduler = new CloudScheduler({
    store,
    logger,
    onFire: async (schedule, ctx) => {
      const configuredRoleId = schedule.roleId || CLOUD_DEFAULT_ROLE_ID
      const roleRecord = store.getRole(configuredRoleId)
      if (!roleRecord || roleRecord.archived) {
        // 严禁将已归档或已删除角色的定时任务静默回落/提权到 default 主管家
        return {
          ok: false,
          error: `Role "${configuredRoleId}" is archived or deleted; schedule skipped.`,
        }
      }
      const effectiveRole = roleRecord
      const effectiveRoleId = effectiveRole.id

      if (schedule.executionMode === 'subagent') {
        if (!effectiveRole.capabilities.subagents) {
          return {
            ok: false,
            error: `Role "${effectiveRole.name}" does not have subagent capability enabled; schedule skipped.`,
          }
        }
        const spawned = await subagents.spawn({
          title: schedule.title,
          prompt: schedule.prompt,
          callerRoleId: effectiveRoleId,
          ...(effectiveRoleId !== CLOUD_DEFAULT_ROLE_ID
            ? { targetRoleRef: effectiveRoleId, allowDirectScheduleTarget: true }
            : {}),
          scheduleId: schedule.id,
          saveToKnowledge: effectiveRole.capabilities.knowledgeWrite !== false,
        })
        if (!spawned.ok) {
          return { ok: false, error: spawned.error }
        }
        return {
          ok: true,
          summary: `Started background subtask ${spawned.run.id} for schedule "${schedule.title}"`,
        }
      }
      const opened = await sessionPool.ensureOpen(effectiveRoleId)
      if (!opened.ok) {
        return { ok: false, error: opened.error }
      }
      const outcome = await opened.session.triggerScheduleEvent({
        scheduleId: schedule.id,
        title: schedule.title,
        kind: schedule.kind,
        timezone: schedule.timezone,
        prompt: schedule.prompt,
        firedAt: ctx.firedAt,
        trigger: ctx.trigger,
      })
      if (outcome.ok) {
        const rolePrefix =
          effectiveRole && !effectiveRole.isDefault ? `[${effectiveRole.name}] ` : ''
        void pushService
          .notify({
            category: 'scheduleFired',
            title: `Pi Cloud · ${rolePrefix}定时提醒：${schedule.title}`,
            // 锁屏脱敏：不发送可能含私有上下文的原始 schedule.prompt
            body: '定时提醒已触发，点击查看详情',
            url: `/?role=${encodeURIComponent(effectiveRoleId)}`,
            tag: `schedule-${schedule.id}`,
          })
          .catch(() => undefined)
      }
      return outcome
    },
    onNotice: (level, text, key) => {
      hub.publish({ type: 'notice', level, text, at: Date.now(), key })
    },
  })
  scheduler.start()

  const cleanupRoleRuntimeResources = async (roleId: string, reason: string): Promise<void> => {
    scheduler.pauseByRole(roleId)
    approvalBroker.cancelByRole(roleId, reason)
    subagents.cancelByRole(roleId, reason)
    const revokedAuths = await store.revokeAuthorizationsByRole(roleId)
    if (revokedAuths > 0) {
      broadcastAuthorizationsUpdated()
    }
  }

  async function buildSnapshot(): Promise<CloudSnapshot> {
    // 历史在落盘的会话里，但要经 AgentManager 投影就得先初始化。
    // GET /v1/snapshot 保持无破坏性：仅在尚未初始化时懒启动，绝不触发已运行实例的销毁/重建（配置轮换只在轮次边界生效）。
    await ensureColdMetadataHydrated()
    const ready = await ensureAgent({ applyPendingConfig: false }).catch(() => false)
    // 覆盖 HTTP GET /v1/snapshot 直接拉取（尚未建 WS 时同样能拿到离线期汇总）
    if (store.getLastClientLeftAt() !== null) {
      latchAwaySummary()
    }
    // 必须在 await session.history() 之前捕获基准游标，否则异步窗口内发布的事件会被 finishInitial 漏补
    const baseSeq = hub.lastClientSeq()
    const messages = ready ? await session.history() : []
    const roles = sessionPool.listRoleSummaries((roleId) =>
      computeRoleUnreadCount(roleId, roleId === CLOUD_DEFAULT_ROLE_ID ? messages : undefined)
    )
    return {
      serverVersion: config.version,
      protocol: CLOUD_PROTOCOL_VERSION,
      bootId: hub.bootId,
      capabilities: [...CLOUD_PROTOCOL_CAPABILITIES],
      lastSeq: baseSeq,
      lastReadSeq: lastReadSeqRuntime,
      unreadCount: computeUnreadCount(messages),
      activeRoleId: CLOUD_DEFAULT_ROLE_ID,
      roles,
      cloud: session.runtimeState(),
      messages,
      tasks: store.listTasks().map((task) =>
        task.progress.diff ? { ...task, progress: { ...task.progress, diff: undefined } } : task
      ),
      devices: dispatcher.deviceSnapshots(),
      units: dispatcher.unitViews(),
      authorizations: store.activeAuthorizations().map(authorizationView),
      pendingApprovals: approvalBroker.listPending(),
      // 快照内省略后台任务完整长报告（仅带 summary，完整正文按需 GET /v1/subagents/:id 拉取），控制帧体积
      subagentRuns: subagents
        .list(30)
        .map((run) => (run.report ? { ...run, report: undefined } : run)),
      ...(activeAwaySummary ? { awaySummary: activeAwaySummary } : {}),
    }
  }

  const completeAuxiliary: AuxiliaryCompleter =
    hooks.completeAuxiliary ??
    ((systemPrompt, userPrompt, options) =>
      agent.completeAuxiliaryPrompt(systemPrompt, userPrompt, options))

  const proactiveEngine = new CloudProactiveEngine({
    store,
    memoryStore,
    sessionPool,
    pushService,
    completeAuxiliary,
    isAgentReady: () => agentReady,
    ...(hooks.proactiveIntervalMs !== undefined
      ? { intervalMs: hooks.proactiveIntervalMs }
      : {}),
    logger,
  })
  proactiveEngine.start()

  const roleWizard = new CloudRoleWizardService({
    completeChat:
      hooks.completeWizardChat ??
      (async (systemPrompt, messages, options) => {
        if (!agentReady) {
          await ensureAgent()
        }
        return agent.completeAuxiliaryChat(systemPrompt, messages, options)
      }),
    hasGlobalUserProfile: async () => {
      const doc = await memoryStore.readDoc('USER.md')
      return Boolean(doc.content.trim())
    },
    logger,
  })

  const router = buildRouter({
    config,
    store,
    dispatcher,
    session,
    sessionPool,
    isAgentReady: () => agentReady,
    listRoleSummaries: (includeArchived) =>
      sessionPool.listRoleSummaries((roleId) => computeRoleUnreadCount(roleId), { includeArchived }),
    onRolesChanged: broadcastRolesUpdated,
    onRoleArchived: async (roleId) => {
      await cleanupRoleRuntimeResources(roleId, 'Role was archived.')
    },
    onRoleDeleted: async (roleId) => {
      await cleanupRoleRuntimeResources(roleId, 'Role was deleted.')
      unreadSeqsByRole.delete(roleId)
      lastReadSeqByRole.delete(roleId)
      persistedReadAtByRole.delete(roleId)
      persistedRoleUnreadCache.delete(roleId)
      roleLastSettledAt.delete(roleId)
      idleExtractBackoffUntil.delete(roleId)
    },
    onConfigChanged: () => {
      if (!closing && agentReady && !sessionPool.hasAnyBusy() && !subagents.hasActiveRuns()) {
        void applyConfig().catch((error) => {
          logger.warn('[cloud] scheduled config reload after save failed:', error)
        })
      }
    },
    loginLimiter,
    pairLimiter,
    snapshot: buildSnapshot,
    probeConfig,
    modelsStore,
    onDeviceRevoked: (deviceId) => hub.disconnectDevice(deviceId),
    onWorkspacesUpdated: (deviceId) => publishDevice(deviceId),
    onAuthorizationsChanged: broadcastAuthorizationsUpdated,
    onLogout: () => hub.disconnectWebClients(),
    onMarkRead: (seq, roleId) => markRead(seq, roleId),
    memoryStore,
    onRunDream: (roleId) => triggerDream('manual', roleId),
    getMcpStatuses: () =>
      typeof agent.getMcpStatuses === 'function' ? agent.getMcpStatuses() : [],
    onMcpChanged: () => scheduleMcpReload(),
    onWebSearchChanged: () => scheduleWebSearchReload(),
    scheduler,
    attachments,
    knowledge,
    approvalBroker,
    subagents,
    pushService,
    embeddingService,
    proactiveEngine,
    voiceService,
    roleWizard,
    skillService,
    onSkillsChanged: () => {
      skillsRevision += 1
    },
    getSkillRuntimeStatus: () => getSkillRuntimeStatus(),
    onRestartRuntime: () => restartRuntime(),
    onReactionUpdated: (roleId, messageId, reactions) => {
      hub.publish({ type: 'reaction_updated', roleId, messageId, reactions, at: Date.now() })
    },
    isProduction,
    logger,
  })

  let activeHttpRequests = 0
  const httpDrainResolvers: Array<() => void> = []

  const server = createServer((req, res) => {
    activeHttpRequests += 1
    void (async () => {
      try {
        let url: URL
        try {
          url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
        } catch {
          sendJson(res, 400, { error: 'bad-request' })
          return
        }
        const method = req.method ?? 'GET'
        if (method === 'GET' || method === 'HEAD') {
          const served = await serveStatic(
            config.webDir || defaultWebDir(),
            url.pathname,
            res,
            req.headers['accept-encoding'],
            {
              method,
              ifNoneMatch: req.headers['if-none-match'],
            }
          )
          if (served) return
        }
        const matched = router.match(req.method ?? 'GET', url.pathname)
        if (!matched) {
          sendJson(res, 404, { error: 'not-found' })
          return
        }
        const result = await matched.handler({
          req,
          res,
          url,
          source: sourceOf(req),
          cookie: (name) => readCookie(req.headers.cookie, name),
          json: <T,>(limit?: number) => readJsonBody<T>(req, limit),
          raw: (limit?: number) => readRawBody(req, limit),
          params: matched.params,
        })
        if (res.headersSent) return
        sendJson(res, 200, result)
      } catch (error) {
        if (error instanceof HttpError) {
          if (!res.headersSent) sendJson(res, error.status, { error: error.message, code: error.code })
          return
        }
        logger.error('[cloud] request failed:', error instanceof Error ? error.stack : error)
        if (!res.headersSent) sendJson(res, 500, { error: 'server-error' })
      } finally {
        activeHttpRequests -= 1
        if (activeHttpRequests === 0 && httpDrainResolvers.length > 0) {
          while (httpDrainResolvers.length > 0) httpDrainResolvers.pop()?.()
        }
      }
    })()
  })

  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 })
  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      try {
        let url: URL
        try {
          url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
        } catch {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
          socket.destroy()
          return
        }
        // 游标 0 / 非数字都等于「没有游标」→ 首连必须发整份快照（见 normalizeResumeCursor）
        const resumeFrom = normalizeResumeCursor(url.searchParams.get('lastAckSeq'))
        const clientBootId = url.searchParams.get('bootId')?.trim() || null

        if (url.pathname === CLOUD_WS_PATHS.device) {
          const device = authenticateDevice(req)
          if (!device) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
            socket.destroy()
            return
          }
          wsServer.handleUpgrade(req, socket, head, (ws) => {
            hub.addDevice(ws, device.id, Number.isFinite(resumeFrom) ? resumeFrom : null)
          })
          return
        }

        if (url.pathname === CLOUD_WS_PATHS.client) {
          const clientAuth = authenticateClient(req)
          if (!clientAuth.ok) {
            socket.write(
              clientAuth.status === 403
                ? 'HTTP/1.1 403 Forbidden\r\n\r\n'
                : 'HTTP/1.1 401 Unauthorized\r\n\r\n'
            )
            socket.destroy()
            return
          }
          if (!hub.canAcceptClient()) {
            socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
            socket.destroy()
            return
          }
          wsServer.handleUpgrade(req, socket, head, (ws) => {
            hub.addClient(
              ws,
              Number.isFinite(resumeFrom) ? resumeFrom : null,
              clientAuth.deviceId,
              clientBootId
            )
          })
          return
        }

        socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
        socket.destroy()
      } catch (error) {
        logger.error('[cloud] ws upgrade failed:', error)
        try {
          socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n')
          socket.destroy()
        } catch {
          // ignore
        }
      }
    })()
  })

  function authenticateDevice(req: IncomingMessage) {
    const header = req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token) return undefined
    const device = store.findDeviceByToken(token)
    if (!device) return undefined
    void store.updateDevice(device.id, { lastSeenAt: Date.now() }).catch(() => undefined)
    return device
  }

  /** 一机双 token：执行通道 token 仅限 /device/ws，控制面 /client/ws 只认 Cookie（强制非空精确 Origin 防 CSWSH）或桌面控制面 clientToken */
  function authenticateClient(
    req: IncomingMessage
  ): { ok: true; deviceId?: string } | { ok: false; status: 401 | 403 } {
    const cookie = readCookie(req.headers.cookie, SESSION_COOKIE)
    if (
      store.getAccount() &&
      verifySessionCookie(config.cookieSecret, cookie, Date.now(), store.getSessionVersion())
    ) {
      if (!isAllowedOrigin(req, { requireOrigin: true })) return { ok: false, status: 403 }
      return { ok: true }
    }
    const header = req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (token) {
      const device = store.findDeviceByClientToken(token)
      if (device) {
        void store.updateDevice(device.id, { lastSeenAt: Date.now() }).catch(() => undefined)
        return { ok: true, deviceId: device.id }
      }
    }
    return { ok: false, status: 401 }
  }

  async function onClientFrame(peer: ClientPeer, frame: ClientToServerFrame): Promise<void> {
    if (closing) return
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
        lastActivityAt = Date.now()
        // 用户回到会话发言后清空离线汇总与该角色未读数，避免旧提醒一直挂着
        activeAwaySummary = undefined
        await markRead(undefined, targetRoleId)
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
        lastActivityAt = Date.now()
        activeAwaySummary = undefined
        await markRead(undefined, targetRoleId)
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
        lastActivityAt = Date.now()
        activeAwaySummary = undefined
        await markRead(undefined, targetRoleId)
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
        await markRead(undefined, targetRoleId)
        await ensureAgent()
        await confirmPlan(frame.planText, frame.items, frame.quota, targetRoleId)
        return
      }
      case 'mark_read':
        await markRead(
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
        await markRead(undefined, task.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID)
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

  const deviceSeenPersistedAt = new Map<string, number>()
  const DEVICE_LAST_SEEN_PERSIST_MS = 30_000

  async function onDeviceFrame(peer: DevicePeer, frame: DeviceToServerFrame): Promise<void> {
    if (closing) return
    const now = Date.now()
    const lastPersisted = deviceSeenPersistedAt.get(peer.deviceId) ?? 0
    if (now - lastPersisted >= DEVICE_LAST_SEEN_PERSIST_MS) {
      deviceSeenPersistedAt.set(peer.deviceId, now)
      await store.updateDevice(peer.deviceId, { lastSeenAt: now })
    }
    if (frame.type === 'hello') {
      await store.updateDevice(peer.deviceId, { workspaces: sanitize(frame.workspaces) })
      publishDevice(peer.deviceId)
      await reconcileTasksOnHello(peer.deviceId, frame.runningTasks)
      // 必须等设备首帧 hello 与运行中工单对账全部完成后，再重放离线期间积压的待投递帧
      hub.replayDevicePending(peer.deviceId)
      return
    }
    if (frame.type === 'resume') {
      hub.replayDevice(peer, frame.lastAckSeq)
      return
    }
    if (frame.type === 'workspaces') {
      await store.updateDevice(peer.deviceId, { workspaces: sanitize(frame.workspaces) })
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
    publishDevice(peer.deviceId)
  }

  function publishDevice(deviceId: string): void {
    const device = store.findDevice(deviceId)
    if (!device || device.revokedAt !== null) return
    hub.publish({ type: 'device', device: dispatcher.deviceSnapshot(device) })
  }

  /**
   * 重连对账（F-21 / A-13 / A-41）：终端把自己认为还在跑的工单报上来，
   * 服务端只纠正**不该继续跑**的那些——掉线期间已落终态（离线判定 / 用户停止 /
   * 超时），以及服务端根本没有记录的孤儿（它已经无法汇报，留着只会堵住 FIFO）。
   *
   * 必须由服务端判定：终端本地台账在掉线那段时间拿不到任何新事实。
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

  async function onDeviceOffline(deviceId: string): Promise<void> {
    publishDevice(deviceId)
    await dispatcher.onDeviceOffline(deviceId)
  }

  async function onDeviceOnline(deviceId: string): Promise<void> {
    publishDevice(deviceId)
    await dispatcher.onDeviceOnline(deviceId)
  }

  // ------------------------------ 云端 Agent ------------------------------

  let agentReady = false
  let agentInitializing: Promise<boolean> | null = null
  /** 正在运行的那份配置的 `updatedAt`；null 表示没有可用运行时 */
  let runningConfigStamp: number | null = null
  /** 上次初始化成功的配置（含解密后的 Key，只在内存）：新配置失败时用它回滚 */
  let lastGoodConfig: ResolvedCloudConfig | null = null
  /** 正在进行的重建；所有入口（含 `ensureAgent()`）都要先等它结束 */
  let applyingConfig: Promise<void> | null = null
  /** 已经失败过的那份配置：同一份坏配置不反复重试（否则每次入口都会再拆一次运行时） */
  let failedConfigStamp: number | null = null
  /** 云端 MCP / 联网搜索配置变更版本号；与已应用版本不一致时在空闲或下一轮边界重载 */
  let mcpRevision = 0
  let appliedMcpRevision = 0
  let webSearchRevision = 0
  let appliedWebSearchRevision = 0
  /** 云端 Skills 文件变更版本号；与已应用版本不一致时在 UI 提示用户显性重启云端 Agent 运行时 */
  let skillsRevision = 0
  let appliedSkillsRevision = 0

  function getSkillRuntimeStatus(): CloudSkillRuntimeStatus {
    return {
      agentReady,
      busy: sessionPool.hasAnyBusy(),
      activeSubagents: subagents.activeCount,
      skillsDirty: skillsRevision !== appliedSkillsRevision,
      skillsRevision,
      appliedSkillsRevision,
    }
  }

  /** 显性重启云端 Agent 运行时：忙碌态安全拒绝，空闲态清理残留 bash 子进程并平滑重扫全部 Skills */
  async function restartRuntime(): Promise<
    | { ok: true; reloaded: boolean; message: string; runtime: CloudSkillRuntimeStatus }
    | { ok: false; busy?: boolean; error: string; runtime: CloudSkillRuntimeStatus }
  > {
    if (closing) {
      return {
        ok: false,
        error: 'Cloud service is shutting down.',
        runtime: getSkillRuntimeStatus(),
      }
    }
    if (sessionPool.hasAnyBusy() || subagents.activeCount > 0) {
      return {
        ok: false,
        busy: true,
        error:
          'Cannot restart runtime while a role is replying or a background subtask is running. Wait for completion or stop active turns first.',
        runtime: getSkillRuntimeStatus(),
      }
    }
    if (applyingConfig) {
      await applyingConfig
    }
    const resolved = resolveConfig() ?? lastGoodConfig
    if (!resolved) {
      appliedSkillsRevision = skillsRevision
      return {
        ok: true,
        reloaded: false,
        message: 'Cloud model is not configured yet; updated skills will load automatically once ready.',
        runtime: getSkillRuntimeStatus(),
      }
    }
    let restarted = false
    applyingConfig = (async () => {
      approvalBroker.dispose('Cloud agent runtime is restarting.')
      bashRuntime.dispose()
      bashRuntime = new CloudBashRuntime({
        workspaceDir: config.workspaceDir,
        userSkillsDir,
        ...(config.bundledSkillsDir ? { bundledSkillsDir: config.bundledSkillsDir } : {}),
      })
      agentReady = false
      runningConfigStamp = null
      sessionPool.detachAllAfterAgentDispose()
      await agent.dispose().catch((error) => {
        logger.warn('[cloud] agent dispose failed during explicit runtime restart:', error)
      })
      restarted = await startAgent(resolved)
    })()
    try {
      await applyingConfig
    } finally {
      applyingConfig = null
    }
    if (!restarted) {
      return {
        ok: false,
        error: 'Failed to restart cloud agent runtime.',
        runtime: getSkillRuntimeStatus(),
      }
    }
    const skillCount = (await skillService.listSkills()).length
    hub.publish({
      type: 'notice',
      level: 'info',
      text: `云端 Agent 运行时已重启，已加载 ${skillCount} 个技能`,
      at: Date.now(),
      key: `runtime-restart-${appliedSkillsRevision}-${Date.now()}`,
    })
    logger.info(`[cloud] cloud agent runtime explicitly restarted (${skillCount} skill(s))`)
    return {
      ok: true,
      reloaded: true,
      message: `Cloud agent runtime restarted (${skillCount} skill(s) loaded).`,
      runtime: getSkillRuntimeStatus(),
    }
  }

  interface ResolvedCloudConfig {
    stamp: number
    providerId: string
    model: string
    credentialCipher: string
    credential: { type: 'api_key'; key?: string } | { type: 'oauth'; [key: string]: unknown }
  }

  /** 回滚到上一份可用配置时的内存凭证覆盖，避免读取磁盘上已写入的坏配置 */
  let rollbackConfigOverride: { providerId: string; credentialCipher: string } | null = null

  /**
   * 云端凭证存储：读 `CloudStore` 里那条加密记录，凭证整体（含 OAuth token）
   * 只在内存里解密。与设备端各自独立、互不同步（D19）。
   */
  const credentials = createCloudCredentialStore({
    readConfig: () => {
      if (rollbackConfigOverride) return rollbackConfigOverride
      const record = store.getCloudConfig()
      return record ? { providerId: record.providerId, credentialCipher: record.credentialCipher } : null
    },
    saveCredential: (providerId, credentialCipher) => {
      if (rollbackConfigOverride && rollbackConfigOverride.providerId === providerId) {
        rollbackConfigOverride = { providerId, credentialCipher }
      }
      return store.saveCloudCredential(providerId, credentialCipher)
    },
    clearCredential: () => {
      rollbackConfigOverride = null
      return store.clearCloudConfig()
    },
    encryptionKey: config.encryptionKey,
    logger,
  })

  /** 读磁盘配置并解密凭证；解密失败返回 null（换过 `PI_CLOUD_ENC_KEY` 的典型表现） */
  function resolveConfig(): ResolvedCloudConfig | null {
    const record = store.getCloudConfig()
    if (!record) return null
    try {
      const credential = JSON.parse(
        decryptSecret(record.credentialCipher, config.encryptionKey)
      ) as ResolvedCloudConfig['credential']
      return {
        stamp: record.updatedAt,
        providerId: record.providerId,
        model: record.model,
        credentialCipher: record.credentialCipher,
        credential,
      }
    } catch {
      logger.error('[cloud] cannot decrypt the stored credential; re-push it from the client')
      return null
    }
  }

  /** 磁盘上的配置比运行中的新，且不是已失败的那份 → 返回它的 stamp */
  function pendingConfigStamp(): number | null {
    const record = store.getCloudConfig()
    if (!record) return null
    if (runningConfigStamp === record.updatedAt) return null
    if (failedConfigStamp === record.updatedAt) return null
    return record.updatedAt
  }

  function hasPendingMcpReload(): boolean {
    return mcpRevision !== appliedMcpRevision || webSearchRevision !== appliedWebSearchRevision
  }

  /**
   * 云端 MCP 配置变更后触发刷新：
   * - 空闲且已初始化时立即平滑重建运行时（卸载旧 MCP 宿主、装载新 MCP 工具集）
   * - 会话正在执行轮次时绝不打断，保留版本号差延迟到下一轮边界 `ensureAgent()` 生效
   */
  function scheduleMcpReload(): void {
    mcpRevision += 1
    if (closing || !agentReady || sessionPool.hasAnyBusy() || subagents.hasActiveRuns()) return
    void applyConfig().catch((error) => {
      logger.warn('[cloud] scheduled MCP reload failed:', error)
    })
  }

  async function scheduleWebSearchReload(): Promise<void> {
    webSearchRevision += 1
    // 会话或后台子任务在途时绝不中途篡改进程环境变量与 web-search.json，延后至轮次边界 startAgent 生效
    if (closing || sessionPool.hasAnyBusy() || subagents.hasActiveRuns()) return
    await applyCloudWebSearchRuntime(
      config.agentDir,
      loadCloudWebSearchConfig(store, config.encryptionKey, logger)
    )
    if (!agentReady) return
    void applyConfig().catch((error) => {
      logger.warn('[cloud] scheduled web search reload failed:', error)
    })
  }

  let lastActivityAt = Date.now()
  let dreamRunning = false
  let lastDreamSettledAt = 0
  let dreamBackoffUntil = 0
  let dreamConsecutiveFailures = 0
  const companionIdleExtractMs =
    typeof hooks.companionIdleExtractMs === 'number' && Number.isFinite(hooks.companionIdleExtractMs)
      ? Math.max(100, hooks.companionIdleExtractMs)
      : CLOUD_IDLE_EXTRACT_MS
  const roleLastSettledAt = new Map<string, number>()
  const idleExtractingRoles = new Set<string>()
  const idleExtractBackoffUntil = new Map<string, number>()
  const activeIdleExtracts = new Set<Promise<void>>()

  function runIdleCompanionExtractForRole(roleId: string): void {
    if (closing || !agentReady || idleExtractingRoles.has(roleId)) return
    const role = store.getRole(roleId)
    if (
      !role ||
      role.archived ||
      !isCompanionModeConfig(role.companionConfig) ||
      role.capabilities.memoryReadWrite === false
    ) {
      roleLastSettledAt.delete(roleId)
      return
    }
    idleExtractingRoles.add(roleId)
    const task = (async () => {
      try {
        const loaded = sessionPool.getIfLoaded(roleId)
        if (!loaded) {
          roleLastSettledAt.delete(roleId)
          return
        }
        const history = await loaded.history()
        if (closing) return
        const { added, livingState } = await extractIdleCompanionMemories({
          role,
          messages: history
            .filter(
              (m): m is typeof m & { role: 'user' | 'assistant' } =>
                m.role === 'user' || m.role === 'assistant'
            )
            .map((m) => ({ id: m.id, role: m.role, text: m.text, at: m.at })),
          memoryStore,
          cloudStore: store,
          complete: completeAuxiliary,
          now: Date.now(),
        })
        roleLastSettledAt.delete(roleId)
        idleExtractBackoffUntil.delete(roleId)
        if (added.length > 0 || livingState) {
          logger.info(
            `[cloud] companion idle extract (${role.id}): +${added.length} memories, livingState=${Boolean(livingState?.summary)}`
          )
        }
        if (added.length > 0) {
          void embeddingService.indexMissingMemories(16)
        }
      } catch (error) {
        idleExtractBackoffUntil.set(roleId, Date.now() + 5 * 60_000)
        logger.warn(`[cloud] companion idle extract failed (${roleId}):`, error)
      } finally {
        idleExtractingRoles.delete(roleId)
      }
    })()
    activeIdleExtracts.add(task)
    void task.finally(() => activeIdleExtracts.delete(task))
  }

  async function triggerDream(trigger: 'idle' | 'manual', targetRoleId?: string | null) {
    if (dreamRunning) return null
    dreamRunning = true
    try {
      if (trigger === 'manual') {
        await ensureAgent().catch(() => false)
      }
      const allActiveRoles = store.listRoles({ includeArchived: targetRoleId !== undefined })
      const validRoleIds = new Set(allActiveRoles.map((role) => role.id))
      const notifPrefs = store.getNotificationPrefs()
      const record = await runDreamConsolidation(
        memoryStore,
        trigger,
        completeAuxiliary,
        Date.now(),
        targetRoleId,
        {
          validRoleIds,
          cloudStore: store,
          companionRoles: allActiveRoles,
          timezone: notifPrefs?.quietTimezone || 'Asia/Shanghai',
        }
      )
      dreamConsecutiveFailures = 0
      dreamBackoffUntil = 0
      if (trigger === 'idle') {
        lastDreamSettledAt = Date.now()
      }
      if (record) {
        hub.publish({
          type: 'notice',
          level: 'info',
          text: `梦境整理：${record.summary}`,
          at: record.at,
          key: `dream-${record.id}`,
        })
        logger.info(`[cloud] dream (${trigger}): ${record.summary}`)
      }
      return record
    } catch (error) {
      dreamConsecutiveFailures += 1
      const backoffMs = Math.min(
        60 * 60_000,
        5 * 60_000 * Math.pow(3, Math.max(0, dreamConsecutiveFailures - 1))
      )
      dreamBackoffUntil = Date.now() + backoffMs
      if (trigger === 'idle' && dreamConsecutiveFailures >= 5) {
        // 连续多次失败后停止空转，待下一次用户活动后再重新评估
        lastDreamSettledAt = Date.now()
      }
      logger.warn('[cloud] dream consolidation failed:', error)
      return null
    } finally {
      dreamRunning = false
    }
  }

  function hasActiveTasks(): boolean {
    return store.listTasks().some((task) => !isTerminalTaskStatus(task.status))
  }

  /** 用给定配置建运行时并续上唯一会话 */
  async function startAgent(resolved: ResolvedCloudConfig): Promise<boolean> {
    const targetMcpRevision = mcpRevision
    const targetWebSearchRevision = webSearchRevision
    const targetSkillsRevision = skillsRevision
    // 必须在 AgentManager 加载 pi-web-access 扩展之前固定 PI_CODING_AGENT_DIR 并落盘 web-search.json
    await applyCloudWebSearchRuntime(
      config.agentDir,
      loadCloudWebSearchConfig(store, config.encryptionKey, logger)
    )
    const webAccessExtensionPaths = hooks.webAccessExtensionPaths
      ? hooks.webAccessExtensionPaths()
      : resolveCloudWebAccessExtensionPaths(logger)
    const enabledMcpServers = loadCloudMcpServers(store, config.encryptionKey, logger).filter(
      (server) => server.enabled
    )
    await fs.mkdir(userSkillsDir, { recursive: true }).catch(() => undefined)
    const additionalSkillPaths = resolveSkillPaths()
    const readGuardDeps = buildReadGuardDeps()
    const result = await agent.initialize({
      workspaceDir: config.workspaceDir,
      agentDir: config.agentDir,
      apiConfig: { providerId: resolved.providerId, modelId: resolved.model },
      credentials,
      modelsStore,
      allowModelNetwork: hooks.allowModelNetwork ?? true,
      logger,
      // 云端会话：无审批（mode=auto）、不挂计划与工作树扩展；按角色动态裁剪工具、Skills 排除表与 MCP 白名单
      builtinExtensions: { approval: false, plan: false, worktree: false },
      webAccessExtensionPaths,
      additionalSkillPaths: additionalSkillPaths.length > 0 ? additionalSkillPaths : undefined,
      toolAllowlist: [...CLOUD_TOOL_NAMES],
      allowMcpTools: true,
      mcpServers: enabledMcpServers,
      mcpCwd: config.workspaceDir,
      mcpOutputRedactor: redactCloudMcpOutput,
      resolveSessionDir: (sessionId) => sessionPool.resolveSessionDirForSession(sessionId),
      resolveSessionToolPolicy: (sessionId) => {
        const roleId = sessionPool.resolveRoleIdForSession(sessionId)
        const role = store.getRole(roleId)
        return role ? compileRoleToolPolicy(role) : undefined
      },
      extensionFactories: [createCloudWebGuardExtension(logger)],
      getSessionExtensionFactories: (sessionId) => {
        const roleId = sessionPool.resolveRoleIdForSession(sessionId)
        return [
          approvalBroker.createExtension(roleId),
          createCloudReadGuardExtension(readGuardDeps, { roleId }),
          createCloudBashToolExtension({ store, runtime: bashRuntime }, { roleId }),
          createCloudToolsExtension({ store, hub, dispatcher, roleId }),
          createCloudMemoryToolsExtension(memoryStore, {
            scoreQuery: (query) => embeddingService.scoreMemoriesForQuery(query),
            getRoleContext: () => {
              const role = store.getRole(roleId)
              return {
                roleId,
                isDefault: role ? role.isDefault : roleId === CLOUD_DEFAULT_ROLE_ID,
                memoryPolicy: role?.memoryPolicy ?? 'global_plus_role',
              }
            },
          }),
          createCloudScheduleToolsExtension(scheduler, {
            defaultRoleId: roleId,
            allowSubagentExecution: () => store.getRole(roleId)?.capabilities.subagents !== false,
          }),
          createCloudKnowledgeToolsExtension(knowledge, {
            allowWrite: true,
            getPreferredTags: () => store.getRole(roleId)?.knowledgeTags ?? [],
          }),
          createCloudSubagentToolsExtension(subagents, {
            callerRoleId: roleId,
          }),
          createCloudFileWriteToolsExtension(cloudDocToolsDeps, {
            roleId,
            approvalGuard: docApprovalGuard,
          }),
          createCloudMemoryExtension(memoryStore, {
            complete: completeAuxiliary,
            onExtracted: () => {
              void embeddingService.indexMissingMemories(16)
            },
            logger,
            resolveRoleContext: async (queryText) => {
              const role = store.getRole(roleId)
              const [
                roleSoulText,
                roleUserProfileText,
                roleExamplesText,
                semanticScores,
                contextUsageRes,
              ] = await Promise.all([
                role
                  ? readRoleSoulFromDisk(config.dataDir, role.id, role.systemPrompt)
                  : Promise.resolve(undefined),
                role
                  ? readRoleUserProfileFromDisk(config.dataDir, role.id)
                  : Promise.resolve(undefined),
                role
                  ? readRoleExamplesFromDisk(config.dataDir, role.id)
                  : Promise.resolve(undefined),
                embeddingService.scoreMemoriesForQuery(queryText),
                typeof agent.getContextUsage === 'function'
                  ? agent.getContextUsage(sessionId).catch(() => null)
                  : Promise.resolve(null),
              ])
              const contextWindowTokens =
                contextUsageRes &&
                contextUsageRes.success &&
                typeof contextUsageRes.usage?.contextWindow === 'number'
                  ? contextUsageRes.usage.contextWindow
                  : undefined
              const delegatableRoles = role?.capabilities.subagents
                ? store.listRoles({ includeArchived: false })
                : undefined
              const notifPrefs = store.getNotificationPrefs()
              const loadedSession = sessionPool.getIfLoaded(roleId)
              const lastUserMessageAt =
                loadedSession?.getPreviousInteractionAt() ?? role?.lastMessageAt ?? null
              const livingState = store.getRoleLivingState(roleId)
              const recentDiaries =
                role && isCompanionModeConfig(role.companionConfig)
                  ? store.listRoleDiaryEntries(roleId, 4)
                  : undefined
              return {
                role,
                roleSoulText,
                roleUserProfileText,
                roleExamplesText,
                delegatableRoles,
                livingState,
                ...(recentDiaries && recentDiaries.length > 0 ? { recentDiaries } : {}),
                semanticScores,
                ...(contextWindowTokens ? { contextWindowTokens } : {}),
                docPathIndex: {
                  dataDir: config.dataDir,
                  ...(!role || role.isDefault
                    ? { roles: store.listRoles({ includeArchived: false }) }
                    : {}),
                },
                temporalContext: {
                  nowMs: Date.now(),
                  timezone: notifPrefs?.quietTimezone || 'Asia/Shanghai',
                  lastUserMessageAt,
                },
              }
            },
          }),
        ]
      },
      getDefaultPermissionLevel: () => 'auto',
      onAgentSettled: (sessionId) => {
        const now = Date.now()
        lastActivityAt = now
        const settledRoleId = sessionPool.resolveRoleIdForSession(sessionId)
        const settledRole = store.getRole(settledRoleId)
        if (settledRole && !settledRole.archived && isCompanionModeConfig(settledRole.companionConfig)) {
          roleLastSettledAt.set(settledRoleId, now)
        }
        sessionPool.onAgentSettled(sessionId)
      },
    })
    if (!result.success) {
      logger.error('[cloud] agent initialize failed:', result.error)
      hub.publish({
        type: 'notice',
        level: 'error',
        text: `云端 Agent 初始化失败：${result.error ?? 'unknown error'}`,
        at: Date.now(),
        key: 'agent-init-failed',
      })
      return false
    }
    const opened = await sessionPool.openDefault()
    if (!opened.ok) {
      logger.error('[cloud] session open failed:', opened.error)
      return false
    }
    agentReady = true
    runningConfigStamp = resolved.stamp
    appliedMcpRevision = targetMcpRevision
    appliedWebSearchRevision = targetWebSearchRevision
    appliedSkillsRevision = targetSkillsRevision
    lastGoodConfig = resolved
    hub.publish({ type: 'cloud_status', roleId: CLOUD_DEFAULT_ROLE_ID, status: 'idle' })
    logger.info(`[cloud] cloud agent ready (${resolved.providerId} / ${resolved.model})`)
    return true
  }

  /**
   * F-13：配置轮换只在**轮次边界**生效——而且落在“下一轮开始之前”，不在 `agent_settled` 里重建。
   *
   * 为什么不在 settle 里重建：`agent_settled` 在事件分发过程中触发，此时 `dispose()` 会销毁正在分发
   * 事件的会话；改在入口处重建还能顺带避开“settle 与新消息同 tick”的竞态（入口本来就要 await）。
   *
   * 为什么只有探测通过才“先拆后建”：`initialize()` 会写进程级的 Provider Key，失败时释放会把环境还原成
   * **进程原值**而不是旧 Key，反而毒掉正在跑的旧实例（§3.1）。而 `initialize()` 本身不看 Key 与模型是否
   * 真实存在（它查的 models.json 就是按这份配置生成的），所以“推错 Key 也报已生效”的坑只能靠探测堵。
   */
  async function applyConfig(): Promise<void> {
    if (applyingConfig) {
      await applyingConfig
      return
    }
    const configPending = pendingConfigStamp() !== null
    const mcpPending = hasPendingMcpReload()
    if (!configPending && !mcpPending) return
    // 本轮或后台子任务在跑就不动它：等全部空闲或下一次入口边界再生效
    if (sessionPool.hasAnyBusy() || subagents.hasActiveRuns()) return

    let restarted = false
    applyingConfig = (async () => {
      approvalBroker.dispose('Cloud agent runtime is reloading.')
      if (!configPending && mcpPending) {
        const current = lastGoodConfig ?? resolveConfig()
        if (!current) return
        logger.info('[cloud] reloading cloud agent to apply MCP / web-search changes')
        agentReady = false
        runningConfigStamp = null
        sessionPool.detachAllAfterAgentDispose()
        await agent.dispose().catch((error) => {
          logger.warn('[cloud] agent dispose failed during MCP / web-search reload:', error)
        })
        restarted = await startAgent(current)
        if (!restarted) {
          logger.warn('[cloud] cloud agent restart failed after MCP / web-search change')
        }
        return
      }

      const resolved = resolveConfig()
      if (!resolved) {
        const record = store.getCloudConfig()
        if (record) failedConfigStamp = record.updatedAt
        return
      }
      const previous = lastGoodConfig

      logger.info(`[cloud] applying new cloud config: ${resolved.providerId} / ${resolved.model}`)
      agentReady = false
      runningConfigStamp = null
      // 尝试新配置前必须先清空旧回滚覆盖，否则 credentials.readConfig 会一直读回滚旧密钥导致新配置永久无法生效
      rollbackConfigOverride = null
      sessionPool.detachAllAfterAgentDispose()
      await agent.dispose().catch((error) => {
        logger.warn('[cloud] agent dispose failed:', error)
      })

      if (await startAgent(resolved)) {
        restarted = true
        rollbackConfigOverride = null
        failedConfigStamp = null
        hub.publish({
          type: 'notice',
          level: 'info',
          text: `云端模型配置已生效：${resolved.providerId} / ${resolved.model}`,
          at: Date.now(),
          key: `config-applied-${resolved.stamp}`,
        })
        return
      }

      // 回滚：坏配置不能把云端打死，切回上一份可用配置的内存凭证重建，绝不读磁盘上的坏凭证
      failedConfigStamp = resolved.stamp
      if (previous) {
        rollbackConfigOverride = {
          providerId: previous.providerId,
          credentialCipher: previous.credentialCipher,
        }
        if (await startAgent(previous)) {
          restarted = true
          hub.publish({
            type: 'notice',
            level: 'warn',
            text: '新配置不可用，已回退到上一份可用配置；检查后重新推送即可',
            at: Date.now(),
            key: `config-rollback-${resolved.stamp}`,
          })
        } else {
          rollbackConfigOverride = null
        }
      }
    })()
    try {
      await applyingConfig
    } finally {
      applyingConfig = null
    }
    // 重载窗口内若又有新的 MCP 变更且当前空闲，顺手补齐最后一版
    if (
      restarted &&
      !closing &&
      !sessionPool.hasAnyBusy() &&
      !subagents.hasActiveRuns() &&
      (pendingConfigStamp() !== null || hasPendingMcpReload())
    ) {
      await applyConfig()
    }
  }

  /**
   * 懒初始化 + 轮次边界换配（F-10 / F-13）。
   * 没有配置时控制面照常工作（能看到设备、配对、健康检查），只是不能对话。
   * `applyPendingConfig: false` 用于只读快照路径：冷启时拉历史，但不销毁重建已有运行时。
   */
  async function ensureAgent(options: { applyPendingConfig?: boolean } = {}): Promise<boolean> {
    const applyPendingConfig = options.applyPendingConfig !== false
    if (applyingConfig) await applyingConfig
    if (agentReady) {
      // 模型配置或 MCP 服务器换过就在本轮开始前生效；这一句是轮次边界重载的唯一触发点
      if (applyPendingConfig && (pendingConfigStamp() !== null || hasPendingMcpReload())) {
        await applyConfig()
      }
      return agentReady
    }
    if (agentInitializing) return agentInitializing
    agentInitializing = (async () => {
      const resolved = resolveConfig()
      if (!resolved) {
        hub.publish({
          type: 'notice',
          level: 'warn',
          text: '云端模型配置尚未推送，请在「云端配置」里填写后重试',
          at: Date.now(),
          key: 'missing-cloud-config',
        })
        return false
      }
      // 刚失败过的那份配置不再重试；有上一份可用配置就用它起来（挂载回滚覆盖凭证，避免读磁盘坏密钥）
      if (failedConfigStamp === resolved.stamp) {
        if (lastGoodConfig) {
          rollbackConfigOverride = {
            providerId: lastGoodConfig.providerId,
            credentialCipher: lastGoodConfig.credentialCipher,
          }
          const ok = await startAgent(lastGoodConfig)
          if (!ok) rollbackConfigOverride = null
          return ok
        }
        return false
      }
      rollbackConfigOverride = null
      // 首次建运行时**不探测**：拉历史（buildSnapshot → 这里）不能依赖供应商可达，
      // 否则网络抖一下连历史都看不见了。坏 Key 会在轮换时（有旧运行时可比）被拦下。
      const ok = await startAgent(resolved)
      if (!ok) failedConfigStamp = resolved.stamp
      return ok
    })()
    try {
      return await agentInitializing
    } finally {
      agentInitializing = null
    }
  }

  const ATTACHMENT_PRUNE_INTERVAL_MS = 6 * 60 * 60_000
  const DREAM_CHECK_INTERVAL_MS = 60_000
  let lastAttachmentPruneAt = Date.now()
  let lastDreamCheckAt = 0

  const sweeper = setInterval(() => {
    void dispatcher.sweepTimeouts().catch((error) => logger.warn('[cloud] sweeper failed:', error))
    loginLimiter.prune()
    pairLimiter.prune()
    // F-41：无活跃工单且空闲 ≥30 分钟、且自上次整理以来有新活动或自动记忆可整理时，触发梦境整理
    const now = Date.now()
    if (now - lastAttachmentPruneAt >= ATTACHMENT_PRUNE_INTERVAL_MS) {
      lastAttachmentPruneAt = now
      runAttachmentPrune((error) => logger.warn('[cloud] periodic attachment prune failed:', error))
    }
    // Phase 2.2：陪伴角色对话静默达阈值后增量抽取情景记忆并刷新 Living State
    if (agentReady && !sessionPool.hasAnyBusy() && !subagents.hasActiveRuns()) {
      for (const [roleId, settledAt] of roleLastSettledAt.entries()) {
        if (
          now - settledAt >= companionIdleExtractMs &&
          now >= (idleExtractBackoffUntil.get(roleId) ?? 0) &&
          !idleExtractingRoles.has(roleId)
        ) {
          runIdleCompanionExtractForRole(roleId)
        }
      }
    }
    // 先检查零开销内存条件与 60s 节流，仅在满足闲置窗口时再查 SQLite，避免每 5s 全表扫描
    if (
      agentReady &&
      !dreamRunning &&
      now >= dreamBackoffUntil &&
      now - lastDreamCheckAt >= DREAM_CHECK_INTERVAL_MS &&
      now - lastActivityAt >= CLOUD_DREAM_IDLE_MS &&
      !sessionPool.hasAnyBusy() &&
      !subagents.hasActiveRuns()
    ) {
      lastDreamCheckAt = now
      const lastDreamAnchor = Math.max(memoryStore.lastDreamAt(), lastDreamSettledAt)
      if (lastActivityAt > lastDreamAnchor && !hasActiveTasks()) {
        const hasFreshAutoMemory = memoryStore.hasAutoMemoryUpdatedAfter(lastDreamAnchor)
        const hasFreshCompanionLiving =
          !hasFreshAutoMemory &&
          store
            .listRoles({ includeArchived: false })
            .some(
              (role) =>
                isCompanionModeConfig(role.companionConfig) &&
                (store.getRoleLivingState(role.id)?.updatedAt ?? 0) > lastDreamAnchor
            )
        if (hasFreshAutoMemory || hasFreshCompanionLiving) {
          void triggerDream('idle')
        }
      }
    }
  }, 5_000)
  sweeper.unref?.()

  let closePromise: Promise<void> | null = null

  const cloudServer: CloudServer = {
    config,
    store,
    memoryStore,
    scheduler,
    attachments,
    knowledge,
    approvalBroker,
    subagents,
    pushService,
    embeddingService,
    proactiveEngine,
    voiceService,
    roleWizard,
    skillService,
    restartRuntime,
    hub,
    dispatcher,
    session,
    sessionPool,
    server,
    snapshot: buildSnapshot,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => {
          hub.startHeartbeat()
          void ensureColdMetadataHydrated()
          void ensureAgent().catch((error) => {
            logger.warn('[cloud] initial ensureAgent failed:', error)
          })
          const address = server.address()
          const port = typeof address === 'object' && address ? address.port : config.port
          logger.info(`[cloud] listening on ${config.host}:${port}`)
          resolve(port)
        })
      }),
    close: () => {
      if (closePromise) return closePromise
      closePromise = (async () => {
        closing = true
        clearInterval(sweeper)
        dispatcher.dispose()
        // 1. 先停接新连接并等待在途 HTTP 请求排空，防止请求撞上已关闭的 SQLite store
        const serverClosed = server.listening
          ? new Promise<void>((resolve) => {
              let settled = false
              const finish = () => {
                if (settled) return
                settled = true
                clearTimeout(forceTimer)
                resolve()
              }
              const forceTimer = setTimeout(() => {
                server.closeAllConnections?.()
                finish()
              }, 5_000)
              forceTimer.unref?.()
              server.close(() => finish())
              server.closeIdleConnections?.()
            })
          : Promise.resolve()
        if (activeHttpRequests > 0) {
          await Promise.race([
            new Promise<void>((resolve) => {
              httpDrainResolvers.push(resolve)
            }),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 5_000)
              timer.unref?.()
            }),
          ])
        }
        // 2. 停止调度器、审批代理、后台子任务与 WS 连接并等在途设备帧与后台子任务收尾
        scheduler.stop()
        proactiveEngine.stop()
        roleWizard.dispose()
        approvalBroker.dispose('Cloud service is shutting down.')
        bashRuntime.dispose()
        subagents.dispose()
        hub.stop()
        wsServer.close()
        await serverClosed
        await Promise.allSettled([
          ...deviceFrameChains.values(),
          scheduler.awaitIdle(3_000),
          proactiveEngine.awaitIdle(3_000),
          subagents.awaitIdle(3_000),
        ])
        // 3. 停止并释放云端 Agent（先等在途冷数据预热、附件清理与初始化/重载收尾，确保所有句柄与 McpClientHost 子进程完整关闭）
        sessionPool.dispose()
        if (coldMetadataHydrating) await coldMetadataHydrating.catch(() => undefined)
        if (activeAttachmentPrune) await activeAttachmentPrune.catch(() => undefined)
        if (activeIdleExtracts.size > 0) {
          await Promise.allSettled([...activeIdleExtracts])
        }
        if (applyingConfig) await applyingConfig.catch(() => undefined)
        if (agentInitializing) await agentInitializing.catch(() => undefined)
        await sessionPool.stopAllReplies().catch(() => undefined)
        await embeddingService.dispose().catch(() => undefined)
        await agent.dispose().catch(() => undefined)
        // 4. 最后刷盘并关闭 store，确保上述所有收尾逻辑都不碰已关闭句柄
        await memoryStore.flush().catch(() => undefined)
        await store.flush().catch(() => undefined)
        store.close()
      })()
      return closePromise
    },
  }

  return cloudServer
}

function formatAwayItemStatus(item: CloudAwaySummaryItem): string {
  switch (item.status) {
    case 'done':
      return '已完成'
    case 'failed':
      return '失败'
    case 'waiting_human':
      return '等待决定'
    case 'interrupted':
      return '因退出应用中断'
    case 'cancelled':
      return item.terminalReason === 'device-offline' ? '因设备离线取消' : '已取消'
    case 'expired':
      return '派发超时'
    case 'rejected':
      return '被拒绝'
    default:
      return item.status
  }
}

/** 构造「你离开期间…」汇总（F-51 / A-23）；无终态或等待决定工单时返回 undefined */
export function buildAwaySummary(
  tasks: CloudTaskSnapshot[],
  since: number,
  until: number
): CloudAwaySummary | undefined {
  const items: CloudAwaySummaryItem[] = []
  for (const task of tasks) {
    if (isTerminalTaskStatus(task.status)) {
      const at = task.finishedAt ?? task.updatedAt
      if (at >= since) {
        items.push({
          taskId: task.id,
          title: task.spec.title,
          status: task.status,
          terminalReason: task.terminalReason,
          at,
        })
      }
      continue
    }
    if (task.status === 'waiting_human' && task.updatedAt >= since) {
      items.push({
        taskId: task.id,
        title: task.spec.title,
        status: task.status,
        at: task.updatedAt,
      })
    }
  }
  if (items.length === 0) return undefined
  items.sort((a, b) => a.at - b.at)
  const text = `你离开期间：${items
    .map((item) => `${item.taskId}（${item.title}）${formatAwayItemStatus(item)}`)
    .join('；')}`
  return { since, until, items, text }
}

function sanitize(input: unknown): CloudWorkspaceInfo[] {
  if (!Array.isArray(input)) return []
  const result: CloudWorkspaceInfo[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const workspacePath = String(record.path ?? '').trim()
    if (!workspacePath) continue
    result.push({
      path: workspacePath.slice(0, 1024),
      name: String(record.name ?? workspacePath.split(/[\\/]/).pop() ?? 'workspace').slice(0, 80),
      remote: record.remote ? String(record.remote).slice(0, 300) : undefined,
      defaultBranch: record.defaultBranch ? String(record.defaultBranch).slice(0, 120) : undefined,
      isGit: record.isGit !== false,
    })
  }
  return result
}

/** 直接运行（systemd ExecStart）：失败一律非零退出，交给 Restart=always 重试 */
const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join('dist', 'main.js'))

if (invokedDirectly) {
  const server = await createCloudServer()
  await server.listen()
  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[cloud] ${signal} received, shutting down`)
    await server.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

export { loadCloudMcpServers }
export type { WebSocket }
