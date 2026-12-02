/**
 * 云端持久记忆、留存文档与梦境记录存储（F-39 / F-41 / F-42 / C-03a / D9）。
 *
 * 持久化分层：
 * - 结构化记忆与梦境记录统一落入 `cloud.db`（`memories` / `dreams` 表，事务化写入）；
 *   首次升级若检测到历史 `${dataDir}/memory/memories.json` 或 `dreams.json` 且库表为空，
 *   自动在单个事务内导入 `cloud.db` 并将旧 JSON 重命名为 `.migrated`；
 *   单测未传 `CloudStore` 时保留轻量独立 JSON 回退，避免泄漏未关闭 SQLite 句柄。
 * - `AGENTS.md` / `SOUL.md` 保持为 `${dataDir}/memory/` 下可直接编辑的白名单 Markdown 文件。
 *
 * 两条硬约束：
 * 1. `source === 'manual'` 的手工记忆永远优先：自动抽取与梦境整理绝不覆盖或删除它；
 * 2. 文档读写只接受 `CLOUD_DOC_WHITELIST` 里的固定文件名，拒绝任何路径穿越或额外文件名。
 */

import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { readJsonAsyncWithBackup, writeJsonAtomicAsync } from 'pi-bridge/atomic-json'
import type { CloudStore } from '../store/store.js'

export const CLOUD_MEMORY_KINDS = [
  'fact',
  'preference',
  'project',
  'decision',
  'todo',
  'episode',
  'milestone',
  'boundary',
  'relationship',
] as const
export type CloudMemoryKind = (typeof CLOUD_MEMORY_KINDS)[number]
export type CloudMemorySource = 'auto' | 'dream' | 'manual'

export const CLOUD_DOC_WHITELIST = ['AGENTS.md', 'SOUL.md', 'USER.md'] as const
export type CloudDocName = (typeof CLOUD_DOC_WHITELIST)[number]

export const CLOUD_DOC_MAX_BYTES = 64 * 1024
export const MAX_MEMORIES_PER_SCOPE = 500
export const MAX_MEMORIES_TOTAL = 5_000
const MAX_DREAMS = 50
const MAX_CONTENT_LEN = 600

export interface CloudMemoryItem {
  id: string
  kind: CloudMemoryKind
  content: string
  tags: string[]
  source: CloudMemorySource
  pinned: boolean
  /** 作用域：`null` 或缺省表示全局共享记忆，非空表示归属特定角色的私有记忆 */
  roleId?: string | null
  /** 事件发生或目标纪念日/日程的时间戳（ms，可选） */
  eventAt?: number | null
  /** 临时近况自动衰减失效时间戳（ms，可选；如感冒/出差） */
  expiresAt?: number | null
  /** 记忆重要度权重（0.5–2.0，默认 1.0） */
  salience?: number
  createdAt: number
  updatedAt: number
}

export interface CloudDreamRecord {
  id: string
  at: number
  trigger: 'idle' | 'manual'
  summary: string
  added: number
  merged: number
  removed: number
}

export interface CloudDocView {
  name: CloudDocName
  content: string
  exists: boolean
  updatedAt: number | null
}

interface MemoriesFile {
  items: CloudMemoryItem[]
}

interface DreamsFile {
  dreams: CloudDreamRecord[]
}

export function isWhitelistedDocName(name: string): name is CloudDocName {
  return (CLOUD_DOC_WHITELIST as readonly string[]).includes(name)
}

export function normalizeMemoryKind(value: unknown): CloudMemoryKind {
  return typeof value === 'string' && (CLOUD_MEMORY_KINDS as readonly string[]).includes(value)
    ? (value as CloudMemoryKind)
    : 'fact'
}

function normalizeMemorySource(value: unknown): CloudMemorySource {
  return value === 'auto' || value === 'dream' || value === 'manual' ? value : 'manual'
}

function normalizeTags(raw: unknown): string[] {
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
    if (out.length >= 8) break
  }
  return out
}

function normalizeOptionalTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return null
}

function normalizeSalience(value: unknown, fallback = 1.0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0.5, Math.min(2.0, Math.round(value * 100) / 100))
  }
  return fallback
}

function normalizeTextKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s"'`.,，。!！?？:：;；\-—_/\\()（）[\]【】]+/g, '')
    .trim()
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

async function renameToMigrated(sourcePath: string): Promise<void> {
  const destPath = `${sourcePath}.migrated`
  try {
    await fs.rename(sourcePath, destPath)
  } catch {
    // Windows 上目标已存在时回退先删后改名
    try {
      await fs.unlink(destPath).catch(() => undefined)
      await fs.rename(sourcePath, destPath)
    } catch {
      // ignore best-effort rename failure
    }
  }
}

function sanitizeLegacyMemories(rawItems: unknown[]): CloudMemoryItem[] {
  const out: CloudMemoryItem[] = []
  const now = Date.now()
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const content = typeof rec.content === 'string' ? rec.content.trim().slice(0, MAX_CONTENT_LEN) : ''
    if (!content) continue
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : `mem-${randomBytes(4).toString('hex')}`
    const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : now
    const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : createdAt
    out.push({
      id,
      kind: normalizeMemoryKind(rec.kind),
      content,
      tags: normalizeTags(rec.tags),
      source: normalizeMemorySource(rec.source),
      pinned: Boolean(rec.pinned),
      createdAt,
      updatedAt,
    })
  }
  return trimMemories(out, MAX_MEMORIES_PER_SCOPE, MAX_MEMORIES_TOTAL)
}

function sanitizeLegacyDreams(rawDreams: unknown[]): CloudDreamRecord[] {
  const out: CloudDreamRecord[] = []
  const now = Date.now()
  for (const raw of rawDreams) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : `dream-${randomBytes(4).toString('hex')}`
    out.push({
      id,
      at: typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : now,
      trigger: rec.trigger === 'idle' ? 'idle' : 'manual',
      summary: typeof rec.summary === 'string' ? rec.summary.slice(0, 400) : '',
      added: typeof rec.added === 'number' && Number.isFinite(rec.added) ? rec.added : 0,
      merged: typeof rec.merged === 'number' && Number.isFinite(rec.merged) ? rec.merged : 0,
      removed: typeof rec.removed === 'number' && Number.isFinite(rec.removed) ? rec.removed : 0,
    })
  }
  return out.sort((a, b) => b.at - a.at).slice(0, MAX_DREAMS)
}

const fileWriteLocks = new Map<string, Promise<void>>()

/** 按规范路径串行化磁盘文档写入，防止 CloudMemoryStore.writeDoc 与 role-files.ts 反向并发覆写 SOUL.md */
export async function withCloudFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath).toLowerCase()
  const prev = fileWriteLocks.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const settled = next.then(
    () => undefined,
    () => undefined
  )
  fileWriteLocks.set(key, settled)
  try {
    return await next
  } finally {
    if (fileWriteLocks.get(key) === settled) {
      fileWriteLocks.delete(key)
    }
  }
}

export class CloudMemoryStore {
  private readonly dir: string
  private readonly memoriesPath: string
  private readonly dreamsPath: string
  private readonly cloudStore?: CloudStore
  private memories: CloudMemoryItem[]
  private dreams: CloudDreamRecord[]
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly docCache = new Map<
    CloudDocName,
    { mtimeMs: number; size: number; view: CloudDocView }
  >()

  private constructor(
    dir: string,
    memories: CloudMemoryItem[],
    dreams: CloudDreamRecord[],
    cloudStore?: CloudStore
  ) {
    this.dir = dir
    this.memoriesPath = path.join(dir, 'memories.json')
    this.dreamsPath = path.join(dir, 'dreams.json')
    this.memories = memories
    this.dreams = dreams
    this.cloudStore = cloudStore
  }

