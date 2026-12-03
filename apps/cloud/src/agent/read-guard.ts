/**
 * 云端标准 `read` 工具的严格路径白名单沙盒（替代定制 `read_cloud_doc` / `load_skill`）。
 *
 * 安全铁律（fail-closed）：
 * 1. 先按与 Pi SDK `read` 一致的规则展开 `@` / `~` / 相对路径，再做 `lstat` + `realpath` 校验，
 *    拒绝任何符号链接、目录、NUL 字节、`..` 逃逸与超大文件（> 256 KiB）；
 * 2. 严格封死 `cloud.db*`、`auth.json`、`models.json`、`config.json`、`sessions/*.jsonl`、
 *    系统目录（`/etc`、`/proc` 等）以及脚本/二进制后缀；
 * 3. 分角色隔离：
 *    - 主管家（`default`）：可读全局 `memory/{AGENTS,USER,SOUL}.md`、任意角色 `roles/<id>/{role.json,SOUL.md,USER.md,EXAMPLES.md}`
 *      与预留 `memory/`、`notes/` 子目录下的 `.md` 文件，以及云端技能目录文本文件；
 *    - 其他助理角色：仅可读自己 `roles/<self>/` 下白名单文档（含 `role.json`）、（未关闭时）全局 `USER.md` /（非 `role_only` 时）`AGENTS.md`
 *      与技能目录文本文件；
 *    - 陪伴模式角色：仅可读自己 `roles/<self>/` 下白名单 MD（严禁 `role.json`）、（未关闭时）全局 `USER.md` 与 `${dataDir}/skills/` 用户技能，
 *      严禁读 `AGENTS.md`、他角色目录与内置工程类技能。
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import {
  CLOUD_DEFAULT_ROLE_ID,
  isCompanionModeConfig,
  isValidCloudRoleId,
} from 'pi-bridge'
import {
  CLOUD_SKILL_ALLOWED_EXTENSIONS,
  isSkillAllowedForRole,
} from '../skills/skill-service.js'
import type { CloudRoleRecord, CloudStore } from '../store/store.js'

const MAX_CLOUD_READ_BYTES = 256 * 1024
const ROLE_TOP_LEVEL_READABLE_DOCS: ReadonlySet<string> = new Set([
  'SOUL.md',
  'USER.md',
  'EXAMPLES.md',
])
const ROLE_READABLE_SUBDIRS: ReadonlySet<string> = new Set(['memory', 'notes'])

export interface CloudReadGuardDeps {
  store: CloudStore
  dataDir: string
  agentDir: string
  workspaceDir: string
  bundledSkillsDir?: string
  userSkillsDir?: string
}

export type CloudReadAccessDecision =
  | { allowed: true; canonicalPath: string }
  | { allowed: false; reason: string }

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function samePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b)
}

export function relativeInsideDir(dirReal: string, fileReal: string): string | null {
  const normDir = normalizeForCompare(dirReal)
  const normFile = normalizeForCompare(fileReal)
  const rel = path.relative(normDir, normFile)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  // 取原大小写的相对路径段以便做精确文件名匹配
  return path.relative(path.resolve(dirReal), path.resolve(fileReal))
}

/** 与 `pi-bridge/src/read-with-documents.ts` 保持完全一致的前导 `@` / `~` 展开语义 */
export function expandCloudReadPath(rawPath: string, cwd: string): string {
  const cleaned = rawPath.startsWith('@') ? rawPath.slice(1) : rawPath
  if (cleaned === '~') return os.homedir()
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.join(os.homedir(), cleaned.slice(2))
  }
  return path.isAbsolute(cleaned) ? cleaned : path.resolve(cwd, cleaned)
}

const DIR_REALPATH_CACHE_TTL_MS = 30_000
const DIR_REALPATH_CACHE_MAX = 64
const dirRealpathCache = new Map<string, { value: string; expiresAt: number }>()

