/**
 * 每角色独立磁盘目录管理器（`${dataDir}/roles/<roleId>/`）。
 *
 * 磁盘布局：
 * - `roles/<roleId>/role.json`：角色完整配置（原子写，严禁包含任何 API Key 或 MCP 密钥）；
 * - `roles/<roleId>/SOUL.md`：角色独立人设与工作指令 Markdown（运行期按轮直读，支持磁盘手改即时生效）；
 * - `roles/<roleId>/sessions/`：非默认角色的独立 Pi SDK JSONL 对话历史目录；
 *   内置 `default` 角色的历史原地保留在 `${agentDir}/sessions/`，避免搬动现网线上活跃 JSONL。
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_ROLE_AVATARS,
  isCloudRoleAvatar,
  isCompanionModeConfig,
  isValidCloudRoleId,
  isValidCloudSkillId,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
  type CloudRoleAvatar,
  type CloudRoleCapabilities,
  type CloudRoleCompanionConfig,
  type CloudRoleMemoryPolicy,
  type TrackedModelsStore,
} from 'pi-bridge'
import { readJsonAsyncWithBackup, writeJsonAtomicAsync } from 'pi-bridge/atomic-json'
import { isEffectiveCatalogModel } from '../agent/provider-models.js'
import { CLOUD_DOC_MAX_BYTES, type CloudMemoryStore } from '../memory/memory-store.js'
import type { CloudRoleRecord, CloudStore } from '../store/store.js'
import { writeTextAtomic } from '../utils/atomic-text.js'
import { sanitizeRoleSlug } from './role-policy.js'

const ROLE_CONFIG_FILENAME = 'role.json'
const ROLE_SOUL_FILENAME = 'SOUL.md'
const ROLE_USER_FILENAME = 'USER.md'
const ROLE_EXAMPLES_FILENAME = 'EXAMPLES.md'
const ROLE_SESSIONS_DIRNAME = 'sessions'

export const CLOUD_ROLE_CONFIG_MAX_BYTES = 32 * 1024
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

export function buildRoleConfigFile(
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

export function formatRoleConfigFile(
  dataDir: string,
  agentDir: string,
  role: CloudRoleRecord
): string {
  return JSON.stringify(buildRoleConfigFile(dataDir, agentDir, role), null, 2)
}

/** 读取角色 `role.json` 原始文本（优先直读磁盘，缺失时由数据库记录规范序列化兜底） */
export async function readRoleConfigMetaFromDisk(
  dataDir: string,
  agentDir: string,
  role: CloudRoleRecord
): Promise<{ content: string; exists: boolean; updatedAt: number | null }> {
  try {
    const configPath = path.join(resolveRoleDir(dataDir, role.id), ROLE_CONFIG_FILENAME)
    const found = await readTextIfExists(configPath, CLOUD_ROLE_CONFIG_MAX_BYTES)
    if (found) {
      return { content: found.text, exists: true, updatedAt: Math.floor(found.mtimeMs) }
    }
  } catch {
    // ignore invalid/unreadable path and fall back to serialized DB state
  }
  return {
    content: formatRoleConfigFile(dataDir, agentDir, role),
    exists: false,
    updatedAt: role.updatedAt,
  }
}

const ALLOWED_ROLE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'id',
  'slug',
  'name',
  'avatar',
  'description',
  'sessionId',
  'sessionDirHint',
  'modelId',
  'thinkingLevel',
  'capabilities',
  'memoryPolicy',
  'knowledgeTags',
  'useGlobalUserProfile',
  'companionConfig',
  'isDefault',
  'archived',
  'sortOrder',
  'createdAt',
  'updatedAt',
])

const ALLOWED_ROLE_CAPABILITY_KEYS: ReadonlySet<string> = new Set([
  'webSearch',
  'knowledgeRead',
  'knowledgeWrite',
  'memoryReadWrite',
  'schedules',
  'desktopDispatch',
  'subagents',
  'mcpMode',
  'mcpServerIds',
  'allowAsSubagent',
  'bash',
  'disabledSkillIds',
])

const ROLE_CAPABILITY_BOOLEAN_KEYS = [
  'webSearch',
  'knowledgeRead',
  'knowledgeWrite',
  'memoryReadWrite',
  'schedules',
  'desktopDispatch',
  'subagents',
  'allowAsSubagent',
  'bash',
] as const

const ALLOWED_COMPANION_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'relationship',
  'userNickname',
  'antiSlop',
  'replyLength',
  'burstCoalesceMs',
  'splitReplies',
  'showTechnicalDetails',
  'proactive',
  'voice',
])