  static async open(dataDir: string, cloudStore?: CloudStore): Promise<CloudMemoryStore> {
    const dir = path.join(dataDir, 'memory')
    await fs.mkdir(dir, { recursive: true })
    const memoriesPath = path.join(dir, 'memories.json')
    const dreamsPath = path.join(dir, 'dreams.json')

    if (cloudStore) {
      // 首次从旧 JSON 升级：仅当目标 SQLite 表为空且旧文件存在时导入并重命名为 `.migrated`
      const [hasLegacyMem, hasLegacyDream] = await Promise.all([
        fileExists(memoriesPath),
        fileExists(dreamsPath),
      ])
      if (hasLegacyMem && cloudStore.countMemories() === 0) {
        const memRead = await readJsonAsyncWithBackup<MemoriesFile>(memoriesPath)
        const legacyItems = Array.isArray(memRead.data?.items)
          ? sanitizeLegacyMemories(memRead.data.items)
          : []
        cloudStore.replaceMemories(legacyItems)
        await renameToMigrated(memoriesPath)
      }
      if (hasLegacyDream && cloudStore.countDreams() === 0) {
        const dreamRead = await readJsonAsyncWithBackup<DreamsFile>(dreamsPath)
        const legacyDreams = Array.isArray(dreamRead.data?.dreams)
          ? sanitizeLegacyDreams(dreamRead.data.dreams)
          : []
        cloudStore.importDreams(legacyDreams, MAX_DREAMS)
        await renameToMigrated(dreamsPath)
      }
      return new CloudMemoryStore(dir, [], [], cloudStore)
    }

    // 独立回退模式（供无 CloudStore 的纯单测使用）
    const memRead = await readJsonAsyncWithBackup<MemoriesFile>(memoriesPath)
    const dreamRead = await readJsonAsyncWithBackup<DreamsFile>(dreamsPath)
    const memories = Array.isArray(memRead.data?.items) ? memRead.data.items : []
    const dreams = Array.isArray(dreamRead.data?.dreams) ? dreamRead.data.dreams : []
    return new CloudMemoryStore(dir, memories, dreams)
  }

  private enqueueWrite(fn: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.catch(() => undefined)
    return next
  }

  async flush(): Promise<void> {
    await this.writeQueue
  }

  // ------------------------------ 结构化记忆 ------------------------------

  listMemories(options?: {
    roleId?: string
    scope?: 'all' | 'global' | 'role' | 'global_plus_role'
  }): CloudMemoryItem[] {
    if (this.cloudStore) {
      const scope = options?.scope ?? 'all'
      if (scope === 'all') return this.cloudStore.listMemories()
      if (typeof this.cloudStore.listMemoriesByScope === 'function') {
        if (scope === 'role' && !options?.roleId?.trim()) return []
        return this.cloudStore.listMemoriesByScope(scope, options?.roleId)
      }
      const all = this.cloudStore.listMemories()
      if (scope === 'global') return all.filter((item) => !item.roleId)
      const targetRole = options?.roleId?.trim() || ''
      if (scope === 'role') return targetRole ? all.filter((item) => item.roleId === targetRole) : []
      return all.filter((item) => !item.roleId || (targetRole && item.roleId === targetRole))
    }
    const all = [...this.memories].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
    const scope = options?.scope ?? 'all'
    if (scope === 'all') return all
    if (scope === 'global') return all.filter((item) => !item.roleId)
    const targetRole = options?.roleId?.trim() || ''
    if (scope === 'role') {
      return targetRole ? all.filter((item) => item.roleId === targetRole) : []
    }
    return all.filter((item) => !item.roleId || (targetRole && item.roleId === targetRole))
  }

  findMemory(id: string): CloudMemoryItem | undefined {
    if (this.cloudStore) return this.cloudStore.findMemory(id)
    return this.memories.find((item) => item.id === id)
  }

  hasAutoMemoryUpdatedAfter(sinceMs: number): boolean {
    if (this.cloudStore) return this.cloudStore.hasAutoMemoryUpdatedAfter(sinceMs)
    return this.memories.some(
      (item) => item.source === 'auto' && !item.pinned && item.updatedAt > sinceMs
    )
  }

