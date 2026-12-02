/**
 * 每角色独立磁盘目录管理器（`${dataDir}/roles/<roleId>/`）。
 *
 * 磁盘布局：
 * - `roles/<roleId>/role.json`：角色完整配置（原子写，严禁包含任何 API Key 或 MCP 密钥）；
 * - `roles/<roleId>/SOUL.md`：角色独立人设与工作指令 Markdown（运行期按轮直读，支持磁盘手改即时生效）；
 * - `roles/<roleId>/sessions/`：非默认角色的独立 Pi SDK JSONL 对话历史目录；
 *   内置 `default` 角色的历史原地保留在 `${agentDir}/sessions/`，避免搬动现网线上活跃 JSONL。
 */

import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {
  CLOUD_DEFAULT_ROLE_ID,
  isCloudRoleAvatar,
  isCompanionModeConfig,
  isValidCloudRoleId,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
  type CloudRoleAvatar,
  type CloudRoleCapabilities,
  type CloudRoleCompanionConfig,
  type CloudRoleMemoryPolicy,
} from 'pi-bridge'
import { readJsonAsyncWithBackup, writeJsonAtomicAsync } from 'pi-bridge/atomic-json'
import { CLOUD_DOC_MAX_BYTES, withCloudFileLock, type CloudMemoryStore } from '../memory/memory-store.js'
import type { CloudRoleRecord, CloudStore } from '../store/store.js'

const ROLE_CONFIG_FILENAME = 'role.json'
const ROLE_SOUL_FILENAME = 'SOUL.md'
const ROLE_USER_FILENAME = 'USER.md'
const ROLE_EXAMPLES_FILENAME = 'EXAMPLES.md'
const ROLE_SESSIONS_DIRNAME = 'sessions'

export const CLOUD_EXAMPLES_MAX_BYTES = 16 * 1024
export const CLOUD_SOUL_DB_MAX_CHARS = 32_000

export interface CloudRoleConfigFile {
  schemaVersion: 1
  id: string
  slug: string
  name: string
  avatar: CloudRoleAvatar
  description: string
  sessionId: string | null
  /** 仅作可读提示；真实路径始终由 `resolveRoleSessionDir()` 按安全边界推导 */
  sessionDirHint: string
  modelId: string | null
  thinkingLevel: string | null
  capabilities: CloudRoleCapabilities
  memoryPolicy: CloudRoleMemoryPolicy
  knowledgeTags: string[]
  /** 是否读取全局用户档案 memory/USER.md（缺省按 true 处理） */
  useGlobalUserProfile?: boolean
  /** 角色级持久化陪伴配置（开启后跨重启持续维持，直至用户手动更改） */
  companionConfig?: CloudRoleCompanionConfig
  isDefault: boolean
  archived: boolean
  sortOrder: number
  createdAt: number
  updatedAt: number
}

function assertSafeRoleId(roleId: string): string {
  const cleaned = roleId.trim()
  if (!isValidCloudRoleId(cleaned)) {
    throw new Error(`Invalid role id: ${roleId}`)
  }
  return cleaned
}

/** 获取 `${dataDir}/roles/<roleId>` 并强制路径越界校验 */
export function resolveRoleDir(dataDir: string, roleId: string): string {
  const safeId = assertSafeRoleId(roleId)
  const rolesRoot = path.resolve(dataDir, 'roles')
  const roleDir = path.resolve(rolesRoot, safeId)
  const rel = path.relative(rolesRoot, roleDir)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing path outside roles directory: ${roleId}`)
  }
  return roleDir
}

/**
 * 解析角色专属 JSONL 会话目录：
 * - `default` 角色固定沿用 `${agentDir}/sessions`（现网历史零搬动、零风险）；
 * - 其余角色固定落盘在 `${dataDir}/roles/<roleId>/sessions`。
 */
export function resolveRoleSessionDir(dataDir: string, agentDir: string, roleId: string): string {
  const safeId = assertSafeRoleId(roleId)
  if (safeId === CLOUD_DEFAULT_ROLE_ID) {
    return path.resolve(agentDir, ROLE_SESSIONS_DIRNAME)
  }
  return path.join(resolveRoleDir(dataDir, safeId), ROLE_SESSIONS_DIRNAME)
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    end += ch.length
  }
  return text.slice(0, end)
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  await withCloudFileLock(filePath, async () => {
    const dir = path.dirname(filePath)
    await fs.mkdir(dir, { recursive: true })
    const tmp = path.join(
      dir,
      `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    )
    const handle = await fs.open(tmp, 'w')
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await fs.unlink(tmp).catch(() => undefined)
      throw error
    }
    await handle.close()
    try {
      await fs.rename(tmp, filePath)
    } catch (error) {
      await fs.unlink(tmp).catch(() => undefined)
      throw error
    }
  })
}