export async function resolveDirRealpathBestEffort(dirPath: string): Promise<string> {
  const key = path.resolve(dirPath)
  const now = Date.now()
  const cached = dirRealpathCache.get(key)
  if (cached && cached.expiresAt > now) {
    return cached.value
  }
  try {
    const real = await fs.realpath(dirPath)
    if (dirRealpathCache.size >= DIR_REALPATH_CACHE_MAX) {
      const oldest = dirRealpathCache.keys().next().value
      if (oldest !== undefined) dirRealpathCache.delete(oldest)
    }
    dirRealpathCache.set(key, { value: real, expiresAt: now + DIR_REALPATH_CACHE_TTL_MS })
    return real
  } catch {
    return key
  }
}

/**
 * 解析目标路径的真实磁盘位置：
 * - 若文件存在：执行 `lstat`（拒绝符号链接与非普通文件、校验大小上限）再取 `realpath`；
 * - 若文件尚不存在（ENOENT）：向上定位最近已存在祖先目录并校验沿途无符号链接，避免创建前探测被误伤或被链接逃逸利用。
 */
export async function resolveTargetSafely(
  candidatePath: string
): Promise<{ ok: true; canonicalPath: string } | { ok: false; reason: string }> {
  try {
    const stat = await fs.lstat(candidatePath)
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: 'Symbolic links are not allowed in the cloud read sandbox.' }
    }
    if (!stat.isFile()) {
      return { ok: false, reason: 'Target path is not a readable regular file.' }
    }
    if (stat.size > MAX_CLOUD_READ_BYTES) {
      return {
        ok: false,
        reason: `File exceeds the cloud read sandbox limit (${MAX_CLOUD_READ_BYTES} bytes).`,
      }
    }
    const real = await fs.realpath(candidatePath)
    return { ok: true, canonicalPath: real }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, reason: 'Target path cannot be inspected safely.' }
    }
  }

  // ENOENT：沿祖先目录向上找到首个存在目录并做 realpath，防止中间祖先是符号链接
  const trailing: string[] = []
  let cursor = path.resolve(candidatePath)
  for (let depth = 0; depth < 32; depth += 1) {
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    trailing.unshift(path.basename(cursor))
    cursor = parent
    try {
      const stat = await fs.lstat(cursor)
      if (stat.isSymbolicLink()) {
        return { ok: false, reason: 'Symbolic links are not allowed in the cloud read sandbox.' }
      }
      if (!stat.isDirectory()) {
        return { ok: false, reason: 'Parent path is not a directory.' }
      }
      const realAncestor = await fs.realpath(cursor)
      return { ok: true, canonicalPath: path.join(realAncestor, ...trailing) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return { ok: false, reason: 'Target ancestor path cannot be inspected safely.' }
      }
    }
  }
  return { ok: false, reason: 'Target path is outside the allowed cloud read sandbox.' }
}

function resolveSkillFileId(dirReal: string, canonicalPath: string): string | null {
  const rel = relativeInsideDir(dirReal, canonicalPath)
  if (!rel) return null
  const parts = rel.split(path.sep).filter(Boolean)
  if (parts.length === 0) return null
  // 拒绝隐藏文件/目录（如 .env、.git）
  if (parts.some((seg) => seg.startsWith('.'))) return null
  const leaf = parts[parts.length - 1] ?? ''
  const ext = path.extname(leaf).toLowerCase()
  if (!CLOUD_SKILL_ALLOWED_EXTENSIONS.has(ext)) return null
  if (parts.length >= 2) {
    return parts[0]!.trim().toLowerCase()
  }
  if (ext === '.md') {
    return path.basename(leaf, ext).trim().toLowerCase()
  }
  return null
}