  async addMemory(input: {
    kind?: unknown
    content: string
    tags?: unknown
    source?: CloudMemorySource
    pinned?: boolean
    roleId?: string | null
    eventAt?: number | string | null
    expiresAt?: number | string | null
    salience?: number
    now?: number
  }): Promise<CloudMemoryItem> {
    const content = input.content.trim().slice(0, MAX_CONTENT_LEN)
    if (!content) throw new Error('Memory content cannot be empty')
    const now = input.now ?? Date.now()
    const normalizedRoleId =
      typeof input.roleId === 'string' && input.roleId.trim() ? input.roleId.trim() : null
    const eventAt = normalizeOptionalTimestamp(input.eventAt)
    const expiresAt = normalizeOptionalTimestamp(input.expiresAt)
    const salience = normalizeSalience(input.salience, 1.0)
    const item: CloudMemoryItem = {
      id: `mem-${randomBytes(4).toString('hex')}`,
      kind: normalizeMemoryKind(input.kind),
      content,
      tags: normalizeTags(input.tags),
      source: input.source ?? 'manual',
      pinned: Boolean(input.pinned),
      ...(normalizedRoleId ? { roleId: normalizedRoleId } : { roleId: null }),
      ...(eventAt !== null ? { eventAt } : {}),
      ...(expiresAt !== null ? { expiresAt } : {}),
      salience,
      createdAt: now,
      updatedAt: now,
    }
    if (this.cloudStore) {
      this.cloudStore.applyMemoryDelta({
        upserts: [item],
        touchedScopes: [normalizedRoleId],
        maxPerScope: MAX_MEMORIES_PER_SCOPE,
        maxTotal: MAX_MEMORIES_TOTAL,
      })
      return item
    }
    return this.mutateJsonMemories((current) => ({
      next: trimMemories([item, ...current], MAX_MEMORIES_PER_SCOPE, MAX_MEMORIES_TOTAL),
      result: item,
    }))
  }

  /** 用户手工编辑记忆时自动提升为 source='manual'，避免后续被自动抽取或梦境覆盖（F-39） */
  async updateMemory(
    id: string,
    patch: {
      kind?: unknown
      content?: string
      tags?: unknown
      pinned?: boolean
      roleId?: string | null
      eventAt?: number | string | null
      expiresAt?: number | string | null
      salience?: number
    },
    now = Date.now()
  ): Promise<CloudMemoryItem | null> {
    const buildUpdated = (current: CloudMemoryItem): { updated: CloudMemoryItem; contentChanged: boolean } => {
      const nextContent =
        typeof patch.content === 'string'
          ? patch.content.trim().slice(0, MAX_CONTENT_LEN)
          : current.content
      if (!nextContent) throw new Error('Memory content cannot be empty')
      const nextRoleId =
        patch.roleId === undefined
          ? (current.roleId ?? null)
          : typeof patch.roleId === 'string' && patch.roleId.trim()
            ? patch.roleId.trim()
            : null
      const nextEventAt =
        patch.eventAt === undefined ? (current.eventAt ?? null) : normalizeOptionalTimestamp(patch.eventAt)
      const nextExpiresAt =
        patch.expiresAt === undefined
          ? (current.expiresAt ?? null)
          : normalizeOptionalTimestamp(patch.expiresAt)
      const nextSalience =
        patch.salience === undefined
          ? (current.salience ?? 1.0)
          : normalizeSalience(patch.salience, current.salience ?? 1.0)
      const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : current.tags
      const tagsChanged =
        nextTags.length !== current.tags.length ||
        nextTags.some((tag, idx) => tag !== current.tags[idx])
      const updated: CloudMemoryItem = {
        ...current,
        kind: patch.kind !== undefined ? normalizeMemoryKind(patch.kind) : current.kind,
        content: nextContent,
        tags: nextTags,
        pinned: typeof patch.pinned === 'boolean' ? patch.pinned : current.pinned,
        roleId: nextRoleId,
        eventAt: nextEventAt,
        expiresAt: nextExpiresAt,
        salience: nextSalience,
        source: 'manual',
        updatedAt: now,
      }
      return { updated, contentChanged: nextContent !== current.content || tagsChanged }
    }

    if (this.cloudStore) {
      const dbStore = this.cloudStore
      let contentChanged = false
      const updated = dbStore.runTransaction(() => {
        const current = dbStore.findMemory(id)
        if (!current) return null
        const built = buildUpdated(current)
        contentChanged = built.contentChanged
        if ((built.updated.roleId ?? null) !== (current.roleId ?? null)) {
          dbStore.applyMemoryDelta({
            upserts: [built.updated],
            touchedScopes: [built.updated.roleId ?? null],
            maxPerScope: MAX_MEMORIES_PER_SCOPE,
            maxTotal: MAX_MEMORIES_TOTAL,
          })
        } else {
          dbStore.upsertMemory(built.updated)
        }
        return built.updated
      })
      if (contentChanged && updated) {
        dbStore.clearMemoryEmbedding?.(id)
      }
      return updated
    }

    return this.mutateJsonMemories((items) => {
      const index = items.findIndex((item) => item.id === id)
      if (index < 0) return { next: items, result: null, changed: false }
      const { updated } = buildUpdated(items[index]!)
      return {
        next: items.map((item, idx) => (idx === index ? updated : item)),
        result: updated,
      }
    })
  }