/**
 * 安全解码截断后的 UTF-8 字节缓冲区：剥离末尾残缺的多字节字符，避免产生 `\uFFFD` 乱码。
 */
export function decodeUtf8SafeSlice(buf: Buffer, length = buf.length): string {
  const safeLen = Math.max(0, Math.min(buf.length, length))
  if (safeLen === 0) return ''
  // 最多回溯 3 个续字节（0b10xxxxxx）定位最后一个完整或残缺字符的起始字节
  let start = safeLen - 1
  let contCount = 0
  while (start > 0 && contCount < 3 && (buf[start]! & 0xc0) === 0x80) {
    start -= 1
    contCount += 1
  }
  const lead = buf[start]!
  let expectedLen: number
  if (lead < 0x80) {
    expectedLen = 1
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4
  } else {
    // 非法游离续字节：丢弃该位置及之后残片
    return buf.subarray(0, start).toString('utf8')
  }
  const end = start + expectedLen <= safeLen ? safeLen : start
  return buf.subarray(0, end).toString('utf8')
}

async function readTextIfExists(
  filePath: string,
  maxBytes = CLOUD_DOC_MAX_BYTES
): Promise<{ text: string; mtimeMs: number } | null> {
  try {
    const stat = await fs.lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    if (stat.size > maxBytes * 2) {
      const handle = await fs.open(filePath, 'r')
      try {
        const buf = Buffer.alloc(maxBytes)
        const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
        return { text: decodeUtf8SafeSlice(buf, bytesRead), mtimeMs: stat.mtimeMs }
      } finally {
        await handle.close()
      }
    }
    const text = await fs.readFile(filePath, 'utf8')
    return { text: truncateUtf8Bytes(text, maxBytes), mtimeMs: stat.mtimeMs }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  }
}

function toConfigFile(
  dataDir: string,
  agentDir: string,
  role: CloudRoleRecord
): CloudRoleConfigFile {
  const sessionDir = resolveRoleSessionDir(dataDir, agentDir, role.id)
  const relHint = path.relative(path.resolve(dataDir), sessionDir).replace(/\\/g, '/')
  return {
    schemaVersion: 1,
    id: role.id,
    slug: role.slug,
    name: role.name,
    avatar: role.avatar,
    description: role.description,
    sessionId: role.sessionId,
    sessionDirHint: relHint || 'agent/sessions',
    modelId: role.modelId,
    thinkingLevel: role.thinkingLevel,
    capabilities: normalizeCloudRoleCapabilities(role.capabilities, undefined, {
      companion: isCompanionModeConfig(role.companionConfig),
    }),
    memoryPolicy: role.memoryPolicy,
    knowledgeTags: [...role.knowledgeTags],
    useGlobalUserProfile: role.useGlobalUserProfile !== false,
    ...(role.companionConfig
      ? { companionConfig: normalizeCloudRoleCompanionConfig(role.companionConfig) }
      : {}),
    isDefault: role.isDefault,
    archived: role.archived,
    sortOrder: role.sortOrder,
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
  }
}

