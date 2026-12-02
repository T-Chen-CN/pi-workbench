/**
 * 控制面 REST（F-01 ~ F-12 / F-53 ~ F-54）。
 *
 * 只做三件事：身份（唯一管理员账号 + cookie 会话）、设备（6 位配对码 + token）、
 * 云端模型配置（AES-256-GCM 落盘、只回掩码）。会话内容一概不走 REST——
 * 那是 `/client/ws` 的事，避免一条逻辑连接被劈成两条腿（D-10）。
 */

import { randomBytes, timingSafeEqual } from 'crypto'
import {
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_MAX_ACTIVE_ROLES,
  cloudToolApprovalPolicySchema,
  isCloudRoleAvatar,
  isCompanionModeConfig,
  isMcpToolName,
  isValidCloudRoleId,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
  type CloudRoleAvatar,
  type CloudRoleMemoryPolicy,
  type CloudRoleSummary,
  type CloudSkillRuntimeStatus,
  type CloudSnapshot,
  type CloudWorkspaceInfo,
  type McpServerConfig,
  type McpServerStatus,
  type McpTestResult,
  type TrackedModelsStore,
} from 'pi-bridge'
import { mcpServerIdSchema } from 'pi-bridge/mcp'
import { toWebSearchConfigView } from 'pi-bridge/web-search'
import type { Credential } from '@earendil-works/pi-ai'
import {
  isApiKeySupportedProvider,
  isEffectiveCatalogModel,
  isKnownProvider,
  resolveCatalogModels,
} from '../agent/provider-models.js'
import type { CloudConfig } from '../config.js'
import type { CloudStore, DeviceRecord } from '../store/store.js'
import { PAIRING_CODE_TTL_MS } from '../store/store.js'
import {
  createPairingCode,
  createToken,
  hashPassword,
  hashToken,
  MAX_PASSWORD_BYTES,
  needsPasswordRehash,
  verifyPassword,
  verifyToken,
} from '../auth/credentials.js'
import type { AttemptLimiter } from '../auth/rate-limit.js'
import {
  clearSessionCookieHeader,
  issueSessionCookie,
  readCookie,
  SESSION_COOKIE,
  sessionCookieHeader,
  verifySessionCookie,
} from '../auth/session-cookie.js'
import {
  HttpError,
  isAllowedSameOriginFetch,
  Router,
  sendJson,
  type RequestContext,
} from './router.js'
import { decryptSecret, encryptSecret, maskSecret } from '../secure/config-crypto.js'
import {
  DEFAULT_AUTHORIZATION_TTL_MS,
  DEFAULT_QUOTA,
  type AuthorizationRecord,
} from '../tasks/authorization.js'
import type { CloudSession } from '../agent/cloud-session.js'
import type { CloudSessionPool } from '../agent/session-pool.js'
import {
  CLOUD_ROLE_TEMPLATES,
  allocateRoleId,
  sanitizeRoleSlug,
} from '../roles/role-policy.js'
import {
  CLOUD_EXAMPLES_MAX_BYTES,
  deleteRoleFiles,
  readRoleExamplesFromDisk,
  readRoleExamplesMetaFromDisk,
  readRoleSoulFromDisk,
  readRoleSoulMetaFromDisk,
  readRoleUserProfileFromDisk,
  readRoleUserProfileMetaFromDisk,
  saveRoleExamplesDoc,
  saveRoleSoulDoc,
  saveRoleUserProfileDoc,
  writeRoleFiles,
} from '../roles/role-files.js'
import type { CloudRoleWizardDraft, CloudRoleWizardService } from '../roles/role-wizard.js'
import type { CloudRoleRecord } from '../store/store.js'
import {
  CLOUD_DOC_MAX_BYTES,
  isWhitelistedDocName,
  type CloudDreamRecord,
  type CloudMemoryStore,
} from '../memory/memory-store.js'
import {
  buildMaskedCloudMcpStatus,
  canReuseExistingMcpSecrets,
  decryptCloudMcpRecord,
  listCloudMcpStatuses,
  normalizeCloudMcpSaveInput,
  resolveCloudMcpTestTarget,
  testCloudMcpServer,
} from '../mcp/cloud-mcp.js'
import {
  loadCloudWebSearchConfig,
  saveCloudWebSearchConfig,
  type SaveCloudWebSearchInput,
} from '../agent/web-search.js'
import type {
  CloudScheduler,
  CreateScheduleInput,
  UpdateScheduleInput,
} from '../scheduler/scheduler.js'
import {
  MAX_CLOUD_DOCUMENT_BYTES,
  type CloudAttachmentStore,
} from '../knowledge/attachments.js'
import {
  MAX_KNOWLEDGE_FILE_BYTES,
  type CloudKnowledgeService,
} from '../knowledge/knowledge-service.js'
import {
  normalizeCloudApprovalDecision,
  type CloudApprovalBroker,
} from '../agent/approval-broker.js'
import type { CloudSubagentRunner } from '../subagent/runner.js'
import type {
  CloudEmbeddingService,
  SaveCloudEmbeddingConfigInput,
} from '../memory/embedding-service.js'
import type { CloudProactiveEngine } from '../companion/proactive-engine.js'
import type {
  CloudVoiceService,
  SaveCloudVoiceConfigInput,
} from '../companion/voice-service.js'
import type {
  CloudPushService,
  RegisterPushSubscriptionInput,
  SaveNotificationPrefsInput,
} from '../notifications/push-service.js'
import {
  CLOUD_SKILL_MAX_FILE_BYTES,
  CLOUD_SKILL_MAX_ZIP_BYTES,
  type CloudSkillService,
} from '../skills/skill-service.js'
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
  ) => Promise<{ lastReadSeq: number; unreadCount: number; roleId?: string; roleUnreadCount?: number }>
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
const CREDENTIAL_ERROR = 'invalid-credential'

/** 解密已保存的凭证；坏了就当作未配置，让用户重配 */
function decryptCredential(
  cipher: string,
  encryptionKey: Buffer
): Credential | undefined {
  try {
    return JSON.parse(decryptSecret(cipher, encryptionKey)) as Credential
  } catch {
    return undefined
  }
}

