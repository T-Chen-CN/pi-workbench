/**
 * 控制面 REST 路由共享上下文：依赖契约、鉴权/同源/scrypt 并发槽位与公共辅助函数。
 */

import type { Credential } from '@earendil-works/pi-ai'
import {
  CLOUD_DEFAULT_ROLE_ID,
  type CloudRoleSummary,
  type CloudSkillRuntimeStatus,
  type CloudSnapshot,
  type McpServerConfig,
  type McpServerStatus,
  type McpTestResult,
  type TrackedModelsStore,
} from 'pi-bridge'
import type { CloudConfig } from '../config.js'
import type { CloudStore, DeviceRecord } from '../store/store.js'
import type { AttemptLimiter } from '../auth/rate-limit.js'
import { readCookie, SESSION_COOKIE, verifySessionCookie } from '../auth/session-cookie.js'
import {
  HttpError,
  isAllowedSameOriginFetch,
  type RequestContext,
  type Router,
} from './router.js'
import { decryptSecret } from '../secure/config-crypto.js'
import type { AuthorizationRecord } from '../tasks/authorization.js'
import type { CloudSession } from '../agent/cloud-session.js'
import type { CloudSessionPool } from '../agent/session-pool.js'
import type { CloudRoleWizardService } from '../roles/role-wizard.js'
import type { CloudDreamRecord, CloudMemoryStore } from '../memory/memory-store.js'
import type { CloudScheduler } from '../scheduler/scheduler.js'
import type { CloudAttachmentStore } from '../knowledge/attachments.js'
import type { CloudKnowledgeService } from '../knowledge/knowledge-service.js'
import type { CloudApprovalBroker } from '../agent/approval-broker.js'
import type { CloudSubagentRunner } from '../subagent/runner.js'
import type { CloudEmbeddingService } from '../memory/embedding-service.js'
import type { CloudProactiveEngine } from '../companion/proactive-engine.js'
import type { CloudVoiceService } from '../companion/voice-service.js'
import type { CloudPushService } from '../notifications/push-service.js'
import type { CloudSkillService } from '../skills/skill-service.js'
import type { TaskDispatcher } from '../tasks/dispatcher.js'