/** 原子落盘单个角色的 `role.json`、（可选）规范 `SOUL.md` 与专属 `sessions/` 目录 */
export async function writeRoleFiles(
  dataDir: string,
  agentDir: string,
  role: CloudRoleRecord,
  options?: { writeSoul?: boolean }
): Promise<void> {
  const roleDir = resolveRoleDir(dataDir, role.id)
  await fs.mkdir(roleDir, { recursive: true })
  if (role.id !== CLOUD_DEFAULT_ROLE_ID) {
    await fs.mkdir(path.join(roleDir, ROLE_SESSIONS_DIRNAME), { recursive: true })
  }
  const configPath = path.join(roleDir, ROLE_CONFIG_FILENAME)
  const soulPath = path.join(roleDir, ROLE_SOUL_FILENAME)
  const payload = toConfigFile(dataDir, agentDir, role)
  await writeJsonAtomicAsync(configPath, payload, { backup: false })
  if (options?.writeSoul !== false) {
    const safeSoul = truncateUtf8Bytes(role.systemPrompt, CLOUD_DOC_MAX_BYTES)
    await writeTextAtomic(soulPath, safeSoul)
  }
}

/** 运行期读取角色规范 `SOUL.md` 及其元数据（`roles/<id>/SOUL.md` 为唯一磁盘真相源，缺省回退 DB systemPrompt） */
export async function readRoleSoulMetaFromDisk(
  dataDir: string,
  roleId: string,
  fallbackPrompt = '',
  fallbackUpdatedAt: number | null = null
): Promise<{ content: string; exists: boolean; updatedAt: number | null }> {
  try {
    const soulPath = path.join(resolveRoleDir(dataDir, roleId), ROLE_SOUL_FILENAME)
    const found = await readTextIfExists(soulPath, CLOUD_DOC_MAX_BYTES)
    if (found) {
      return { content: found.text, exists: true, updatedAt: Math.floor(found.mtimeMs) }
    }
  } catch {
    // ignore invalid/unreadable path and fall back
  }
  return {
    content: fallbackPrompt,
    exists: Boolean(fallbackPrompt),
    updatedAt: fallbackUpdatedAt,
  }
}

/** 运行期直接读取角色 `SOUL.md`（磁盘手改可立即在下一轮对话生效；缺省回退 DB systemPrompt） */
export async function readRoleSoulFromDisk(
  dataDir: string,
  roleId: string,
  fallbackPrompt = ''
): Promise<string> {
  const meta = await readRoleSoulMetaFromDisk(dataDir, roleId, fallbackPrompt)
  return meta.content
}

/** 规范保存角色 `SOUL.md`（统一校验字节与字符上限，同步 SQLite `systemPrompt` 与 `roles/<id>/SOUL.md`） */
export async function saveRoleSoulDoc(
  deps: {
    dataDir: string
    agentDir: string
    store: CloudStore
    onRolesChanged?: () => void
    now?: () => number
  },
  role: CloudRoleRecord,
  content: string
): Promise<{ role: CloudRoleRecord; content: string; exists: true; updatedAt: number }> {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > CLOUD_DOC_MAX_BYTES) {
    throw new Error(`Document exceeds the ${CLOUD_DOC_MAX_BYTES} byte limit`)
  }
  if (content.length > CLOUD_SOUL_DB_MAX_CHARS) {
    throw new Error(`SOUL.md exceeds the ${CLOUD_SOUL_DB_MAX_CHARS} character limit`)
  }
  const now = (deps.now ?? Date.now)()
  const nextRole: CloudRoleRecord = {
    ...role,
    systemPrompt: content,
    updatedAt: now,
  }
  deps.store.upsertRole(nextRole)
  await writeRoleFiles(deps.dataDir, deps.agentDir, nextRole, { writeSoul: true })
  deps.onRolesChanged?.()
  return { role: nextRole, content, exists: true, updatedAt: now }
}

/** 规范保存角色 `USER.md`（统一校验 64 KiB 上限，禁止静默截断） */
export async function saveRoleUserProfileDoc(
  dataDir: string,
  roleId: string,
  content: string,
  now = Date.now()
): Promise<{ content: string; exists: true; updatedAt: number }> {
  if (Buffer.byteLength(content, 'utf8') > CLOUD_DOC_MAX_BYTES) {
    throw new Error(`Document exceeds the ${CLOUD_DOC_MAX_BYTES} byte limit`)
  }
  const written = await writeRoleUserProfile(dataDir, roleId, content)
  return { content: written, exists: true, updatedAt: now }
}