const ALLOWED_PROACTIVE_KEYS: ReadonlySet<string> = new Set(['level', 'maxPerDay', 'minGapHours'])
const ALLOWED_VOICE_KEYS: ReadonlySet<string> = new Set(['enabled', 'voiceId', 'speed', 'autoPlay'])
const ALLOWED_THINKING_LEVELS: ReadonlySet<string> = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])
const ALLOWED_MEMORY_POLICIES: ReadonlySet<string> = new Set([
  'global_plus_role',
  'role_only',
  'global_only',
])
const EDITABLE_DIFF_FIELDS = [
  'name',
  'slug',
  'avatar',
  'description',
  'modelId',
  'thinkingLevel',
  'capabilities',
  'memoryPolicy',
  'knowledgeTags',
  'useGlobalUserProfile',
  'companionConfig',
  'archived',
  'sortOrder',
] as const

export interface ValidatedRoleConfigUpdate {
  nextRole: CloudRoleRecord
  /** 用于审批卡 Diff 预览的规范 JSON（保留原 updatedAt，避免时间戳噪声干扰阅读） */
  previewJson: string
  changedFields: string[]
  /** 涉及权限边界（capabilities / archived / modelId / 模式切换）时标为高敏变更 */
  sensitiveChanged: boolean
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 校验并合并 Agent 提交的 `role.json` 文本：
 * - 锁定 `schemaVersion`/`id`/`isDefault`/`sessionId`/`sessionDirHint`/`createdAt` 等内部元数据；
 * - 复用与 `PUT /v1/roles/:id` 对齐的业务规则（slug 唯一性、模型目录白名单、思考档位、能力/陪伴字段规范化）；
 * - 任何语法错误、未知字段、非法类型或实质无变更都会在弹审批卡前直接拦截。
 */
export async function validateRoleConfigJsonUpdate(input: {
  dataDir: string
  agentDir: string
  store: CloudStore
  modelsStore?: TrackedModelsStore
  targetRole: CloudRoleRecord
  rawJsonText: string
  now?: number
}): Promise<{ ok: true; result: ValidatedRoleConfigUpdate } | { ok: false; error: string }> {
  const { dataDir, agentDir, store, modelsStore, targetRole, rawJsonText } = input
  const now = input.now ?? Date.now()

  let parsedUnknown: unknown
  try {
    parsedUnknown = JSON.parse(rawJsonText)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `Invalid JSON in role.json: ${msg}` }
  }
  if (!isPlainRecord(parsedUnknown)) {
    return { ok: false, error: 'role.json must contain a JSON object at the top level.' }
  }
  const raw = parsedUnknown

