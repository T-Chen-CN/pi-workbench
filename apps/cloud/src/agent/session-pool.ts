/**
 * 多角色云端会话池（`CloudSessionPool`）：
 * - 按 `roleId` 维护各自的 `CloudSession` 实例与专属 JSONL 目录；
 * - 懒打开 + LRU 内存热缓存（默认上限 6 个活跃 `SessionController`）：超限时仅释放最久未用的空闲控制器，
 *   磁盘上的 `role.json` / `SOUL.md` / `sessions/*.jsonl` 完整保留，切回毫秒级无感重开；
 * - 维护 O(1) `sessionId -> roleId` 反向映射，供 `AgentManager` 在创建控制器时精准装配角色工具白名单与扩展。
 */

import {
  CLOUD_DEFAULT_ROLE_ID,
  type AgentManager,
  type CloudRoleSummary,
} from 'pi-bridge'
import type { CloudAttachmentStore } from '../knowledge/attachments.js'
import { resolveRoleSessionDir, writeRoleFiles } from '../roles/role-files.js'
import type { CloudRoleRecord, CloudStore } from '../store/store.js'
import type { TaskDispatcher } from '../tasks/dispatcher.js'
import type { Hub } from '../ws/hub.js'
import { CloudSession } from './cloud-session.js'

export const DEFAULT_MAX_HOT_SESSIONS = 6

export interface CloudSessionPoolDeps {
  dataDir: string
  agentDir: string
  workspaceDir?: string
  agent: AgentManager
  store: CloudStore
  getHub: () => Hub
  getDispatcher: () => TaskDispatcher
  attachments: CloudAttachmentStore
  transcribeAudio?: (input: {
    id: string
    bytes: Buffer
    filename: string
    mimeType: string
  }) => Promise<string | null>
  ensureAgent: () => Promise<boolean>
  getActiveSubagentCount?: (roleId?: string) => number
  subagentEventThrottleMs?: number
  maxHotSessions?: number
  now?: () => number
  logger: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error: (...args: unknown[]) => void
    debug: (...args: unknown[]) => void
  }
}

export class CloudSessionPool {
  private readonly sessions = new Map<string, CloudSession>()
  private readonly opening = new Map<string, Promise<{ ok: boolean; error?: string }>>()
  private readonly roleLocks = new Map<string, Promise<void>>()
  private evictionLock: Promise<void> = Promise.resolve()
  private readonly lastUsedAt = new Map<string, number>()
  private readonly sessionIdToRoleId = new Map<string, string>()