/** 规范保存角色 `EXAMPLES.md`（统一校验 16 KiB 上限，禁止静默截断） */
export async function saveRoleExamplesDoc(
  dataDir: string,
  roleId: string,
  content: string,
  now = Date.now()
): Promise<{ content: string; exists: true; updatedAt: number }> {
  if (Buffer.byteLength(content, 'utf8') > CLOUD_EXAMPLES_MAX_BYTES) {
    throw new Error(`Document exceeds the ${CLOUD_EXAMPLES_MAX_BYTES} byte limit`)
  }
  const written = await writeRoleExamples(dataDir, roleId, content)
  return { content: written, exists: true, updatedAt: now }
}

/** 运行期读取角色 `USER.md` 及其元数据（供 /v1/cloud-docs 返回真实 exists 与 updatedAt） */
export async function readRoleUserProfileMetaFromDisk(
  dataDir: string,
  roleId: string
): Promise<{ content: string; exists: boolean; updatedAt: number | null }> {
  try {
    const userPath = path.join(resolveRoleDir(dataDir, roleId), ROLE_USER_FILENAME)
    const found = await readTextIfExists(userPath, CLOUD_DOC_MAX_BYTES)
    return found
      ? { content: found.text, exists: true, updatedAt: Math.floor(found.mtimeMs) }
      : { content: '', exists: false, updatedAt: null }
  } catch {
    return { content: '', exists: false, updatedAt: null }
  }
}

/** 运行期读取角色 `EXAMPLES.md` 及其元数据 */
export async function readRoleExamplesMetaFromDisk(
  dataDir: string,
  roleId: string
): Promise<{ content: string; exists: boolean; updatedAt: number | null }> {
  try {
    const examplesPath = path.join(resolveRoleDir(dataDir, roleId), ROLE_EXAMPLES_FILENAME)
    const found = await readTextIfExists(examplesPath, CLOUD_EXAMPLES_MAX_BYTES)
    return found
      ? { content: found.text, exists: true, updatedAt: Math.floor(found.mtimeMs) }
      : { content: '', exists: false, updatedAt: null }
  } catch {
    return { content: '', exists: false, updatedAt: null }
  }
}

/** 运行期读取角色 `USER.md`（该角色眼中的用户设定；磁盘手改即时生效，不与全局 memory/USER.md 混写） */
export async function readRoleUserProfileFromDisk(dataDir: string, roleId: string): Promise<string> {
  try {
    const userPath = path.join(resolveRoleDir(dataDir, roleId), ROLE_USER_FILENAME)
    const found = await readTextIfExists(userPath, CLOUD_DOC_MAX_BYTES)
    return found ? found.text : ''
  } catch {
    return ''
  }
}

/** 原子写入角色 `USER.md`（限 64 KiB，用于角色视角专属用户设定） */
export async function writeRoleUserProfile(
  dataDir: string,
  roleId: string,
  content: string
): Promise<string> {
  const roleDir = resolveRoleDir(dataDir, roleId)
  await fs.mkdir(roleDir, { recursive: true })
  const safeText = truncateUtf8Bytes(content, CLOUD_DOC_MAX_BYTES)
  await writeTextAtomic(path.join(roleDir, ROLE_USER_FILENAME), safeText)
  return safeText
}

/** 运行期读取角色 `EXAMPLES.md`（Few-shot 语气与对话范例；磁盘手改即时生效） */
export async function readRoleExamplesFromDisk(dataDir: string, roleId: string): Promise<string> {
  try {
    const examplesPath = path.join(resolveRoleDir(dataDir, roleId), ROLE_EXAMPLES_FILENAME)
    const found = await readTextIfExists(examplesPath, CLOUD_EXAMPLES_MAX_BYTES)
    return found ? found.text : ''
  } catch {
    return ''
  }
}

/** 原子写入角色 `EXAMPLES.md`（限 16 KB，用于陪伴角色 Few-shot 语气锚定） */
export async function writeRoleExamples(
  dataDir: string,
  roleId: string,
  content: string
): Promise<string> {
  const roleDir = resolveRoleDir(dataDir, roleId)
  await fs.mkdir(roleDir, { recursive: true })
  const safeText = truncateUtf8Bytes(content, CLOUD_EXAMPLES_MAX_BYTES)
  await writeTextAtomic(path.join(roleDir, ROLE_EXAMPLES_FILENAME), safeText)
  return safeText
}