  async deleteMemory(id: string): Promise<boolean> {
    if (this.cloudStore) {
      return this.cloudStore.deleteMemoryRow(id)
    }
    return this.mutateJsonMemories((items) => {
      const next = items.filter((item) => item.id !== id)
      const changed = next.length !== items.length
      return { next, result: changed, changed }
    })
  }

  async deleteRoleMemories(roleId: string): Promise<number> {
    if (this.cloudStore) {
      return this.cloudStore.deleteMemoriesByRole(roleId)
    }
    return this.mutateJsonMemories((items) => {
      const next = items.filter((item) => item.roleId !== roleId)
      const removed = items.length - next.length
      return { next, result: removed, changed: removed > 0 }
    })
  }

  /** 删除角色但保留记忆时，将该角色私有记忆提升为全局共享（roleId = null），避免成为孤儿记录 */
  async migrateRoleMemoriesToGlobal(roleId: string): Promise<number> {
    if (this.cloudStore) {
      return this.cloudStore.migrateMemoriesByRoleToGlobal(roleId)
    }
    return this.mutateJsonMemories((items) => {
      let migrated = 0
      const next = items.map((item) => {
        if (item.roleId !== roleId) return item
        migrated += 1
        return { ...item, roleId: null }
      })
      return { next, result: migrated, changed: migrated > 0 }
    })
  }