export function buildRouter(deps: RouteDeps): Router {
  const router = new Router()
  const isProduction = deps.isProduction ?? process.env.NODE_ENV === 'production'
  /** 内存持有的一次性初始化口令；建号成功后立即清空 */
  let activeSetupToken = deps.config.setupToken?.trim() || undefined

  /** 限制并发 scrypt 次数，防止未鉴权并发登录/初始化瞬间打爆服务器内存 */
  const MAX_CONCURRENT_SCRYPT = 4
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

  router.get('/v1/health', () => {
    const ready = deps.isAgentReady ? deps.isAgentReady() : deps.session.currentSessionId !== null
    if (isProduction) {
      // 生产环境不向未鉴权调用方暴露 hasAccount / hasConfig，防止暴露未初始化窗口
      return {
        ok: true,
        version: deps.config.version,
        ready,
      }
    }
    return {
      ok: true,
      version: deps.config.version,
      ready,
      hasAccount: deps.store.getAccount() !== null,
      hasConfig: deps.store.getCloudConfig() !== null,
    }
  })

  router.get('/v1/me', (ctx) => {
    const hasAccount = deps.store.getAccount() !== null
    return {
      authenticated: verifyCurrentSession(ctx),
      hasAccount,
      requiresSetupToken: !hasAccount && Boolean(activeSetupToken),
      version: deps.config.version,
    }
  })

  /** F-01：唯一的自助入口，只允许创建一次；防跨站、防爆破，配置或生产自动生成了 setupToken 时强制核验 */
  router.post('/v1/setup', async (ctx) => {
    assertNotCrossSite(ctx)
    if (deps.store.getAccount()) throw new HttpError(409, 'Account already exists', 'conflict')
    const source = ctx.source
    const body = await ctx.json<{ password?: string; setupToken?: string }>(16 * 1024)
    const lease = deps.loginLimiter.tryAcquire(source)
    if (!lease.allowed) throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')
    try {
      const expectedToken = activeSetupToken
      if (expectedToken) {
        const headerToken = ctx.req.headers['x-setup-token']
        const provided = String(
          body.setupToken ?? (Array.isArray(headerToken) ? headerToken[0] : headerToken) ?? ''
        ).trim()
        const a = Buffer.from(provided, 'utf8')
        const b = Buffer.from(expectedToken, 'utf8')
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          deps.loginLimiter.recordFailure(source)
          throw new HttpError(403, 'Invalid or missing setup token', 'invalid-setup-token')
        }
      }
      const password = String(body.password ?? '')
      if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters')
      if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
        throw new HttpError(400, `Password must be at most ${MAX_PASSWORD_BYTES} bytes`)
      }
      const hashed = await withScryptSlot(() => hashPassword(password))
      const now = Date.now()
      const created = await deps.store.createAccount({
        passwordHash: hashed.hash,
        salt: hashed.salt,
        createdAt: now,
        updatedAt: now,
      })
      if (!created) throw new HttpError(409, 'Account already exists', 'conflict')
      activeSetupToken = undefined
      deps.loginLimiter.recordSuccess(source)
      deps.logger.info('[cloud] admin account created')
      return { ok: true }
    } finally {
      lease.release()
    }
  })

  router.post('/v1/login', async (ctx) => {
    assertNotCrossSite(ctx)
    const account = deps.store.getAccount()
    if (!account) throw new HttpError(409, 'No account yet', 'conflict')
    const source = ctx.source
    // 先读并校验请求体，再原子占位限流，防止慢速/并发连接同时越过 canAttempt
    const body = await ctx.json<{ password?: string }>(16 * 1024)
    const password = String(body.password ?? '')
    const lease = deps.loginLimiter.tryAcquire(source)
    if (!lease.allowed) {
      throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')
    }
    if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
      lease.release()
      deps.loginLimiter.recordFailure(source)
      throw new HttpError(401, CREDENTIAL_ERROR, CREDENTIAL_ERROR)
    }
    let ok = false
    let upgradedHash: { hash: string; salt: string } | null = null
    try {
      await withScryptSlot(async () => {
        const stored = { hash: account.passwordHash, salt: account.salt }
        ok = await verifyPassword(password, stored)
        if (ok && needsPasswordRehash(stored)) {
          upgradedHash = await hashPassword(password)
        }
      })
    } finally {
      lease.release()
    }
    if (!ok) {
      deps.loginLimiter.recordFailure(source)
      throw new HttpError(401, CREDENTIAL_ERROR, CREDENTIAL_ERROR)
    }
    if (upgradedHash) {
      const upgraded = upgradedHash as { hash: string; salt: string }
      await deps.store.updateAccountPasswordHash(upgraded.hash, upgraded.salt, Date.now())
      deps.logger.info('[cloud] upgraded legacy admin password hash to PHC scrypt')
    }
    deps.loginLimiter.recordSuccess(source)
    const cookie = issueSessionCookie(
      deps.config.cookieSecret,
      Date.now(),
      deps.store.getSessionVersion()
    )
    ctx.res.setHeader(
      'Set-Cookie',
      sessionCookieHeader({ value: cookie, secure: deps.config.secureCookies })
    )
    return { ok: true }
  })

  router.post('/v1/logout', async (ctx) => {
    assertSameOriginForCookieMutation(ctx)
    if (verifyCurrentSession(ctx)) {
      await deps.store.bumpSessionVersion()
      deps.onLogout?.()
    }
    ctx.res.setHeader('Set-Cookie', clearSessionCookieHeader(deps.config.secureCookies))
    return { ok: true }
  })

  /** 修改 Web 管理员密码：仅管理员 Cookie 可调；校验原密码后更新哈希并递增 sessionVersion 令其他端旧 Cookie 失效 */
  router.post('/v1/account/password', async (ctx) => {
    requireSession(ctx)
    const account = deps.store.getAccount()
    if (!account) throw new HttpError(409, 'No account yet', 'conflict')
    const source = ctx.source
    const body = await ctx.json<{ currentPassword?: string; newPassword?: string }>(16 * 1024)
    const currentPassword = String(body.currentPassword ?? '')
    const newPassword = String(body.newPassword ?? '')
    if (!currentPassword || !newPassword) {
      throw new HttpError(400, 'currentPassword and newPassword are required')
    }
    if (newPassword.length < 8) {
      throw new HttpError(400, 'Password must be at least 8 characters')
    }
    if (
      Buffer.byteLength(currentPassword, 'utf8') > MAX_PASSWORD_BYTES ||
      Buffer.byteLength(newPassword, 'utf8') > MAX_PASSWORD_BYTES
    ) {
      throw new HttpError(400, `Password must be at most ${MAX_PASSWORD_BYTES} bytes`)
    }
    const lease = deps.loginLimiter.tryAcquire(source)
    if (!lease.allowed) {
      throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')
    }
    let verified = false
    let nextHash: { hash: string; salt: string } | null = null
    try {
      await withScryptSlot(async () => {
        verified = await verifyPassword(currentPassword, {
          hash: account.passwordHash,
          salt: account.salt,
        })
        if (verified) {
          nextHash = await hashPassword(newPassword)
        }
      })
    } finally {
      lease.release()
    }
    if (!verified || !nextHash) {
      deps.loginLimiter.recordFailure(source)
      throw new HttpError(401, 'Current password is incorrect', 'invalid-credentials')
    }
    deps.loginLimiter.recordSuccess(source)
    const hashValue = nextHash as { hash: string; salt: string }
    await deps.store.updateAccountPasswordHash(hashValue.hash, hashValue.salt, Date.now())
    const nextVersion = await deps.store.bumpSessionVersion()
    deps.onLogout?.()
    const freshCookie = issueSessionCookie(deps.config.cookieSecret, Date.now(), nextVersion)
    ctx.res.setHeader(
      'Set-Cookie',
      sessionCookieHeader({ value: freshCookie, secure: deps.config.secureCookies })
    )
    deps.logger.info('[cloud] admin password updated')
    return { ok: true }
  })

  /** F-04：6 位纯数字、一次性、5 分钟、只显示一次 */
  router.post('/v1/pair/code', async (ctx) => {
    requireSession(ctx)
    const code = createPairingCode()
    const hashed = hashToken(code)
    await deps.store.issuePairingCode({ codeHash: hashed.hash, salt: hashed.salt })
    return { code, expiresAt: Date.now() + PAIRING_CODE_TTL_MS }
  })

  /**
   * F-05：配对。限速 + 熔断 + CAS 作废；所有失败同一个错误码。
   * 一台机器一条设备记录、一个 token；`/client/ws` 与 `/device/ws` 共用（D-22）。
   */
  router.post('/v1/pair', async (ctx) => {
    assertNotCrossSite(ctx)
    const source = ctx.source
    const body = await ctx.json<{
      code?: string
      deviceName?: string
      platform?: string
      workspaces?: CloudWorkspaceInfo[]
    }>(64 * 1024)
    const lease = deps.pairLimiter.tryAcquire(source)
    if (!lease.allowed) throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')

    try {
      const code = String(body.code ?? '').trim()
      if (!/^\d{6}$/.test(code)) {
        deps.pairLimiter.recordFailure(source)
        throw new HttpError(401, CREDENTIAL_ERROR, CREDENTIAL_ERROR)
      }

      // 用每个未使用码的 salt 逐条常量时间比对哈希
      const candidates = deps.store.listPairingCodes()
      let consumed: string | null = null
      for (const candidate of candidates) {
        if (!verifyToken(code, candidate)) continue
        const record = await deps.store.consumePairingCode(candidate.hash)
        if (!record) break
        consumed = candidate.hash
        break
      }
      if (!consumed) {
        deps.pairLimiter.recordFailure(source)
        throw new HttpError(401, CREDENTIAL_ERROR, CREDENTIAL_ERROR)
      }
      deps.pairLimiter.recordSuccess(source)
    } finally {
      lease.release()
    }

    // 拆分设备执行通道 token（仅 /device/ws 与本机工作区上报）与桌面控制面 clientToken（/client/ws 与管理接口）
    const token = createToken()
    const clientToken = createToken()
    const deviceId = `dev-${randomBytes(4).toString('hex')}`
    const now = Date.now()
    await deps.store.addDevice({
      id: deviceId,
      name: String(body.deviceName ?? 'Device').slice(0, 60),
      platform: String(body.platform ?? 'unknown').slice(0, 40),
      token: hashToken(token),
      clientToken: hashToken(clientToken),
      createdAt: now,
      lastSeenAt: now,
      workspaces: sanitizeWorkspaces(body.workspaces),
      revokedAt: null,
    })
    deps.logger.info(`[cloud] device paired: ${deviceId}`)
    return { deviceId, token, clientToken, protocol: 1 }
  })

  /** F-09：工作区清单上报（终端 token 鉴权，可随时刷新） */
  router.put('/v1/workspaces', async (ctx) => {
    const device = requireDevice(ctx)
    const body = await ctx.json<{ workspaces?: CloudWorkspaceInfo[] }>()
    const updated = await deps.store.updateDevice(device.id, {
      workspaces: sanitizeWorkspaces(body.workspaces),
      lastSeenAt: Date.now(),
    })
    if (updated) deps.onWorkspacesUpdated?.(device.id)
    return { ok: true }
  })

  router.get('/v1/devices', (ctx) => {
    requireUser(ctx)
    return { devices: deps.dispatcher.deviceSnapshots() }
  })

  /** F-08：解绑 → 立即断开在线 WS，后续重连 401；允许管理员会话或设备本人自吊销 */
  router.delete('/v1/devices/:id', async (ctx) => {
    const authHeader = ctx.req.headers.authorization ?? ''
    if (authHeader.startsWith('Bearer ')) {
      const self = requireDevice(ctx)
      if (self.id !== ctx.params.id) {
        throw new HttpError(403, 'A device may only revoke itself', 'forbidden')
      }
    } else {
      requireSession(ctx)
    }
    const device = deps.store.findDevice(ctx.params.id)
    if (!device) throw new HttpError(404, 'Unknown device')
    await deps.store.updateDevice(device.id, { revokedAt: Date.now() })
    deps.onDeviceRevoked?.(device.id)
    return { ok: true }
  })

  /**
   * 云端配置读取。Key 只回掩码（掩的是云端自己保存的那把，与设备端无关），
   * 旧记录（provider + apiUrl 形态）一律当作未配置（D20）。
   */
  router.get('/v1/cloud-config', (ctx) => {
    requireUser(ctx)
    const record = deps.store.getCloudConfig()
    if (!record) return { configured: false }
    const credential = decryptCredential(record.credentialCipher, deps.config.encryptionKey)
    if (!credential) return { configured: false }
    return {
      configured: true,
      providerId: record.providerId,
      model: record.model,
      credentialType: credential.type,
      ...(credential.type === 'api_key' && credential.key
        ? { apiKeyMasked: maskSecret(credential.key) }
        : {}),
      updatedAt: record.updatedAt,
    }
  })

  /** 该 provider 的生效 catalog 模型清单（合并远端缓存与内置快照，含能力字段） */
  router.get('/v1/cloud-config/catalog', async (ctx) => {
    requireUser(ctx)
    const providerId = String(ctx.url.searchParams.get('providerId') ?? '').trim()
    if (!isKnownProvider(providerId)) throw new HttpError(400, 'Unknown provider')
    const { models, source } = await resolveCatalogModels(providerId, deps.modelsStore)
    return {
      providerId,
      models,
      source,
      apiKeySupported: isApiKeySupportedProvider(providerId),
    }
  })

  /**
   * F-10 ~ F-13：保存配置。只接受白名单支持 API Key 的 provider + 生效 catalog 内模型；
   * - 更换新 Key 或切换供应商时做一次轻量 Key 探测（D24），Key 加密落盘，只回掩码；
   * - 同一供应商下仅更换默认模型时允许 `apiKey` 留空，复用已保存密文。
   */
  router.put('/v1/cloud-config', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ providerId?: string; model?: string; apiKey?: string }>()
    const providerId = String(body.providerId ?? '').trim()
    const model = String(body.model ?? '').trim()
    const apiKey = String(body.apiKey ?? '').trim()
    if (!isKnownProvider(providerId)) throw new HttpError(400, 'Unknown provider')
    if (!isApiKeySupportedProvider(providerId)) {
      throw new HttpError(400, `${providerId} requires OAuth login, which is not yet supported on cloud`)
    }
    if (!model || !(await isEffectiveCatalogModel(providerId, model, deps.modelsStore))) {
      throw new HttpError(400, `Model ${model || '(empty)'} is not in the Pi catalog for ${providerId}`)
    }

    const existing = deps.store.getCloudConfig()
    let credentialCipher: string
    let apiKeyMasked: string
    let probeWarning: string | undefined
    let reusedCredential = false

    if (apiKey) {
      const probe = await deps.probeConfig({ providerId, apiKey })
      if (!probe.ok) throw new HttpError(400, probe.reason)
      if (probe.warning) {
        probeWarning = probe.warning
        deps.logger.warn(`[cloud] key probe: ${probe.warning}`)
      }
      credentialCipher = encryptSecret(
        JSON.stringify({ type: 'api_key', key: apiKey }),
        deps.config.encryptionKey
      )
      apiKeyMasked = maskSecret(apiKey)
    } else if (existing && existing.providerId === providerId && existing.credentialCipher) {
      let existingKey = ''
      try {
        const raw = decryptSecret(existing.credentialCipher, deps.config.encryptionKey)
        const parsed = JSON.parse(raw) as Credential
        if (parsed.type === 'api_key' && typeof parsed.key === 'string' && parsed.key.trim()) {
          existingKey = parsed.key.trim()
        }
      } catch {
        // fall through to 400 below
      }
      if (!existingKey) {
        throw new HttpError(400, 'Saved credential is unreadable; please re-enter apiKey')
      }
      credentialCipher = existing.credentialCipher
      apiKeyMasked = maskSecret(existingKey)
      reusedCredential = true
    } else {
      throw new HttpError(400, 'apiKey is required')
    }

    await deps.store.saveCloudConfig({
      providerId,
      model,
      credentialCipher,
      updatedAt: Date.now(),
    })
    deps.onConfigChanged?.()

    // 若切换了供应商，检查自定义角色的 modelId 覆写是否仍在新供应商 catalog 内，给出非阻塞提示
    const warnings: string[] = []
    if (probeWarning) warnings.push(probeWarning)
    if (existing && existing.providerId !== providerId) {
      const catalog = await resolveCatalogModels(providerId, deps.modelsStore)
      const validIds = new Set(catalog.models.map((item) => item.id))
      const affected = deps.store
        .listRoles({ includeArchived: false })
        .filter((role) => role.modelId && !validIds.has(role.modelId))
        .map((role) => `${role.name}(${role.modelId})`)
      if (affected.length > 0) {
        warnings.push(
          `以下角色的自定义模型覆写不在 ${providerId} 目录内，运行时将回退全局默认模型：${affected.join('、')}`
        )
      }
    }

    deps.logger.info(
      `[cloud] cloud config updated for ${providerId} / ${model}${reusedCredential ? ' (reused saved key)' : ''}`
    )
    return {
      ok: true,
      apiKeyMasked,
      reusedCredential,
      takesEffect: 'next-turn',
      ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
    }
  })

  router.get('/v1/snapshot', async (ctx) => {
    requireUser(ctx)
    return deps.snapshot()
  })

  router.post('/v1/read', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ seq?: number; roleId?: string }>(4 * 1024)
    const seq = typeof body.seq === 'number' && Number.isFinite(body.seq) ? body.seq : undefined
    const roleId = typeof body.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : undefined
    if (deps.onMarkRead) return deps.onMarkRead(seq, roleId)
    const now = Date.now()
    const nextSeq = Math.max(0, Math.floor(seq ?? 0))
    await deps.store.setReadState(nextSeq, now)
    return { lastReadSeq: nextSeq, unreadCount: 0 }
  })

  /**
   * F-19a：结束工作单元（人工回收入口，Web 用；桌面端走客户端帧走同一个函数）。
   * 真正删工作树的是终端；这里只落回收请求并下发 `close_unit`。
   */
  router.post('/v1/units/:id/close', async (ctx) => {
    requireUser(ctx)
    const unitId = ctx.params.id
    const result = await deps.dispatcher.requestUnitClose(unitId, 'user-close')
    if (!result.ok) {
      throw new HttpError(
        result.code === 'task-running' ? 409 : 404,
        result.code ?? 'cannot-close-unit',
        result.code ?? 'cannot-close-unit'
      )
    }
    return { ok: true, unitId }
  })

  router.get('/v1/authorizations', (ctx) => {
    requireUser(ctx)
    return { authorizations: deps.store.activeAuthorizations().map(toView) }
  })

  /** F-18：确认动作落盘，作为后续派活的授权凭据（Web 管理员与桌面端 clientToken 均支持跨设备授权） */
  router.post('/v1/authorizations', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      planText?: string
      items?: Array<{ deviceId?: string; workspacePath?: string }>
      quota?: number
      roleId?: string
    }>()
    const items = (body.items ?? [])
      .map((item) => ({
        deviceId: String(item.deviceId ?? ''),
        workspacePath: String(item.workspacePath ?? ''),
      }))
      .filter((item) => item.deviceId && item.workspacePath)
    if (items.length === 0) throw new HttpError(400, 'At least one device/repository is required')
    const roleId =
      typeof body.roleId === 'string' && body.roleId.trim()
        ? body.roleId.trim()
        : CLOUD_DEFAULT_ROLE_ID
    const role = deps.store.getRole(roleId)
    if (role && role.archived) {
      throw new HttpError(409, `Role "${role.name}" is archived.`, 'role-archived')
    }
    if (role && !role.capabilities.desktopDispatch) {
      throw new HttpError(403, `Role "${role.name}" does not have desktopDispatch capability enabled.`)
    }
    const now = Date.now()
    const record: AuthorizationRecord = {
      id: `auth-${randomBytes(4).toString('hex')}`,
      roleId: role ? role.id : CLOUD_DEFAULT_ROLE_ID,
      items,
      quota: Math.max(1, Math.min(50, Number(body.quota ?? DEFAULT_QUOTA) || DEFAULT_QUOTA)),
      used: 0,
      confirmedAt: now,
      confirmedSummary: String(body.planText ?? '').slice(0, 400),
      expiresAt: now + DEFAULT_AUTHORIZATION_TTL_MS,
      revokedAt: null,
    }
    await deps.store.saveAuthorization(record)
    deps.onAuthorizationsChanged?.()
    deps.logger.info(`[cloud] authorization ${record.id} confirmed for ${items.length} target(s)`)
    return { authorization: toView(record) }
  })

  router.delete('/v1/authorizations/:id', async (ctx) => {
    requireUser(ctx)
    await deps.store.revokeAuthorization(ctx.params.id)
    deps.onAuthorizationsChanged?.()
    return { ok: true }
  })

  // ------------------------------ 云端记忆、留存文档与梦境（F-39 / F-41 / C-03a） ------------------------------

  const requireMemoryStore = (): CloudMemoryStore => {
    if (!deps.memoryStore) throw new HttpError(503, 'Memory store not initialized')
    return deps.memoryStore
  }

  router.get('/v1/memories', (ctx) => {
    requireUser(ctx)
    const rawScope = ctx.url.searchParams.get('scope') ?? 'all'
    const scope: 'all' | 'global' | 'role' | 'global_plus_role' =
      rawScope === 'global' || rawScope === 'role' || rawScope === 'global_plus_role'
        ? rawScope
        : 'all'
    const roleId = ctx.url.searchParams.get('roleId')?.trim() || undefined
    return { memories: requireMemoryStore().listMemories({ scope, roleId }) }
  })

  router.post('/v1/memories', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      kind?: string
      content?: string
      tags?: string[]
      pinned?: boolean
      roleId?: string | null
      eventAt?: number | string | null
      expiresAt?: number | string | null
      salience?: number
    }>()
    const content = String(body.content ?? '').trim()
    if (!content) throw new HttpError(400, 'content is required')
    const roleId =
      typeof body.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : null
    if (roleId && !deps.store.getRole(roleId)) {
      throw new HttpError(400, `Unknown role: ${roleId}`)
    }
    const item = await requireMemoryStore().addMemory({
      kind: body.kind,
      content,
      tags: body.tags,
      pinned: body.pinned,
      roleId,
      eventAt: body.eventAt,
      expiresAt: body.expiresAt,
      salience: body.salience,
      source: 'manual',
    })
    void deps.embeddingService?.indexMissingMemories(8)
    return { memory: item }
  })

  router.patch('/v1/memories/:id', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      kind?: string
      content?: string
      tags?: string[]
      pinned?: boolean
      roleId?: string | null
      eventAt?: number | string | null
      expiresAt?: number | string | null
      salience?: number
    }>()
    if (typeof body.roleId === 'string' && body.roleId.trim() && !deps.store.getRole(body.roleId.trim())) {
      throw new HttpError(400, `Unknown role: ${body.roleId.trim()}`)
    }
    try {
      const updated = await requireMemoryStore().updateMemory(ctx.params.id, body)
      if (!updated) throw new HttpError(404, 'Memory not found')
      void deps.embeddingService?.indexMissingMemories(8)
      return { memory: updated }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Invalid memory update')
    }
  })

  router.delete('/v1/memories/:id', async (ctx) => {
    requireUser(ctx)
    const removed = await requireMemoryStore().deleteMemory(ctx.params.id)
    if (!removed) throw new HttpError(404, 'Memory not found')
    return { ok: true }
  })

  const isSupportedCloudDocRouteName = (name: string): boolean =>
    isWhitelistedDocName(name) || name === 'ROLE_USER.md' || name === 'EXAMPLES.md'

  router.get('/v1/cloud-docs', async (ctx) => {
    requireUser(ctx)
    const baseDocs = await requireMemoryStore().listDocs()
    const rawRoleId = ctx.url.searchParams.get('roleId')?.trim()
    const effectiveRoleId = rawRoleId || CLOUD_DEFAULT_ROLE_ID
    const role = deps.store.getRole(effectiveRoleId)
    const mappedDocs: Array<{
      name: string
      content: string
      exists: boolean
      updatedAt: number | null
    }> = baseDocs.map((doc) => ({ ...doc }))

    if (role) {
      const legacySoul =
        role.id === CLOUD_DEFAULT_ROLE_ID
          ? mappedDocs.find((doc) => doc.name === 'SOUL.md')
          : undefined
      const fallbackSoul =
        role.id === CLOUD_DEFAULT_ROLE_ID
          ? (role.systemPrompt || legacySoul?.content || '')
          : role.systemPrompt
      const [soulMeta, roleUserMeta, examplesMeta] = await Promise.all([
        readRoleSoulMetaFromDisk(deps.config.dataDir, role.id, fallbackSoul, role.updatedAt),
        readRoleUserProfileMetaFromDisk(deps.config.dataDir, role.id),
        readRoleExamplesMetaFromDisk(deps.config.dataDir, role.id),
      ])
      const soulIdx = mappedDocs.findIndex((doc) => doc.name === 'SOUL.md')
      if (soulIdx >= 0) {
        mappedDocs[soulIdx] = {
          name: 'SOUL.md',
          content: soulMeta.content,
          exists: soulMeta.exists,
          updatedAt: soulMeta.updatedAt,
        }
      }
      mappedDocs.push(
        {
          name: 'ROLE_USER.md',
          content: roleUserMeta.content,
          exists: roleUserMeta.exists,
          updatedAt: roleUserMeta.updatedAt,
        },
        {
          name: 'EXAMPLES.md',
          content: examplesMeta.content,
          exists: examplesMeta.exists,
          updatedAt: examplesMeta.updatedAt,
        }
      )
    }
    return { docs: mappedDocs }
  })

  router.get('/v1/cloud-docs/:name', async (ctx) => {
    requireUser(ctx)
    const name = ctx.params.name ?? ''
    if (!isSupportedCloudDocRouteName(name)) {
      throw new HttpError(400, 'Unsupported cloud document name')
    }
    const rawRoleId = ctx.url.searchParams.get('roleId')?.trim()
    const effectiveRoleId = rawRoleId || CLOUD_DEFAULT_ROLE_ID
    if (name === 'ROLE_USER.md') {
      const role = deps.store.getRole(effectiveRoleId)
      if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
      const meta = await readRoleUserProfileMetaFromDisk(deps.config.dataDir, role.id)
      return { doc: { name: 'ROLE_USER.md', ...meta } }
    }
    if (name === 'EXAMPLES.md') {
      const role = deps.store.getRole(effectiveRoleId)
      if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
      const meta = await readRoleExamplesMetaFromDisk(deps.config.dataDir, role.id)
      return { doc: { name: 'EXAMPLES.md', ...meta } }
    }
    if (name === 'SOUL.md') {
      const role = deps.store.getRole(effectiveRoleId)
      if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
      let fallbackSoul = role.systemPrompt
      if (role.id === CLOUD_DEFAULT_ROLE_ID && !fallbackSoul) {
        const legacy = await requireMemoryStore().readDoc('SOUL.md')
        if (legacy.exists && legacy.content) fallbackSoul = legacy.content
      }
      const meta = await readRoleSoulMetaFromDisk(
        deps.config.dataDir,
        role.id,
        fallbackSoul,
        role.updatedAt
      )
      return { doc: { name: 'SOUL.md', ...meta } }
    }
    return { doc: await requireMemoryStore().readDoc(name as 'AGENTS.md' | 'USER.md') }
  })

  router.put('/v1/cloud-docs/:name', async (ctx) => {
    requireUser(ctx)
    const name = ctx.params.name ?? ''
    if (!isSupportedCloudDocRouteName(name)) {
      throw new HttpError(400, 'Unsupported cloud document name')
    }
    const body = await ctx.json<{ content?: string; roleId?: string }>(CLOUD_DOC_MAX_BYTES + 4096)
    if (typeof body.content !== 'string') throw new HttpError(400, 'content must be a string')
    const rawRoleId =
      typeof body.roleId === 'string' && body.roleId.trim()
        ? body.roleId.trim()
        : ctx.url.searchParams.get('roleId')?.trim() || undefined
    const effectiveRoleId = rawRoleId || CLOUD_DEFAULT_ROLE_ID
    try {
      if (name === 'ROLE_USER.md') {
        const role = deps.store.getRole(effectiveRoleId)
        if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
        const saved = await saveRoleUserProfileDoc(deps.config.dataDir, role.id, body.content)
        return { doc: { name: 'ROLE_USER.md', ...saved } }
      }
      if (name === 'EXAMPLES.md') {
        const role = deps.store.getRole(effectiveRoleId)
        if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
        const saved = await saveRoleExamplesDoc(deps.config.dataDir, role.id, body.content)
        return { doc: { name: 'EXAMPLES.md', ...saved } }
      }
      if (name === 'SOUL.md') {
        const role = deps.store.getRole(effectiveRoleId)
        if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
        const saved = await saveRoleSoulDoc(
          {
            dataDir: deps.config.dataDir,
            agentDir: deps.config.agentDir,
            store: deps.store,
            onRolesChanged: deps.onRolesChanged,
          },
          role,
          body.content
        )
        return {
          doc: {
            name: 'SOUL.md',
            content: saved.content,
            exists: saved.exists,
            updatedAt: saved.updatedAt,
          },
        }
      }
      const doc = await requireMemoryStore().writeDoc(
        name as 'AGENTS.md' | 'USER.md',
        body.content
      )
      return { doc }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to write document')
    }
  })

  router.get('/v1/dreams', (ctx) => {
    requireUser(ctx)
    return { dreams: requireMemoryStore().listDreams() }
  })

  router.post('/v1/dreams/run', async (ctx) => {
    requireUser(ctx)
    if (!deps.onRunDream) throw new HttpError(503, 'Dream runner unavailable')
    const body = await ctx.json<{ roleId?: string | null }>(4 * 1024)
    const roleId =
      body.roleId === undefined
        ? undefined
        : typeof body.roleId === 'string' && body.roleId.trim()
          ? body.roleId.trim()
          : null
    const dream = await deps.onRunDream(roleId)
    return { ok: true, dream }
  })

  // ------------------------------ 云端 MCP 服务器（Phase F · Step F3） ------------------------------

  const mcpLogger = {
    info: (...args: unknown[]) => deps.logger.info(...args),
    warn: (...args: unknown[]) => deps.logger.warn(...args),
    error: (...args: unknown[]) => (deps.logger.error ?? deps.logger.warn)(...args),
    debug: (...args: unknown[]) => (deps.logger.debug ?? (() => undefined))(...args),
  }

  router.get('/v1/mcp', (ctx) => {
    requireUser(ctx)
    const liveStatuses = deps.getMcpStatuses ? deps.getMcpStatuses() : []
    return {
      servers: listCloudMcpStatuses(
        deps.store,
        deps.config.encryptionKey,
        liveStatuses,
        deps.logger
      ),
    }
  })

  router.put('/v1/mcp/:id', async (ctx) => {
    requireUser(ctx)
    const rawId = ctx.params.id ?? ''
    const idCheck = mcpServerIdSchema.safeParse(rawId)
    if (!idCheck.success) {
      throw new HttpError(400, idCheck.error.issues[0]?.message ?? 'Invalid MCP server id')
    }
    const body = await ctx.json<unknown>(64 * 1024)
    const existingRow = deps.store.getMcpServerRecord(idCheck.data)
    const existingConfig = existingRow
      ? decryptCloudMcpRecord(existingRow, deps.config.encryptionKey, deps.logger)
      : null

    const normalized = normalizeCloudMcpSaveInput(idCheck.data, body, existingConfig)
    if (!normalized.ok) {
      throw new HttpError(400, normalized.error)
    }

    const configCipher = encryptSecret(
      JSON.stringify(normalized.config),
      deps.config.encryptionKey
    )
    deps.store.upsertMcpServerRecord({
      id: normalized.config.id,
      name: normalized.config.name,
      transport: normalized.config.transport,
      enabled: normalized.config.enabled,
      configCipher,
      updatedAt: Date.now(),
    })
    if (existingConfig && !canReuseExistingMcpSecrets(normalized.config, existingConfig)) {
      // 目标地址/命令/传输方式变更后，旧服务器名下的工具审批白名单必须清空以防越权复用
      deps.store.deleteToolApprovalPoliciesByServer(normalized.config.id)
    }
    deps.logger.info(
      `[cloud] MCP server saved: ${normalized.config.id} (${normalized.config.transport}, enabled=${normalized.config.enabled})`
    )
    deps.onMcpChanged?.()

    const liveStatuses = deps.getMcpStatuses ? deps.getMcpStatuses() : []
    const live = liveStatuses.find((item) => item.id === normalized.config.id)
    return {
      ok: true,
      server: buildMaskedCloudMcpStatus(normalized.config, live),
    }
  })

  router.delete('/v1/mcp/:id', (ctx) => {
    requireUser(ctx)
    const rawId = ctx.params.id ?? ''
    const idCheck = mcpServerIdSchema.safeParse(rawId)
    if (!idCheck.success) {
      throw new HttpError(400, idCheck.error.issues[0]?.message ?? 'Invalid MCP server id')
    }
    const deleted = deps.store.deleteMcpServerRecord(idCheck.data)
    if (!deleted) {
      throw new HttpError(404, 'MCP server not found')
    }
    deps.store.deleteToolApprovalPoliciesByServer(idCheck.data)
    deps.logger.info(`[cloud] MCP server deleted: ${idCheck.data}`)
    deps.onMcpChanged?.()
    return { ok: true }
  })

  router.post('/v1/mcp/test', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ id?: unknown; config?: unknown }>(64 * 1024)
    const target = resolveCloudMcpTestTarget(
      body ?? {},
      deps.store,
      deps.config.encryptionKey,
      deps.logger
    )
    if (!target.ok) {
      throw new HttpError(target.status, target.error)
    }
    const result = deps.testMcpServer
      ? await deps.testMcpServer(target.config)
      : await testCloudMcpServer(target.config, {
          defaultCwd: deps.config.workspaceDir,
          logger: mcpLogger,
        })
    return {
      ok: result.ok,
      tools: result.tools,
      latencyMs: result.latencyMs,
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
  })

  // ------------------------------ 云端联网搜索配置（Personal Agent M1） ------------------------------

  router.get('/v1/web-search', (ctx) => {
    requireUser(ctx)
    const loaded = loadCloudWebSearchConfig(deps.store, deps.config.encryptionKey, deps.logger)
    return { config: toWebSearchConfigView(loaded) }
  })

  router.put('/v1/web-search', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<SaveCloudWebSearchInput>(32 * 1024)
    const saved = await saveCloudWebSearchConfig(
      deps.store,
      deps.config.encryptionKey,
      body ?? {},
      deps.logger
    )
    if (!saved.ok) {
      throw new HttpError(400, saved.error)
    }
    deps.logger.info(
      `[cloud] web search config updated: provider=${saved.view.provider ?? 'auto'} endpoint=${saved.view.endpoint}`
    )
    await deps.onWebSearchChanged?.()
    return { ok: true, config: saved.view }
  })

  // ------------------------------ 云端定时任务与提醒（Personal Agent M2a） ------------------------------

  const requireScheduler = (): CloudScheduler => {
    if (!deps.scheduler) throw new HttpError(503, 'Scheduler not initialized')
    return deps.scheduler
  }

  router.get('/v1/schedules', (ctx) => {
    requireUser(ctx)
    return { schedules: requireScheduler().list() }
  })

  router.post('/v1/schedules', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<CreateScheduleInput>(32 * 1024)
    const created = requireScheduler().create({
      ...body,
      createdBy: 'user',
    })
    if (!created.ok) throw new HttpError(400, created.error)
    return { schedule: created.schedule }
  })

  router.patch('/v1/schedules/:id', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Schedule id is required')
    const body = await ctx.json<UpdateScheduleInput>(32 * 1024)
    const updated = requireScheduler().update(id, body ?? {})
    if (!updated.ok) {
      throw new HttpError(updated.error.startsWith('Schedule not found') ? 404 : 400, updated.error)
    }
    return { schedule: updated.schedule }
  })

  router.delete('/v1/schedules/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Schedule id is required')
    const removed = requireScheduler().remove(id)
    if (!removed) throw new HttpError(404, 'Schedule not found')
    return { ok: true }
  })

  router.post('/v1/schedules/:id/run', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Schedule id is required')
    const outcome = await requireScheduler().runNow(id)
    if (!outcome.ok) {
      const status = outcome.error.startsWith('Schedule not found')
        ? 404
        : outcome.error.includes('already running')
          ? 409
          : 400
      throw new HttpError(status, outcome.error)
    }
    return { ok: true, run: outcome.run }
  })

  router.get('/v1/schedules/:id/runs', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Schedule id is required')
    const limit = Number(ctx.url.searchParams.get('limit') ?? 30)
    return {
      runs: requireScheduler().listRuns(id, Number.isFinite(limit) ? limit : 30),
    }
  })

  /** 全局提醒执行流（按触发时间倒序，供桌面、Web 与未来手机 App 消费） */
  router.get('/v1/reminders', (ctx) => {
    requireUser(ctx)
    const limit = Number(ctx.url.searchParams.get('limit') ?? 50)
    return {
      runs: requireScheduler().listRuns(undefined, Number.isFinite(limit) ? limit : 50),
    }
  })

  // ------------------------------ 多模态附件与个人知识库（Personal Agent M3） ------------------------------

  const requireAttachments = (): CloudAttachmentStore => {
    if (!deps.attachments) throw new HttpError(503, 'Attachment store not initialized')
    return deps.attachments
  }

  const requireKnowledge = (): CloudKnowledgeService => {
    if (!deps.knowledge) throw new HttpError(503, 'Knowledge service not initialized')
    return deps.knowledge
  }

  const decodeHeaderValue = (raw: string | string[] | undefined): string => {
    const single = Array.isArray(raw) ? raw[0] : raw
    if (!single) return ''
    try {
      return decodeURIComponent(single.trim())
    } catch {
      return single.trim()
    }
  }

  const SAFE_HTTP_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i

  router.post('/v1/attachments', async (ctx) => {
    requireUser(ctx)
    const rawContentType = String(ctx.req.headers['content-type'] ?? '').toLowerCase()
    const contentType = rawContentType.split(';')[0]?.trim() ?? ''
    const headerFilename = decodeHeaderValue(ctx.req.headers['x-filename'])
    const hasBinaryFilename = Boolean(headerFilename)
    try {
      // 携带 x-filename 表示二进制文件上传（兼容 .json 附件不被误路由进 JSON Base64 分支）
      if (contentType === 'application/json' && !hasBinaryFilename) {
        const body = await ctx.json<{
          filename?: string
          mimeType?: string
          contentBase64?: string
        }>(Math.ceil((MAX_CLOUD_DOCUMENT_BYTES * 4) / 3) + 64 * 1024)
        const b64 = String(body.contentBase64 ?? '').trim()
        if (!b64) throw new HttpError(400, 'contentBase64 is required')
        const bytes = Buffer.from(b64, 'base64')
        return await requireAttachments().saveUpload({
          bytes,
          filename: String(body.filename ?? 'attachment'),
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
        })
      }
      const bytes = await ctx.raw(MAX_CLOUD_DOCUMENT_BYTES + 1024)
      const filename =
        headerFilename ||
        ctx.url.searchParams.get('filename') ||
        'attachment'
      const headerMime = decodeHeaderValue(ctx.req.headers['x-mime-type'])
        .toLowerCase()
        .split(';')[0]
        ?.trim()
      return await requireAttachments().saveUpload({
        bytes,
        filename,
        mimeType:
          headerMime ||
          (contentType && contentType !== 'application/octet-stream' ? contentType : undefined),
      })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Attachment upload failed')
    }
  })

  router.get('/v1/attachments/:id', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Attachment id is required')
    const loaded = await requireAttachments().readBinary(id)
    if (!loaded) throw new HttpError(404, 'Attachment not found')
    const safeMime = SAFE_HTTP_MIME_RE.test(loaded.record.mimeType)
      ? loaded.record.mimeType
      : 'application/octet-stream'
    const disposition =
      (loaded.record.kind === 'image' && safeMime.toLowerCase() !== 'image/svg+xml') ||
      loaded.record.kind === 'audio'
        ? 'inline'
        : 'attachment'
    const encodedName = encodeURIComponent(loaded.record.filename)
    ctx.res.writeHead(200, {
      'Content-Type': safeMime,
      'Content-Length': loaded.bytes.length,
      'Content-Disposition': `${disposition}; filename*=UTF-8''${encodedName}`,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
    ctx.res.end(loaded.bytes)
  })

  router.delete('/v1/attachments/:id', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Attachment id is required')
    const deleted = await requireAttachments().delete(id)
    if (!deleted) throw new HttpError(404, 'Attachment not found')
    return { ok: true }
  })

  router.get('/v1/knowledge', (ctx) => {
    requireUser(ctx)
    return { docs: requireKnowledge().list() }
  })

  router.get('/v1/knowledge/search', (ctx) => {
    requireUser(ctx)
    const q = ctx.url.searchParams.get('q') ?? ''
    const tag = ctx.url.searchParams.get('tag') ?? undefined
    const limit = Number(ctx.url.searchParams.get('limit') ?? 10)
    return {
      hits: requireKnowledge().search(q, {
        ...(tag ? { tag } : {}),
        limit: Number.isFinite(limit) ? limit : 10,
      }),
    }
  })

  router.post('/v1/knowledge', async (ctx) => {
    requireUser(ctx)
    const rawContentType = String(ctx.req.headers['content-type'] ?? '').toLowerCase()
    const contentType = rawContentType.split(';')[0]?.trim() ?? ''
    const headerFilename = decodeHeaderValue(ctx.req.headers['x-filename'])
    const hasBinaryFilename = Boolean(headerFilename)
    try {
      if (contentType === 'application/json' && !hasBinaryFilename) {
        const body = await ctx.json<{
          mode?: 'note' | 'upload'
          title?: string
          content?: string
          filename?: string
          mimeType?: string
          contentBase64?: string
          tags?: string[]
        }>(Math.ceil((MAX_KNOWLEDGE_FILE_BYTES * 4) / 3) + 64 * 1024)
        if (typeof body.contentBase64 === 'string' && body.contentBase64.trim()) {
          const bytes = Buffer.from(body.contentBase64.trim(), 'base64')
          return await requireKnowledge().addFromBuffer({
            bytes,
            filename: String(body.filename ?? 'document.txt'),
            mimeType: body.mimeType,
            title: body.title,
            tags: body.tags,
          })
        }
        return requireKnowledge().addNote({
          title: String(body.title ?? ''),
          content: String(body.content ?? ''),
          tags: body.tags,
        })
      }

      const bytes = await ctx.raw(MAX_KNOWLEDGE_FILE_BYTES + 1024)
      const filename =
        headerFilename ||
        ctx.url.searchParams.get('filename') ||
        'document.txt'
      const headerMime = decodeHeaderValue(ctx.req.headers['x-mime-type'])
        .toLowerCase()
        .split(';')[0]
        ?.trim()
      const title = decodeHeaderValue(ctx.req.headers['x-title']) || undefined
      const rawTags = decodeHeaderValue(ctx.req.headers['x-tags'])
      const tags = rawTags
        ? rawTags
            .split(/[,，]/)
            .map((t) => t.trim())
            .filter(Boolean)
        : []
      return await requireKnowledge().addFromBuffer({
        bytes,
        filename,
        mimeType:
          headerMime ||
          (contentType && contentType !== 'application/octet-stream' ? contentType : undefined),
        title,
        tags,
      })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to save knowledge document')
    }
  })

  router.get('/v1/knowledge/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Knowledge document id is required')
    const full = requireKnowledge().readFullDocument(id)
    if (!full) throw new HttpError(404, 'Knowledge document not found')
    return full
  })

  router.put('/v1/knowledge/:id', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Knowledge document id is required')
    const body = await ctx.json<{
      title?: string
      tags?: string[]
      content?: string
    }>(1200 * 1024)
    try {
      const updated = requireKnowledge().updateDocument(id, body ?? {})
      if (!updated) throw new HttpError(404, 'Knowledge document not found')
      return updated
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to update knowledge document')
    }
  })

  router.delete('/v1/knowledge/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Knowledge document id is required')
    const deleted = requireKnowledge().delete(id)
    if (!deleted) throw new HttpError(404, 'Knowledge document not found')
    return { ok: true }
  })

  // ------------------------------ 云端角色管理（Personal Agent Multi-Role） ------------------------------

  const ALLOWED_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

  const normalizeKnowledgeTags = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const clean = item.trim().slice(0, 32)
      if (!clean) continue
      const key = clean.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(clean)
      if (out.length >= 20) break
    }
    return out
  }

  const normalizeRoleMemoryPolicy = (raw: unknown, fallback: CloudRoleMemoryPolicy = 'global_plus_role'): CloudRoleMemoryPolicy =>
    raw === 'role_only' || raw === 'global_only' || raw === 'global_plus_role' ? raw : fallback

  const serializeRoleDetail = async (role: CloudRoleRecord, summary?: CloudRoleSummary) => {
    const [soulText, userProfileText, examplesText] = await Promise.all([
      readRoleSoulFromDisk(deps.config.dataDir, role.id, role.systemPrompt),
      readRoleUserProfileFromDisk(deps.config.dataDir, role.id),
      readRoleExamplesFromDisk(deps.config.dataDir, role.id),
    ])
    const useGlobalUserProfile = role.useGlobalUserProfile !== false
    return {
      ...(summary ?? {
        id: role.id,
        slug: role.slug,
        name: role.name,
        avatar: role.avatar,
        description: role.description,
        isDefault: role.isDefault,
        archived: role.archived,
        sortOrder: role.sortOrder,
        modelId: role.modelId,
        thinkingLevel: role.thinkingLevel,
        capabilities: role.capabilities,
        memoryPolicy: role.memoryPolicy,
        knowledgeTags: role.knowledgeTags,
        useGlobalUserProfile,
        ...(role.companionConfig ? { companionConfig: role.companionConfig } : {}),
        status: 'idle' as const,
        canStopReply: false,
        unreadCount: 0,
        createdAt: role.createdAt,
        updatedAt: role.updatedAt,
      }),
      useGlobalUserProfile,
      ...(role.companionConfig ? { companionConfig: role.companionConfig } : {}),
      systemPrompt: soulText,
      userProfile: userProfileText,
      examples: examplesText,
      sessionId: role.sessionId,
    }
  }

  const resolveRoleSession = (
    rawRoleId?: string | null,
    options?: { allowArchived?: boolean }
  ): CloudSession => {
    const roleId = typeof rawRoleId === 'string' && rawRoleId.trim() ? rawRoleId.trim() : CLOUD_DEFAULT_ROLE_ID
    if (!deps.sessionPool) return deps.session
    const role = deps.store.getRole(roleId)
    if (!role) throw new HttpError(404, `Role not found: ${roleId}`)
    if (role.archived && !options?.allowArchived) {
      throw new HttpError(409, `Role "${role.name}" is archived.`, 'role-archived')
    }
    return deps.sessionPool.getOrCreate(role.id)
  }

  router.get('/v1/roles', async (ctx) => {
    requireUser(ctx)
    const includeArchived = ctx.url.searchParams.get('includeArchived') === '1'
    const records = deps.store.listRoles({ includeArchived })
    const summaryMap = new Map(
      (deps.listRoleSummaries?.(includeArchived) ?? []).map((item) => [item.id, item])
    )
    const roles = await Promise.all(
      records.map((record) => serializeRoleDetail(record, summaryMap.get(record.id)))
    )
    return { roles, templates: CLOUD_ROLE_TEMPLATES }
  })

  router.post('/v1/roles', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      name?: unknown
      slug?: unknown
      avatar?: unknown
      description?: unknown
      systemPrompt?: unknown
      userProfile?: unknown
      examples?: unknown
      modelId?: unknown
      thinkingLevel?: unknown
      capabilities?: unknown
      memoryPolicy?: unknown
      knowledgeTags?: unknown
      useGlobalUserProfile?: unknown
      companionConfig?: unknown
      sortOrder?: unknown
    }>(CLOUD_DOC_MAX_BYTES * 2 + CLOUD_EXAMPLES_MAX_BYTES + 16 * 1024)

    const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 80) : ''
    if (!name) throw new HttpError(400, 'Role name is required')
    if (deps.store.countActiveRoles() >= CLOUD_MAX_ACTIVE_ROLES) {
      throw new HttpError(400, `Maximum of ${CLOUD_MAX_ACTIVE_ROLES} active roles reached.`)
    }

    const existingAll = deps.store.listRoles({ includeArchived: true })
    // 将已占用 id 与 slug 一并传入分配器，确保诸如 "chief" 的 slug 碰撞也能分配到全局唯一 ID 与 slug
    const existingIdsAndSlugs = new Set<string>()
    for (const item of existingAll) {
      existingIdsAndSlugs.add(item.id.toLowerCase())
      existingIdsAndSlugs.add(item.slug.toLowerCase())
    }
    const rawSlug = typeof body?.slug === 'string' ? body.slug.trim() : ''
    const cleanSlug = rawSlug ? sanitizeRoleSlug(rawSlug) : sanitizeRoleSlug(name)
    const id = allocateRoleId(cleanSlug, existingIdsAndSlugs)
    let slug = cleanSlug || id
    if (deps.store.findRoleBySlug(slug)) {
      slug = id
    }

    const avatar: CloudRoleAvatar = isCloudRoleAvatar(body?.avatar) ? body.avatar : 'sparkles'
    const description =
      typeof body?.description === 'string' ? body.description.trim().slice(0, 400) : ''
    const systemPrompt =
      typeof body?.systemPrompt === 'string' ? body.systemPrompt.slice(0, 32_000) : ''
    const modelId =
      typeof body?.modelId === 'string' && body.modelId.trim() ? body.modelId.trim().slice(0, 256) : null
    if (modelId) {
      const activeConfig = deps.store.getCloudConfig()
      if (activeConfig && !(await isEffectiveCatalogModel(activeConfig.providerId, modelId, deps.modelsStore))) {
        throw new HttpError(
          400,
          `Model ${modelId} is not in the Pi catalog for ${activeConfig.providerId}`
        )
      }
    }
    const rawThinking =
      typeof body?.thinkingLevel === 'string' && body.thinkingLevel.trim()
        ? body.thinkingLevel.trim().toLowerCase()
        : null
    if (rawThinking && !ALLOWED_THINKING_LEVELS.has(rawThinking)) {
      throw new HttpError(400, 'Invalid thinkingLevel')
    }
    const maxSort = existingAll.reduce((acc, r) => Math.max(acc, r.sortOrder), 0)
    const sortOrder =
      typeof body?.sortOrder === 'number' && Number.isFinite(body.sortOrder)
        ? Math.floor(body.sortOrder)
        : maxSort + 10
    const now = Date.now()
    const companionConfig =
      body?.companionConfig !== undefined
        ? normalizeCloudRoleCompanionConfig(body.companionConfig)
        : undefined
    const record: CloudRoleRecord = {
      id,
      slug,
      name,
      avatar,
      description,
      systemPrompt,
      sessionId: null,
      modelId,
      thinkingLevel: rawThinking,
      capabilities: normalizeCloudRoleCapabilities(body?.capabilities, undefined, {
        companion: isCompanionModeConfig(companionConfig),
      }),
      memoryPolicy: normalizeRoleMemoryPolicy(body?.memoryPolicy),
      knowledgeTags: normalizeKnowledgeTags(body?.knowledgeTags),
      useGlobalUserProfile:
        typeof body?.useGlobalUserProfile === 'boolean' ? body.useGlobalUserProfile : true,
      ...(companionConfig ? { companionConfig } : {}),
      isDefault: false,
      archived: false,
      sortOrder,
      createdAt: now,
      updatedAt: now,
    }
    if (
      typeof body?.userProfile === 'string' &&
      Buffer.byteLength(body.userProfile, 'utf8') > CLOUD_DOC_MAX_BYTES
    ) {
      throw new HttpError(400, `Document exceeds the ${CLOUD_DOC_MAX_BYTES} byte limit`)
    }
    if (
      typeof body?.examples === 'string' &&
      Buffer.byteLength(body.examples, 'utf8') > CLOUD_EXAMPLES_MAX_BYTES
    ) {
      throw new HttpError(400, `Document exceeds the ${CLOUD_EXAMPLES_MAX_BYTES} byte limit`)
    }
    deps.store.upsertRole(record)
    await writeRoleFiles(deps.config.dataDir, deps.config.agentDir, record)
    if (typeof body?.userProfile === 'string' && body.userProfile.trim()) {
      await saveRoleUserProfileDoc(deps.config.dataDir, record.id, body.userProfile)
    }
    if (typeof body?.examples === 'string' && body.examples.trim()) {
      await saveRoleExamplesDoc(deps.config.dataDir, record.id, body.examples)
    }
    deps.logger.info(`[cloud] role created: ${record.id} (${record.name})`)
    deps.onRolesChanged?.()
    const summary = deps.listRoleSummaries?.(true).find((item) => item.id === record.id)
    return { role: await serializeRoleDetail(record, summary) }
  })

  router.put('/v1/roles/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')

    // 必须在读完请求体后再取最新 existing，否则并发 open() 写入的 sessionId 会被陈旧快照覆盖
    const body = await ctx.json<{
      name?: unknown
      slug?: unknown
      avatar?: unknown
      description?: unknown
      systemPrompt?: unknown
      userProfile?: unknown
      examples?: unknown
      modelId?: unknown
      thinkingLevel?: unknown
      capabilities?: unknown
      memoryPolicy?: unknown
      knowledgeTags?: unknown
      useGlobalUserProfile?: unknown
      companionConfig?: unknown
      archived?: unknown
      sortOrder?: unknown
    }>(CLOUD_DOC_MAX_BYTES * 2 + CLOUD_EXAMPLES_MAX_BYTES + 16 * 1024)

    const existing = deps.store.getRole(id)
    if (!existing) throw new HttpError(404, 'Role not found')

    const nextName =
      body?.name !== undefined
        ? typeof body.name === 'string'
          ? body.name.trim().slice(0, 80)
          : ''
        : existing.name
    if (!nextName) throw new HttpError(400, 'Role name cannot be empty')

    let nextSlug = existing.slug
    if (typeof body?.slug === 'string' && body.slug.trim()) {
      const cleaned = sanitizeRoleSlug(body.slug)
      if (!cleaned) throw new HttpError(400, 'Invalid role slug')
      const owner = deps.store.findRoleBySlug(cleaned)
      if (owner && owner.id !== existing.id) {
        throw new HttpError(409, `Role slug "${cleaned}" is already in use.`)
      }
      nextSlug = cleaned
    }

    const nextArchived =
      typeof body?.archived === 'boolean'
        ? existing.isDefault
          ? false
          : body.archived
        : existing.archived
    if (existing.isDefault && body?.archived === true) {
      throw new HttpError(400, 'The built-in chief role cannot be archived.')
    }
    if (existing.archived && !nextArchived && deps.store.countActiveRoles() >= CLOUD_MAX_ACTIVE_ROLES) {
      throw new HttpError(400, `Maximum of ${CLOUD_MAX_ACTIVE_ROLES} active roles reached.`)
    }

    const rawThinking =
      body?.thinkingLevel === undefined
        ? existing.thinkingLevel
        : typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim()
          ? body.thinkingLevel.trim().toLowerCase()
          : null
    if (rawThinking && !ALLOWED_THINKING_LEVELS.has(rawThinking)) {
      throw new HttpError(400, 'Invalid thinkingLevel')
    }

    const nextModelId =
      body?.modelId === undefined
        ? existing.modelId
        : typeof body.modelId === 'string' && body.modelId.trim()
          ? body.modelId.trim().slice(0, 256)
          : null
    if (nextModelId && nextModelId !== existing.modelId) {
      const activeConfig = deps.store.getCloudConfig()
      if (
        activeConfig &&
        !(await isEffectiveCatalogModel(activeConfig.providerId, nextModelId, deps.modelsStore))
      ) {
        throw new HttpError(
          400,
          `Model ${nextModelId} is not in the Pi catalog for ${activeConfig.providerId}`
        )
      }
    }

    const nextCompanionConfig =
      body?.companionConfig !== undefined
        ? normalizeCloudRoleCompanionConfig(body.companionConfig, existing.companionConfig)
        : existing.companionConfig
    const updated: CloudRoleRecord = {
      ...existing,
      slug: nextSlug,
      name: nextName,
      avatar:
        body?.avatar !== undefined && isCloudRoleAvatar(body.avatar)
          ? body.avatar
          : existing.avatar,
      description:
        typeof body?.description === 'string'
          ? body.description.trim().slice(0, 400)
          : existing.description,
      systemPrompt:
        typeof body?.systemPrompt === 'string'
          ? body.systemPrompt.slice(0, 32_000)
          : existing.systemPrompt,
      modelId: nextModelId,
      thinkingLevel: rawThinking,
      capabilities:
        body?.capabilities !== undefined
          ? normalizeCloudRoleCapabilities(body.capabilities, existing.capabilities, {
              companion: isCompanionModeConfig(nextCompanionConfig),
            })
          : existing.capabilities,
      memoryPolicy:
        body?.memoryPolicy !== undefined
          ? normalizeRoleMemoryPolicy(body.memoryPolicy, existing.memoryPolicy)
          : existing.memoryPolicy,
      knowledgeTags:
        body?.knowledgeTags !== undefined
          ? normalizeKnowledgeTags(body.knowledgeTags)
          : existing.knowledgeTags,
      useGlobalUserProfile:
        typeof body?.useGlobalUserProfile === 'boolean'
          ? body.useGlobalUserProfile
          : existing.useGlobalUserProfile !== false,
      ...(nextCompanionConfig !== undefined ? { companionConfig: nextCompanionConfig } : {}),
      archived: nextArchived,
      sortOrder:
        typeof body?.sortOrder === 'number' && Number.isFinite(body.sortOrder)
          ? Math.floor(body.sortOrder)
          : existing.sortOrder,
      updatedAt: Date.now(),
    }

    if (
      typeof body?.userProfile === 'string' &&
      Buffer.byteLength(body.userProfile, 'utf8') > CLOUD_DOC_MAX_BYTES
    ) {
      throw new HttpError(400, `Document exceeds the ${CLOUD_DOC_MAX_BYTES} byte limit`)
    }
    if (
      typeof body?.examples === 'string' &&
      Buffer.byteLength(body.examples, 'utf8') > CLOUD_EXAMPLES_MAX_BYTES
    ) {
      throw new HttpError(400, `Document exceeds the ${CLOUD_EXAMPLES_MAX_BYTES} byte limit`)
    }
    deps.store.upsertRole(updated)
    const hasExplicitPrompt = typeof body?.systemPrompt === 'string'
    await writeRoleFiles(deps.config.dataDir, deps.config.agentDir, updated, {
      writeSoul: hasExplicitPrompt,
    })
    if (typeof body?.userProfile === 'string') {
      await saveRoleUserProfileDoc(deps.config.dataDir, updated.id, body.userProfile)
    }
    if (typeof body?.examples === 'string') {
      await saveRoleExamplesDoc(deps.config.dataDir, updated.id, body.examples)
    }
    if (!existing.archived && updated.archived) {
      // 归档角色时同步暂停定时任务、取消待审批、中止运行中子任务与撤销授权
      if (deps.onRoleArchived) {
        await deps.onRoleArchived(updated.id)
      } else {
        if (deps.scheduler) deps.scheduler.pauseByRole(updated.id)
        else deps.store.pauseSchedulesByRole(updated.id)
        deps.approvalBroker?.cancelByRole(updated.id, 'Role was archived.')
        deps.subagents?.cancelByRole(updated.id, 'Role was archived.')
      }
    }
    await deps.sessionPool?.applyRoleUpdate(updated.id)
    deps.logger.info(`[cloud] role updated: ${updated.id} (${updated.name})`)
    deps.onRolesChanged?.()
    const summary = deps.listRoleSummaries?.(true).find((item) => item.id === updated.id)
    return { role: await serializeRoleDetail(updated, summary) }
  })

  /** 对话式新建角色临时向导（纯内存隔离，不写库不污染任何角色） */
  router.post('/v1/roles/wizard/turn', async (ctx) => {
    requireUser(ctx)
    if (!deps.roleWizard) throw new HttpError(503, 'Role wizard is unavailable')
    const body = await ctx.json<{
      wizardId?: unknown
      message?: unknown
      currentDraft?: unknown
      language?: unknown
    }>(128 * 1024)
    const message = typeof body?.message === 'string' ? body.message.trim() : ''
    if (!message) throw new HttpError(400, 'Wizard message cannot be empty')
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    ctx.req.on('close', onAbort)
    try {
      const result = await deps.roleWizard.runTurn({
        wizardId: typeof body?.wizardId === 'string' ? body.wizardId : undefined,
        message,
        currentDraft:
          body?.currentDraft && typeof body.currentDraft === 'object' && !Array.isArray(body.currentDraft)
            ? (body.currentDraft as CloudRoleWizardDraft)
            : undefined,
        language: body?.language === 'en' ? 'en' : 'zh',
        signal: controller.signal,
      })
      return result
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, error instanceof Error ? error.message : 'Role wizard failed')
    } finally {
      ctx.req.off('close', onAbort)
    }
  })

  router.delete('/v1/roles/wizard/:id', (ctx) => {
    requireUser(ctx)
    if (!deps.roleWizard) throw new HttpError(503, 'Role wizard is unavailable')
    const id = (ctx.params.id ?? '').trim()
    if (!id || id.length > 64) throw new HttpError(400, 'Invalid wizardId')
    deps.roleWizard.reset(id)
    return { ok: true }
  })

  router.get('/v1/roles/:id/user-profile', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const content = await readRoleUserProfileFromDisk(deps.config.dataDir, id)
    return { roleId: id, content }
  })

  router.put('/v1/roles/:id/user-profile', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{ content?: unknown }>(CLOUD_DOC_MAX_BYTES + 4 * 1024)
    if (typeof body?.content !== 'string') throw new HttpError(400, 'content must be a string')
    try {
      const saved = await saveRoleUserProfileDoc(deps.config.dataDir, id, body.content)
      return { roleId: id, content: saved.content }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to write document')
    }
  })

  router.get('/v1/roles/:id/examples', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const content = await readRoleExamplesFromDisk(deps.config.dataDir, id)
    return { roleId: id, content }
  })

  router.put('/v1/roles/:id/examples', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{ content?: unknown }>(CLOUD_EXAMPLES_MAX_BYTES + 4 * 1024)
    if (typeof body?.content !== 'string') throw new HttpError(400, 'content must be a string')
    try {
      const saved = await saveRoleExamplesDoc(deps.config.dataDir, id, body.content)
      return { roleId: id, content: saved.content }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to write document')
    }
  })

  router.get('/v1/roles/:id/living-state', (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    return { livingState: deps.store.getRoleLivingState(id) }
  })

  router.put('/v1/roles/:id/living-state', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{
      summary?: unknown
      moodHint?: unknown
      openThreads?: unknown
    }>(16 * 1024)
    const existing = deps.store.getRoleLivingState(id)
    const now = Date.now()
    const openThreads = Array.isArray(body?.openThreads)
      ? body.openThreads
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => ({
            id:
              typeof item.id === 'string' && item.id.trim()
                ? item.id.trim().slice(0, 64)
                : `th-${randomBytes(4).toString('hex')}`,
            topic: typeof item.topic === 'string' ? item.topic.trim().slice(0, 120) : '',
            ...(typeof item.dueAt === 'number' && Number.isFinite(item.dueAt)
              ? { dueAt: Math.floor(item.dueAt) }
              : {}),
            ...(typeof item.note === 'string' && item.note.trim()
              ? { note: item.note.trim().slice(0, 240) }
              : {}),
            createdAt:
              typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
                ? item.createdAt
                : now,
            ...(typeof item.followedUpAt === 'number' && Number.isFinite(item.followedUpAt)
              ? { followedUpAt: item.followedUpAt }
              : {}),
          }))
          .filter((item) => item.topic.length > 0)
          .slice(0, 8)
      : (existing?.openThreads ?? [])
    const next = {
      roleId: id,
      summary:
        typeof body?.summary === 'string'
          ? body.summary.trim().slice(0, 600)
          : (existing?.summary ?? ''),
      moodHint:
        typeof body?.moodHint === 'string'
          ? body.moodHint.trim().slice(0, 80)
          : (existing?.moodHint ?? ''),
      openThreads,
      lastExtractedEntryId: existing?.lastExtractedEntryId ?? null,
      updatedAt: now,
    }
    deps.store.upsertRoleLivingState(next)
    return { livingState: next }
  })

  router.get('/v1/roles/:id/diary', (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const rawLimit = Number.parseInt(ctx.url.searchParams.get('limit') ?? '30', 10)
    const limit = Number.isFinite(rawLimit) ? rawLimit : 30
    return { entries: deps.store.listRoleDiaryEntries(id, limit) }
  })

  router.put('/v1/roles/:id/diary', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{ dateKey?: unknown; content?: unknown; mood?: unknown }>(16 * 1024)
    const dateKey =
      typeof body?.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.dateKey.trim())
        ? body.dateKey.trim()
        : new Date().toISOString().slice(0, 10)
    const content = typeof body?.content === 'string' ? body.content.trim().slice(0, 4000) : ''
    if (!content) throw new HttpError(400, 'content is required')
    const existing = deps.store.getRoleDiaryByDate(id, dateKey)
    const now = Date.now()
    const saved = deps.store.upsertRoleDiaryEntry({
      id: existing?.id ?? `diary-${randomBytes(4).toString('hex')}`,
      roleId: id,
      dateKey,
      content,
      mood: typeof body?.mood === 'string' && body.mood.trim() ? body.mood.trim().slice(0, 80) : null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    return { entry: saved }
  })

  router.delete('/v1/roles/:id/diary/:entryId', (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const entryId = (ctx.params.entryId ?? '').trim()
    if (!id || !isValidCloudRoleId(id) || !entryId) throw new HttpError(400, 'Invalid id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const ok = deps.store.deleteRoleDiaryEntry(entryId, id)
    if (!ok) throw new HttpError(404, 'Diary entry not found')
    return { ok: true }
  })

  router.delete('/v1/roles/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (id === CLOUD_DEFAULT_ROLE_ID) {
      throw new HttpError(400, 'The built-in chief role cannot be deleted.')
    }
    const existing = deps.store.getRole(id)
    if (!existing) throw new HttpError(404, 'Role not found')
    if (deps.sessionPool?.isRoleBusy(id)) {
      throw new HttpError(409, 'Role is currently replying; wait for it to finish or stop it first.')
    }
    // 先删库记录并停用关联定时任务，阻断并发 ensureOpen 重开或定时任务静默提权到 default
    const deleted = deps.store.deleteRole(id)
    if (!deleted) throw new HttpError(404, 'Role not found')
    if (deps.scheduler) {
      deps.scheduler.pauseByRole(id)
    } else {
      deps.store.pauseSchedulesByRole(id)
    }
    deps.approvalBroker?.cancelByRole(id, 'Role was deleted.')
    deps.subagents?.cancelByRole(id, 'Role was deleted.')
    await deps.sessionPool?.removeRole(id)
    await deps.onRoleDeleted?.(id)
    if (deps.memoryStore) {
      if (ctx.url.searchParams.get('deleteMemories') === '1') {
        await deps.memoryStore.deleteRoleMemories(id)
      } else {
        await deps.memoryStore.migrateRoleMemoriesToGlobal(id)
      }
    }
    await deleteRoleFiles(deps.config.dataDir, id).catch((err) => {
      deps.logger.warn(`[cloud] failed to remove role directory for "${id}":`, err)
    })
    deps.logger.info(`[cloud] role deleted: ${id}`)
    deps.onRolesChanged?.()
    return { ok: true }
  })

  // ------------------------------ 云端会话控制（按 roleId 路由：压缩 / 思考档位 / 导出 / 历史） ------------------------------

  router.get('/v1/session/status', async (ctx) => {
    requireUser(ctx)
    const targetSession = resolveRoleSession(ctx.url.searchParams.get('roleId'), {
      allowArchived: true,
    })
    return targetSession.getSessionStatus()
  })

  router.get('/v1/session/history', async (ctx) => {
    requireUser(ctx)
    const targetSession = resolveRoleSession(ctx.url.searchParams.get('roleId'), {
      allowArchived: true,
    })
    const rawBefore = ctx.url.searchParams.get('before')
    const rawLimit = ctx.url.searchParams.get('limit')
    const query = ctx.url.searchParams.get('q') ?? undefined
    const before =
      rawBefore !== null && rawBefore.trim() !== '' && Number.isFinite(Number(rawBefore))
        ? Number(rawBefore)
        : undefined
    const limit =
      rawLimit !== null && rawLimit.trim() !== '' && Number.isFinite(Number(rawLimit))
        ? Number(rawLimit)
        : undefined
    return targetSession.getHistoryPage({
      ...(before !== undefined ? { before } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(query !== undefined ? { query } : {}),
    })
  })

  router.post('/v1/session/compact', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ roleId?: string }>(4 * 1024)
    const targetSession = resolveRoleSession(body?.roleId ?? ctx.url.searchParams.get('roleId'))
    const result = await targetSession.compactSession()
    if (!result.ok) {
      throw new HttpError(result.busy ? 409 : 400, result.error ?? 'Context compaction failed')
    }
    return {
      ok: true,
      tokensBefore: result.tokensBefore,
      estimatedTokensAfter: result.estimatedTokensAfter,
    }
  })

  router.put('/v1/session/thinking', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ roleId?: string; level?: unknown }>(4 * 1024)
    const level = typeof body?.level === 'string' ? body.level.trim().toLowerCase() : ''
    if (!ALLOWED_THINKING_LEVELS.has(level)) {
      throw new HttpError(
        400,
        'level must be one of: off, minimal, low, medium, high, xhigh, max'
      )
    }
    const roleId = typeof body?.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : CLOUD_DEFAULT_ROLE_ID
    const targetSession = resolveRoleSession(roleId)
    const result = await targetSession.setThinkingLevel(level)
    if (!result.ok) {
      throw new HttpError(400, result.error ?? 'Failed to update thinking level')
    }
    // 同步持久化至角色配置与 role.json，重启后自动保留（绝不重写磁盘 SOUL.md）
    const role = deps.store.getRole(roleId)
    if (role) {
      const updatedRole: CloudRoleRecord = {
        ...role,
        thinkingLevel: result.thinkingLevel ?? level,
        updatedAt: Date.now(),
      }
      deps.store.upsertRole(updatedRole)
      await writeRoleFiles(deps.config.dataDir, deps.config.agentDir, updatedRole, {
        writeSoul: false,
      }).catch(() => undefined)
      deps.onRolesChanged?.()
    }
    return { ok: true, thinkingLevel: result.thinkingLevel ?? level }
  })

  router.get('/v1/session/export', async (ctx) => {
    requireUser(ctx)
    const targetSession = resolveRoleSession(ctx.url.searchParams.get('roleId'), {
      allowArchived: true,
    })
    const rawLang = ctx.url.searchParams.get('lang')
    const language: 'zh' | 'en' = rawLang === 'en' ? 'en' : 'zh'
    const exported = await targetSession.exportMarkdown(language)
    if (!exported.ok || typeof exported.content !== 'string') {
      throw new HttpError(400, exported.error ?? 'Failed to export cloud session')
    }
    if (ctx.url.searchParams.get('download') === '1') {
      const bytes = Buffer.from(exported.content, 'utf8')
      const encodedName = encodeURIComponent(exported.filename || 'pi-cloud-session.md')
      ctx.res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Length': bytes.length,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      ctx.res.end(bytes)
      return
    }
    return {
      ok: true,
      title: exported.title,
      filename: exported.filename,
      content: exported.content,
    }
  })

  // ------------------------------ 自有客户端主动通知与 Web Push（Phase 1） ------------------------------

  const requirePush = (): CloudPushService => {
    if (!deps.pushService) throw new HttpError(503, 'Push notification service not initialized')
    return deps.pushService
  }

  router.get('/v1/notifications/config', async (ctx) => {
    requireUser(ctx)
    return requirePush().getConfigView()
  })

  router.put('/v1/notifications/config', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<SaveNotificationPrefsInput>(8 * 1024)
    const prefs = requirePush().savePrefs(body ?? {})
    return { ok: true, prefs }
  })

  router.post('/v1/notifications/subscriptions', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<RegisterPushSubscriptionInput>(16 * 1024)
    const rawUa = ctx.req.headers['user-agent']
    const userAgent = Array.isArray(rawUa) ? rawUa[0] : rawUa
    try {
      const subscription = requirePush().registerSubscription({
        ...(body ?? {}),
        userAgent: body?.userAgent ?? userAgent,
      })
      return { ok: true, subscription }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Invalid push subscription')
    }
  })

  router.delete('/v1/notifications/subscriptions/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Subscription id is required')
    const deleted = requirePush().deleteSubscription(id)
    if (!deleted) throw new HttpError(404, 'Push subscription not found')
    return { ok: true }
  })

  router.post('/v1/notifications/unsubscribe', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ endpoint?: unknown }>(8 * 1024)
    const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : ''
    if (!endpoint) throw new HttpError(400, 'endpoint is required')
    const deleted = requirePush().deleteSubscriptionByEndpoint(endpoint)
    return { ok: true, deleted }
  })

  router.post('/v1/notifications/test', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ subscriptionId?: unknown }>(4 * 1024)
    const subscriptionId =
      typeof body?.subscriptionId === 'string' && body.subscriptionId.trim()
        ? body.subscriptionId.trim()
        : undefined
    const result = await requirePush().sendTest(subscriptionId)
    return { ok: true, result }
  })

  // ------------------------------ 云端分级审批闸门（Personal Agent P0-1） ------------------------------

  const requireApprovals = (): CloudApprovalBroker => {
    if (!deps.approvalBroker) throw new HttpError(503, 'Approval broker not initialized')
    return deps.approvalBroker
  }

  router.get('/v1/approvals', (ctx) => {
    requireUser(ctx)
    const broker = requireApprovals()
    return {
      pending: broker.listPending(),
      policies: broker.listPolicies(),
    }
  })

  router.post('/v1/approvals/:id/respond', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Approval request id is required')
    const body = await ctx.json<unknown>(8 * 1024)
    const decision = normalizeCloudApprovalDecision(body)
    if (!decision) throw new HttpError(400, 'Invalid approval decision')
    const handled = requireApprovals().respond(id, decision)
    if (!handled) throw new HttpError(404, 'Approval request not found or already resolved')
    return { ok: true }
  })

  router.put('/v1/approvals/policies', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ toolName?: unknown; policy?: unknown }>(8 * 1024)
    const toolName = typeof body?.toolName === 'string' ? body.toolName.trim() : ''
    if (!toolName || toolName.length > 256 || !isMcpToolName(toolName)) {
      throw new HttpError(400, 'A valid MCP tool name (mcp__...) is required')
    }
    const parsedPolicy = cloudToolApprovalPolicySchema.safeParse(body?.policy)
    if (!parsedPolicy.success) {
      throw new HttpError(400, 'policy must be "allow", "ask", or "deny"')
    }
    const record = requireApprovals().setPolicy(toolName, parsedPolicy.data)
    return { policy: record }
  })

  router.delete('/v1/approvals/policies/:toolName', (ctx) => {
    requireUser(ctx)
    const raw = ctx.params.toolName ?? ''
    let toolName = raw
    try {
      toolName = decodeURIComponent(raw)
    } catch {
      toolName = raw
    }
    toolName = toolName.trim()
    if (!toolName) throw new HttpError(400, 'toolName is required')
    const deleted = requireApprovals().deletePolicy(toolName)
    if (!deleted) throw new HttpError(404, 'Approval policy not found')
    return { ok: true }
  })

  // ------------------------------ 后台 Sub-Agent 任务管理（Personal Agent P0-2） ------------------------------

  const requireSubagents = (): CloudSubagentRunner => {
    if (!deps.subagents) throw new HttpError(503, 'Subagent runner not initialized')
    return deps.subagents
  }

  router.get('/v1/subtasks', (ctx) => {
    requireUser(ctx)
    const limit = Number(ctx.url.searchParams.get('limit') ?? 30)
    return { runs: requireSubagents().list(Number.isFinite(limit) ? limit : 30) }
  })

  router.get('/v1/subtasks/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Subtask id is required')
    const run = requireSubagents().get(id)
    if (!run) throw new HttpError(404, 'Subtask not found')
    return { run }
  })

  router.post('/v1/subtasks/:id/cancel', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Subtask id is required')
    const cancelled = requireSubagents().cancel(id)
    if (!cancelled) throw new HttpError(409, 'Subtask is not currently running')
    return { ok: true }
  })

  // ------------------------------ 语义向量检索配置（Phase 2.3） ------------------------------

  const requireEmbedding = (): CloudEmbeddingService => {
    if (!deps.embeddingService) throw new HttpError(503, 'Embedding service unavailable')
    return deps.embeddingService
  }

  router.get('/v1/embedding-config', (ctx) => {
    requireUser(ctx)
    return { ok: true, config: requireEmbedding().getStatus() }
  })

  router.put('/v1/embedding-config', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<SaveCloudEmbeddingConfigInput>(16 * 1024)
    const config = await requireEmbedding().saveConfig(body ?? {})
    return { ok: true, config }
  })

  router.post('/v1/embedding/warmup', async (ctx) => {
    requireUser(ctx)
    return requireEmbedding().warmup()
  })

  router.post('/v1/embedding/unload', async (ctx) => {
    requireUser(ctx)
    const svc = requireEmbedding()
    await svc.unload()
    return { ok: true, config: svc.getStatus() }
  })

  // ------------------------------ 陪伴角色主动关怀审计日志与单次评估（Phase 3） ------------------------------

  router.get('/v1/roles/:id/proactive-logs', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const limit = Number(ctx.url.searchParams.get('limit') ?? 30)
    return { logs: deps.store.listProactiveLogs(id, Number.isFinite(limit) ? limit : 30) }
  })

  router.post('/v1/roles/:id/proactive-check', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    if (!deps.proactiveEngine) throw new HttpError(503, 'Proactive engine unavailable')
    const result = await deps.proactiveEngine.evaluateRole(id)
    return { ok: true, result }
  })

  // ------------------------------ 语音消息配置 / STT / TTS 与轻量反应（Phase 4） ------------------------------

  const requireVoice = (): CloudVoiceService => {
    if (!deps.voiceService) throw new HttpError(503, 'Voice service unavailable')
    return deps.voiceService
  }

  router.get('/v1/voice-config', (ctx) => {
    requireUser(ctx)
    return { ok: true, config: requireVoice().getConfigView() }
  })

  router.put('/v1/voice-config', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<SaveCloudVoiceConfigInput>(16 * 1024)
    const config = requireVoice().saveConfig(body ?? {})
    return { ok: true, config }
  })

  router.post('/v1/voice/transcribe', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ attachmentId?: unknown }>(8 * 1024)
    const attachmentId = typeof body?.attachmentId === 'string' ? body.attachmentId.trim() : ''
    if (!attachmentId) throw new HttpError(400, 'attachmentId is required')
    const loaded = await requireAttachments().readBinary(attachmentId)
    if (!loaded || loaded.record.kind !== 'audio') {
      throw new HttpError(404, 'Audio attachment not found')
    }
    try {
      const transcript = await requireVoice().transcribeAudio({
        bytes: loaded.bytes,
        filename: loaded.record.filename,
        mimeType: loaded.record.mimeType,
      })
      requireAttachments().setTranscript(attachmentId, transcript)
      return { ok: true, attachmentId, transcript }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Transcription failed')
    }
  })

  router.post('/v1/voice/tts', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      text?: unknown
      roleId?: unknown
      voiceId?: unknown
      speed?: unknown
    }>(32 * 1024)
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    if (!text) throw new HttpError(400, 'text is required')
    const roleId = typeof body?.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : null
    const roleVoice = roleId ? deps.store.getRole(roleId)?.companionConfig?.voice : undefined
    const voiceId =
      typeof body?.voiceId === 'string' && body.voiceId.trim()
        ? body.voiceId.trim()
        : roleVoice?.voiceId
    const speed =
      typeof body?.speed === 'number' && Number.isFinite(body.speed)
        ? body.speed
        : roleVoice?.speed
    try {
      const synthesized = await requireVoice().synthesizeSpeech({ text, voiceId, speed })
      return {
        ok: true,
        audioBase64: synthesized.bytes.toString('base64'),
        mimeType: synthesized.mimeType,
        cached: synthesized.cached,
      }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Speech synthesis failed')
    }
  })

  const ALLOWED_REACTION_KEYS = new Set(['heart', 'thumbs-up', 'sparkles', 'smile', 'bookmark'])

  router.get('/v1/roles/:id/reactions', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    return { reactions: deps.store.listReactionsByRole(id) }
  })

  router.post('/v1/roles/:id/reactions', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{
      messageId?: unknown
      reactionKey?: unknown
      action?: unknown
    }>(4 * 1024)
    const messageId = typeof body?.messageId === 'string' ? body.messageId.trim().slice(0, 128) : ''
    const reactionKey =
      typeof body?.reactionKey === 'string' ? body.reactionKey.trim().toLowerCase() : ''
    if (!messageId) throw new HttpError(400, 'messageId is required')
    if (!ALLOWED_REACTION_KEYS.has(reactionKey)) {
      throw new HttpError(400, 'Unsupported reactionKey')
    }
    const existing = deps.store.listReactionsForMessage(id, messageId)
    const action = body?.action === 'add' || body?.action === 'remove' ? body.action : 'toggle'
    const shouldRemove =
      action === 'remove' || (action === 'toggle' && existing.includes(reactionKey))
    const reactions = shouldRemove
      ? deps.store.removeMessageReaction(id, messageId, reactionKey)
      : deps.store.addMessageReaction(id, messageId, reactionKey)
    deps.onReactionUpdated?.(id, messageId, reactions)
    return { ok: true, messageId, reactions }
  })

  router.delete('/v1/roles/:id/reactions', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const messageId = ctx.url.searchParams.get('messageId')?.trim() ?? ''
    const reactionKey = ctx.url.searchParams.get('reactionKey')?.trim().toLowerCase() ?? ''
    if (!messageId || !reactionKey) {
      throw new HttpError(400, 'messageId and reactionKey are required')
    }
    const reactions = deps.store.removeMessageReaction(id, messageId, reactionKey)
    deps.onReactionUpdated?.(id, messageId, reactions)
    return { ok: true, messageId, reactions }
  })

  // ------------------------------ 云端 Agent Skills 管理与显性重启运行时 ------------------------------

  const requireSkillService = (): CloudSkillService => {
    if (!deps.skillService) throw new HttpError(503, 'Skill service not initialized')
    return deps.skillService
  }

  const readRuntimeStatus = (): CloudSkillRuntimeStatus =>
    deps.getSkillRuntimeStatus?.() ?? {
      agentReady: Boolean(deps.isAgentReady?.()),
      busy: false,
      activeSubagents: 0,
      skillsDirty: false,
      skillsRevision: 0,
      appliedSkillsRevision: 0,
    }

  const toSkillHttpError = (err: { code: string; error: string }): HttpError => {
    const status =
      err.code === 'not_found'
        ? 404
        : err.code === 'conflict'
          ? 409
          : err.code === 'readonly'
            ? 403
            : err.code === 'too_large'
              ? 413
              : 400
    return new HttpError(status, err.error)
  }

  router.get('/v1/skills', async (ctx) => {
    requireUser(ctx)
    const skills = await requireSkillService().listSkills()
    return { skills, runtime: readRuntimeStatus() }
  })

  router.post('/v1/skills/import', async (ctx) => {
    requireUser(ctx)
    const svc = requireSkillService()
    const contentType = String(ctx.req.headers['content-type'] ?? '').toLowerCase()
    let zipBuffer: Buffer
    let skillId: string | undefined
    let overwrite = false

    if (contentType.includes('application/json')) {
      const body = await ctx.json<{
        base64?: unknown
        skillId?: unknown
        overwrite?: unknown
      }>(Math.ceil(CLOUD_SKILL_MAX_ZIP_BYTES * 1.45) + 16 * 1024)
      if (typeof body?.base64 !== 'string' || !body.base64.trim()) {
        throw new HttpError(400, 'base64 ZIP payload is required')
      }
      const cleaned = body.base64.trim().replace(/^data:[^;]+;base64,/i, '')
      zipBuffer = Buffer.from(cleaned, 'base64')
      skillId = typeof body.skillId === 'string' && body.skillId.trim() ? body.skillId.trim() : undefined
      overwrite = body.overwrite === true
    } else {
      zipBuffer = await ctx.raw(CLOUD_SKILL_MAX_ZIP_BYTES + 1024)
      skillId = ctx.url.searchParams.get('skillId')?.trim() || undefined
      const rawOverwrite = ctx.url.searchParams.get('overwrite')?.trim().toLowerCase()
      overwrite = rawOverwrite === '1' || rawOverwrite === 'true'
    }

    const res = await svc.importUserSkillZip(zipBuffer, {
      ...(skillId ? { skillId } : {}),
      overwrite,
    })
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(
      `[cloud] skill imported: ${res.skill.id} (${res.importedFiles.length} files, skipped=${res.skippedFiles.length})`
    )
    return {
      ok: true,
      skill: res.skill,
      importedFiles: res.importedFiles,
      skippedFiles: res.skippedFiles,
      overwritten: res.overwritten,
      runtime: readRuntimeStatus(),
    }
  })

  router.get('/v1/skills/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const skill = await requireSkillService().getSkill(id)
    if (!skill) throw new HttpError(404, 'Skill not found')
    return { skill, runtime: readRuntimeStatus() }
  })

  router.put('/v1/skills/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const body = await ctx.json<{ content?: unknown }>(CLOUD_SKILL_MAX_FILE_BYTES + 8 * 1024)
    if (typeof body?.content !== 'string') {
      throw new HttpError(400, 'content (string) is required')
    }
    const res = await requireSkillService().saveUserSkill(id, body.content)
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(`[cloud] skill saved: ${res.skill.id}`)
    return { ok: true, skill: res.skill, runtime: readRuntimeStatus() }
  })

  router.delete('/v1/skills/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const res = await requireSkillService().deleteUserSkill(id)
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(`[cloud] skill deleted: ${id}`)
    return { ok: true, runtime: readRuntimeStatus() }
  })

  router.get('/v1/skills/:id/file', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const relPath = ctx.url.searchParams.get('path')?.trim() ?? ''
    if (!relPath) throw new HttpError(400, 'path query parameter is required')
    const res = await requireSkillService().readSkillFile(id, relPath)
    if (!res.ok) throw toSkillHttpError(res)
    return { path: res.path, content: res.content, editable: res.editable }
  })

  router.put('/v1/skills/:id/file', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const body = await ctx.json<{ path?: unknown; content?: unknown }>(
      CLOUD_SKILL_MAX_FILE_BYTES + 8 * 1024
    )
    const relPath =
      (typeof body?.path === 'string' && body.path.trim()) ||
      ctx.url.searchParams.get('path')?.trim() ||
      ''
    if (!relPath) throw new HttpError(400, 'path is required')
    if (typeof body?.content !== 'string') {
      throw new HttpError(400, 'content (string) is required')
    }
    const res = await requireSkillService().saveUserSkillFile(id, relPath, body.content)
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(`[cloud] skill file saved: ${res.skill.id}/${res.path}`)
    return { ok: true, skill: res.skill, path: res.path, runtime: readRuntimeStatus() }
  })

  router.delete('/v1/skills/:id/file', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const relPath = ctx.url.searchParams.get('path')?.trim() ?? ''
    if (!relPath) throw new HttpError(400, 'path query parameter is required')
    const res = await requireSkillService().deleteUserSkillFile(id, relPath)
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(`[cloud] skill file deleted: ${res.skill.id}/${relPath}`)
    return { ok: true, skill: res.skill, runtime: readRuntimeStatus() }
  })

  router.post('/v1/runtime/restart', async (ctx) => {
    requireUser(ctx)
    if (!deps.onRestartRuntime) {
      throw new HttpError(503, 'Runtime restart handler not initialized')
    }
    const res = await deps.onRestartRuntime()
    if (!res.ok) {
      throw new HttpError(res.busy ? 409 : 500, res.error)
    }
    return res
  })

  return router
}

function toView(record: AuthorizationRecord) {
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

const MAX_WORKSPACES_PER_DEVICE = 200

/** 只接受结构合法的仓库条目；限制数量与长度（不信任客户端上报的内容） */
function sanitizeWorkspaces(input: unknown): CloudWorkspaceInfo[] {
  if (!Array.isArray(input)) return []
  const result: CloudWorkspaceInfo[] = []
  for (const item of input.slice(0, MAX_WORKSPACES_PER_DEVICE)) {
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

/** 设备 token 直通（桌面端 / Web 的 Bearer 场景由 WS 层校验，这里只导出给测试） */
export { verifyToken, sendJson }
