/**
 * 账号鉴权、设备配对、云端模型配置、工作单元与派活授权路由。
 */

import { randomBytes, timingSafeEqual } from 'crypto'
import { CLOUD_DEFAULT_ROLE_ID, type CloudWorkspaceInfo } from 'pi-bridge'
import type { Credential } from '@earendil-works/pi-ai'
import {
  isApiKeySupportedProvider,
  isEffectiveCatalogModel,
  isKnownProvider,
  resolveCatalogModels,
} from '../../agent/provider-models.js'
import { PAIRING_CODE_TTL_MS } from '../../store/store.js'
import {
  createPairingCode,
  createToken,
  hashPassword,
  hashToken,
  MAX_PASSWORD_BYTES,
  needsPasswordRehash,
  verifyPassword,
  verifyToken,
} from '../../auth/credentials.js'
import {
  clearSessionCookieHeader,
  issueSessionCookie,
  sessionCookieHeader,
} from '../../auth/session-cookie.js'
import { HttpError } from '../router.js'
import { decryptSecret, encryptSecret, maskSecret } from '../../secure/config-crypto.js'
import {
  DEFAULT_AUTHORIZATION_TTL_MS,
  DEFAULT_QUOTA,
  type AuthorizationRecord,
} from '../../tasks/authorization.js'
import { sanitizeWorkspaces } from '../../utils/workspaces.js'
import {
  CREDENTIAL_ERROR,
  decryptCredential,
  toAuthorizationView,
  toAuthorizationView as toView,
  type RouteRegistrationContext,
} from '../route-context.js'

export function registerAuthAndDeviceRoutes(rctx: RouteRegistrationContext): void {
  const {
    router,
    deps,
    isProduction,
    getActiveSetupToken,
    clearActiveSetupToken,
    withScryptSlot,
    assertSameOriginForCookieMutation,
    assertNotCrossSite,
    verifyCurrentSession,
    requireSession,
    requireUser,
    requireDevice,
  } = rctx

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
      requiresSetupToken: !hasAccount && Boolean(getActiveSetupToken()),
      version: deps.config.version,
    }
  })

  /** F-01：唯一的自助入口，只允许创建一次；防跨站、防爆破，配置或生产自动生成了 setupToken 时强制核验 */
  router.post('/v1/setup', async (ctx) => {
    assertNotCrossSite(ctx)
    if (deps.store.getAccount()) throw new HttpError(409, 'Account already exists', 'conflict')
    const source = ctx.source
    if (!deps.loginLimiter.canAttempt(source).allowed) {
      throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')
    }
    const body = await ctx.json<{ password?: string; setupToken?: string }>(16 * 1024)
    const lease = deps.loginLimiter.tryAcquire(source)
    if (!lease.allowed) throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')
    try {
      const expectedToken = getActiveSetupToken()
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
      clearActiveSetupToken()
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
    // 先检查来源是否已处于冷却期，避免被限流来源继续消耗请求体解析资源
    if (!deps.loginLimiter.canAttempt(source).allowed) {
      throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')
    }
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
    if (!deps.pairLimiter.canAttempt(source).allowed) {
      throw new HttpError(429, CREDENTIAL_ERROR, 'rate-limited')
    }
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
    if (!role) {
      throw new HttpError(404, `Role not found: ${roleId}`)
    }
    if (role.archived) {
      throw new HttpError(409, `Role "${role.name}" is archived.`, 'role-archived')
    }
    if (!role.capabilities.desktopDispatch) {
      throw new HttpError(403, `Role "${role.name}" does not have desktopDispatch capability enabled.`)
    }
    const now = Date.now()
    const record: AuthorizationRecord = {
      id: `auth-${randomBytes(4).toString('hex')}`,
      roleId: role.id,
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
    return { authorization: toAuthorizationView(record) }
  })

  router.delete('/v1/authorizations/:id', async (ctx) => {
    requireUser(ctx)
    await deps.store.revokeAuthorization(ctx.params.id)
    deps.onAuthorizationsChanged?.()
    return { ok: true }
  })

}