function resolveRoleSubpathAllowed(
  rolesRootReal: string,
  canonicalPath: string,
  caller: CloudRoleRecord,
  isCompanion: boolean
): { matched: true; allowed: boolean; reason?: string } | { matched: false } {
  const rel = relativeInsideDir(rolesRootReal, canonicalPath)
  if (!rel) return { matched: false }
  const parts = rel.split(path.sep).filter(Boolean)
  if (parts.length < 2) {
    return { matched: true, allowed: false, reason: 'Path is outside the allowed cloud read sandbox.' }
  }
  const targetRoleId = parts[0]!
  if (!isValidCloudRoleId(targetRoleId)) {
    return { matched: true, allowed: false, reason: 'Path is outside the allowed cloud read sandbox.' }
  }
  if (!caller.isDefault && targetRoleId !== caller.id) {
    return {
      matched: true,
      allowed: false,
      reason: `Role "${caller.name}" can only read files belonging to itself.`,
    }
  }
  // 禁止读取任意隐藏文件与 sessions/*.jsonl
  if (parts.slice(1).some((seg) => seg.startsWith('.'))) {
    return { matched: true, allowed: false, reason: 'Hidden files cannot be read in the cloud sandbox.' }
  }
  if (parts.length === 2) {
    const filename = parts[1]!
    if (ROLE_TOP_LEVEL_READABLE_DOCS.has(filename)) {
      return { matched: true, allowed: true }
    }
    if (filename === 'role.json') {
      if (isCompanion) {
        return {
          matched: true,
          allowed: false,
          reason: 'role.json cannot be read in companion mode.',
        }
      }
      return { matched: true, allowed: true }
    }
    return {
      matched: true,
      allowed: false,
      reason: isCompanion
        ? `Only SOUL.md, USER.md, and EXAMPLES.md can be read at the role root in companion mode (blocked: ${filename}).`
        : `Only role.json, SOUL.md, USER.md, and EXAMPLES.md can be read at the role root (blocked: ${filename}).`,
    }
  }
  // 预留角色扩展只读 Markdown 子目录：roles/<id>/{memory,notes}/**/*.md
  const subdir = parts[1]!
  const leaf = parts[parts.length - 1]!
  if (ROLE_READABLE_SUBDIRS.has(subdir) && path.extname(leaf).toLowerCase() === '.md') {
    return { matched: true, allowed: true }
  }
  return {
    matched: true,
    allowed: false,
    reason: 'Only whitelisted configuration documents may be read inside a role directory.',
  }
}