  const unknownKeys = Object.keys(raw).filter((k) => !ALLOWED_ROLE_CONFIG_KEYS.has(k))
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      error: `Unknown field(s) in role.json: ${unknownKeys.join(', ')}.`,
    }
  }

  const baselineConfig = buildRoleConfigFile(dataDir, agentDir, targetRole)

  // 1. 不可变系统元数据锁定（防角色冒充、提权为 default 或劫持会话目录）
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    return { ok: false, error: 'role.json field "schemaVersion" is read-only and must remain 1.' }
  }
  if (raw.id !== undefined && raw.id !== targetRole.id) {
    return {
      ok: false,
      error: `role.json field "id" is immutable and must remain "${targetRole.id}".`,
    }
  }
  if (raw.isDefault !== undefined && raw.isDefault !== targetRole.isDefault) {
    return {
      ok: false,
      error: `role.json field "isDefault" is immutable and must remain ${String(targetRole.isDefault)}.`,
    }
  }
  if (raw.sessionId !== undefined && raw.sessionId !== targetRole.sessionId) {
    return {
      ok: false,
      error: 'role.json field "sessionId" is system-managed and cannot be modified.',
    }
  }
  if (raw.sessionDirHint !== undefined && raw.sessionDirHint !== baselineConfig.sessionDirHint) {
    return {
      ok: false,
      error: 'role.json field "sessionDirHint" is system-managed and cannot be modified.',
    }
  }
  if (raw.createdAt !== undefined && raw.createdAt !== targetRole.createdAt) {
    return {
      ok: false,
      error: 'role.json field "createdAt" is immutable and cannot be modified.',
    }
  }
  if (
    raw.updatedAt !== undefined &&
    (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt))
  ) {
    return { ok: false, error: 'role.json field "updatedAt" must be a finite timestamp number.' }
  }

  // 2. 业务字段校验（与 PUT /v1/roles/:id 保持一致）
  let nextName = targetRole.name
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || !raw.name.trim()) {
      return { ok: false, error: 'role.json field "name" must be a non-empty string.' }
    }
    nextName = raw.name.trim().slice(0, 80)
  }

  let nextSlug = targetRole.slug
  if (raw.slug !== undefined) {
    if (typeof raw.slug !== 'string' || !raw.slug.trim()) {
      return { ok: false, error: 'role.json field "slug" must be a non-empty string.' }
    }
    const cleaned = sanitizeRoleSlug(raw.slug)
    if (!cleaned) {
      return { ok: false, error: `Invalid role slug "${raw.slug}".` }
    }
    if (targetRole.isDefault && cleaned !== targetRole.slug) {
      return { ok: false, error: 'The built-in chief role slug cannot be changed.' }
    }
    const owner = store.findRoleBySlug(cleaned)
    if (owner && owner.id !== targetRole.id) {
      return { ok: false, error: `Role slug "${cleaned}" is already in use.` }
    }
    nextSlug = cleaned
  }

  let nextAvatar = targetRole.avatar
  if (raw.avatar !== undefined) {
    if (!isCloudRoleAvatar(raw.avatar)) {
      return {
        ok: false,
        error: `Invalid role avatar "${String(raw.avatar)}". Allowed values: ${CLOUD_ROLE_AVATARS.join(', ')}.`,
      }
    }
    nextAvatar = raw.avatar
  }

  let nextDescription = targetRole.description
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') {
      return { ok: false, error: 'role.json field "description" must be a string.' }
    }
    nextDescription = raw.description.trim().slice(0, 400)
  }

  let nextModelId = targetRole.modelId
  if (raw.modelId !== undefined) {
    if (raw.modelId === null) {
      nextModelId = null
    } else if (typeof raw.modelId === 'string') {
      const trimmed = raw.modelId.trim().slice(0, 256)
      nextModelId = trimmed || null
    } else {
      return { ok: false, error: 'role.json field "modelId" must be a string or null.' }
    }
    if (nextModelId && nextModelId !== targetRole.modelId) {
      const activeConfig = store.getCloudConfig()
      if (
        activeConfig &&
        !(await isEffectiveCatalogModel(activeConfig.providerId, nextModelId, modelsStore))
      ) {
        return {
          ok: false,
          error: `Model "${nextModelId}" is not in the Pi catalog for provider "${activeConfig.providerId}".`,
        }
      }
    }
  }

  let nextThinkingLevel = targetRole.thinkingLevel
  if (raw.thinkingLevel !== undefined) {
    if (raw.thinkingLevel === null) {
      nextThinkingLevel = null
    } else if (typeof raw.thinkingLevel === 'string') {
      const cleaned = raw.thinkingLevel.trim().toLowerCase()
      if (!cleaned) {
        nextThinkingLevel = null
      } else if (!ALLOWED_THINKING_LEVELS.has(cleaned)) {
        return {
          ok: false,
          error: `Invalid thinkingLevel "${raw.thinkingLevel}". Allowed values: ${[...ALLOWED_THINKING_LEVELS].join(', ')} or null.`,
        }
      } else {
        nextThinkingLevel = cleaned
      }
    } else {
      return { ok: false, error: 'role.json field "thinkingLevel" must be a string or null.' }
    }
  }

  let nextCompanionConfig = targetRole.companionConfig
  if (Object.prototype.hasOwnProperty.call(raw, 'companionConfig')) {
    if (raw.companionConfig === null) {
      nextCompanionConfig = undefined
    } else {
      if (!isPlainRecord(raw.companionConfig)) {
        return { ok: false, error: 'role.json field "companionConfig" must be an object or null.' }
      }
      const cc = raw.companionConfig
      const badCcKeys = Object.keys(cc).filter((k) => !ALLOWED_COMPANION_CONFIG_KEYS.has(k))
      if (badCcKeys.length > 0) {
        return {
          ok: false,
          error: `Unknown field(s) in companionConfig: ${badCcKeys.join(', ')}.`,
        }
      }
      if (cc.mode !== undefined && cc.mode !== 'assistant' && cc.mode !== 'companion') {
        return {
          ok: false,
          error: 'companionConfig.mode must be "assistant" or "companion".',
        }
      }
      if (
        cc.replyLength !== undefined &&
        cc.replyLength !== 'short' &&
        cc.replyLength !== 'balanced' &&
        cc.replyLength !== 'detailed'
      ) {
        return {
          ok: false,
          error: 'companionConfig.replyLength must be "short", "balanced", or "detailed".',
        }
      }
      if (cc.proactive !== undefined) {
        if (!isPlainRecord(cc.proactive)) {
          return { ok: false, error: 'companionConfig.proactive must be an object.' }
        }
        const badProKeys = Object.keys(cc.proactive).filter((k) => !ALLOWED_PROACTIVE_KEYS.has(k))
        if (badProKeys.length > 0) {
          return {
            ok: false,
            error: `Unknown field(s) in companionConfig.proactive: ${badProKeys.join(', ')}.`,
          }
        }
        if (
          cc.proactive.level !== undefined &&
          cc.proactive.level !== 'off' &&
          cc.proactive.level !== 'events_only' &&
          cc.proactive.level !== 'gentle'
        ) {
          return {
            ok: false,
            error: 'companionConfig.proactive.level must be "off", "events_only", or "gentle".',
          }
        }
      }
      let clearVoice = false
      if (Object.prototype.hasOwnProperty.call(cc, 'voice')) {
        if (cc.voice === null) {
          clearVoice = true
        } else if (!isPlainRecord(cc.voice)) {
          return { ok: false, error: 'companionConfig.voice must be an object or null.' }
        } else {
          const badVoiceKeys = Object.keys(cc.voice).filter((k) => !ALLOWED_VOICE_KEYS.has(k))
          if (badVoiceKeys.length > 0) {
            return {
              ok: false,
              error: `Unknown field(s) in companionConfig.voice: ${badVoiceKeys.join(', ')}.`,
            }
          }
        }
      }
      const normalized = normalizeCloudRoleCompanionConfig(cc, targetRole.companionConfig)
      if (clearVoice) {
        delete normalized.voice
      }
      nextCompanionConfig = normalized
    }
  }

  let nextCapabilities = normalizeCloudRoleCapabilities(targetRole.capabilities, undefined, {
    companion: isCompanionModeConfig(nextCompanionConfig),
  })
  if (raw.capabilities !== undefined) {
    if (!isPlainRecord(raw.capabilities)) {
      return { ok: false, error: 'role.json field "capabilities" must be an object.' }
    }
    const caps = raw.capabilities
    const badCapKeys = Object.keys(caps).filter((k) => !ALLOWED_ROLE_CAPABILITY_KEYS.has(k))
    if (badCapKeys.length > 0) {
      return {
        ok: false,
        error: `Unknown field(s) in capabilities: ${badCapKeys.join(', ')}.`,
      }
    }
    for (const key of ROLE_CAPABILITY_BOOLEAN_KEYS) {
      if (caps[key] !== undefined && typeof caps[key] !== 'boolean') {
        return { ok: false, error: `capabilities.${key} must be a boolean.` }
      }
    }
    if (
      caps.mcpMode !== undefined &&
      caps.mcpMode !== 'all' &&
      caps.mcpMode !== 'selected' &&
      caps.mcpMode !== 'none'
    ) {
      return { ok: false, error: 'capabilities.mcpMode must be "all", "selected", or "none".' }
    }
    if (
      caps.mcpServerIds !== undefined &&
      (!Array.isArray(caps.mcpServerIds) ||
        caps.mcpServerIds.some((item) => typeof item !== 'string'))
    ) {
      return { ok: false, error: 'capabilities.mcpServerIds must be an array of strings.' }
    }
    if (caps.disabledSkillIds !== undefined) {
      if (
        !Array.isArray(caps.disabledSkillIds) ||
        caps.disabledSkillIds.some((item) => typeof item !== 'string')
      ) {
        return { ok: false, error: 'capabilities.disabledSkillIds must be an array of strings.' }
      }
      for (const item of caps.disabledSkillIds) {
        const cleaned = (item as string).trim().toLowerCase()
        if (!cleaned || !isValidCloudSkillId(cleaned)) {
          return {
            ok: false,
            error: `Invalid skill id "${String(item)}" in capabilities.disabledSkillIds.`,
          }
        }
      }
    }
    nextCapabilities = normalizeCloudRoleCapabilities(caps, targetRole.capabilities, {
      companion: isCompanionModeConfig(nextCompanionConfig),
    })
  }

  let nextMemoryPolicy = targetRole.memoryPolicy
  if (raw.memoryPolicy !== undefined) {
    if (typeof raw.memoryPolicy !== 'string' || !ALLOWED_MEMORY_POLICIES.has(raw.memoryPolicy)) {
      return {
        ok: false,
        error: `Invalid memoryPolicy "${String(raw.memoryPolicy)}". Allowed values: global_plus_role, role_only, global_only.`,
      }
    }
    nextMemoryPolicy = raw.memoryPolicy as CloudRoleMemoryPolicy
  }

  let nextKnowledgeTags = targetRole.knowledgeTags
  if (raw.knowledgeTags !== undefined) {
    if (
      !Array.isArray(raw.knowledgeTags) ||
      raw.knowledgeTags.some((item) => typeof item !== 'string')
    ) {
      return { ok: false, error: 'role.json field "knowledgeTags" must be an array of strings.' }
    }
    const seen = new Set<string>()
    const deduped: string[] = []
    for (const tag of raw.knowledgeTags as string[]) {
      const clean = tag.trim().slice(0, 32)
      if (!clean) continue
      const key = clean.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(clean)
      if (deduped.length >= 20) break
    }
    nextKnowledgeTags = deduped
  }

  let nextUseGlobalUserProfile = targetRole.useGlobalUserProfile !== false
  if (raw.useGlobalUserProfile !== undefined) {
    if (typeof raw.useGlobalUserProfile !== 'boolean') {
      return { ok: false, error: 'role.json field "useGlobalUserProfile" must be a boolean.' }
    }
    nextUseGlobalUserProfile = raw.useGlobalUserProfile
  }

  let nextArchived = targetRole.archived
  if (raw.archived !== undefined) {
    if (typeof raw.archived !== 'boolean') {
      return { ok: false, error: 'role.json field "archived" must be a boolean.' }
    }
    if (targetRole.isDefault && raw.archived) {
      return { ok: false, error: 'The built-in chief role cannot be archived.' }
    }
    nextArchived = raw.archived
  }

  let nextSortOrder = targetRole.sortOrder
  if (raw.sortOrder !== undefined) {
    if (typeof raw.sortOrder !== 'number' || !Number.isFinite(raw.sortOrder)) {
      return { ok: false, error: 'role.json field "sortOrder" must be a finite number.' }
    }
    nextSortOrder = Math.floor(raw.sortOrder)
  }

  const nextRole: CloudRoleRecord = {
    ...targetRole,
    slug: nextSlug,
    name: nextName,
    avatar: nextAvatar,
    description: nextDescription,
    modelId: nextModelId,
    thinkingLevel: nextThinkingLevel,
    capabilities: nextCapabilities,
    memoryPolicy: nextMemoryPolicy,
    knowledgeTags: nextKnowledgeTags,
    useGlobalUserProfile: nextUseGlobalUserProfile,
    archived: nextArchived,
    sortOrder: nextSortOrder,
    updatedAt: now,
  }
  if (nextCompanionConfig !== undefined) {
    nextRole.companionConfig = nextCompanionConfig
  } else {
    delete nextRole.companionConfig
  }

  const nextConfig = buildRoleConfigFile(dataDir, agentDir, nextRole)
  const changedFields: string[] = []
  for (const field of EDITABLE_DIFF_FIELDS) {
    if (JSON.stringify(baselineConfig[field]) !== JSON.stringify(nextConfig[field])) {
      changedFields.push(field)
    }
  }
  if (changedFields.length === 0) {
    return {
      ok: false,
      error: `Role config ${targetRole.name} (${targetRole.slug}) / role.json is unchanged; no update is needed.`,
    }
  }

  const modeChanged =
    isCompanionModeConfig(targetRole.companionConfig) !==
    isCompanionModeConfig(nextRole.companionConfig)
  const sensitiveChanged =
    changedFields.includes('capabilities') ||
    changedFields.includes('archived') ||
    changedFields.includes('modelId') ||
    modeChanged

  const previewConfig: CloudRoleConfigFile = {
    ...nextConfig,
    updatedAt: baselineConfig.updatedAt,
  }
  const previewJson = JSON.stringify(previewConfig, null, 2)
  return {
    ok: true,
    result: {
      nextRole,
      previewJson,
      changedFields,
      sensitiveChanged,
    },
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
  const payload = buildRoleConfigFile(dataDir, agentDir, role)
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
  // 原子更新 system_prompt 列后再重读最新角色记录落盘，避免旧快照覆盖并发更新的 sessionId / capabilities / 预览
  const updated = deps.store.updateRoleSystemPrompt(role.id, content, now)
  const latestRole = deps.store.getRole(role.id)
  const nextRole: CloudRoleRecord = latestRole
    ? { ...latestRole, systemPrompt: content, updatedAt: now }
    : { ...role, systemPrompt: content, updatedAt: now }
  if (!updated) {
    deps.store.upsertRole(nextRole)
  }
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
