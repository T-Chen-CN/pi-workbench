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
  agent: AgentManager
  store: CloudStore
  getHub: () => Hub
  getDispatcher: () => TaskDispatcher
  attachments: CloudAttachmentStore
  ensureAgent: () => Promise<boolean>
  getActiveSubagentCount?: () => number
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
      logger: this.deps.logger,
      now: this.deps.now,
      getActiveSubagentCount: this.deps.getActiveSubagentCount,
      ...(this.deps.subagentEventThrottleMs !== undefined
        ? { subagentEventThrottleMs: this.deps.subagentEventThrottleMs }
        : {}),
      resolveSessionDir: () => resolveRoleSessionDir(this.deps.dataDir, this.deps.agentDir, id),
      getRole: () => this.deps.store.getRole(id),
      onBeforeBindSession: (sessionId) => {
        this.sessionIdToRoleId.set(sessionId, id)
      },
      onSessionBound: async (sessionId) => {
        this.sessionIdToRoleId.set(sessionId, id)
        this.deps.store.updateRoleSessionId(id, sessionId, this.now())
        const updated = this.deps.store.getRole(id)
        if (updated) {
          await writeRoleFiles(this.deps.dataDir, this.deps.agentDir, updated).catch((err) => {
            this.deps.logger.warn(`[cloud] failed to persist role.json sessionId for "${id}":`, err)
          })
        }
      },
      onActivity: () => {
        this.lastUsedAt.set(id, this.now())
      },
      ready: async () => {
        const opened = await this.ensureOpen(id)
        return opened.ok
      },
    })
    this.sessions.set(id, session)
    return session
  }

  get defaultSession(): CloudSession {
    return this.getOrCreate(CLOUD_DEFAULT_ROLE_ID)
  }

  /** 启动时打开默认主管家会话 */
  async openDefault(): Promise<{ ok: boolean; error?: string }> {
    const session = this.defaultSession
    const res = await session.open()
    if (res.ok) {
      this.lastUsedAt.set(CLOUD_DEFAULT_ROLE_ID, this.now())
    }
    return res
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
    if (session.currentSessionId) {
      this.lastUsedAt.set(id, this.now())
      return { ok: true, session, role }
    }

    let inflight = this.opening.get(id)
    if (!inflight) {
      inflight = (async () => {
        await this.evictIdleIfNeeded(id)
        const res = await session.open()
        if (res.ok) {
          this.lastUsedAt.set(id, this.now())
        }
        return res
      })()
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
    return { ok: true, session, role }
  }

  /** 当内存中打开的角色数达到 LRU 上限时，释放最久未活跃且空闲的角色控制器（保留磁盘 JSONL） */
  private async evictIdleIfNeeded(protectRoleId: string): Promise<void> {
    const limit = this.maxHotSessions()
    const openEntries = [...this.sessions.entries()].filter(
      ([roleId, session]) => roleId !== protectRoleId && session.currentSessionId !== null
    )
    if (openEntries.length + 1 <= limit) return

    // 优先淘汰最久未用且空闲的非默认角色；必要时也允许淘汰空闲的 default
    const candidates = openEntries
      .filter(([, session]) => !session.isBusy())
      .sort(([idA], [idB]) => {
        if (idA === CLOUD_DEFAULT_ROLE_ID && idB !== CLOUD_DEFAULT_ROLE_ID) return 1
        if (idB === CLOUD_DEFAULT_ROLE_ID && idA !== CLOUD_DEFAULT_ROLE_ID) return -1
        return (this.lastUsedAt.get(idA) ?? 0) - (this.lastUsedAt.get(idB) ?? 0)
      })

    let toEvict = openEntries.length + 1 - limit
    for (const [evictRoleId, session] of candidates) {
      if (toEvict <= 0) break
      if (session.isBusy()) continue
      await session.close()
      this.deps.logger.info(`[cloud] evicted idle session from LRU cache (role=${evictRoleId})`)
      toEvict -= 1
    }
  }

  /** 是否有任意角色正在回复（用于保护全局配置 / MCP 轮换不在回复中途拆引擎） */
  hasAnyBusy(): boolean {
    for (const session of this.sessions.values()) {
      if (session.isBusy()) return true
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

  /** 角色配置变更后在轮次边界刷新该角色的模型、思考档位与工具白名单 */
  async applyRoleUpdate(roleId: string): Promise<void> {
    const session = this.sessions.get(roleId)
    if (!session) return
    const role = this.deps.store.getRole(roleId)
    if (!role || role.archived) {
      if (!session.isBusy()) await session.close()
      return
    }
    await session.applyRoleSettings()
  }

  /** 角色被硬删除前关闭并移出内存池 */
  async removeRole(roleId: string): Promise<void> {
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
        status: runtime?.status ?? 'idle',
        canStopReply: runtime?.canStopReply ?? false,
        unreadCount: Math.max(0, unreadForRole(role.id)),
        ...(lastMeta?.preview ? { lastMessagePreview: lastMeta.preview } : {}),
        ...(lastMeta?.at !== undefined ? { lastMessageAt: lastMeta.at } : {}),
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
