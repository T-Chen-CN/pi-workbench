/**
 * 云端持久化：账号、设备、配对码、工单、工单 diff、工作单元、云端配置、客户端游标、记忆与梦境。
 *
 * 使用 Node 24 内置 `node:sqlite`（`cloud.db`，WAL 模式 + `PRAGMA user_version` 版本化迁移 + 预编译语句缓存），
 * 所有读写直查 SQLite（无全表 JS 数组副本），支持 `SAVEPOINT` 嵌套事务与 SQL 级原子 CAS。
 * 会话 JSONL 不在这里——那是 SDK 的 `agentDir/sessions`，也是唯一真相源（F-42）。
 */

import { promises as fs } from 'fs'
import * as path from 'path'
import type { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite'
import {
  CLOUD_DEFAULT_ROLE_ID,
  isCompanionModeConfig,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
  type CloudToolApprovalPolicy,
  type CloudTaskResult,
  type CloudTaskSnapshot,
} from 'pi-bridge'
import { extractTokenKid, verifyToken } from '../auth/credentials.js'
import type { AuthorizationRecord } from '../tasks/authorization.js'
import type { CloudDreamRecord, CloudMemoryItem } from '../memory/memory-store.js'
import {
  bufferToFloat32,
  constantTimeStringEqual,
  escapeSqlLike,
  float32ToBuffer,
  isLegacyConfigRecord,
  parseJsonSafe,
  parseKnowledgeSearchQuery,
  parseTaskNumericId,
  rowToAttachmentRecord,
  rowToDiaryRecord,
  rowToDreamRecord,
  rowToKnowledgeChunkRecord,
  rowToKnowledgeDocRecord,
  rowToLivingState,
  rowToMcpServerRecord,
  rowToMemoryItem,
  rowToProactiveLog,
  rowToPushSubscriptionRecord,
  rowToRoleRecord,
  rowToScheduleRecord,
  rowToScheduleRunRecord,
  rowToSubagentRunRecord,
  rowToToolApprovalPolicyRecord,
  type AttachmentDbRow,
  type DreamDbRow,
  type KnowledgeChunkDbRow,
  type KnowledgeDocDbRow,
  type McpServerDbRow,
  type MemoryDbRow,
  type MemoryEmbeddingDbRow,
  type ProactiveLogDbRow,
  type PushSubscriptionDbRow,
  type RoleDbRow,
  type RoleDiaryDbRow,
  type RoleLivingStateDbRow,
  type RoleReadStateDbRow,
  type ScheduleDbRow,
  type ScheduleRunDbRow,
  type SubagentRunDbRow,
  type ToolApprovalPolicyDbRow,
} from './mappers.js'
import {
  initializeCloudDatabase,
  openSqliteDatabase,
  readSchemaVersion,
} from './migrations.js'
import { prepareAllStatements, type PreparedStatements } from './statements.js'
import {
  CLOUD_DB_SCHEMA_VERSION,
  KV_ACCOUNT,
  KV_CLIENT_STATE,
  KV_CONFIG,
  KV_EMBEDDING_CONFIG,
  KV_NOTIFICATION_PREFS,
  KV_ROLE_LAST_USER_MSG_AT,
  KV_TASK_SEQ,
  KV_VAPID_KEYS,
  KV_VOICE_CONFIG,
  KV_WEB_SEARCH,
  MAX_ACTIVE_PAIRING_CODES,
  MAX_CLOSED_UNITS_RETENTION,
  MAX_EXPIRED_AUTHORIZATIONS_RETENTION,
  MAX_KEPT_TERMINAL_TASKS,
  MAX_PROACTIVE_LOGS_PER_ROLE,
  MAX_STORED_DREAMS,
  MAX_STORED_TASKS_THRESHOLD,
  PAIRING_CODE_TTL_MS,
  type AccountRecord,
  type ClientStateFile,
  type CloudAttachmentRecord,
  type CloudConfigRecord,
  type CloudEmbeddingConfigRecord,
  type CloudKnowledgeChunkRecord,
  type CloudKnowledgeDocRecord,
  type CloudKnowledgeSearchHit,
  type CloudMcpServerRecord,
  type CloudMemoryEmbeddingRow,
  type CloudMessageReactionRecord,
  type CloudNotificationPrefsRecord,
  type CloudProactiveLogRecord,
  type CloudProactiveLogStatus,
  type CloudPushSubscriptionKind,
  type CloudPushSubscriptionRecord,
  type CloudRoleDiaryRecord,
  type CloudRoleLivingStateRecord,
  type CloudRoleOpenThread,
  type CloudRoleReadStateRecord,
  type CloudRoleRecord,
  type CloudScheduleCreator,
  type CloudScheduleExecutionMode,
  type CloudScheduleKind,
  type CloudScheduleRecord,
  type CloudScheduleRunRecord,
  type CloudScheduleRunStatus,
  type CloudSubagentRunRecord,
  type CloudToolApprovalPolicyRecord,
  type CloudVapidKeysRecord,
  type CloudVoiceConfigRecord,
  type CloudWebSearchRecord,
  type DeviceRecord,
  type PairingCodeRecord,
  type UnitRecord,
} from './types.js'

export {
  CLOUD_DB_SCHEMA_VERSION,
  MAX_ACTIVE_PAIRING_CODES,
  MAX_CLOSED_UNITS_RETENTION,
  MAX_EXPIRED_AUTHORIZATIONS_RETENTION,
  PAIRING_CODE_TTL_MS,
  type AccountRecord,
  type CloudAttachmentRecord,
  type CloudConfigRecord,
  type CloudEmbeddingConfigRecord,
  type CloudKnowledgeChunkRecord,
  type CloudKnowledgeDocRecord,
  type CloudKnowledgeSearchHit,
  type CloudMcpServerRecord,
  type CloudMemoryEmbeddingRow,
  type CloudMessageReactionRecord,
  type CloudNotificationPrefsRecord,
  type CloudProactiveLogRecord,
  type CloudProactiveLogStatus,
  type CloudPushSubscriptionKind,
  type CloudPushSubscriptionRecord,
  type CloudRoleDiaryRecord,
  type CloudRoleLivingStateRecord,
  type CloudRoleOpenThread,
  type CloudRoleReadStateRecord,
  type CloudRoleRecord,
  type CloudScheduleCreator,
  type CloudScheduleExecutionMode,
  type CloudScheduleKind,
  type CloudScheduleRecord,
  type CloudScheduleRunRecord,
  type CloudScheduleRunStatus,
  type CloudSubagentRunRecord,
  type CloudToolApprovalPolicyRecord,
  type CloudVapidKeysRecord,
  type CloudVoiceConfigRecord,
  type CloudWebSearchRecord,
  type DeviceRecord,
  type PairingCodeRecord,
  type UnitRecord,
}

export class CloudStore {
  private closed = false
  private txDepth = 0
  private savepointSeq = 0
  private readonly stmts: PreparedStatements
  /** 内存缓存账号记录，避免每次 Cookie 鉴权重复读并反序列化 kv_state['account'] */
  private accountCache: AccountRecord | null | undefined = undefined
  /** 按模型名缓存已反序列化的向量表，按写入/删除失效，避免每轮对话拷贝全部 BLOB */
  private embeddingCache = new Map<string, CloudMemoryEmbeddingRow[]>()

  private constructor(private readonly db: SqliteDatabaseSync) {
    this.stmts = prepareAllStatements(db)
  }

  static async open(dataDir: string): Promise<CloudStore> {
    await fs.mkdir(dataDir, { recursive: true })
    const dbPath = path.join(dataDir, 'cloud.db')
    const db = openSqliteDatabase(dbPath)
    try {
      await initializeCloudDatabase(db, dataDir)
      return new CloudStore(db)
    } catch (error) {
      try {
        db.close()
      } catch {
        // ignore close failure
      }
      throw error
    }
  }

  /** 返回当前 SQLite `PRAGMA user_version` */
  getSchemaVersion(): number {
    if (this.closed) return 0
    return readSchemaVersion(this.db)
  }

  /**
   * 同步事务封装：顶层用 `BEGIN IMMEDIATE` 抢写锁，嵌套调用自动切 `SAVEPOINT` 支持部分回滚。
   */
  runTransaction<T>(fn: () => T): T {
    if (this.closed) throw new Error('CloudStore is closed')
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE')
      this.txDepth = 1
      try {
        const result = fn()
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // ignore rollback error
        }
        throw error
      } finally {
        this.txDepth = 0
      }
    }
    this.savepointSeq += 1
    const sp = `sp_${this.savepointSeq}`
    this.db.exec(`SAVEPOINT ${sp}`)
    this.txDepth += 1
    try {
      const result = fn()
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      return result
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        // ignore rollback error
      }
      throw error
    } finally {
      this.txDepth -= 1
    }
  }

  private readKv<T>(key: string, fallback: T): T {
    if (this.closed) return fallback
    const row = this.stmts.getKv.get(key) as { value_json?: string } | undefined
    return parseJsonSafe<T>(row?.value_json, fallback)
  }

  private upsertKv(key: string, value: unknown, now = Date.now()): void {
    this.stmts.upsertKv.run(key, JSON.stringify(value), now)
  }

  // ------------------------------ 账号 ------------------------------

  getAccount(): AccountRecord | null {
    if (this.closed) return null
    if (this.accountCache !== undefined) {
      return this.accountCache ? { ...this.accountCache } : null
    }
    const loaded = this.readKv<AccountRecord | null>(KV_ACCOUNT, null)
    this.accountCache = loaded
    return loaded ? { ...loaded } : null
  }

  /**
   * 创建管理员账号：只允许创建一次。
   * 判重与写入由 SQLite `INSERT OR IGNORE` 原子完成，并发请求只有一个成功。
   */
  async createAccount(record: AccountRecord): Promise<boolean> {
    return this.runTransaction(() => {
      const info = this.stmts.insertKvIfAbsent.run(KV_ACCOUNT, JSON.stringify(record), Date.now())
      const created = Number(info.changes) === 1
      if (created) this.accountCache = { ...record }
      return created
    })
  }

  async updateAccount(record: AccountRecord): Promise<void> {
    this.runTransaction(() => {
      this.upsertKv(KV_ACCOUNT, record)
      this.accountCache = { ...record }
    })
  }

  /**
   * 仅升级管理员密码哈希（在事务内重读最新 account，保留期间可能递增的 sessionVersion）。
   */
  async updateAccountPasswordHash(
    passwordHash: string,
    salt: string,
    updatedAt = Date.now()
  ): Promise<boolean> {
    return this.runTransaction(() => {
      const current = this.getAccount()
      if (!current) return false
      const next: AccountRecord = {
        ...current,
        passwordHash,
        salt,
        updatedAt,
      }
      this.upsertKv(KV_ACCOUNT, next)
      this.accountCache = { ...next }
      return true
    })
  }

  getSessionVersion(): number {
    return this.getAccount()?.sessionVersion ?? 1
  }

  /** 递增管理员会话版本号，使旧的签名 Cookie 立即作废 */
  async bumpSessionVersion(): Promise<number> {
    return this.runTransaction(() => {
      const account = this.getAccount()
      if (!account) return 1
      const nextVersion = (account.sessionVersion ?? 1) + 1
      const nextAccount: AccountRecord = {
        ...account,
        sessionVersion: nextVersion,
        updatedAt: Date.now(),
      }
      this.upsertKv(KV_ACCOUNT, nextAccount)
      this.accountCache = { ...nextAccount }
      return nextVersion
    })
  }

  // ------------------------------ 设备 ------------------------------

  listDevices(options?: { includeRevoked?: boolean }): DeviceRecord[] {
    if (this.closed) return []
    const rows = (
      options?.includeRevoked
        ? this.stmts.listDevicesAll.all()
        : this.stmts.listDevicesActive.all()
    ) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<DeviceRecord | null>(row.data_json, null))
      .filter((item): item is DeviceRecord => item !== null)
  }

  findDevice(id: string): DeviceRecord | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getDevice.get(id) as { data_json?: string } | undefined
    return parseJsonSafe<DeviceRecord | null>(row?.data_json, null) ?? undefined
  }

  /** O(1) 索引定位 `pk_<kid>.<secret>`；旧版无 `.` token 仅回退扫描 `token_kid IS NULL` 行 */
  findDeviceByToken(token: string): DeviceRecord | undefined {
    if (this.closed || !token) return undefined
    const kid = extractTokenKid(token)
    if (kid) {
      const indexed = this.stmts.findDevicesByTokenKid.all(kid) as Array<{ data_json: string }>
      for (const row of indexed) {
        const device = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
        if (device && device.revokedAt === null && verifyToken(token, device.token)) {
          return device
        }
      }
    }
    const legacy = this.stmts.findDevicesWithoutTokenKid.all() as Array<{ data_json: string }>
    for (const row of legacy) {
      const device = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
      if (device && device.revokedAt === null && verifyToken(token, device.token)) {
        return device
      }
    }
    return undefined
  }

  /**
   * 桌面控制面鉴权：只认独立签发的 `clientToken`（优先 O(1) `client_token_kid` 索引），
   * 严格拒绝仅限执行通道的设备 `token`；未分离 `clientToken` 的旧配对记录必须重新配对。
   */
  findDeviceByClientToken(token: string): DeviceRecord | undefined {
    if (this.closed || !token) return undefined
    const kid = extractTokenKid(token)
    if (kid) {
      const indexed = this.stmts.findDevicesByClientTokenKid.all(kid) as Array<{ data_json: string }>
      for (const row of indexed) {
        const device = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
        if (
          device &&
          device.revokedAt === null &&
          device.clientToken &&
          verifyToken(token, device.clientToken)
        ) {
          return device
        }
      }
    }
    const legacy = this.stmts.findDevicesWithoutClientTokenKid.all() as Array<{ data_json: string }>
    for (const row of legacy) {
      const device = parseJsonSafe<DeviceRecord | null>(row.data_json, null)
      if (
        device &&
        device.revokedAt === null &&
        device.clientToken &&
        verifyToken(token, device.clientToken)
      ) {
        return device
      }
    }
    return undefined
  }

  async addDevice(record: DeviceRecord): Promise<void> {
    this.runTransaction(() => {
      this.stmts.upsertDevice.run(
        record.id,
        JSON.stringify(record),
        record.revokedAt ?? null,
        record.lastSeenAt,
        record.token?.kid ?? null,
        record.clientToken?.kid ?? null
      )
    })
  }

  async updateDevice(id: string, patch: Partial<DeviceRecord>): Promise<DeviceRecord | null> {
    return this.runTransaction(() => {
      const existing = this.findDevice(id)
      if (!existing) return null
      const updated: DeviceRecord = { ...existing, ...patch }
      this.stmts.updateDevice.run(
        JSON.stringify(updated),
        updated.revokedAt ?? null,
        updated.lastSeenAt,
        updated.token?.kid ?? null,
        updated.clientToken?.kid ?? null,
        id
      )
      return updated
    })
  }

  async revokeAllDevices(now = Date.now()): Promise<void> {
    this.runTransaction(() => {
      const devices = this.listDevices({ includeRevoked: true })
      for (const device of devices) {
        const updated: DeviceRecord = { ...device, revokedAt: now }
        this.stmts.updateDevice.run(
          JSON.stringify(updated),
          now,
          updated.lastSeenAt,
          updated.token?.kid ?? null,
          updated.clientToken?.kid ?? null,
          updated.id
        )
      }
    })
  }

  // ------------------------------ 配对码 ------------------------------

  async issuePairingCode(input: { codeHash: string; salt: string; now?: number }): Promise<void> {
    const now = input.now ?? Date.now()
    const record: PairingCodeRecord = {
      hash: input.codeHash,
      salt: input.salt,
      createdAt: now,
      expiresAt: now + PAIRING_CODE_TTL_MS,
      usedAt: null,
    }
    this.runTransaction(() => {
      this.stmts.deleteStalePairingCodes.run(now)
      this.stmts.upsertPairingCode.run(
        record.hash,
        JSON.stringify(record),
        record.expiresAt,
        null
      )
      // 限制并发活跃配对码数量上限（默认 5 个），超限淘汰最旧码
      const active = this.stmts.listActivePairingCodes.all(now) as Array<{ hash: string }>
      for (const excess of active.slice(MAX_ACTIVE_PAIRING_CODES)) {
        this.stmts.deletePairingCodeByHash.run(excess.hash)
      }
    })
  }

  /**
   * 消费配对码：TTL + 一次性（事务内 SQL `WHERE used_at IS NULL` CAS，`changes === 1` 才成功）。
   * 返回码记录或 null；null 时不区分「不存在 / 已过期 / 已用过」。
   */
  async consumePairingCode(
    candidateHash: string,
    now = Date.now()
  ): Promise<PairingCodeRecord | null> {
    return this.runTransaction(() => {
      const rows = this.stmts.listActivePairingCodes.all(now) as Array<{
        hash: string
        data_json: string
      }>
      let matched: PairingCodeRecord | null = null
      for (const row of rows) {
        if (!constantTimeStringEqual(row.hash, candidateHash)) continue
        const parsed = parseJsonSafe<PairingCodeRecord | null>(row.data_json, null)
        if (!parsed || parsed.usedAt !== null || parsed.expiresAt <= now) continue
        matched = { ...parsed, usedAt: now }
        break
      }
      if (!matched) return null
      const info = this.stmts.consumePairingCodeCas.run(
        JSON.stringify(matched),
        now,
        matched.hash,
        now
      )
      return Number(info.changes) === 1 ? matched : null
    })
  }

  listPairingCodes(now = Date.now()): PairingCodeRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listActivePairingCodes.all(now) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<PairingCodeRecord | null>(row.data_json, null))
      .filter((code): code is PairingCodeRecord => code !== null && !code.usedAt && code.expiresAt > now)
  }

  // ------------------------------ 工单 ------------------------------

  /** 持久化单调工单序号（存 `kv_state`），防止重启或历史工单淘汰后序号回退碰撞 */
  nextTaskSeq(): number {
    return this.runTransaction(() => {
      const stored = this.readKv<{ seq?: number } | number | null>(KV_TASK_SEQ, null)
      let current =
        typeof stored === 'number'
          ? stored
          : typeof stored?.seq === 'number'
            ? stored.seq
            : 0
      if (!Number.isFinite(current) || current < 0) current = 0
      const next = Math.floor(current) + 1
      this.upsertKv(KV_TASK_SEQ, { seq: next })
      return next
    })
  }

  listTasks(): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listTasks.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** O(1) 判断当前是否存在活跃非终态工单（避免反序列化全部工单 JSON） */
  hasActiveTasks(): boolean {
    if (this.closed) return false
    return Boolean(this.stmts.hasActiveTasks.get())
  }

  /** 轻量读取工单归属角色、状态与更新时间（零 JSON.parse，供未读角标聚合使用） */
  listTaskActivityMeta(): Array<{ roleId: string; status: string; updatedAt: number }> {
    if (this.closed) return []
    const rows = this.stmts.listTaskActivityMeta.all() as Array<{
      role_id?: string | null
      status: string
      updated_at: number
    }>
    return rows.map((row) => ({
      roleId: row.role_id?.trim() || CLOUD_DEFAULT_ROLE_ID,
      status: row.status,
      updatedAt: Number(row.updated_at ?? 0),
    }))
  }

  getTask(id: string): CloudTaskSnapshot | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getTask.get(id) as { data_json?: string } | undefined
    return parseJsonSafe<CloudTaskSnapshot | null>(row?.data_json, null) ?? undefined
  }

  findTask(id: string): CloudTaskSnapshot | undefined {
    return this.getTask(id)
  }

  findTaskByIdempotencyKey(key: string): CloudTaskSnapshot | undefined {
    if (this.closed || !key) return undefined
    const row = this.stmts.findTaskByIdempotencyKey.get(key) as { data_json?: string } | undefined
    return parseJsonSafe<CloudTaskSnapshot | null>(row?.data_json, null) ?? undefined
  }

  /** 仅返回同幂等键的非终态工单（允许对已失败/已取消的工单用相同参数重新派发） */
  findOpenTaskByIdempotencyKey(key: string): CloudTaskSnapshot | undefined {
    if (this.closed || !key) return undefined
    const row = this.stmts.findOpenTaskByIdempotencyKey.get(key) as
      | { data_json?: string }
      | undefined
    return parseJsonSafe<CloudTaskSnapshot | null>(row?.data_json, null) ?? undefined
  }

  /** 将脱敏 diff 单独存盘到 task_diffs 表，避免把大体积 diff 塞进 tasks 行与前端快照 */
  async saveTaskDiff(
    taskId: string,
    diff: NonNullable<CloudTaskResult['diff']>
  ): Promise<void> {
    if (!/^[A-Za-z0-9._-]+$/.test(taskId)) return
    const now = Date.now()
    this.runTransaction(() => {
      this.stmts.upsertTaskDiff.run(taskId, JSON.stringify(diff), now)
    })
  }

  async loadTaskDiff(taskId: string): Promise<NonNullable<CloudTaskResult['diff']> | undefined> {
    if (this.closed || !/^[A-Za-z0-9._-]+$/.test(taskId)) return undefined
    const row = this.stmts.getTaskDiff.get(taskId) as { diff_json?: string } | undefined
    if (!row?.diff_json) return undefined
    const parsed = parseJsonSafe<NonNullable<CloudTaskResult['diff']> | null>(row.diff_json, null)
    if (parsed && typeof parsed.excerpt === 'string' && typeof parsed.bytes === 'number') {
      return parsed
    }
    return undefined
  }

  async saveTask(task: CloudTaskSnapshot): Promise<void> {
    // 强制剥离大体积 diff 正文并转存独立 task_diffs 表，杜绝写入放大与前端快照泄漏
    const inlineDiff = task.progress.diff
    let storedTask = task
    if (inlineDiff) {
      const { diff: _stripped, ...restProgress } = task.progress
      storedTask = { ...task, progress: restProgress }
    }

    const now = Date.now()
    this.runTransaction(() => {
      if (inlineDiff && /^[A-Za-z0-9._-]+$/.test(storedTask.id)) {
        this.stmts.upsertTaskDiff.run(storedTask.id, JSON.stringify(inlineDiff), now)
      }
      this.stmts.upsertTask.run(
        storedTask.id,
        storedTask.spec.deviceId,
        storedTask.status,
        storedTask.idempotencyKey ?? null,
        storedTask.createdAt,
        storedTask.updatedAt,
        storedTask.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID,
        storedTask.spec.workUnitId ?? null,
        typeof storedTask.dispatchedAt === 'number' && Number.isFinite(storedTask.dispatchedAt)
          ? storedTask.dispatchedAt
          : null,
        JSON.stringify(storedTask)
      )

      const numericId = parseTaskNumericId(storedTask.id)
      if (numericId > 0) {
        const storedSeq = this.readKv<{ seq?: number } | number | null>(KV_TASK_SEQ, null)
        const currentSeq =
          typeof storedSeq === 'number'
            ? storedSeq
            : typeof storedSeq?.seq === 'number'
              ? storedSeq.seq
              : 0
        if (numericId > currentSeq) {
          this.upsertKv(KV_TASK_SEQ, { seq: numericId }, now)
        }
      }

      // 控制终态工单历史上限，防止数据库与 snapshot 无限膨胀
      const total = Number(
        (this.stmts.countTasks.get() as { cnt?: number } | undefined)?.cnt ?? 0
      )
      if (total > MAX_STORED_TASKS_THRESHOLD) {
        const evictable = this.stmts.selectEvictableTerminalTasks.all(
          MAX_KEPT_TERMINAL_TASKS
        ) as Array<{ id: string }>
        for (const row of evictable) {
          this.stmts.deleteTask.run(row.id)
          this.stmts.deleteTaskDiff.run(row.id)
        }
      }
    })
  }

  /** 同一设备上的待执行工单按入队顺序（FIFO） */
  queuedTasksFor(deviceId: string): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listQueuedTasksForDevice.all(deviceId) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** 全局所有 queued 工单按创建时间正序 */
  listQueuedTasks(): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listQueuedTasksAll.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** 全局所有非终态工单（用于超时巡检等热路径，避免反序列化全部历史终态工单） */
  listNonTerminalTasks(): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listNonTerminalTasks.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** 指定设备的全部非终态工单 */
  listOpenTasksForDevice(deviceId: string): CloudTaskSnapshot[] {
    if (this.closed) return []
    const rows = this.stmts.listOpenTasksForDevice.all(deviceId) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<CloudTaskSnapshot | null>(row.data_json, null))
      .filter((item): item is CloudTaskSnapshot => item !== null)
  }

  /** 全局所有占槽活跃工单 ID（含 assigned / running / waiting_human 与已下发待 ACK 的 queued） */
  listActiveTaskIds(): string[] {
    if (this.closed) return []
    const rows = this.stmts.listActiveTaskIds.all() as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  /** 全局活跃工单计数 */
  countActiveTasks(): number {
    return this.listActiveTaskIds().length
  }

  /** 指定设备当前执行中的工单 ID（assigned / running / waiting_human） */
  listRunningTaskIdsForDevice(deviceId: string): string[] {
    if (this.closed) return []
    const rows = this.stmts.listRunningTaskIdsForDevice.all(deviceId) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  /** 指定工作单元历史累计工单数（含终态） */
  countTasksInUnit(unitId: string): number {
    if (this.closed) return 0
    const row = this.stmts.countTasksInUnit.get(unitId) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  /** 指定工作单元是否存在任意非终态工单 */
  hasOpenTaskInUnit(unitId: string): boolean {
    if (this.closed) return false
    return Boolean(this.stmts.hasOpenTaskInUnit.get(unitId))
  }

  // ------------------------------ 工作单元 ------------------------------

  listUnits(): UnitRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listUnits.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<UnitRecord | null>(row.data_json, null))
      .filter((item): item is UnitRecord => item !== null)
  }

  findUnit(unitId: string): UnitRecord | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getUnit.get(unitId) as { data_json?: string } | undefined
    return parseJsonSafe<UnitRecord | null>(row?.data_json, null) ?? undefined
  }

  async saveUnit(unit: UnitRecord): Promise<void> {
    this.runTransaction(() => {
      this.stmts.upsertUnit.run(
        unit.unitId,
        unit.deviceId,
        unit.closedAt ?? null,
        unit.createdAt,
        JSON.stringify(unit)
      )
      if (unit.closedAt !== null) {
        this.stmts.pruneClosedUnits.run(MAX_CLOSED_UNITS_RETENTION)
      }
    })
  }

  /** 在事务内原子读取并修改单元，避免并发帧（如 task_worktree vs unit_closed）互相覆写 closedAt */
  async patchUnit(
    unitId: string,
    mutate: (unit: UnitRecord) => UnitRecord
  ): Promise<UnitRecord | undefined> {
    return this.runTransaction(() => {
      const existing = this.findUnit(unitId)
      if (!existing) return undefined
      const updated = mutate(existing)
      this.stmts.updateUnit.run(
        updated.deviceId,
        updated.closedAt ?? null,
        JSON.stringify(updated),
        unitId
      )
      if (updated.closedAt !== null) {
        this.stmts.pruneClosedUnits.run(MAX_CLOSED_UNITS_RETENTION)
      }
      return updated
    })
  }

  /**
   * 设备回执：`dirty` 时不写 `closedAt`（保留 = 还要用户处理），只记 `dirtyAt`；
   * 带 `error` 的回执也不能写：删树失败却标已回收，就是“云端说回收了、磁盘还在”。
   */
  async settleUnitClose(
    unitId: string,
    input: {
      removed: boolean
      dirty: boolean
      worktreePath?: string
      branch?: string
      error?: string
    },
    now = Date.now()
  ): Promise<void> {
    const failed = Boolean(input.error)
    await this.patchUnit(unitId, (unit) => {
      const next: UnitRecord = { ...unit }
      delete next.closeRequestedAt
      if (input.worktreePath) next.worktreePath = input.worktreePath
      if (input.branch) next.branch = input.branch
      if (failed) return next
      if (input.dirty) {
        next.dirtyAt = now
        next.closedAt = unit.closedAt
      } else {
        next.dirtyAt = undefined
        next.closedAt = unit.closedAt ?? now
      }
      return next
    })
  }

  // ------------------------------ 云端配置 ------------------------------

  getCloudConfig(): CloudConfigRecord | null {
    const stored = this.readKv<unknown>(KV_CONFIG, null)
    // 旧配置整体丢弃：不返回、不迁移，UI 看到的是「未配置」（D20）
    if (isLegacyConfigRecord(stored)) return null
    return stored as CloudConfigRecord | null
  }

  getWebSearchConfig(): CloudWebSearchRecord | null {
    const stored = this.readKv<unknown>(KV_WEB_SEARCH, null)
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null
    const record = stored as Record<string, unknown>
    return {
      provider: typeof record.provider === 'string' ? record.provider : null,
      endpoint: record.endpoint === 'global' ? 'global' : 'china',
      keyCiphers:
        record.keyCiphers && typeof record.keyCiphers === 'object' && !Array.isArray(record.keyCiphers)
          ? (record.keyCiphers as Record<string, string>)
          : {},
      updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
    }
  }

  async saveWebSearchConfig(record: CloudWebSearchRecord): Promise<void> {
    this.runTransaction(() => {
      this.upsertKv(KV_WEB_SEARCH, record, record.updatedAt || Date.now())
    })
  }

  async saveCloudConfig(record: CloudConfigRecord): Promise<void> {
    this.runTransaction(() => {
      const prev = this.readKv<{ updatedAt?: number } | null>(KV_CONFIG, null)
      const prevStamp = typeof prev?.updatedAt === 'number' ? prev.updatedAt : 0
      // 保证相邻两次保存的时间戳严格递增：SQLite 写入在亚毫秒内完成，相同 ms 会被轮换逻辑误判为同一份配置
      const nextRecord: CloudConfigRecord =
        record.updatedAt <= prevStamp
          ? { ...record, updatedAt: prevStamp + 1 }
          : record
      this.upsertKv(KV_CONFIG, nextRecord)
    })
  }

  async clearCloudConfig(): Promise<void> {
    this.runTransaction(() => {
      this.upsertKv(KV_CONFIG, null)
    })
  }

  /** 只换凭证，保留 provider / 模型（OAuth 刷新走此路径；绝不改 updatedAt，否则会触发 AgentManager 无谓重建） */
  async saveCloudCredential(providerId: string, credentialCipher: string): Promise<void> {
    this.runTransaction(() => {
      const record = this.getCloudConfig()
      if (!record || record.providerId !== providerId) return
      const next: CloudConfigRecord = {
        ...record,
        credentialCipher,
        credentialUpdatedAt: Date.now(),
      }
      this.upsertKv(KV_CONFIG, next)
    })
  }

  // ------------------------------ 方案授权 ------------------------------

  listAuthorizations(): AuthorizationRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listAuthorizations.all() as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<AuthorizationRecord | null>(row.data_json, null))
      .filter((item): item is AuthorizationRecord => item !== null)
  }

  findAuthorization(id: string): AuthorizationRecord | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getAuthorization.get(id) as { data_json?: string } | undefined
    return parseJsonSafe<AuthorizationRecord | null>(row?.data_json, null) ?? undefined
  }

  /** 当前仍有效的授权（未撤销、未过期），按确认时间倒序 */
  activeAuthorizations(now = Date.now()): AuthorizationRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listActiveAuthorizations.all(now) as Array<{ data_json: string }>
    return rows
      .map((row) => parseJsonSafe<AuthorizationRecord | null>(row.data_json, null))
      .filter((item): item is AuthorizationRecord => item !== null)
  }

  /** 在 `BEGIN IMMEDIATE` 事务内原子读取、校验并扣减配额，彻底消除并发 dispatch TOCTOU */
  async updateAuthorization(
    id: string,
    mutate: (current: AuthorizationRecord | undefined) => AuthorizationRecord | undefined
  ): Promise<AuthorizationRecord | undefined> {
    return this.runTransaction(() => {
      const existing = this.findAuthorization(id)
      const next = mutate(existing)
      if (!next) return undefined
      this.stmts.upsertAuthorization.run(
        next.id,
        JSON.stringify(next),
        next.confirmedAt,
        next.expiresAt,
        next.revokedAt ?? null,
        next.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
      )
      return next
    })
  }

  async saveAuthorization(record: AuthorizationRecord): Promise<void> {
    this.runTransaction(() => {
      this.stmts.upsertAuthorization.run(
        record.id,
        JSON.stringify(record),
        record.confirmedAt,
        record.expiresAt,
        record.revokedAt ?? null,
        record.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
      )
      this.stmts.pruneExpiredAuthorizations.run(Date.now(), MAX_EXPIRED_AUTHORIZATIONS_RETENTION)
    })
  }

  async revokeAuthorization(id: string, now = Date.now()): Promise<void> {
    this.runTransaction(() => {
      const existing = this.findAuthorization(id)
      if (!existing) return
      const next: AuthorizationRecord = { ...existing, revokedAt: existing.revokedAt ?? now }
      this.stmts.revokeAuthorization.run(JSON.stringify(next), next.revokedAt ?? now, id)
      this.stmts.pruneExpiredAuthorizations.run(now, MAX_EXPIRED_AUTHORIZATIONS_RETENTION)
    })
  }

  async revokeAuthorizationsByRole(roleId: string, now = Date.now()): Promise<number> {
    const clean = roleId.trim()
    if (!clean) return 0
    return this.runTransaction(() => {
      const active = this.activeAuthorizations(now)
      let revoked = 0
      for (const existing of active) {
        if ((existing.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID) !== clean) continue
        const next: AuthorizationRecord = { ...existing, revokedAt: existing.revokedAt ?? now }
        this.stmts.revokeAuthorization.run(JSON.stringify(next), next.revokedAt ?? now, existing.id)
        revoked += 1
      }
      if (revoked > 0) {
        this.stmts.pruneExpiredAuthorizations.run(now, MAX_EXPIRED_AUTHORIZATIONS_RETENTION)
      }
      return revoked
    })
  }

  // ------------------------------ 持久记忆与梦境（统一落入 cloud.db） ------------------------------

  listMemories(): CloudMemoryItem[] {
    if (this.closed) return []
    const rows = this.stmts.listMemories.all() as unknown as MemoryDbRow[]
    return rows.map(rowToMemoryItem)
  }

  /** 按作用域下推 SQL 过滤读取记忆，避免全表读取再 JS 过滤 */
  listMemoriesByScope(scope: 'global' | 'role' | 'global_plus_role', roleId?: string | null): CloudMemoryItem[] {
    if (this.closed) return []
    const rid = roleId?.trim() || null
    let rows: MemoryDbRow[]
    if (scope === 'global' || !rid) {
      rows = this.stmts.listMemoriesGlobal.all() as unknown as MemoryDbRow[]
    } else if (scope === 'role') {
      rows = this.stmts.listMemoriesByRole.all(rid) as unknown as MemoryDbRow[]
    } else {
      rows = this.stmts.listMemoriesGlobalAndRole.all(rid) as unknown as MemoryDbRow[]
    }
    return rows.map(rowToMemoryItem)
  }

  findMemory(id: string): CloudMemoryItem | undefined {
    if (this.closed) return undefined
    const row = this.stmts.getMemory.get(id) as unknown as MemoryDbRow | undefined
    return row ? rowToMemoryItem(row) : undefined
  }

  countMemories(): number {
    if (this.closed) return 0
    const row = this.stmts.countMemories.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  replaceMemories(items: CloudMemoryItem[]): void {
    this.runTransaction(() => {
      this.stmts.clearMemories.run()
      for (const item of items) {
        this.stmts.upsertMemory.run(
          item.id,
          item.kind,
          item.content,
          JSON.stringify(item.tags),
          item.source,
          item.pinned ? 1 : 0,
          item.roleId ?? null,
          item.eventAt ?? null,
          item.expiresAt ?? null,
          typeof item.salience === 'number' && Number.isFinite(item.salience) ? item.salience : 1.0,
          item.createdAt,
          item.updatedAt
        )
      }
      this.stmts.pruneOrphanMemoryEmbeddings.run()
      this.embeddingCache.clear()
    })
  }

  upsertMemory(item: CloudMemoryItem): void {
    this.runTransaction(() => {
      this.stmts.upsertMemory.run(
        item.id,
        item.kind,
        item.content,
        JSON.stringify(item.tags),
        item.source,
        item.pinned ? 1 : 0,
        item.roleId ?? null,
        item.eventAt ?? null,
        item.expiresAt ?? null,
        typeof item.salience === 'number' && Number.isFinite(item.salience) ? item.salience : 1.0,
        item.createdAt,
        item.updatedAt
      )
    })
  }

  /**
   * 增量事务写入记忆并按作用域与全局总上限裁剪溢出非置顶自动/梦境条目（绝不整表 DELETE + 全量重插）。
   */
  applyMemoryDelta(delta: {
    upserts?: readonly CloudMemoryItem[]
    deleteIds?: readonly string[]
    touchedScopes?: ReadonlyArray<string | null>
    maxPerScope: number
    maxTotal: number
  }): void {
    const upserts = delta.upserts ?? []
    const deleteIds = delta.deleteIds ?? []
    if (upserts.length === 0 && deleteIds.length === 0) return

    this.runTransaction(() => {
      for (const id of deleteIds) {
        this.stmts.deleteMemoryEmbedding.run(id)
        this.stmts.deleteMemory.run(id)
      }
      for (const item of upserts) {
        this.stmts.upsertMemory.run(
          item.id,
          item.kind,
          item.content,
          JSON.stringify(item.tags),
          item.source,
          item.pinned ? 1 : 0,
          item.roleId ?? null,
          item.eventAt ?? null,
          item.expiresAt ?? null,
          typeof item.salience === 'number' && Number.isFinite(item.salience) ? item.salience : 1.0,
          item.createdAt,
          item.updatedAt
        )
      }

      let pruned = 0
      if (upserts.length > 0) {
        const scopes = new Set<string | null>(
          delta.touchedScopes ?? upserts.map((item) => item.roleId ?? null)
        )
        for (const scope of scopes) {
          if (scope === null) {
            const row = this.stmts.countProtectedMemoriesGlobal.get() as { cnt?: number } | undefined
            const room = Math.max(0, delta.maxPerScope - Number(row?.cnt ?? 0))
            const info = this.stmts.pruneOverflowMemoriesGlobal.run(room)
            pruned += Number(info.changes ?? 0)
          } else {
            const row = this.stmts.countProtectedMemoriesByRole.get(scope) as { cnt?: number } | undefined
            const room = Math.max(0, delta.maxPerScope - Number(row?.cnt ?? 0))
            const info = this.stmts.pruneOverflowMemoriesByRole.run(scope, room)
            pruned += Number(info.changes ?? 0)
          }
        }
        if (this.countMemories() > delta.maxTotal) {
          const row = this.stmts.countProtectedMemoriesAll.get() as { cnt?: number } | undefined
          const room = Math.max(0, delta.maxTotal - Number(row?.cnt ?? 0))
          const info = this.stmts.pruneOverflowMemoriesAll.run(room)
          pruned += Number(info.changes ?? 0)
        }
      }

      if (pruned > 0) {
        this.stmts.pruneOrphanMemoryEmbeddings.run()
      }
      if (deleteIds.length > 0 || pruned > 0) {
        this.embeddingCache.clear()
      }
    })
  }

  hasAutoMemoryUpdatedAfter(sinceMs: number): boolean {
    if (this.closed) return false
    return this.stmts.hasAutoMemoryUpdatedAfter.get(sinceMs) !== undefined
  }

  deleteMemoryRow(id: string): boolean {
    return this.runTransaction(() => {
      this.stmts.deleteMemoryEmbedding.run(id)
      const info = this.stmts.deleteMemory.run(id)
      if (Number(info.changes) > 0) this.embeddingCache.clear()
      return Number(info.changes) > 0
    })
  }

  deleteMemoriesByRole(roleId: string): number {
    return this.runTransaction(() => {
      const info = this.stmts.deleteMemoriesByRole.run(roleId)
      this.stmts.pruneOrphanMemoryEmbeddings.run()
      if (Number(info.changes) > 0) this.embeddingCache.clear()
      return Number(info.changes)
    })
  }

  migrateMemoriesByRoleToGlobal(roleId: string): number {
    return this.runTransaction(() => {
      const info = this.stmts.migrateMemoriesByRoleToGlobal.run(roleId)
      return Number(info.changes)
    })
  }

  listDreams(): CloudDreamRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listDreams.all() as unknown as DreamDbRow[]
    return rows.map(rowToDreamRecord)
  }

  countDreams(): number {
    if (this.closed) return 0
    const row = this.stmts.countDreams.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  lastDreamAt(): number {
    if (this.closed) return 0
    const row = this.stmts.maxDreamAt.get() as { max_at?: number } | undefined
    return Number(row?.max_at ?? 0)
  }

  appendDreamRecord(record: CloudDreamRecord, maxDreams = MAX_STORED_DREAMS): void {
    this.runTransaction(() => {
      this.stmts.insertDream.run(
        record.id,
        record.at,
        record.trigger,
        record.summary,
        record.added,
        record.merged,
        record.removed
      )
      this.stmts.pruneDreams.run(maxDreams)
    })
  }

  importDreams(records: CloudDreamRecord[], maxDreams = MAX_STORED_DREAMS): void {
    this.runTransaction(() => {
      for (const record of records) {
        this.stmts.insertDream.run(
          record.id,
          record.at,
          record.trigger,
          record.summary,
          record.added,
          record.merged,
          record.removed
        )
      }
      this.stmts.pruneDreams.run(maxDreams)
    })
  }

  // ------------------------------ 云端 MCP 服务器（加密落盘） ------------------------------

  listMcpServerRecords(): CloudMcpServerRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listMcpServers.all() as unknown as McpServerDbRow[]
    return rows.map(rowToMcpServerRecord)
  }

  getMcpServerRecord(id: string): CloudMcpServerRecord | null {
    if (this.closed) return null
    const row = this.stmts.getMcpServer.get(id) as unknown as McpServerDbRow | undefined
    return row ? rowToMcpServerRecord(row) : null
  }

  upsertMcpServerRecord(record: CloudMcpServerRecord): void {
    this.runTransaction(() => {
      this.stmts.upsertMcpServer.run(
        record.id,
        record.name,
        record.transport,
        record.enabled ? 1 : 0,
        record.configCipher,
        record.updatedAt
      )
    })
  }

  deleteMcpServerRecord(id: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteMcpServer.run(id)
      return Number(info.changes) > 0
    })
  }

  // ------------------------------ 定时任务与提醒流（Schema v4） ------------------------------

  listSchedules(): CloudScheduleRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listSchedules.all() as unknown as ScheduleDbRow[]
    return rows.map(rowToScheduleRecord)
  }

  getSchedule(id: string): CloudScheduleRecord | null {
    if (this.closed) return null
    const row = this.stmts.getSchedule.get(id) as unknown as ScheduleDbRow | undefined
    return row ? rowToScheduleRecord(row) : null
  }

  countEnabledSchedules(): number {
    if (this.closed) return 0
    const row = this.stmts.countEnabledSchedules.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  upsertSchedule(record: CloudScheduleRecord): void {
    this.runTransaction(() => {
      this.stmts.upsertSchedule.run(
        record.id,
        record.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID,
        record.title,
        record.kind,
        record.cronExpr ?? null,
        record.runAt ?? null,
        record.timezone,
        record.prompt,
        record.executionMode === 'subagent' ? 'subagent' : 'main',
        record.enabled ? 1 : 0,
        record.lastRunAt ?? null,
        record.nextRunAt ?? null,
        record.lastStatus ?? null,
        record.lastError ?? null,
        Math.max(0, Math.floor(record.consecutiveFailures ?? 0)),
        record.createdBy,
        record.createdAt,
        record.updatedAt
      )
    })
  }

  deleteSchedule(id: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteSchedule.run(id)
      return Number(info.changes) > 0
    })
  }

  pauseSchedulesByRole(roleId: string, now = Date.now()): number {
    return this.runTransaction(() => {
      const info = this.stmts.pauseSchedulesByRole.run(now, roleId)
      return Number(info.changes)
    })
  }

  listScheduleRuns(scheduleId?: string, limit = 30): CloudScheduleRunRecord[] {
    if (this.closed) return []
    const capped = Math.min(200, Math.max(1, Math.floor(limit)))
    const rows = (
      scheduleId
        ? this.stmts.listScheduleRunsBySchedule.all(scheduleId, capped)
        : this.stmts.listRecentScheduleRuns.all(capped)
    ) as unknown as ScheduleRunDbRow[]
    return rows.map(rowToScheduleRunRecord)
  }

  insertScheduleRun(record: CloudScheduleRunRecord, maxPerSchedule = 50): void {
    this.runTransaction(() => {
      this.stmts.insertScheduleRun.run(
        record.id,
        record.scheduleId,
        record.scheduleTitle,
        record.firedAt,
        record.completedAt ?? null,
        record.status,
        record.summary ?? null,
        record.error ?? null
      )
      this.stmts.pruneScheduleRunsForSchedule.run(record.scheduleId, record.scheduleId, maxPerSchedule)
    })
  }

  updateScheduleRun(
    id: string,
    patch: {
      completedAt: number | null
      status: CloudScheduleRunStatus
      summary?: string | null
      error?: string | null
    }
  ): void {
    this.runTransaction(() => {
      this.stmts.updateScheduleRun.run(
        patch.completedAt,
        patch.status,
        patch.summary ?? null,
        patch.error ?? null,
        id
      )
    })
  }

  // ------------------------------ 附件存储（Schema v5） ------------------------------

  insertAttachment(record: CloudAttachmentRecord): void {
    this.runTransaction(() => {
      this.stmts.insertAttachment.run(
        record.id,
        record.filename,
        record.mimeType,
        record.kind,
        record.sizeBytes,
        record.sha256,
        record.storageName,
        record.extractedText ?? null,
        record.roleId ?? null,
        record.createdAt,
        record.usedAt ?? null
      )
    })
  }

  getAttachment(id: string): CloudAttachmentRecord | null {
    if (this.closed) return null
    const row = this.stmts.getAttachment.get(id) as unknown as AttachmentDbRow | undefined
    return row ? rowToAttachmentRecord(row) : null
  }

  /** 按 ID 列表单次 SQL 批量查询附件元数据（消除历史投影中的 N+1 查询） */
  getAttachmentsByIds(ids: ReadonlyArray<string>): Map<string, CloudAttachmentRecord> {
    const out = new Map<string, CloudAttachmentRecord>()
    if (this.closed || ids.length === 0) return out
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))]
    if (unique.length === 0) return out
    // 分批避免超出 SQLite 绑定参数上限
    const chunkSize = 200
    for (let i = 0; i < unique.length; i += chunkSize) {
      const batch = unique.slice(i, i + chunkSize)
      const placeholders = batch.map(() => '?').join(', ')
      const rows = this.db
        .prepare(
          `SELECT id, filename, mime_type, kind, size_bytes, sha256, storage_name, extracted_text, role_id, created_at, used_at FROM attachments WHERE id IN (${placeholders})`
        )
        .all(...batch) as unknown as AttachmentDbRow[]
      for (const row of rows) {
        const rec = rowToAttachmentRecord(row)
        out.set(rec.id, rec)
      }
    }
    return out
  }

  markAttachmentUsed(id: string, usedAt = Date.now(), roleId?: string | null): void {
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : null
    this.runTransaction(() => {
      this.stmts.markAttachmentUsed.run(usedAt, cleanRoleId, id)
    })
  }

  deleteAttachment(id: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteAttachment.run(id)
      return Number(info.changes) > 0
    })
  }

  /** 原子删除仍未被消息引用的孤儿附件，消除 pruneUnused 与 resolveForChat 的 TOCTOU */
  deleteAttachmentIfUnused(id: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteAttachmentIfUnused.run(id)
      return Number(info.changes) > 0
    })
  }

  listStaleUnusedAttachments(olderThanMs: number): CloudAttachmentRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listStaleUnusedAttachments.all(olderThanMs) as unknown as AttachmentDbRow[]
    return rows.map(rowToAttachmentRecord)
  }

  /** 列出超过保留期（默认 7 天）的已使用附件，供定时清理回收磁盘空间 */
  listExpiredUsedAttachments(olderThanMs: number): CloudAttachmentRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listExpiredUsedAttachments.all(olderThanMs) as unknown as AttachmentDbRow[]
    return rows.map(rowToAttachmentRecord)
  }

  /** 列出归属指定角色的附件（供删除角色时连带清理） */
  listAttachmentsByRole(roleId: string): CloudAttachmentRecord[] {
    if (this.closed || !roleId) return []
    const rows = this.stmts.listAttachmentsByRole.all(roleId) as unknown as AttachmentDbRow[]
    return rows.map(rowToAttachmentRecord)
  }

  deleteAttachmentsByRole(roleId: string): number {
    if (this.closed || !roleId) return 0
    return this.runTransaction(() => {
      const info = this.stmts.deleteAttachmentsByRole.run(roleId)
      return Number(info.changes)
    })
  }

  listAllAttachmentStorageNames(): Set<string> {
    const out = new Set<string>()
    if (this.closed) return out
    const rows = this.stmts.listAllAttachmentStorageNames.all() as Array<{ storage_name: string }>
    for (const row of rows) {
      if (row.storage_name) out.add(row.storage_name)
    }
    return out
  }

  // ------------------------------ SQLite FTS5 个人知识库（Schema v5） ------------------------------

  listKnowledgeDocs(): CloudKnowledgeDocRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listKnowledgeDocs.all() as unknown as KnowledgeDocDbRow[]
    return rows.map(rowToKnowledgeDocRecord)
  }

  getKnowledgeDoc(id: string): CloudKnowledgeDocRecord | null {
    if (this.closed) return null
    const row = this.stmts.getKnowledgeDoc.get(id) as unknown as KnowledgeDocDbRow | undefined
    return row ? rowToKnowledgeDocRecord(row) : null
  }

  /** 按需读取知识库文档完整原文（不随 listKnowledgeDocs 批量加载，避免内存放大） */
  getKnowledgeDocRawContent(id: string): string | null {
    if (this.closed) return null
    const row = this.stmts.getKnowledgeDocRawContent.get(id) as
      | { raw_content?: string | null }
      | undefined
    return typeof row?.raw_content === 'string' ? row.raw_content : null
  }

  findKnowledgeDocByHash(
    contentHash: string,
    source?: 'upload' | 'note'
  ): CloudKnowledgeDocRecord | null {
    if (this.closed) return null
    const row = (
      source
        ? this.stmts.findKnowledgeDocByHashAndSource.get(contentHash, source)
        : this.stmts.findKnowledgeDocByHash.get(contentHash)
    ) as unknown as KnowledgeDocDbRow | undefined
    return row ? rowToKnowledgeDocRecord(row) : null
  }

  getKnowledgeStats(): { docCount: number; totalChars: number; totalBytes: number } {
    if (this.closed) return { docCount: 0, totalChars: 0, totalBytes: 0 }
    const row = this.stmts.getKnowledgeStats.get() as
      | { doc_count?: number; total_chars?: number; total_bytes?: number }
      | undefined
    return {
      docCount: Number(row?.doc_count ?? 0),
      totalChars: Number(row?.total_chars ?? 0),
      totalBytes: Number(row?.total_bytes ?? 0),
    }
  }

  saveKnowledgeDocWithChunks(
    doc: CloudKnowledgeDocRecord,
    chunks: ReadonlyArray<{ chunkIndex: number; heading: string; content: string; charCount: number }>,
    rawContent?: string | null
  ): void {
    this.runTransaction(() => {
      // 若为覆盖更新，先清旧 FTS 索引与分块再写入新分块
      this.stmts.deleteKnowledgeFtsByDoc.run(doc.id)
      this.stmts.deleteKnowledgeChunksByDoc.run(doc.id)
      this.stmts.upsertKnowledgeDoc.run(
        doc.id,
        doc.title,
        doc.filename,
        doc.mimeType,
        doc.sizeBytes,
        JSON.stringify(doc.tags),
        chunks.length,
        doc.charCount,
        doc.contentHash,
        doc.source,
        doc.createdAt,
        doc.updatedAt,
        rawContent ?? null
      )
      for (const chunk of chunks) {
        const info = this.stmts.insertKnowledgeChunk.run(
          doc.id,
          chunk.chunkIndex,
          chunk.heading,
          chunk.content,
          chunk.charCount
        )
        const rowId = Number(info.lastInsertRowid)
        this.stmts.insertKnowledgeFts.run(rowId, doc.title, chunk.heading, chunk.content)
      }
    })
  }

  /** 仅更新标题/标签元数据并同步刷新 FTS 标题列，绝不触碰或删写 `knowledge_chunks` 分块表 */
  updateKnowledgeDocMetadata(
    id: string,
    patch: { title: string; tags: string[]; updatedAt: number }
  ): boolean {
    return this.runTransaction(() => {
      const existing = this.getKnowledgeDoc(id)
      if (!existing) return false
      this.stmts.updateKnowledgeDocMetadata.run(
        patch.title,
        JSON.stringify(patch.tags),
        patch.updatedAt,
        id
      )
      if (existing.title !== patch.title) {
        this.stmts.deleteKnowledgeFtsByDoc.run(id)
        this.stmts.rebuildKnowledgeFtsTitleByDoc.run(patch.title, id)
      }
      return true
    })
  }

  deleteKnowledgeDoc(id: string): boolean {
    return this.runTransaction(() => {
      this.stmts.deleteKnowledgeFtsByDoc.run(id)
      const info = this.stmts.deleteKnowledgeDoc.run(id)
      return Number(info.changes) > 0
    })
  }

  readKnowledgeChunks(
    docId: string,
    startIndex = 0,
    count = 5
  ): CloudKnowledgeChunkRecord[] {
    if (this.closed) return []
    const start = Math.max(0, Math.floor(startIndex))
    const limit = Math.min(30, Math.max(1, Math.floor(count)))
    const rows = this.stmts.listKnowledgeChunksRange.all(docId, start, limit) as unknown as KnowledgeChunkDbRow[]
    return rows.map(rowToKnowledgeChunkRecord)
  }

  /** 读取文档全部分块（不受 30 块单页上限限制，用于旧记录无 raw_content 时的完整阅读回退） */
  readAllKnowledgeChunks(docId: string): CloudKnowledgeChunkRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listAllKnowledgeChunks.all(docId) as unknown as KnowledgeChunkDbRow[]
    return rows.map(rowToKnowledgeChunkRecord)
  }

  searchKnowledge(
    rawQuery: string,
    options?: { tag?: string; limit?: number }
  ): CloudKnowledgeSearchHit[] {
    if (this.closed) return []
    const query = rawQuery.trim()
    if (!query) return []
    const limit = Math.min(30, Math.max(1, Math.floor(options?.limit ?? 8)))
    const tagFilter = options?.tag?.trim().toLowerCase() || null

    const parsed = parseKnowledgeSearchQuery(query)
    let rawHits: CloudKnowledgeSearchHit[] = []

    const tagSqlClause = tagFilter
      ? ' AND EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE LOWER(value) = ?)'
      : ''

    let ftsErrored = false
    if (parsed.ftsQuery) {
      try {
        const extraLikeClauses: string[] = []
        const params: Array<string | number> = [parsed.ftsQuery]
        if (tagFilter) params.push(tagFilter)
        for (const shortTerm of parsed.shortTerms) {
          const pattern = `%${escapeSqlLike(shortTerm)}%`
          extraLikeClauses.push(
            "(LOWER(c.content) LIKE ? ESCAPE '\\' OR LOWER(c.heading) LIKE ? ESCAPE '\\' OR LOWER(d.title) LIKE ? ESCAPE '\\')"
          )
          params.push(pattern, pattern, pattern)
        }
        params.push(limit)
        const extraWhere = extraLikeClauses.length > 0 ? ` AND ${extraLikeClauses.join(' AND ')}` : ''
        const sql = `SELECT d.id AS doc_id, d.title, d.filename, d.tags_json, c.chunk_index, c.heading, c.content,
              snippet(knowledge_chunks_fts, 2, '【', '】', '…', 24) AS snippet,
              bm25(knowledge_chunks_fts) AS score
         FROM knowledge_chunks_fts
         JOIN knowledge_chunks c ON c.id = knowledge_chunks_fts.rowid
         JOIN knowledge_docs d ON d.id = c.doc_id
        WHERE knowledge_chunks_fts MATCH ?${tagSqlClause}${extraWhere}
        ORDER BY score ASC, d.updated_at DESC
        LIMIT ?`
        const rows = this.db.prepare(sql).all(...params) as Array<{
          doc_id: string
          title: string
          filename: string
          tags_json: string
          chunk_index: number
          heading: string
          content: string
          snippet: string
          score: number
        }>
        rawHits = rows.map((row) => ({
          docId: row.doc_id,
          title: row.title,
          filename: row.filename,
          tags: parseJsonSafe<string[]>(row.tags_json, []),
          chunkIndex: row.chunk_index,
          heading: row.heading,
          snippet: row.snippet || row.content.slice(0, 220),
          content: row.content,
          score: Number(row.score ?? 0),
        }))
      } catch {
        ftsErrored = true
        rawHits = []
      }
    }

    // 仅在无 FTS5 查询词（如 1–2 字符中文词）或 FTS5 异常时才降级全表 LIKE；合法 trigram 0 命中无需重复全表扫描
    if (rawHits.length === 0 && (!parsed.ftsQuery || ftsErrored)) {
      const terms = parsed.allTerms.length > 0 ? parsed.allTerms : [query.toLowerCase()]
      const termClauses: string[] = []
      const params: Array<string | number> = []
      for (const term of terms) {
        const pattern = `%${escapeSqlLike(term)}%`
        termClauses.push(
          "(LOWER(c.content) LIKE ? ESCAPE '\\' OR LOWER(c.heading) LIKE ? ESCAPE '\\' OR LOWER(d.title) LIKE ? ESCAPE '\\')"
        )
        params.push(pattern, pattern, pattern)
      }
      if (tagFilter) params.push(tagFilter)
      params.push(limit)
      const sql = `SELECT d.id AS doc_id, d.title, d.filename, d.tags_json, c.chunk_index, c.heading, c.content
         FROM knowledge_chunks c
         JOIN knowledge_docs d ON d.id = c.doc_id
        WHERE ${termClauses.join(' AND ')}${tagSqlClause}
        ORDER BY d.updated_at DESC, c.chunk_index ASC
        LIMIT ?`
      const rows = this.db.prepare(sql).all(...params) as Array<{
        doc_id: string
        title: string
        filename: string
        tags_json: string
        chunk_index: number
        heading: string
        content: string
      }>
      rawHits = rows.map((row, idx) => ({
        docId: row.doc_id,
        title: row.title,
        filename: row.filename,
        tags: parseJsonSafe<string[]>(row.tags_json, []),
        chunkIndex: row.chunk_index,
        heading: row.heading,
        snippet: row.content.slice(0, 240),
        content: row.content,
        score: idx,
      }))
    }

    return rawHits.slice(0, limit)
  }

  // ------------------------------ 云端工具审批策略（Schema v6） ------------------------------

  listToolApprovalPolicies(): CloudToolApprovalPolicyRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listToolApprovalPolicies.all() as unknown as ToolApprovalPolicyDbRow[]
    return rows.map(rowToToolApprovalPolicyRecord)
  }

  getToolApprovalPolicy(toolName: string): CloudToolApprovalPolicyRecord | null {
    if (this.closed) return null
    const row = this.stmts.getToolApprovalPolicy.get(toolName) as unknown as
      | ToolApprovalPolicyDbRow
      | undefined
    return row ? rowToToolApprovalPolicyRecord(row) : null
  }

  upsertToolApprovalPolicy(
    toolName: string,
    policy: CloudToolApprovalPolicy,
    updatedAt = Date.now(),
    serverId?: string | null
  ): CloudToolApprovalPolicyRecord {
    const cleanServerId = typeof serverId === 'string' && serverId.trim() ? serverId.trim() : null
    this.runTransaction(() => {
      this.stmts.upsertToolApprovalPolicy.run(toolName, policy, cleanServerId, updatedAt)
    })
    return { toolName, policy, ...(cleanServerId ? { serverId: cleanServerId } : {}), updatedAt }
  }

  deleteToolApprovalPolicy(toolName: string): boolean {
    return this.runTransaction(() => {
      const info = this.stmts.deleteToolApprovalPolicy.run(toolName)
      return Number(info.changes) > 0
    })
  }

  /** 清理指定 MCP 服务器名下的全部持久化审批策略（同时按 server_id 列、完整 slug 与 24 字符消歧前缀清理） */
  deleteToolApprovalPoliciesByServer(serverId: string): number {
    const rawId = serverId.trim()
    const cleaned = rawId
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
    if (!rawId && !cleaned) return 0
    const prefixes = new Set<string>()
    if (cleaned) {
      prefixes.add(`mcp__${cleaned}__`)
      if (cleaned.length > 24) {
        prefixes.add(`mcp__${cleaned.slice(0, 24).replace(/_+$/g, '')}__`)
      }
    }
    return this.runTransaction(() => {
      let removed = 0
      if (rawId) {
        removed += Number(this.stmts.deleteToolApprovalPoliciesByServerId.run(rawId).changes)
      }
      for (const prefix of prefixes) {
        const escaped = prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)
        removed += Number(this.stmts.deleteToolApprovalPoliciesByPrefix.run(`${escaped}%`).changes)
      }
      return removed
    })
  }

  // ------------------------------ 后台 Sub-Agent 任务记录（Schema v6） ------------------------------

  listSubagentRuns(limit = 30): CloudSubagentRunRecord[] {
    if (this.closed) return []
    const capped = Math.min(200, Math.max(1, Math.floor(limit)))
    const rows = this.stmts.listSubagentRuns.all(capped) as unknown as SubagentRunDbRow[]
    return rows.map(rowToSubagentRunRecord)
  }

  /** 快照专用轻量列表：SQL 层省略大体积 `report` / `prompt` 列，减少无效 IO 与序列化 */
  listSubagentRunSummaries(limit = 30): CloudSubagentRunRecord[] {
    if (this.closed) return []
    const capped = Math.min(200, Math.max(1, Math.floor(limit)))
    const rows = this.stmts.listSubagentRunSummaries.all(capped) as unknown as SubagentRunDbRow[]
    return rows.map(rowToSubagentRunRecord)
  }

  getSubagentRun(id: string): CloudSubagentRunRecord | null {
    if (this.closed) return null
    const row = this.stmts.getSubagentRun.get(id) as unknown as SubagentRunDbRow | undefined
    return row ? rowToSubagentRunRecord(row) : null
  }

  upsertSubagentRun(record: CloudSubagentRunRecord, maxKept = 100): void {
    const stepsJson =
      record.steps && record.steps.length > 0 ? JSON.stringify(record.steps.slice(0, 60)) : null
    this.runTransaction(() => {
      this.stmts.upsertSubagentRun.run(
        record.id,
        record.title,
        record.prompt,
        record.callerRoleId?.trim() || CLOUD_DEFAULT_ROLE_ID,
        record.targetRoleId ?? null,
        record.status,
        record.summary ?? null,
        record.report ?? null,
        record.error ?? null,
        Math.max(0, Math.floor(record.turnsCount ?? 0)),
        Math.max(0, Math.floor(record.toolCallsCount)),
        stepsJson,
        record.knowledgeDocId ?? null,
        record.scheduleId ?? null,
        record.saveToKnowledge ? 1 : 0,
        record.createdAt,
        record.startedAt ?? null,
        record.finishedAt ?? null
      )
      this.stmts.pruneSubagentRuns.run(maxKept)
    })
  }

  markRunningSubagentRunsInterrupted(
    finishedAt = Date.now(),
    reason = 'Cloud service restarted while this background task was running.'
  ): number {
    return this.runTransaction(() => {
      const info = this.stmts.markRunningSubagentRunsInterrupted.run(reason, finishedAt)
      return Number(info.changes)
    })
  }

  // ------------------------------ 自有客户端推送订阅与通知偏好（Schema v8） ------------------------------

  listPushSubscriptions(): CloudPushSubscriptionRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listPushSubscriptions.all() as unknown as PushSubscriptionDbRow[]
    return rows.map(rowToPushSubscriptionRecord)
  }

  getPushSubscription(id: string): CloudPushSubscriptionRecord | null {
    if (this.closed) return null
    const row = this.stmts.getPushSubscription.get(id) as unknown as PushSubscriptionDbRow | undefined
    return row ? rowToPushSubscriptionRecord(row) : null
  }

  upsertPushSubscription(record: CloudPushSubscriptionRecord): CloudPushSubscriptionRecord {
    return this.runTransaction(() => {
      this.stmts.upsertPushSubscription.run(
        record.id,
        record.kind,
        record.endpoint,
        record.p256dh ?? null,
        record.auth ?? null,
        record.deviceToken ?? null,
        record.deviceLabel,
        record.userAgent ?? null,
        record.createdAt,
        record.lastOkAt ?? null
      )
      this.stmts.prunePushSubscriptions.run()
      const saved = this.stmts.getPushSubscriptionByEndpoint.get(record.endpoint) as unknown as
        | PushSubscriptionDbRow
        | undefined
      return saved ? rowToPushSubscriptionRecord(saved) : record
    })
  }

  markPushSubscriptionDelivered(id: string, at = Date.now()): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.markPushSubscriptionDelivered.run(at, id)
    })
  }

  deletePushSubscription(id: string): boolean {
    if (this.closed) return false
    return this.runTransaction(() => {
      const info = this.stmts.deletePushSubscription.run(id)
      return Number(info.changes) > 0
    })
  }

  deletePushSubscriptionByEndpoint(endpoint: string): boolean {
    if (this.closed) return false
    return this.runTransaction(() => {
      const info = this.stmts.deletePushSubscriptionByEndpoint.run(endpoint)
      return Number(info.changes) > 0
    })
  }

  getNotificationPrefs(): CloudNotificationPrefsRecord | null {
    return this.readKv<CloudNotificationPrefsRecord | null>(KV_NOTIFICATION_PREFS, null)
  }

  saveNotificationPrefs(record: CloudNotificationPrefsRecord): void {
    this.runTransaction(() => {
      this.upsertKv(KV_NOTIFICATION_PREFS, record)
    })
  }

  getVapidKeys(): CloudVapidKeysRecord | null {
    return this.readKv<CloudVapidKeysRecord | null>(KV_VAPID_KEYS, null)
  }

  saveVapidKeys(record: CloudVapidKeysRecord): void {
    this.runTransaction(() => {
      this.upsertKv(KV_VAPID_KEYS, record)
    })
  }

  // ------------------------------ 多角色定义与单角色已读游标（Schema v9） ------------------------------

  listRoles(options?: { includeArchived?: boolean }): CloudRoleRecord[] {
    if (this.closed) return []
    const rows = (
      options?.includeArchived ? this.stmts.listRolesAll.all() : this.stmts.listRolesActive.all()
    ) as unknown as RoleDbRow[]
    return rows.map(rowToRoleRecord)
  }

  getRole(id: string): CloudRoleRecord | null {
    if (this.closed) return null
    const row = this.stmts.getRole.get(id) as unknown as RoleDbRow | undefined
    return row ? rowToRoleRecord(row) : null
  }

  findRoleBySlug(slug: string): CloudRoleRecord | null {
    if (this.closed) return null
    const row = this.stmts.findRoleBySlug.get(slug) as unknown as RoleDbRow | undefined
    return row ? rowToRoleRecord(row) : null
  }

  findRoleByIdOrSlug(ref: string): CloudRoleRecord | null {
    const cleaned = ref.trim()
    if (!cleaned) return null
    return this.getRole(cleaned) ?? this.findRoleBySlug(cleaned)
  }

  countActiveRoles(): number {
    if (this.closed) return 0
    const row = this.stmts.countActiveRoles.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  upsertRole(role: CloudRoleRecord): void {
    this.runTransaction(() => {
      this.stmts.upsertRole.run(
        role.id,
        role.slug,
        role.name,
        role.avatar,
        role.description,
        role.systemPrompt,
        role.sessionId ?? null,
        role.modelId ?? null,
        role.thinkingLevel ?? null,
        JSON.stringify(
          normalizeCloudRoleCapabilities(role.capabilities, undefined, {
            companion: isCompanionModeConfig(role.companionConfig),
          })
        ),
        role.memoryPolicy,
        JSON.stringify(role.knowledgeTags),
        role.useGlobalUserProfile === false ? 0 : 1,
        role.companionConfig
          ? JSON.stringify(normalizeCloudRoleCompanionConfig(role.companionConfig))
          : null,
        role.isDefault ? 1 : 0,
        role.archived ? 1 : 0,
        Math.floor(role.sortOrder),
        role.createdAt,
        role.updatedAt
      )
    })
  }

  updateRoleSessionId(id: string, sessionId: string | null, updatedAt = Date.now()): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.updateRoleSessionId.run(sessionId, updatedAt, id)
    })
  }

  updateRoleLastMessage(id: string, preview: string | null, at: number | null): void {
    if (this.closed) return
    const cleanPreview = preview === null ? null : preview.trim().slice(0, 140)
    if (preview !== null && !cleanPreview) return
    this.runTransaction(() => {
      this.stmts.updateRoleLastMessage.run(cleanPreview, at, id)
    })
  }

  updateRoleSystemPrompt(id: string, systemPrompt: string, updatedAt = Date.now()): boolean {
    if (this.closed || !id) return false
    return this.runTransaction(() => {
      const info = this.stmts.updateRoleSystemPrompt.run(systemPrompt, updatedAt, id)
      return Number(info.changes) > 0
    })
  }

  deleteRole(id: string): boolean {
    if (this.closed || id === CLOUD_DEFAULT_ROLE_ID) return false
    return this.runTransaction(() => {
      this.stmts.deleteRoleReadState.run(id)
      this.stmts.deleteRoleLivingState.run(id)
      this.stmts.deleteRoleDiaryEntriesByRole.run(id)
      this.stmts.deleteProactiveLogsByRole.run(id)
      this.stmts.deleteMessageReactionsByRole.run(id)
      // 同步清理 kv_state['role_last_user_msg_at'] 中的残留键
      const msgMap = this.readKv<Record<string, number>>(KV_ROLE_LAST_USER_MSG_AT, {})
      if (Object.prototype.hasOwnProperty.call(msgMap, id)) {
        delete msgMap[id]
        this.upsertKv(KV_ROLE_LAST_USER_MSG_AT, msgMap)
      }
      const info = this.stmts.deleteRole.run(id)
      return Number(info.changes) > 0
    })
  }

  // ------------------------------ 陪伴模式：近期状态 / 角色日记 / 主动关怀日志 / 语义向量（Schema v12） ------------------------------

  getRoleLivingState(roleId: string): CloudRoleLivingStateRecord | null {
    if (this.closed) return null
    const row = this.stmts.getRoleLivingState.get(roleId) as unknown as RoleLivingStateDbRow | undefined
    return row ? rowToLivingState(row) : null
  }

  upsertRoleLivingState(record: CloudRoleLivingStateRecord): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.upsertRoleLivingState.run(
        record.roleId,
        record.summary.trim().slice(0, 600),
        record.moodHint.trim().slice(0, 80),
        JSON.stringify(record.openThreads.slice(0, 8)),
        record.lastExtractedEntryId ?? null,
        record.updatedAt
      )
    })
  }

  deleteRoleLivingState(roleId: string): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.deleteRoleLivingState.run(roleId)
    })
  }

  listRoleDiaryEntries(roleId: string, limit = 30): CloudRoleDiaryRecord[] {
    if (this.closed) return []
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows = this.stmts.listRoleDiaryEntries.all(roleId, clamped) as unknown as RoleDiaryDbRow[]
    return rows.map(rowToDiaryRecord)
  }

  getRoleDiaryByDate(roleId: string, dateKey: string): CloudRoleDiaryRecord | null {
    if (this.closed) return null
    const row = this.stmts.getRoleDiaryByDate.get(roleId, dateKey) as unknown as RoleDiaryDbRow | undefined
    return row ? rowToDiaryRecord(row) : null
  }

  upsertRoleDiaryEntry(entry: CloudRoleDiaryRecord): CloudRoleDiaryRecord {
    return this.runTransaction(() => {
      this.stmts.upsertRoleDiaryEntry.run(
        entry.id,
        entry.roleId,
        entry.dateKey,
        entry.content.trim().slice(0, 4000),
        entry.mood ? entry.mood.trim().slice(0, 80) : null,
        entry.createdAt,
        entry.updatedAt
      )
      return this.getRoleDiaryByDate(entry.roleId, entry.dateKey) ?? entry
    })
  }

  deleteRoleDiaryEntry(id: string, roleId?: string): boolean {
    if (this.closed) return false
    return this.runTransaction(() => {
      const info = roleId
        ? this.stmts.deleteRoleDiaryEntryForRole.run(id, roleId)
        : this.stmts.deleteRoleDiaryEntry.run(id)
      return Number(info.changes) > 0
    })
  }

  appendProactiveLog(log: CloudProactiveLogRecord): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.insertProactiveLog.run(
        log.id,
        log.roleId,
        log.at,
        log.status,
        log.trigger ?? null,
        log.reason.slice(0, 300),
        log.preview ? log.preview.slice(0, 200) : null
      )
      // sent 与非 sent 分桶裁剪，防止高频 suppressed/skipped 心跳挤掉 sent 记录并破坏无回复退避护栏
      if (log.status === 'sent') {
        this.stmts.pruneProactiveSentLogs.run(log.roleId, log.roleId, MAX_PROACTIVE_LOGS_PER_ROLE)
      } else {
        this.stmts.pruneProactiveOtherLogs.run(log.roleId, log.roleId, MAX_PROACTIVE_LOGS_PER_ROLE)
      }
    })
  }

  listProactiveLogs(roleId: string, limit = 30): CloudProactiveLogRecord[] {
    if (this.closed) return []
    const clamped = Math.max(1, Math.min(MAX_PROACTIVE_LOGS_PER_ROLE, Math.floor(limit)))
    const rows = this.stmts.listProactiveLogs.all(roleId, clamped) as unknown as ProactiveLogDbRow[]
    return rows.map(rowToProactiveLog)
  }

  countProactiveSentSince(roleId: string, sinceMs: number): number {
    if (this.closed) return 0
    const row = this.stmts.countProactiveSentSince.get(roleId, sinceMs) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  listRecentProactiveSent(roleId: string, limit = 5): CloudProactiveLogRecord[] {
    if (this.closed) return []
    const clamped = Math.max(1, Math.min(20, Math.floor(limit)))
    const rows = this.stmts.listRecentProactiveSent.all(roleId, clamped) as unknown as ProactiveLogDbRow[]
    return rows.map(rowToProactiveLog)
  }

  listMemoryEmbeddingsByModel(model: string): CloudMemoryEmbeddingRow[] {
    if (this.closed) return []
    const cached = this.embeddingCache.get(model)
    if (cached) return cached
    const rows = this.stmts.listMemoryEmbeddingsByModel.all(model) as unknown as MemoryEmbeddingDbRow[]
    const mapped = rows.map((row) => ({
      memoryId: row.memory_id,
      model: row.model,
      vector: bufferToFloat32(row.vector),
      updatedAt: row.updated_at,
    }))
    // 仅缓存当前活跃 1–2 个模型，防切换多次占用内存
    if (this.embeddingCache.size >= 2) {
      this.embeddingCache.clear()
    }
    this.embeddingCache.set(model, mapped)
    return mapped
  }

  countMemoryEmbeddingsByModel(model: string): number {
    if (this.closed) return 0
    const row = this.stmts.countMemoryEmbeddingsByModel.get(model) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  setMemoryEmbedding(memoryId: string, vector: Float32Array, model: string, updatedAt = Date.now()): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.upsertMemoryEmbedding.run(memoryId, model, float32ToBuffer(vector), updatedAt)
      this.embeddingCache.clear()
    })
  }

  /** 批量事务写入一批向量，减少单条循环写盘与事务开销 */
  setMemoryEmbeddingsBatch(
    entries: ReadonlyArray<{ memoryId: string; vector: Float32Array; model: string; updatedAt: number }>
  ): void {
    if (this.closed || entries.length === 0) return
    this.runTransaction(() => {
      for (const entry of entries) {
        this.stmts.upsertMemoryEmbedding.run(
          entry.memoryId,
          entry.model,
          float32ToBuffer(entry.vector),
          entry.updatedAt
        )
      }
      this.embeddingCache.clear()
    })
  }

  clearMemoryEmbedding(memoryId: string): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.deleteMemoryEmbedding.run(memoryId)
      this.embeddingCache.clear()
    })
  }

  listMemoryIdsMissingEmbedding(model: string, limit = 32): string[] {
    if (this.closed) return []
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows = this.stmts.listMemoryIdsMissingEmbedding.all(model, clamped) as Array<{ id: string }>
    return rows.map((r) => r.id)
  }

  getEmbeddingConfig(): CloudEmbeddingConfigRecord | null {
    return this.readKv<CloudEmbeddingConfigRecord | null>(KV_EMBEDDING_CONFIG, null)
  }

  saveEmbeddingConfig(config: CloudEmbeddingConfigRecord): void {
    this.runTransaction(() => {
      this.upsertKv(KV_EMBEDDING_CONFIG, config)
    })
  }

  getRoleLastUserMessageAt(roleId: string): number | null {
    const map = this.readKv<Record<string, number>>(KV_ROLE_LAST_USER_MSG_AT, {})
    const value = map[roleId]
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
  }

  setRoleLastUserMessageAt(
    roleId: string,
    at: number | null,
    options?: { force?: boolean }
  ): void {
    if (this.closed) return
    if (at !== null && (!Number.isFinite(at) || at <= 0)) return
    this.runTransaction(() => {
      const map = this.readKv<Record<string, number>>(KV_ROLE_LAST_USER_MSG_AT, {})
      if (at === null) {
        if (!options?.force || !(roleId in map)) return
        delete map[roleId]
        this.upsertKv(KV_ROLE_LAST_USER_MSG_AT, map)
        return
      }
      const prev = map[roleId] ?? 0
      if (!options?.force && at <= prev) return
      map[roleId] = Math.floor(at)
      this.upsertKv(KV_ROLE_LAST_USER_MSG_AT, map)
    })
  }

  updateAttachmentExtractedText(id: string, extractedText: string | null): void {
    if (this.closed) return
    this.runTransaction(() => {
      this.stmts.updateAttachmentExtractedText.run(extractedText, id)
    })
  }

  getVoiceConfig(): CloudVoiceConfigRecord | null {
    return this.readKv<CloudVoiceConfigRecord | null>(KV_VOICE_CONFIG, null)
  }

  saveVoiceConfig(config: CloudVoiceConfigRecord): void {
    this.runTransaction(() => {
      this.upsertKv(KV_VOICE_CONFIG, config)
    })
  }

  listReactionsByRole(roleId: string): CloudMessageReactionRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listReactionsByRole.all(roleId) as Array<{
      role_id: string
      message_id: string
      reaction_key: string
      created_at: number
    }>
    return rows.map((row) => ({
      roleId: row.role_id,
      messageId: row.message_id,
      reactionKey: row.reaction_key,
      createdAt: Number(row.created_at),
    }))
  }

  listReactionsForMessage(roleId: string, messageId: string): string[] {
    if (this.closed) return []
    const rows = this.stmts.listReactionsForMessage.all(roleId, messageId) as Array<{
      reaction_key: string
    }>
    return rows.map((row) => row.reaction_key)
  }

  addMessageReaction(
    roleId: string,
    messageId: string,
    reactionKey: string,
    now = Date.now()
  ): string[] {
    if (this.closed) return []
    return this.runTransaction(() => {
      this.stmts.insertMessageReaction.run(roleId, messageId, reactionKey, now)
      return this.listReactionsForMessage(roleId, messageId)
    })
  }

  removeMessageReaction(roleId: string, messageId: string, reactionKey: string): string[] {
    if (this.closed) return []
    return this.runTransaction(() => {
      this.stmts.deleteMessageReaction.run(roleId, messageId, reactionKey)
      return this.listReactionsForMessage(roleId, messageId)
    })
  }

  listRoleReadStates(): CloudRoleReadStateRecord[] {
    if (this.closed) return []
    const rows = this.stmts.listRoleReadStates.all() as unknown as RoleReadStateDbRow[]
    return rows.map((row) => ({
      roleId: row.role_id,
      lastReadSeq: Number(row.last_read_seq ?? 0),
      lastReadAt: Number(row.last_read_at ?? 0),
    }))
  }

  getRoleReadState(roleId: string): CloudRoleReadStateRecord {
    if (this.closed) return { roleId, lastReadSeq: 0, lastReadAt: 0 }
    const row = this.stmts.getRoleReadState.get(roleId) as unknown as RoleReadStateDbRow | undefined
    return row
      ? {
          roleId: row.role_id,
          lastReadSeq: Number(row.last_read_seq ?? 0),
          lastReadAt: Number(row.last_read_at ?? 0),
        }
      : { roleId, lastReadSeq: 0, lastReadAt: 0 }
  }

  setRoleReadState(roleId: string, lastReadSeq: number, lastReadAt: number): void {
    if (this.closed) return
    const normalizedSeq = Math.max(0, Math.floor(lastReadSeq))
    this.runTransaction(() => {
      this.stmts.upsertRoleReadState.run(roleId, normalizedSeq, lastReadAt)
    })
  }

  // ------------------------------ 客户端离线游标（F-51） ------------------------------

  getLastClientLeftAt(): number | null {
    return this.readKv<ClientStateFile>(KV_CLIENT_STATE, { lastClientLeftAt: null }).lastClientLeftAt
  }

  async setLastClientLeftAt(at: number | null): Promise<void> {
    this.runTransaction(() => {
      const current = this.readKv<ClientStateFile>(KV_CLIENT_STATE, { lastClientLeftAt: null })
      if (current.lastClientLeftAt === at) return
      const next: ClientStateFile = { ...current, lastClientLeftAt: at }
      this.upsertKv(KV_CLIENT_STATE, next)
    })
  }

  getReadState(): { lastReadSeq: number; lastReadAt: number | null } {
    const state = this.readKv<ClientStateFile>(KV_CLIENT_STATE, { lastClientLeftAt: null })
    return {
      lastReadSeq:
        typeof state.lastReadSeq === 'number' &&
        Number.isFinite(state.lastReadSeq) &&
        state.lastReadSeq > 0
          ? Math.floor(state.lastReadSeq)
          : 0,
      lastReadAt:
        typeof state.lastReadAt === 'number' && Number.isFinite(state.lastReadAt)
          ? state.lastReadAt
          : null,
    }
  }

  async setReadState(lastReadSeq: number, lastReadAt: number): Promise<void> {
    const normalizedSeq = Math.max(0, Math.floor(lastReadSeq))
    this.runTransaction(() => {
      const current = this.readKv<ClientStateFile>(KV_CLIENT_STATE, { lastClientLeftAt: null })
      const next: ClientStateFile = {
        ...current,
        lastReadSeq: normalizedSeq,
        lastReadAt,
      }
      this.upsertKv(KV_CLIENT_STATE, next)
    })
  }

  /** 周期性维护：WAL 被动检查点 + 查询优化器统计刷新（不锁表阻塞请求） */
  maintain(): void {
    if (this.closed) return
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
      this.db.exec('PRAGMA optimize')
    } catch {
      // ignore transient busy error during periodic maintenance
    }
  }

  /** 退出流程用：主动触发 WAL checkpoint 确保变更落主库文件 */
  async flush(): Promise<void> {
    if (this.closed) return
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    } catch {
      // ignore checkpoint failure on shutdown
    }
  }

  /** 关闭 SQLite 句柄（幂等；必须先 checkpoint 再关闭以释放 WAL/SHM 文件锁） */
  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // ignore
    }
    try {
      this.db.close()
    } catch {
      // ignore
    }
  }
}