export interface RouteDeps {
  config: CloudConfig
  store: CloudStore
  dispatcher: TaskDispatcher
  session: CloudSession
  /** 多角色会话池（缺省时退回单会话 session，兼容仅测单会话 HTTP 的单测） */
  sessionPool?: CloudSessionPool
  /** Agent 运行时是否已初始化就绪（供 /v1/health 探测，不依赖单会话句柄是否被淘汰） */
  isAgentReady?: () => boolean
  /** 角色列表汇总回调（含实时状态与单角色未读数） */
  listRoleSummaries?: (includeArchived?: boolean) => CloudRoleSummary[]
  /** 角色增删改后广播 roles_updated 事件 */
  onRolesChanged?: () => void
  /** 角色被归档时联动清理其定时任务、挂起审批、运行中子任务与派活授权 */
  onRoleArchived?: (roleId: string) => Promise<void> | void
  /** 角色被硬删除后清理内存中的单角色未读、已读缓存与关联运行态 */
  onRoleDeleted?: (roleId: string) => Promise<void> | void
  /** 模型配置更新后触发空闲态热重载（修复纯定时子任务实例配置不生效） */
  onConfigChanged?: () => void
  loginLimiter: AttemptLimiter
  pairLimiter: AttemptLimiter
  snapshot: () => Promise<CloudSnapshot>
  /** 配置保存前的轻量 Key 探测（D24） */
  probeConfig: (
    input: { providerId: string; apiKey: string }
  ) => Promise<{ ok: true; warning?: string } | { ok: false; reason: string }>
  /** 撤销设备后立即断开在线连接（可选，兼容只测 HTTP 的单测） */
  onDeviceRevoked?: (deviceId: string) => void
  /** 工作区清单经 HTTP 更新后广播到 WS 客户端 */
  onWorkspacesUpdated?: (deviceId: string) => void
  /** 授权列表新增/消耗/撤销后广播 authorizations_updated 事件 */
  onAuthorizationsChanged?: () => void
  /** 管理员登出后立即断开在线 Web 客户端 WS */
  onLogout?: () => void
  /** 客户端上报已读游标（F-52 / C-03c；多角色支持按 roleId 清零） */
  onMarkRead?: (
    seq?: number,
    roleId?: string
  ) => Promise<{
    lastReadSeq: number
    unreadCount: number
    roleId?: string
    roleUnreadCount?: number
  }>
  /** 云端记忆与留存文档存储（C-03a） */
  memoryStore?: CloudMemoryStore
  /** 手动触发一次梦境整理（F-41 / C-03a；可选指定 roleId） */
  onRunDream?: (roleId?: string | null) => Promise<CloudDreamRecord | null>
  /** 获取云端 Agent 当前已连接的 MCP 运行期状态（Phase F） */
  getMcpStatuses?: () => McpServerStatus[]
  /** 云端 MCP 配置变更通知（空闲立即热重载，忙时延后到下一轮边界） */
  onMcpChanged?: () => void
  /** 云端联网搜索配置变更通知（写 web-search.json + 同步环境变量，空闲立即重载，忙时延后到轮次边界） */
  onWebSearchChanged?: () => Promise<void> | void
  /** 云端定时任务与提醒调度器（Personal Agent M2a） */
  scheduler?: CloudScheduler
  /** 多模态附件存储（Personal Agent M3） */
  attachments?: CloudAttachmentStore
  /** 个人知识库服务（Personal Agent M3） */
  knowledge?: CloudKnowledgeService
  /** 云端外部写操作分级审批代理（Personal Agent P0-1） */
  approvalBroker?: CloudApprovalBroker
  /** 后台轻量 Sub-Agent 运行器（Personal Agent P0-2） */
  subagents?: CloudSubagentRunner
  /** 云端自有客户端通知与 Web Push 分发服务（Personal Agent Phase 1） */
  pushService?: CloudPushService
  /** 云端语义记忆向量检索服务（Companion Phase 2.3） */
  embeddingService?: CloudEmbeddingService
  /** 陪伴角色主动关怀心跳引擎（Companion Phase 3） */
  proactiveEngine?: CloudProactiveEngine
  /** 云端语音消息服务（Companion Phase 4：STT / TTS） */
  voiceService?: CloudVoiceService
  /** 对话式新建角色临时会话向导（方案 B：纯内存隔离，不污染任何角色） */
  roleWizard?: CloudRoleWizardService
  /** 云端 Agent Skills 文件管理服务 */
  skillService?: CloudSkillService
  /** Skill 增删改导入后标记需要显性重启云端 Agent 运行时 */
  onSkillsChanged?: () => void
  /** 查询当前云端 Agent 运行时与 Skills 重载状态 */
  getSkillRuntimeStatus?: () => CloudSkillRuntimeStatus
  /** 显性重启云端 Agent 运行时以重新扫描加载全部 Skills */
  onRestartRuntime?: () => Promise<
    | { ok: true; reloaded: boolean; message: string; runtime: CloudSkillRuntimeStatus }
    | { ok: false; busy?: boolean; error: string; runtime: CloudSkillRuntimeStatus }
  >
  /** 消息轻量反应变更后广播 `reaction_updated` 事件 */
  onReactionUpdated?: (roleId: string, messageId: string, reactions: string[]) => void
  /** 远端模型目录缓存（与 AgentManager 共用同一份 `models-store.json`） */
  modelsStore?: TrackedModelsStore
  /** 隔离测试单台 MCP 服务器（默认走 McpClientHost.testServer；测试可注入替身） */
  testMcpServer?: (config: McpServerConfig) => Promise<McpTestResult>
  /** 是否运行在生产模式（默认按 NODE_ENV === 'production' 判定） */
  isProduction?: boolean
  logger: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
    debug?: (...args: unknown[]) => void
  }
}

/** 所有凭据类失败对外同一个错误码（不透露「码是否存在 / 是否过期」） */
export const CREDENTIAL_ERROR = 'invalid-credential'

/** 解密已保存的凭证；坏了就当作未配置，让用户重配 */
export function decryptCredential(
  cipher: string,
  encryptionKey: Buffer
): Credential | undefined {
  try {
    return JSON.parse(decryptSecret(cipher, encryptionKey)) as Credential
  } catch {
    return undefined
  }
}

export function toAuthorizationView(record: AuthorizationRecord) {
  return {
    id: record.id,
    roleId: record.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID,
    items: record.items,
    quota: record.quota,
    used: record.used,
    confirmedAt: record.confirmedAt,
    confirmedSummary: record.confirmedSummary,
    expiresAt: record.expiresAt,
  }
}