/** 校验指定角色是否允许通过标准 `read` 工具读取目标路径 */
export async function resolveCloudReadAccess(
  deps: CloudReadGuardDeps,
  rawPath: unknown,
  roleId?: string,
  cwdOverride?: string,
  options?: { skillsOnly?: boolean }
): Promise<CloudReadAccessDecision> {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { allowed: false, reason: 'read requires a non-empty file path.' }
  }
  if (rawPath.includes('\0')) {
    return { allowed: false, reason: 'Invalid file path.' }
  }

  const effectiveRoleId = roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
  const caller = deps.store.getRole(effectiveRoleId)
  if (!caller || caller.archived) {
    return { allowed: false, reason: 'Active role is unavailable or archived.' }
  }
  const isCompanion = isCompanionModeConfig(caller.companionConfig)

  const expanded = expandCloudReadPath(rawPath.trim(), cwdOverride || deps.workspaceDir)
  const safeTarget = await resolveTargetSafely(expanded)
  if (!safeTarget.ok) {
    return { allowed: false, reason: safeTarget.reason }
  }
  const canonicalPath = safeTarget.canonicalPath

  const [realDataDir, realAgentDir, realBundledSkills, realUserSkills] = await Promise.all([
    resolveDirRealpathBestEffort(deps.dataDir),
    resolveDirRealpathBestEffort(deps.agentDir),
    deps.bundledSkillsDir
      ? resolveDirRealpathBestEffort(deps.bundledSkillsDir)
      : Promise.resolve(null),
    resolveDirRealpathBestEffort(deps.userSkillsDir || path.join(deps.dataDir, 'skills')),
  ])

  const memoryDirReal = path.join(realDataDir, 'memory')
  const rolesRootReal = path.join(realDataDir, 'roles')

  if (!options?.skillsOnly) {
    // 1. 全局配置类 MD 文档（严格限定白名单文件名，绝不放行 memories.json / dreams.json / *.bak）
    if (samePath(canonicalPath, path.join(memoryDirReal, 'USER.md'))) {
      if (caller.isDefault || caller.useGlobalUserProfile !== false) {
        return { allowed: true, canonicalPath }
      }
      return {
        allowed: false,
        reason: 'Global USER.md is disabled for this role (useGlobalUserProfile=false).',
      }
    }
    if (samePath(canonicalPath, path.join(memoryDirReal, 'AGENTS.md'))) {
      if (isCompanion) {
        return { allowed: false, reason: 'Global AGENTS.md is not accessible in companion mode.' }
      }
      if (caller.isDefault || caller.memoryPolicy !== 'role_only') {
        return { allowed: true, canonicalPath }
      }
      return {
        allowed: false,
        reason: 'Global AGENTS.md is outside this role memory policy (role_only).',
      }
    }
    if (samePath(canonicalPath, path.join(memoryDirReal, 'SOUL.md'))) {
      if (caller.isDefault) {
        return { allowed: true, canonicalPath }
      }
      return { allowed: false, reason: 'Only the default chief role can read legacy memory/SOUL.md.' }
    }

    // 2. 角色目录白名单文档（roles/<id>/{SOUL,USER,EXAMPLES}.md、助理角色 role.json 及预留 memory/notes/*.md）
    const roleMatch = resolveRoleSubpathAllowed(rolesRootReal, canonicalPath, caller, isCompanion)
    if (roleMatch.matched) {
      return roleMatch.allowed
        ? { allowed: true, canonicalPath }
        : { allowed: false, reason: roleMatch.reason ?? 'Path is outside the allowed cloud read sandbox.' }
    }
  }

  // 3. 技能目录：所有角色（助理、陪伴、后台子任务）均统一按角色 `disabledSkillIds` 排除表放行
  const skillRoots = [
    realUserSkills,
    realBundledSkills,
    path.join(realAgentDir, 'skills'),
  ].filter((dir): dir is string => Boolean(dir))
  for (const rootDir of skillRoots) {
    const skillId = resolveSkillFileId(rootDir, canonicalPath)
    if (skillId) {
      if (isSkillAllowedForRole(caller, skillId)) {
        return { allowed: true, canonicalPath }
      }
      return {
        allowed: false,
        reason: `Skill "${skillId}" is disabled for role "${caller.name}".`,
      }
    }
  }

  return {
    allowed: false,
    reason: options?.skillsOnly
      ? 'Path is outside the allowed skill directory sandbox for this background subtask.'
      : 'Path is outside the allowed cloud read sandbox. Only whitelisted config Markdown docs and authorized cloud skill files may be read.',
  }
}

/** 构造挂在云端会话上的 Pi SDK `tool_call` 拦截扩展，对所有 `read` 调用实施强路径沙盒 */
export function createCloudReadGuardExtension(
  deps: CloudReadGuardDeps,
  options: { roleId?: string; skillsOnly?: boolean } = {}
): ExtensionFactory {
  const roleId = options.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
  return (pi) => {
    pi.on('tool_call', async (event: unknown, ctx?: { cwd?: string; signal?: AbortSignal }) => {
      const ev = (event ?? {}) as {
        toolName?: unknown
        input?: Record<string, unknown>
        args?: Record<string, unknown>
      }
      if (ev.toolName !== 'read') return undefined
      if (ctx?.signal?.aborted) {
        return { block: true, reason: 'Tool call was aborted.' }
      }
      const params = ev.input ?? ev.args ?? {}
      const decision = await resolveCloudReadAccess(deps, params.path, roleId, ctx?.cwd, {
        skillsOnly: options.skillsOnly,
      })
      if (decision.allowed) return undefined
      return { block: true, reason: decision.reason }
    })
  }
}