  constructor(private readonly deps: CloudSessionPoolDeps) {
    // 启动即加载既有持久化 sessionId -> roleId 映射，避免任何首次打开竞态
    for (const role of deps.store.listRoles({ includeArchived: true })) {
      if (role.sessionId) {
        this.sessionIdToRoleId.set(role.sessionId, role.id)
      }
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private maxHotSessions(): number {
    return Math.max(2, this.deps.maxHotSessions ?? DEFAULT_MAX_HOT_SESSIONS)
  }

  /** 按 roleId 串行化 open / close / removeRole / applyRoleUpdate，避免跨 await 竞态 */
  private async withRoleLock<T>(roleId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.roleLocks.get(roleId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.catch(() => undefined).then(() => current)
    this.roleLocks.set(roleId, tail)
    await prev.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.roleLocks.get(roleId) === tail) {
        this.roleLocks.delete(roleId)
      }
    }
  }

  normalizeRoleId(raw?: string | null): string {
    const cleaned = typeof raw === 'string' ? raw.trim() : ''
    return cleaned || CLOUD_DEFAULT_ROLE_ID
  }

  /** 将 sessionId 反查为所属 roleId（供 AgentManager 扩展工厂、工具策略与 agent_settled 路由） */
  resolveRoleIdForSession(sessionId: string): string {
    const cached = this.sessionIdToRoleId.get(sessionId)
    if (cached) return cached
    for (const role of this.deps.store.listRoles({ includeArchived: true })) {
      if (role.sessionId === sessionId) {
        this.sessionIdToRoleId.set(sessionId, role.id)
        return role.id
      }
    }
    return CLOUD_DEFAULT_ROLE_ID
  }

  /** 将 sessionId 反查为所属角色专属 JSONL 目录 */
  resolveSessionDirForSession(sessionId: string): string {
    const roleId = this.resolveRoleIdForSession(sessionId)
    return resolveRoleSessionDir(this.deps.dataDir, this.deps.agentDir, roleId)
  }

  /** 仅读取当前已在热缓存中的角色会话（不触发创建） */
  getIfLoaded(roleId?: string): CloudSession | undefined {
    const id = this.normalizeRoleId(roleId)
    return this.sessions.get(id)
  }

  /** 获取或创建指定角色的 CloudSession 包装对象（不立即打开底层 SDK 会话） */
  getOrCreate(roleId?: string): CloudSession {
    const id = this.normalizeRoleId(roleId)
    const existing = this.sessions.get(id)
    if (existing) return existing

    const session = new CloudSession({
      roleId: id,
      agent: this.deps.agent,
      store: this.deps.store,
      hub: this.deps.getHub(),
      dispatcher: this.deps.getDispatcher(),
      attachments: this.deps.attachments,
      ...(this.deps.transcribeAudio ? { transcribeAudio: this.deps.transcribeAudio } : {}),
      logger: this.deps.logger,
      now: this.deps.now,
      getActiveSubagentCount: this.deps.getActiveSubagentCount
        ? () => this.deps.getActiveSubagentCount!(id)
        : undefined,
      ...(this.deps.subagentEventThrottleMs !== undefined
        ? { subagentEventThrottleMs: this.deps.subagentEventThrottleMs }
        : {}),
      resolveSessionDir: () => resolveRoleSessionDir(this.deps.dataDir, this.deps.agentDir, id),
      ...(this.deps.workspaceDir ? { workspaceDir: this.deps.workspaceDir } : {}),
      getRole: () => this.deps.store.getRole(id),
      onBeforeBindSession: (sessionId) => {
        this.sessionIdToRoleId.set(sessionId, id)
      },
      onSessionBound: async (sessionId) => {
        this.sessionIdToRoleId.set(sessionId, id)
        this.deps.store.updateRoleSessionId(id, sessionId, this.now())
        const updated = this.deps.store.getRole(id)
        if (updated) {
          // 仅同步 role.json 的 sessionId，绝不重写用户可能磁盘手改过的 SOUL.md
          await writeRoleFiles(this.deps.dataDir, this.deps.agentDir, updated, {
            writeSoul: false,
          }).catch((err) => {
            this.deps.logger.warn(`[cloud] failed to persist role.json sessionId for "${id}":`, err)
          })
        }
      },
      onActivity: () => {
        this.lastUsedAt.set(id, this.now())
      },
      onCloseRequested: () => this.closeRoleUnderLock(id),
      ready: async () => {
        const opened = await this.ensureOpen(id)
        return opened.ok
      },
    })
    this.sessions.set(id, session)
    return session
  }

  /** 在角色串行锁内关闭会话（供轮末延迟归档卸载回调复用，防止与并发 ensureOpen 竞态） */
  private async closeRoleUnderLock(roleId: string): Promise<void> {
    await this.withRoleLock(roleId, async () => {
      const session = this.sessions.get(roleId)
      if (!session || session.isBusy()) return
      await session.close()
    })
  }

  get defaultSession(): CloudSession {
    return this.getOrCreate(CLOUD_DEFAULT_ROLE_ID)
  }

  /** 启动时打开默认主管家会话 */
  async openDefault(): Promise<{ ok: boolean; error?: string }> {
    return this.withRoleLock(CLOUD_DEFAULT_ROLE_ID, async () => {
      const session = this.defaultSession
      const res = await session.open()
      if (res.ok) {
        this.lastUsedAt.set(CLOUD_DEFAULT_ROLE_ID, this.now())
      }
      return res
    })
  }

  /** 确保 AgentManager 与目标角色会话已就绪（并发去重 + LRU 淘汰保护 VPS 内存） */
  async ensureOpen(
    roleId?: string
  ): Promise<{ ok: true; session: CloudSession; role: CloudRoleRecord } | { ok: false; error: string }> {
    const id = this.normalizeRoleId(roleId)
    const role = this.deps.store.getRole(id)
    if (!role) {
      return { ok: false, error: `Unknown role: ${id}` }
    }
    if (role.archived) {
      return { ok: false, error: `Role "${role.name}" is archived.` }
    }
    const agentOk = await this.deps.ensureAgent()
    if (!agentOk) {
      return { ok: false, error: 'Cloud agent is not ready.' }
    }

    const session = this.getOrCreate(id)
    // 必须先等待同角色在途 opening，否则可能拿到已写 sessionId 但尚未订阅 trace/应用策略的半成品
    let inflight = this.opening.get(id)
    if (!inflight && session.currentSessionId) {
      this.lastUsedAt.set(id, this.now())
      return { ok: true, session, role }
    }

    if (!inflight) {
      inflight = this.withRoleLock(id, async () => {
        const latestRole = this.deps.store.getRole(id)
        if (!latestRole) return { ok: false, error: `Unknown role: ${id}` }
        if (latestRole.archived) return { ok: false, error: `Role "${latestRole.name}" is archived.` }
        if (session.currentSessionId) {
          this.lastUsedAt.set(id, this.now())
          return { ok: true }
        }
        await this.evictIdleIfNeeded(id)
        const res = await session.open()
        if (res.ok) {
          this.lastUsedAt.set(id, this.now())
        }
        return res
      })
      this.opening.set(id, inflight)
      const cleanup = () => {
        if (this.opening.get(id) === inflight) this.opening.delete(id)
      }
      void inflight.then(cleanup, cleanup)
    }

    const res = await inflight
    if (!res.ok) {
      return { ok: false, error: res.error ?? `Unable to open session for role "${id}".` }
    }
    const freshRole = this.deps.store.getRole(id) ?? role
    return { ok: true, session, role: freshRole }
  }

  /** 当内存中打开（含正在打开）的角色数达到 LRU 上限时，串行释放最久未活跃且空闲的非默认角色控制器 */
  private async evictIdleIfNeeded(protectRoleId: string): Promise<void> {
    const prev = this.evictionLock
    let release!: () => void
    this.evictionLock = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev.catch(() => undefined)
    try {
      const limit = this.maxHotSessions()
      const openEntries = [...this.sessions.entries()].filter(
        ([roleId, session]) => roleId !== protectRoleId && session.currentSessionId !== null
      )
      const otherOpeningCount = [...this.opening.keys()].filter(
        (roleId) => roleId !== protectRoleId && !openEntries.some(([id]) => id === roleId)
      ).length
      const projectedCount = openEntries.length + otherOpeningCount + 1
      if (projectedCount <= limit) return

      // 保护 default、正在打开、已有角色锁在途、忙碌中或有挂起待投递事件的角色不被淘汰（避免跨锁死锁）
      const candidates = openEntries
        .filter(
          ([roleId, session]) =>
            roleId !== CLOUD_DEFAULT_ROLE_ID &&
            !this.opening.has(roleId) &&
            !this.roleLocks.has(roleId) &&
            !session.isBusy() &&
            !session.hasPendingEvents()
        )
        .sort(([idA], [idB]) => (this.lastUsedAt.get(idA) ?? 0) - (this.lastUsedAt.get(idB) ?? 0))

      let toEvict = projectedCount - limit
      for (const [evictRoleId, session] of candidates) {
        if (toEvict <= 0) break
        if (this.roleLocks.has(evictRoleId)) continue
        const evicted = await this.withRoleLock(evictRoleId, async () => {
          if (
            this.opening.has(evictRoleId) ||
            session.currentSessionId === null ||
            session.isBusy() ||
            session.hasPendingEvents()
          ) {
            return false
          }
          await session.close()
          return true
        })
        if (evicted) {
          this.deps.logger.info(`[cloud] evicted idle session from LRU cache (role=${evictRoleId})`)
          toEvict -= 1
        }
      }
    } finally {
      release()
    }
  }

  /** 是否有任意角色正在回复、正在打开会话或处于连发防抖等待（用于保护全局配置 / MCP 轮换不在中途拆引擎） */
  hasAnyBusy(): boolean {
    if (this.opening.size > 0) return true
    for (const session of this.sessions.values()) {
      if (session.isBusy() || session.hasBurstPending()) return true
    }
    return false
  }

  isRoleBusy(roleId?: string): boolean {
    const id = this.normalizeRoleId(roleId)
    return this.sessions.get(id)?.isBusy() ?? false
  }

  isInteractiveTurn(roleId?: string): boolean {
    const id = this.normalizeRoleId(roleId)
    return this.sessions.get(id)?.isInteractiveTurn() ?? false
  }

  setInteractiveTurn(roleId: string | undefined, interactive: boolean): void {
    const id = this.normalizeRoleId(roleId)
    this.sessions.get(id)?.setInteractiveTurn(interactive)
  }

  pauseWatchdogForApproval(roleId?: string): void {
    const id = this.normalizeRoleId(roleId)
    const sid = this.sessions.get(id)?.currentSessionId
    if (sid && typeof this.deps.agent.pauseWatchdogForApproval === 'function') {
      this.deps.agent.pauseWatchdogForApproval(sid)
    }
  }

  resumeWatchdogForApproval(roleId?: string): void {
    const id = this.normalizeRoleId(roleId)
    const sid = this.sessions.get(id)?.currentSessionId
    if (sid && typeof this.deps.agent.resumeWatchdogForApproval === 'function') {
      this.deps.agent.resumeWatchdogForApproval(sid)
    }
  }

  /** 将 AgentManager 的 `onAgentSettled(sessionId)` 精准路由到所属角色 */
  onAgentSettled(sessionId: string): void {
    const roleId = this.resolveRoleIdForSession(sessionId)
    this.sessions.get(roleId)?.onSettled()
  }

  /** 底层 AgentManager 重载销毁后清空全部内存会话句柄（下一次请求或默认预热自动续开） */
  detachAllAfterAgentDispose(): void {
    for (const session of this.sessions.values()) {
      session.detachAfterAgentDispose()
    }
  }

  /** 优雅停机时并发中止所有活跃角色会话的在途回复 */
  async stopAllReplies(): Promise<void> {
    await Promise.allSettled(
      [...this.sessions.values()].map((session) => session.stopReply())
    )
  }

  /** 角色配置变更后在轮次边界刷新该角色的模型、思考档位与工具白名单 */
  async applyRoleUpdate(roleId: string): Promise<void> {
    await this.withRoleLock(roleId, async () => {
      const session = this.sessions.get(roleId)
      if (!session) return
      const role = this.deps.store.getRole(roleId)
      if (!role || role.archived) {
        if (session.isBusy()) {
          session.scheduleCloseAfterTurn()
        } else {
          await session.close()
        }
        return
      }
      await session.applyRoleSettings()
    })
  }

  /** 角色被硬删除前关闭并移出内存池 */
  async removeRole(roleId: string): Promise<void> {
    await this.withRoleLock(roleId, async () => {
      const session = this.sessions.get(roleId)
      if (session) {
        session.dispose()
        await session.close()
        this.sessions.delete(roleId)
      }
      this.lastUsedAt.delete(roleId)
      for (const [sid, rid] of [...this.sessionIdToRoleId.entries()]) {
        if (rid === roleId) this.sessionIdToRoleId.delete(sid)
      }
    })
  }

  /** 服务启动时对非活跃但有磁盘记录的角色执行冷盘水合：计算重启前未读助手消息数并回填最近预览 */
  async hydrateColdRoleMetadata(
    persistedReadAtByRole: ReadonlyMap<string, number>
  ): Promise<Map<string, number>> {
    const unreadByRole = new Map<string, number>()
    const activeRoles = this.deps.store.listRoles({ includeArchived: false })
    for (const role of activeRoles) {
      if (!role.sessionId) continue
      const baseline = persistedReadAtByRole.get(role.id)
      const needsPreview = !role.lastMessagePreview
      if (baseline === undefined && !needsPreview) continue
      const session = this.getOrCreate(role.id)
      try {
        const meta = await session.readColdMetadata(baseline)
        if (baseline !== undefined && meta.unreadCount > 0) {
          unreadByRole.set(role.id, meta.unreadCount)
        }
      } catch (error) {
        this.deps.logger.warn(
          `[cloud] failed to hydrate cold metadata for role "${role.id}":`,
          error
        )
      }
    }
    return unreadByRole
  }

  /** 汇总所有角色的 WS 通讯录摘要（含实时状态、未读数与最近消息预览） */
  listRoleSummaries(
    unreadForRole: (roleId: string) => number,
    options?: { includeArchived?: boolean }
  ): CloudRoleSummary[] {
    const roles = this.deps.store.listRoles(options)
    return roles.map((role) => {
      const session = this.sessions.get(role.id)
      const runtime = session?.runtimeState()
      const lastMeta = session?.getLastMessageMeta()
      const preview = lastMeta?.preview ?? role.lastMessagePreview ?? undefined
      const lastAt =
        lastMeta?.at ?? (typeof role.lastMessageAt === 'number' ? role.lastMessageAt : undefined)
      return {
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
        useGlobalUserProfile: role.useGlobalUserProfile !== false,
        ...(role.companionConfig ? { companionConfig: role.companionConfig } : {}),
        status: runtime?.status ?? 'idle',
        canStopReply: runtime?.canStopReply ?? false,
        unreadCount: Math.max(0, unreadForRole(role.id)),
        ...(preview ? { lastMessagePreview: preview } : {}),
        ...(lastAt !== undefined ? { lastMessageAt: lastAt } : {}),
        createdAt: role.createdAt,
        updatedAt: role.updatedAt,
      }
    })
  }

  /** 服务停机清理全部角色会话定时器 */
  dispose(): void {
    for (const session of this.sessions.values()) {
      session.dispose()
    }
  }
}