export interface RouteRegistrationContext {
  router: Router
  deps: RouteDeps
  isProduction: boolean
  getActiveSetupToken: () => string | undefined
  clearActiveSetupToken: () => void
  withScryptSlot: <T>(fn: () => Promise<T>) => Promise<T>
  assertSameOriginForCookieMutation: (ctx: RequestContext) => void
  assertNotCrossSite: (ctx: RequestContext) => void
  verifyCurrentSession: (ctx: RequestContext) => boolean
  requireSession: (ctx: RequestContext) => void
  requireUser: (ctx: RequestContext) => void
  requireDevice: (ctx: RequestContext) => DeviceRecord
  requireAttachments: () => CloudAttachmentStore
}

export function createRouteContext(
  router: Router,
  deps: RouteDeps
): RouteRegistrationContext {
  const isProduction = deps.isProduction ?? process.env.NODE_ENV === 'production'
  /** 内存持有的一次性初始化口令；建号成功后立即清空 */
  let activeSetupToken = deps.config.setupToken?.trim() || undefined

  /** 限制并发 scrypt 次数，防止未鉴权并发登录/初始化瞬间打爆服务器内存（512 MiB VPS 保守限 2） */
  const MAX_CONCURRENT_SCRYPT = 2
  let activeScrypt = 0

  const withScryptSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeScrypt >= MAX_CONCURRENT_SCRYPT) {
      throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')
    }
    activeScrypt += 1
    try {
      return await fn()
    } finally {
      activeScrypt -= 1
    }
  }

  /** Cookie 鉴权写操作严格同源校验（阻断空请求体跨站 POST / DELETE CSRF） */
  const assertSameOriginForCookieMutation = (ctx: RequestContext): void => {
    const method = (ctx.req.method ?? 'GET').toUpperCase()
    if (method === 'GET' || method === 'HEAD') return
    if (
      !isAllowedSameOriginFetch(ctx.req, {
        requireOriginOrSameOriginFetchSite: true,
        allowNonProdJsonFallback: !isProduction,
      })
    ) {
      throw new HttpError(403, 'Cross-origin request rejected', 'forbidden-origin')
    }
  }

  /** 非 Cookie 写端点（/v1/setup、/v1/login）：阻断跨站 Origin 与 Sec-Fetch-Site */
  const assertNotCrossSite = (ctx: RequestContext): void => {
    const method = (ctx.req.method ?? 'GET').toUpperCase()
    if (method === 'GET' || method === 'HEAD') return
    if (!isAllowedSameOriginFetch(ctx.req, { requireOriginOrSameOriginFetchSite: false })) {
      throw new HttpError(403, 'Cross-origin request rejected', 'forbidden-origin')
    }
  }

  const verifyCurrentSession = (ctx: RequestContext): boolean => {
    if (!deps.store.getAccount()) return false
    const value = readCookie(ctx.req.headers.cookie, SESSION_COOKIE)
    return Boolean(
      verifySessionCookie(
        deps.config.cookieSecret,
        value,
        Date.now(),
        deps.store.getSessionVersion()
      )
    )
  }

  const requireSession = (ctx: RequestContext): void => {
    assertSameOriginForCookieMutation(ctx)
    if (!verifyCurrentSession(ctx)) throw new HttpError(401, 'Login required', 'unauthorized')
  }

  /**
   * 控制面鉴权：管理员 Cookie 与桌面端独立 `clientToken` 刻意拥有对等的控制面权限
   *（单用户自托管模型，两者都代表同一位管理员；严格拒绝仅限执行通道的设备 `token`）。
   */
  const requireUser = (ctx: RequestContext): void => {
    const header = ctx.req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (token) {
      const device = deps.store.findDeviceByClientToken(token)
      if (device) return
    }
    requireSession(ctx)
  }

  const requireDevice = (ctx: RequestContext): DeviceRecord => {
    const header = ctx.req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const device = token ? deps.store.findDeviceByToken(token) : undefined
    if (!device) throw new HttpError(401, 'Unknown or revoked device', 'unauthorized')
    return device
  }

  const requireAttachments = (): CloudAttachmentStore => {
    if (!deps.attachments) throw new HttpError(503, 'Attachment store not initialized')
    return deps.attachments
  }

  return {
    router,
    deps,
    isProduction,
    getActiveSetupToken: () => activeSetupToken,
    clearActiveSetupToken: () => {
      activeSetupToken = undefined
    },
    withScryptSlot,
    assertSameOriginForCookieMutation,
    assertNotCrossSite,
    verifyCurrentSession,
    requireSession,
    requireUser,
    requireDevice,
    requireAttachments,
  }
}