  /**
   * 合并自动抽取候选条目（压缩前调用）：
   * - 按作用域 + 归一化文本去重；
   * - 绝不覆盖或删除 `source === 'manual'` 的手工条目；
   * - 超出上限时优先淘汰最旧的非置顶自动条目。
   */
  async mergeAutoMemories(
    candidates: Array<{
      kind?: unknown
      content?: unknown
      tags?: unknown
      eventAt?: unknown
      expiresAt?: unknown
      salience?: unknown
    }>,
    source: 'auto' | 'dream' = 'auto',
    now = Date.now(),
    roleId: string | null = null,
    dedupeScope: 'global' | 'role' | 'global_plus_role' = 'global_plus_role'
  ): Promise<CloudMemoryItem[]> {
    const normalizedRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : null
    const computeAdded = (items: CloudMemoryItem[]): CloudMemoryItem[] => {
      const existingKeys = new Set(
        items
          .filter((item) => {
            if (dedupeScope === 'role') return (item.roleId ?? null) === normalizedRoleId
            if (dedupeScope === 'global') return !item.roleId
            return (item.roleId ?? null) === normalizedRoleId || !item.roleId
          })
          .map((item) => normalizeTextKey(item.content))
      )
      const added: CloudMemoryItem[] = []
      for (const candidate of candidates) {
        if (typeof candidate.content !== 'string') continue
        const content = candidate.content.trim().slice(0, MAX_CONTENT_LEN)
        const key = normalizeTextKey(content)
        if (!key || key.length < 4 || existingKeys.has(key)) continue
        existingKeys.add(key)
        const eventAt = normalizeOptionalTimestamp(candidate.eventAt)
        const expiresAt = normalizeOptionalTimestamp(candidate.expiresAt)
        const salience = normalizeSalience(candidate.salience, 1.0)
        added.push({
          id: `mem-${randomBytes(4).toString('hex')}`,
          kind: normalizeMemoryKind(candidate.kind),
          content,
          tags: normalizeTags(candidate.tags),
          source,
          pinned: false,
          roleId: normalizedRoleId,
          ...(eventAt !== null ? { eventAt } : {}),
          ...(expiresAt !== null ? { expiresAt } : {}),
          salience,
          createdAt: now,
          updatedAt: now,
        })
      }
      return added
    }

    if (this.cloudStore) {
      const dbStore = this.cloudStore
      return dbStore.runTransaction(() => {
        const added = computeAdded(dbStore.listMemories())
        if (added.length === 0) return []
        dbStore.applyMemoryDelta({
          upserts: added,
          touchedScopes: [normalizedRoleId],
          maxPerScope: MAX_MEMORIES_PER_SCOPE,
          maxTotal: MAX_MEMORIES_TOTAL,
        })
        return added
      })
    }

    return this.mutateJsonMemories((items) => {
      const added = computeAdded(items)
      if (added.length === 0) return { next: items, result: [], changed: false }
      return {
        next: trimMemories([...added, ...items], MAX_MEMORIES_PER_SCOPE, MAX_MEMORIES_TOTAL),
        result: added,
      }
    })
  }

  /**
   * 应用梦境整理结果：硬保护所有 `source === 'manual'` 与 `pinned === true` 条目，
   * 且严格限制在同一作用域（全局或单角色）内整理，绝不跨角色误合并。
   */
  async applyDreamConsolidation(
    input: {
      removeIds: string[]
      upsert: Array<{
        kind?: unknown
        content?: unknown
        tags?: unknown
        eventAt?: unknown
        expiresAt?: unknown
        salience?: unknown
      }>
    },
    now = Date.now(),
    scopeRoleId: string | null = null
  ): Promise<{ added: number; removed: number }> {
    return this.applyMultiScopeDreamConsolidation(
      [{ scopeRoleId, removeIds: input.removeIds, upsert: input.upsert }],
      now
    )
  }