/** 硬删除非默认角色的独立目录（内置 default 角色严格拒绝） */
export async function deleteRoleFiles(dataDir: string, roleId: string): Promise<void> {
  const safeId = assertSafeRoleId(roleId)
  if (safeId === CLOUD_DEFAULT_ROLE_ID) {
    throw new Error('Cannot delete the built-in default role directory.')
  }
  const roleDir = resolveRoleDir(dataDir, safeId)
  await fs.rm(roleDir, { recursive: true, force: true })
}

function parseRoleConfigFromDisk(
  dirId: string,
  raw: Partial<CloudRoleConfigFile>,
  soulText: string,
  existing?: CloudRoleRecord | null
): CloudRoleRecord | null {
  if (!isValidCloudRoleId(dirId)) return null
  const now = Date.now()
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, 80)
      : existing?.name || dirId
  const slug =
    typeof raw.slug === 'string' && isValidCloudRoleId(raw.slug.trim().toLowerCase())
      ? raw.slug.trim().toLowerCase()
      : existing?.slug || dirId
  const memoryPolicy: CloudRoleMemoryPolicy =
    raw.memoryPolicy === 'role_only' ||
    raw.memoryPolicy === 'global_only' ||
    raw.memoryPolicy === 'global_plus_role'
      ? raw.memoryPolicy
      : existing?.memoryPolicy ?? 'global_plus_role'
  const knowledgeTags = Array.isArray(raw.knowledgeTags)
    ? raw.knowledgeTags
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 32))
        .slice(0, 20)
    : existing?.knowledgeTags ?? []
  const companionConfig =
    raw.companionConfig !== undefined
      ? normalizeCloudRoleCompanionConfig(raw.companionConfig, existing?.companionConfig)
      : existing?.companionConfig
        ? normalizeCloudRoleCompanionConfig(existing.companionConfig)
        : undefined
  return {
    id: dirId,
    slug,
    name,
    avatar: isCloudRoleAvatar(raw.avatar) ? raw.avatar : existing?.avatar ?? 'sparkles',
    description:
      typeof raw.description === 'string'
        ? raw.description.trim().slice(0, 400)
        : existing?.description ?? '',
    systemPrompt: soulText,
    sessionId:
      typeof raw.sessionId === 'string' && raw.sessionId.trim()
        ? raw.sessionId.trim()
        : existing?.sessionId ?? null,
    modelId:
      typeof raw.modelId === 'string' && raw.modelId.trim()
        ? raw.modelId.trim()
        : raw.modelId === null
          ? null
          : existing?.modelId ?? null,
    thinkingLevel:
      typeof raw.thinkingLevel === 'string' && raw.thinkingLevel.trim()
        ? raw.thinkingLevel.trim()
        : raw.thinkingLevel === null
          ? null
          : existing?.thinkingLevel ?? null,
    capabilities: normalizeCloudRoleCapabilities(raw.capabilities, existing?.capabilities, {
      companion: isCompanionModeConfig(companionConfig),
    }),
    memoryPolicy,
    knowledgeTags,
    useGlobalUserProfile:
      typeof raw.useGlobalUserProfile === 'boolean'
        ? raw.useGlobalUserProfile
        : existing?.useGlobalUserProfile !== false,
    ...(companionConfig ? { companionConfig } : {}),
    isDefault: dirId === CLOUD_DEFAULT_ROLE_ID,
    archived: dirId === CLOUD_DEFAULT_ROLE_ID ? false : Boolean(raw.archived),
    sortOrder:
      typeof raw.sortOrder === 'number' && Number.isFinite(raw.sortOrder)
        ? Math.floor(raw.sortOrder)
        : existing?.sortOrder ?? 10,
    createdAt:
      typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : existing?.createdAt ?? now,
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : now,
  }
}

/**
 * 启动时同步角色独立文件与 SQLite 索引：
 * 1. 内置 `default` 角色若首次升级且 `roles/default/SOUL.md` 尚不存在，自动从既有 `memory/SOUL.md` 承接人设；
 * 2. 扫描 `${dataDir}/roles/<id>/role.json`：支持从备份目录恢复角色或手改磁盘文件后自动入库；
 * 3. 为所有数据库中的角色确保落盘 `role.json`、`SOUL.md` 与 `sessions/` 目录。
 */