  /** 单事务批量提交多作用域梦境整理，避免部分作用域落盘后中途失败产生半成品 */
  async applyMultiScopeDreamConsolidation(
    batches: Array<{
      scopeRoleId: string | null
      removeIds: string[]
      upsert: Array<{
        kind?: unknown
        content?: unknown
        tags?: unknown
        eventAt?: unknown
        expiresAt?: unknown
        salience?: unknown
      }>
    }>,
    now = Date.now()
  ): Promise<{ added: number; removed: number }> {
    if (batches.length === 0) return { added: 0, removed: 0 }

    const computeBatches = (items: CloudMemoryItem[]) => {
      let working = items
      const allDeleteIds: string[] = []
      const allAdded: CloudMemoryItem[] = []
      const touchedScopes: Array<string | null> = []

      for (const batch of batches) {
        const normalizedScope =
          typeof batch.scopeRoleId === 'string' && batch.scopeRoleId.trim()
            ? batch.scopeRoleId.trim()
            : null
        const removable = new Set(
          working
            .filter(
              (item) =>
                item.source !== 'manual' &&
                !item.pinned &&
                (item.roleId ?? null) === normalizedScope
            )
            .map((item) => item.id)
        )
        const toRemove = new Set(batch.removeIds.filter((id) => removable.has(id)))
        const kept = toRemove.size > 0 ? working.filter((item) => !toRemove.has(item.id)) : working
        for (const id of toRemove) allDeleteIds.push(id)

        const existingKeys = new Set(
          kept
            .filter((item) => (item.roleId ?? null) === normalizedScope)
            .map((item) => normalizeTextKey(item.content))
        )
        const added: CloudMemoryItem[] = []
        for (const candidate of batch.upsert) {
          if (typeof candidate.content !== 'string') continue
          const content = candidate.content.trim().slice(0, MAX_CONTENT_LEN)
          const key = normalizeTextKey(content)
          if (!key || key.length < 4 || existingKeys.has(key)) continue
          existingKeys.add(key)
          const eventAt = normalizeOptionalTimestamp(candidate.eventAt)
          const expiresAt = normalizeOptionalTimestamp(candidate.expiresAt)
          const salience = normalizeSalience(candidate.salience, 1.0)
          added.push({
            id: `mem-${randomBytes(4).toString('hex')}`,
            kind: normalizeMemoryKind(candidate.kind),
            content,
            tags: normalizeTags(candidate.tags),
            source: 'dream',
            pinned: false,
            roleId: normalizedScope,
            ...(eventAt !== null ? { eventAt } : {}),
            ...(expiresAt !== null ? { expiresAt } : {}),
            salience,
            createdAt: now,
            updatedAt: now,
          })
        }
        allAdded.push(...added)
        if (added.length > 0) touchedScopes.push(normalizedScope)
        if (toRemove.size > 0 || added.length > 0) {
          working = [...added, ...kept]
        }
      }
      return { working, allDeleteIds, allAdded, touchedScopes }
    }

    if (this.cloudStore) {
      const dbStore = this.cloudStore
      return dbStore.runTransaction(() => {
        const { allDeleteIds, allAdded, touchedScopes } = computeBatches(dbStore.listMemories())
        if (allDeleteIds.length > 0 || allAdded.length > 0) {
          dbStore.applyMemoryDelta({
            deleteIds: allDeleteIds,
            upserts: allAdded,
            touchedScopes,
            maxPerScope: MAX_MEMORIES_PER_SCOPE,
            maxTotal: MAX_MEMORIES_TOTAL,
          })
        }
        return { added: allAdded.length, removed: allDeleteIds.length }
      })
    }

    return this.mutateJsonMemories((items) => {
      const { working, allDeleteIds, allAdded } = computeBatches(items)
      const changed = allDeleteIds.length > 0 || allAdded.length > 0
      const next = changed
        ? trimMemories(working, MAX_MEMORIES_PER_SCOPE, MAX_MEMORIES_TOTAL)
        : items
      return { next, result: { added: allAdded.length, removed: allDeleteIds.length }, changed }
    })
  }

  /** 独立 JSON 回退模式下串行写锁内原子写盘 */
  private async mutateJsonMemories<R>(
    fn: (current: CloudMemoryItem[]) => { next: CloudMemoryItem[]; result: R; changed?: boolean }
  ): Promise<R> {
    let outcome!: R
    await this.enqueueWrite(async () => {
      const { next, result, changed = true } = fn(this.memories)
      outcome = result
      if (!changed) return
      const snapshot: MemoriesFile = { items: [...next] }
      await writeJsonAtomicAsync(this.memoriesPath, snapshot)
      this.memories = next
    })
    return outcome
  }

  // ------------------------------ 梦境记录 ------------------------------

  listDreams(): CloudDreamRecord[] {
    if (this.cloudStore) return this.cloudStore.listDreams()
    return [...this.dreams].sort((a, b) => b.at - a.at)
  }

  lastDreamAt(): number {
    if (this.cloudStore) return this.cloudStore.lastDreamAt()
    return this.dreams.reduce((max, item) => Math.max(max, item.at), 0)
  }

  async appendDream(record: Omit<CloudDreamRecord, 'id'>): Promise<CloudDreamRecord> {
    const full: CloudDreamRecord = {
      id: `dream-${randomBytes(4).toString('hex')}`,
      ...record,
    }
    if (this.cloudStore) {
      this.cloudStore.appendDreamRecord(full, MAX_DREAMS)
      return full
    }
    await this.enqueueWrite(async () => {
      const next = [full, ...this.dreams].slice(0, MAX_DREAMS)
      const snapshot: DreamsFile = { dreams: [...next] }
      await writeJsonAtomicAsync(this.dreamsPath, snapshot)
      this.dreams = next
    })
    return full
  }

  // ------------------------------ 留存文档（白名单：AGENTS.md / SOUL.md） ------------------------------

  async readDoc(name: CloudDocName): Promise<CloudDocView> {
    if (!isWhitelistedDocName(name)) throw new Error(`Doc not allowed: ${String(name)}`)
    const filePath = path.join(this.dir, name)
    try {
      const stat = await fs.lstat(filePath)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > CLOUD_DOC_MAX_BYTES) {
        this.docCache.delete(name)
        return { name, content: '', exists: false, updatedAt: null }
      }
      const cached = this.docCache.get(name)
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.view
      }
      const content = await fs.readFile(filePath, 'utf-8')
      const view: CloudDocView = { name, content, exists: true, updatedAt: Math.floor(stat.mtimeMs) }
      this.docCache.set(name, { mtimeMs: stat.mtimeMs, size: stat.size, view })
      return view
    } catch {
      this.docCache.delete(name)
      return { name, content: '', exists: false, updatedAt: null }
    }
  }

  async listDocs(): Promise<CloudDocView[]> {
    return Promise.all(CLOUD_DOC_WHITELIST.map((name) => this.readDoc(name)))
  }

  async writeDoc(name: CloudDocName, content: string): Promise<CloudDocView> {
    if (!isWhitelistedDocName(name)) throw new Error(`Doc not allowed: ${String(name)}`)
    if (Buffer.byteLength(content, 'utf8') > CLOUD_DOC_MAX_BYTES) {
      throw new Error(`Document exceeds ${CLOUD_DOC_MAX_BYTES} bytes limit`)
    }
    const filePath = path.join(this.dir, name)
    await withCloudFileLock(filePath, () =>
      this.enqueueWrite(async () => {
        await fs.mkdir(this.dir, { recursive: true })
        const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
        try {
          const handle = await fs.open(tmp, 'w')
          try {
            await handle.writeFile(content, 'utf-8')
            await handle.sync()
          } finally {
            await handle.close()
          }
          await fs.rename(tmp, filePath)
        } catch (error) {
          await fs.unlink(tmp).catch(() => undefined)
          throw error
        }
      })
    )
    this.docCache.delete(name)
    return this.readDoc(name)
  }
}

/** 按作用域 + 全局上限淘汰溢出条目：手工与置顶条目永不淘汰 */
function trimScopeBucket(items: CloudMemoryItem[], limit: number): CloudMemoryItem[] {
  if (items.length <= limit) return items
  const protectedItems = items.filter((item) => item.pinned || item.source === 'manual')
  const autoItems = items
    .filter((item) => !item.pinned && item.source !== 'manual')
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const room = Math.max(0, limit - protectedItems.length)
  return [...protectedItems, ...autoItems.slice(0, room)]
}

function trimMemories(
  items: CloudMemoryItem[],
  maxPerScope: number,
  maxTotal: number
): CloudMemoryItem[] {
  const buckets = new Map<string, CloudMemoryItem[]>()
  for (const item of items) {
    const key = item.roleId ?? '__global__'
    const list = buckets.get(key)
    if (list) list.push(item)
    else buckets.set(key, [item])
  }
  const perScopeTrimmed: CloudMemoryItem[] = []
  for (const bucket of buckets.values()) {
    perScopeTrimmed.push(...trimScopeBucket(bucket, maxPerScope))
  }
  return trimScopeBucket(perScopeTrimmed, maxTotal)
}