export async function syncRoleFilesOnStartup(input: {
  dataDir: string
  agentDir: string
  store: CloudStore
  memoryStore: CloudMemoryStore
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}): Promise<void> {
  const { dataDir, agentDir, store, memoryStore, logger } = input
  const rolesRoot = path.resolve(dataDir, 'roles')
  await fs.mkdir(rolesRoot, { recursive: true })

  // 1. 衔接内置 default 角色与既有 memory/SOUL.md
  const defaultRole = store.getRole(CLOUD_DEFAULT_ROLE_ID)
  if (defaultRole) {
    const defaultSoulPath = path.join(resolveRoleDir(dataDir, CLOUD_DEFAULT_ROLE_ID), ROLE_SOUL_FILENAME)
    const existingDefaultSoul = await readTextIfExists(defaultSoulPath)
    if (!existingDefaultSoul) {
      const legacySoul = await memoryStore.readDoc('SOUL.md')
      if (legacySoul.exists && legacySoul.content.trim() && !defaultRole.systemPrompt.trim()) {
        const seeded: CloudRoleRecord = {
          ...defaultRole,
          systemPrompt: legacySoul.content,
          updatedAt: Date.now(),
        }
        store.upsertRole(seeded)
        await writeRoleFiles(dataDir, agentDir, seeded)
      }
    }
  }

  // 2. 扫描磁盘上的角色目录（支持备份恢复与手改配置）
  const entries = await fs.readdir(rolesRoot, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dirId = entry.name
    if (!isValidCloudRoleId(dirId)) continue
    try {
      const roleDir = resolveRoleDir(dataDir, dirId)
      const configPath = path.join(roleDir, ROLE_CONFIG_FILENAME)
      const soulPath = path.join(roleDir, ROLE_SOUL_FILENAME)
      const configStat = await fs.stat(configPath).catch(() => null)
      if (!configStat || !configStat.isFile()) continue
      const readRes = await readJsonAsyncWithBackup<Partial<CloudRoleConfigFile>>(configPath)
      if (!readRes.data || typeof readRes.data !== 'object') continue
      const soulRead = await readTextIfExists(soulPath)
      const dbRole = store.getRole(dirId)
      const newestDiskMtime = Math.max(configStat.mtimeMs, soulRead?.mtimeMs ?? 0)
      if (!dbRole || newestDiskMtime > dbRole.updatedAt + 1_500) {
        const parsed = parseRoleConfigFromDisk(
          dirId,
          readRes.data,
          soulRead?.text ?? dbRole?.systemPrompt ?? '',
          dbRole
        )
        if (parsed) {
          parsed.updatedAt = Math.max(parsed.updatedAt, Math.floor(newestDiskMtime))
          // 防 slug 冲突导致 UNIQUE 失败
          const slugOwner = store.findRoleBySlug(parsed.slug)
          if (slugOwner && slugOwner.id !== parsed.id) {
            parsed.slug = parsed.id
          }
          store.upsertRole(parsed)
          logger?.info(`[cloud] synced role "${parsed.id}" from disk files`)
        }
      }
    } catch (error) {
      logger?.warn(`[cloud] failed to scan role dir "${dirId}":`, error)
    }
  }

  // 3. 确保库中全部角色均在磁盘落盘独立配置与目录
  for (const role of store.listRoles({ includeArchived: true })) {
    const roleDir = resolveRoleDir(dataDir, role.id)
    const configExists = await fs
      .access(path.join(roleDir, ROLE_CONFIG_FILENAME))
      .then(() => true)
      .catch(() => false)
    const soulExists = await fs
      .access(path.join(roleDir, ROLE_SOUL_FILENAME))
      .then(() => true)
      .catch(() => false)
    if (!configExists || !soulExists) {
      await writeRoleFiles(dataDir, agentDir, role)
    } else if (role.id !== CLOUD_DEFAULT_ROLE_ID) {
      await fs.mkdir(path.join(roleDir, ROLE_SESSIONS_DIRNAME), { recursive: true })
    }
  }
}
