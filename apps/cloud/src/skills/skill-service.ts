/**
 * 云端 Agent Skills 文件系统管理服务（磁盘单一真相源，零新增 SQLite 表）。
 *
 * 目录职责：
 * - `bundledSkillsDir`（包内 `skills/<id>/`）：只读内置技能，UI 可查看但禁止覆盖/删除；
 * - `userSkillsDir`（`${dataDir}/skills/<id>/`）：用户可管理技能，支持在线编辑 `SKILL.md`、
 *   管理同目录配套文本/脚本文件（`references/`、`scripts/`、`assets/`）以及 `.zip` 技能包导入；
 * - `agentSkillsDir`（`${agentDir}/skills/<id>/`）：兼容只读发现。
 *
 * 安全硬边界：
 * - Skill ID 严格遵循 `agentskills.io` 规范（`^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`）；
 * - 禁止与内置 Skill 同名覆盖、禁止符号链接、隐藏文件段、`..` 路径穿越与编译型二进制；
 * - `.zip` 导入复用 `pi-bridge/documents` 的 `ZipArchive`（带流式 Zip Bomb 与 CRC32 校验），
 *   先在临时目录完整落盘再原子切换，绝不半途损坏既有技能。
 */

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent'
import {
  isValidCloudSkillId,
  type CloudSkillDetail,
  type CloudSkillDiagnostic,
  type CloudSkillFileEntry,
  type CloudSkillSource,
  type CloudSkillSummary,
} from 'pi-bridge'
import { ZipArchive, ZipError } from 'pi-bridge/documents'
import { withCloudFileLock } from '../memory/memory-store.js'
import type { CloudRoleRecord, CloudStore } from '../store/store.js'
import { writeTextAtomic } from '../utils/atomic-text.js'

/** 技能目录内允许读取与管理的文本/脚本扩展名（兼顾 `references/` 文档与 `scripts/` 可执行文本脚本） */
export const CLOUD_SKILL_ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.py',
  '.sh',
  '.js',
  '.ts',
  '.mjs',
  '.cjs',
])

export const CLOUD_SKILL_MAX_FILE_BYTES = 128 * 1024
export const CLOUD_SKILL_MAX_FILES_PER_SKILL = 30
export const CLOUD_SKILL_MAX_TOTAL_BYTES = 1024 * 1024
export const CLOUD_SKILL_MAX_ZIP_BYTES = 1024 * 1024
const MAX_SKILL_REL_DEPTH = 5
const SKILL_MAIN_FILENAME = 'SKILL.md'

export interface CloudSkillServiceDeps {
  store: CloudStore
  userSkillsDir: string
  bundledSkillsDir?: string
  agentDir: string
}

export interface CloudSkillImportResult {
  ok: true
  skill: CloudSkillDetail
  importedFiles: string[]
  skippedFiles: string[]
  overwritten: boolean
}

export interface CloudSkillMutationError {
  ok: false
  code: 'invalid' | 'not_found' | 'conflict' | 'readonly' | 'too_large'
  error: string
}

/** 判定某角色是否允许使用指定 Skill（默认全选，命中 `disabledSkillIds` 即排除） */
export function isSkillAllowedForRole(
  role: Pick<CloudRoleRecord, 'capabilities'> | null | undefined,
  skillId: string
): boolean {
  const cleanId = skillId.trim().toLowerCase()
  if (!cleanId) return false
  const disabled = role?.capabilities?.disabledSkillIds
  if (!Array.isArray(disabled) || disabled.length === 0) return true
  return !disabled.some((item) => item.trim().toLowerCase() === cleanId)
}

/** 校验并规范化技能内相对路径（返回 POSIX 分隔相对路径；不合法返回 null） */
export function normalizeSkillRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null
  const unified = rawPath.trim().replace(/\\/g, '/')
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified)) return null
  const segments = unified.split('/')
  if (segments.length === 0 || segments.length > MAX_SKILL_REL_DEPTH) return null
  const clean: string[] = []
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) return null
    if (/[<>:"|?*]/.test(seg)) return null
    clean.push(seg)
  }
  const leaf = clean[clean.length - 1]!
  const ext = path.extname(leaf).toLowerCase()
  if (!CLOUD_SKILL_ALLOWED_EXTENSIONS.has(ext)) return null
  return clean.join('/')
}

/** 从 `SKILL.md` 的 YAML frontmatter 解析基础 `name` 与 `description`（用于坏 frontmatter 兜底与 zip 推导 ID） */
export function parseSkillFrontmatterMeta(markdown: string): {
  name?: string
  description?: string
} {
  const normalized = markdown.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(normalized)
  if (!match) return {}
  const body = match[1] ?? ''
  const result: { name?: string; description?: string } = {}
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    const key = kv[1]!.toLowerCase()
    const val = kv[2]!.trim().replace(/^["'](.*)["']$/, '$1').trim()
    if (key === 'name' && val) result.name = val
    if (key === 'description' && val) result.description = val
  }
  return result
}

/** 根据技能目录路径和物理文件路径反推出对应的 Skill ID（兼容目录型 `<id>/SKILL.md` 与根级 `<id>.md`，与 read-guard 对齐） */
export function extractSkillIdFromSkillRecord(skill: {
  name: string
  filePath: string
  baseDir: string
}): string {
  const fileBase = skill.filePath ? path.basename(skill.filePath) : ''
  if (fileBase && fileBase.toLowerCase() !== 'skill.md' && fileBase.toLowerCase().endsWith('.md')) {
    const stem = fileBase.slice(0, -3).trim().toLowerCase()
    if (isValidCloudSkillId(stem)) return stem
  }
  const baseName = path.basename(skill.baseDir || path.dirname(skill.filePath)).trim().toLowerCase()
  if (isValidCloudSkillId(baseName)) return baseName
  return skill.name.trim().toLowerCase()
}

function isMacOsArchiveJunk(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 0) return true
  return parts.some(
    (seg) => seg === '__MACOSX' || seg === '.DS_Store' || seg.startsWith('._')
  )
}

function containsBinaryNullByte(buf: Buffer): boolean {
  return buf.includes(0)
}

function isPathInsideDir(rootReal: string, targetReal: string): boolean {
  const normRoot = process.platform === 'win32' ? path.resolve(rootReal).toLowerCase() : path.resolve(rootReal)
  const normTarget = process.platform === 'win32' ? path.resolve(targetReal).toLowerCase() : path.resolve(targetReal)
  const rel = path.relative(normRoot, normTarget)
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

async function assertPathInsideSkillRoot(skillDir: string, targetPath: string): Promise<boolean> {
  let rootReal: string
  try {
    rootReal = await fs.realpath(skillDir)
  } catch {
    rootReal = path.resolve(skillDir)
  }
  // 向上定位最近存在的祖先并解析 realpath，拒绝沿途符号链接跳出技能根目录
  let cursor = path.resolve(targetPath)
  const trailing: string[] = []
  for (let depth = 0; depth < MAX_SKILL_REL_DEPTH + 4; depth += 1) {
    try {
      const stat = await fs.lstat(cursor)
      if (stat.isSymbolicLink()) return false
      const real = await fs.realpath(cursor)
      const fullReal = trailing.length > 0 ? path.join(real, ...trailing) : real
      return isPathInsideDir(rootReal, fullReal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
      const parent = path.dirname(cursor)
      if (parent === cursor) return false
      trailing.unshift(path.basename(cursor))
      cursor = parent
    }
  }
  return false
}

async function collectSkillFiles(
  skillRoot: string,
  editable: boolean
): Promise<{ files: CloudSkillFileEntry[]; totalBytes: number; latestMtimeMs: number | null }> {
  const files: CloudSkillFileEntry[] = []
  let totalBytes = 0
  let latestMtimeMs: number | null = null

  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_SKILL_REL_DEPTH) return
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = path.join(dir, entry.name)
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      let stat
      try {
        stat = await fs.lstat(fullPath)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        await walk(fullPath, relPosix, depth + 1)
        continue
      }
      if (!stat.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!CLOUD_SKILL_ALLOWED_EXTENSIONS.has(ext)) continue
      files.push({
        path: relPosix,
        sizeBytes: stat.size,
        editable,
      })
      totalBytes += stat.size
      const mtime = Math.floor(stat.mtimeMs)
      if (latestMtimeMs === null || mtime > latestMtimeMs) {
        latestMtimeMs = mtime
      }
    }
  }

  await walk(skillRoot, '', 1)
  files.sort((a, b) => {
    if (a.path === SKILL_MAIN_FILENAME) return -1
    if (b.path === SKILL_MAIN_FILENAME) return 1
    return a.path.localeCompare(b.path)
  })
  return { files, totalBytes, latestMtimeMs }
}

interface DiscoveredSkillEntry {
  id: string
  name: string
  description: string
  source: CloudSkillSource
  editable: boolean
  baseDir: string
  filePath: string
  diagnostics: CloudSkillDiagnostic[]
}

export class CloudSkillService {
  private readonly userSkillsDir: string
  private readonly bundledSkillsDir: string | null
  private readonly agentSkillsDir: string

  constructor(private readonly deps: CloudSkillServiceDeps) {
    this.userSkillsDir = path.resolve(deps.userSkillsDir)
    this.bundledSkillsDir = deps.bundledSkillsDir ? path.resolve(deps.bundledSkillsDir) : null
    this.agentSkillsDir = path.resolve(deps.agentDir, 'skills')
  }

  /** 返回当前已发现的全部云端技能（含内置、用户自定义与兼容 agent/skills） */
  async listSkills(): Promise<CloudSkillSummary[]> {
    const discovered = await this.discoverAll()
    const activeRoles = this.deps.store.listRoles({ includeArchived: false })
    const summaries: CloudSkillSummary[] = []
    for (const item of discovered) {
      const { files, totalBytes, latestMtimeMs } = await collectSkillFiles(item.baseDir, item.editable)
      let assignedRoleCount = 0
      for (const role of activeRoles) {
        if (isSkillAllowedForRole(role, item.id)) assignedRoleCount += 1
      }
      summaries.push({
        id: item.id,
        name: item.name,
        description: item.description,
        source: item.source,
        editable: item.editable,
        fileCount: files.length,
        totalBytes,
        assignedRoleCount,
        totalRoleCount: activeRoles.length,
        ...(item.diagnostics.length > 0 ? { diagnostics: item.diagnostics } : {}),
        updatedAt: latestMtimeMs,
      })
    }
    summaries.sort((a, b) => {
      if (a.source !== b.source) {
        const order: Record<CloudSkillSource, number> = { bundled: 0, user: 1, agent: 2 }
        return order[a.source] - order[b.source]
      }
      return a.id.localeCompare(b.id)
    })
    return summaries
  }

  /** 读取单个技能详情（含 `SKILL.md` 正文与同目录文件列表） */
  async getSkill(skillId: string): Promise<CloudSkillDetail | null> {
    const cleanId = skillId.trim().toLowerCase()
    if (!isValidCloudSkillId(cleanId)) return null
    const discovered = await this.discoverAll()
    const found = discovered.find((item) => item.id === cleanId)
    if (!found) return null
    let content = ''
    try {
      const stat = await fs.lstat(found.filePath)
      if (!stat.isSymbolicLink() && stat.isFile() && stat.size <= CLOUD_SKILL_MAX_FILE_BYTES) {
        content = await fs.readFile(found.filePath, 'utf8')
      }
    } catch {
      content = ''
    }
    const { files, totalBytes, latestMtimeMs } = await collectSkillFiles(found.baseDir, found.editable)
    const activeRoles = this.deps.store.listRoles({ includeArchived: false })
    const assignedRoleCount = activeRoles.filter((role) => isSkillAllowedForRole(role, found.id)).length
    return {
      id: found.id,
      name: found.name,
      description: found.description,
      source: found.source,
      editable: found.editable,
      fileCount: files.length,
      totalBytes,
      assignedRoleCount,
      totalRoleCount: activeRoles.length,
      ...(found.diagnostics.length > 0 ? { diagnostics: found.diagnostics } : {}),
      updatedAt: latestMtimeMs,
      content,
      files,
    }
  }

  /** 读取技能目录内的单个文本/脚本文件 */
  async readSkillFile(
    skillId: string,
    rawRelPath: string
  ): Promise<{ ok: true; path: string; content: string; editable: boolean } | CloudSkillMutationError> {
    const cleanId = skillId.trim().toLowerCase()
    if (!isValidCloudSkillId(cleanId)) {
      return { ok: false, code: 'invalid', error: 'Invalid skill id.' }
    }
    const relPath = normalizeSkillRelativePath(rawRelPath)
    if (!relPath) {
      return { ok: false, code: 'invalid', error: 'Invalid or unsupported skill file path.' }
    }
    const discovered = await this.discoverAll()
    const found = discovered.find((item) => item.id === cleanId)
    if (!found) {
      return { ok: false, code: 'not_found', error: `Skill not found: ${cleanId}` }
    }
    const fullPath = path.join(found.baseDir, ...relPath.split('/'))
    if (!(await assertPathInsideSkillRoot(found.baseDir, fullPath))) {
      return { ok: false, code: 'invalid', error: 'Target file is outside the skill directory.' }
    }
    try {
      const stat = await fs.lstat(fullPath)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { ok: false, code: 'invalid', error: 'Target file is not a readable regular file.' }
      }
      if (stat.size > CLOUD_SKILL_MAX_FILE_BYTES) {
        return {
          ok: false,
          code: 'too_large',
          error: `Skill file exceeds ${CLOUD_SKILL_MAX_FILE_BYTES} bytes limit.`,
        }
      }
      const buf = await fs.readFile(fullPath)
      if (containsBinaryNullByte(buf)) {
        return { ok: false, code: 'invalid', error: 'Binary files cannot be read as text.' }
      }
      return { ok: true, path: relPath, content: buf.toString('utf8'), editable: found.editable }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ok: false, code: 'not_found', error: `File not found: ${relPath}` }
      }
      return { ok: false, code: 'invalid', error: 'Unable to read skill file.' }
    }
  }

  /** 新建或更新用户自定义技能的 `SKILL.md` */
  async saveUserSkill(
    rawSkillId: string,
    content: string
  ): Promise<{ ok: true; skill: CloudSkillDetail } | CloudSkillMutationError> {
    const cleanId = rawSkillId.trim().toLowerCase()
    if (!isValidCloudSkillId(cleanId)) {
      return {
        ok: false,
        code: 'invalid',
        error: 'Skill id must be 1–64 lowercase letters, digits, or hyphens (no leading/trailing hyphen).',
      }
    }
    if (await this.hasReadOnlySkill(cleanId)) {
      return {
        ok: false,
        code: 'readonly',
        error: `Skill "${cleanId}" is a built-in/read-only skill and cannot be overwritten.`,
      }
    }
    if (typeof content !== 'string' || !content.trim()) {
      return { ok: false, code: 'invalid', error: 'SKILL.md content cannot be empty.' }
    }
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > CLOUD_SKILL_MAX_FILE_BYTES) {
      return {
        ok: false,
        code: 'too_large',
        error: `SKILL.md exceeds ${CLOUD_SKILL_MAX_FILE_BYTES} bytes limit.`,
      }
    }
    const skillDir = path.join(this.userSkillsDir, cleanId)
    return withCloudFileLock(skillDir, async () => {
      await fs.mkdir(skillDir, { recursive: true })
      const mainPath = path.join(skillDir, SKILL_MAIN_FILENAME)
      if (!(await assertPathInsideSkillRoot(skillDir, mainPath))) {
        return { ok: false as const, code: 'invalid' as const, error: 'Target path is outside the skill directory.' }
      }
      await writeTextAtomic(mainPath, content)
      const detail = await this.getSkill(cleanId)
      if (!detail) {
        return { ok: false as const, code: 'invalid' as const, error: 'Failed to reload saved skill.' }
      }
      return { ok: true as const, skill: detail }
    })
  }

  /** 新建或更新用户自定义技能内的配套文本/脚本文件（支持 `SKILL.md`、`references/...`、`scripts/...`） */
  async saveUserSkillFile(
    rawSkillId: string,
    rawRelPath: string,
    content: string
  ): Promise<{ ok: true; skill: CloudSkillDetail; path: string } | CloudSkillMutationError> {
    const cleanId = rawSkillId.trim().toLowerCase()
    if (!isValidCloudSkillId(cleanId)) {
      return { ok: false, code: 'invalid', error: 'Invalid skill id.' }
    }
    const relPath = normalizeSkillRelativePath(rawRelPath)
    if (!relPath) {
      return {
        ok: false,
        code: 'invalid',
        error: 'Invalid file path or unsupported file extension.',
      }
    }
    if (relPath === SKILL_MAIN_FILENAME) {
      const saved = await this.saveUserSkill(cleanId, content)
      return saved.ok ? { ok: true, skill: saved.skill, path: relPath } : saved
    }
    if (await this.hasReadOnlySkill(cleanId)) {
      return {
        ok: false,
        code: 'readonly',
        error: `Skill "${cleanId}" is read-only and cannot be modified.`,
      }
    }
    const skillDir = path.join(this.userSkillsDir, cleanId)
    return withCloudFileLock(skillDir, async () => {
      if (!existsSync(path.join(skillDir, SKILL_MAIN_FILENAME))) {
        return { ok: false as const, code: 'not_found' as const, error: `User skill not found: ${cleanId}` }
      }
      if (typeof content !== 'string' || content.includes('\0')) {
        return { ok: false as const, code: 'invalid' as const, error: 'File content must be valid UTF-8 text.' }
      }
      const bytes = Buffer.byteLength(content, 'utf8')
      if (bytes > CLOUD_SKILL_MAX_FILE_BYTES) {
        return {
          ok: false as const,
          code: 'too_large' as const,
          error: `File exceeds ${CLOUD_SKILL_MAX_FILE_BYTES} bytes limit.`,
        }
      }
      const existing = await collectSkillFiles(skillDir, true)
      const alreadyExists = existing.files.some((f) => f.path === relPath)
      const prevBytes = existing.files.find((f) => f.path === relPath)?.sizeBytes ?? 0
      if (!alreadyExists && existing.files.length >= CLOUD_SKILL_MAX_FILES_PER_SKILL) {
        return {
          ok: false as const,
          code: 'too_large' as const,
          error: `Skill cannot contain more than ${CLOUD_SKILL_MAX_FILES_PER_SKILL} files.`,
        }
      }
      if (existing.totalBytes - prevBytes + bytes > CLOUD_SKILL_MAX_TOTAL_BYTES) {
        return {
          ok: false as const,
          code: 'too_large' as const,
          error: `Skill total size exceeds ${CLOUD_SKILL_MAX_TOTAL_BYTES} bytes limit.`,
        }
      }

      const targetPath = path.join(skillDir, ...relPath.split('/'))
      if (!(await assertPathInsideSkillRoot(skillDir, targetPath))) {
        return { ok: false as const, code: 'invalid' as const, error: 'Target path is outside the skill directory.' }
      }
      await writeTextAtomic(targetPath, content)
      const detail = await this.getSkill(cleanId)
      if (!detail) {
        return { ok: false as const, code: 'invalid' as const, error: 'Failed to reload updated skill.' }
      }
      return { ok: true as const, skill: detail, path: relPath }
    })
  }

  /** 删除用户自定义技能内的单个配套文件（不允许通过此接口删主文件 `SKILL.md`） */
  async deleteUserSkillFile(
    rawSkillId: string,
    rawRelPath: string
  ): Promise<{ ok: true; skill: CloudSkillDetail } | CloudSkillMutationError> {
    const cleanId = rawSkillId.trim().toLowerCase()
    if (!isValidCloudSkillId(cleanId)) {
      return { ok: false, code: 'invalid', error: 'Invalid skill id.' }
    }
    const relPath = normalizeSkillRelativePath(rawRelPath)
    if (!relPath) {
      return { ok: false, code: 'invalid', error: 'Invalid file path.' }
    }
    if (relPath === SKILL_MAIN_FILENAME) {
      return {
        ok: false,
        code: 'invalid',
        error: 'Cannot delete SKILL.md directly; delete the skill instead.',
      }
    }
    if (await this.hasReadOnlySkill(cleanId)) {
      return { ok: false, code: 'readonly', error: `Skill "${cleanId}" is read-only.` }
    }
    const skillDir = path.join(this.userSkillsDir, cleanId)
    return withCloudFileLock(skillDir, async () => {
      const targetPath = path.join(skillDir, ...relPath.split('/'))
      if (!(await assertPathInsideSkillRoot(skillDir, targetPath))) {
        return { ok: false as const, code: 'invalid' as const, error: 'Target path is outside the skill directory.' }
      }
      try {
        const stat = await fs.lstat(targetPath)
        if (stat.isSymbolicLink() || !stat.isFile()) {
          return { ok: false as const, code: 'not_found' as const, error: `File not found: ${relPath}` }
        }
        await fs.unlink(targetPath)
        // 顺手清理空的子目录（严格路径边界校验，绝不向上越过 skillDir）
        const resolvedSkillDir = path.resolve(skillDir)
        let cursor = path.dirname(path.resolve(targetPath))
        while (cursor !== resolvedSkillDir) {
          const rel = path.relative(resolvedSkillDir, cursor)
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) break
          const remaining = await fs.readdir(cursor).catch(() => [])
          if (remaining.length > 0) break
          await fs.rmdir(cursor).catch(() => undefined)
          cursor = path.dirname(cursor)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { ok: false as const, code: 'not_found' as const, error: `File not found: ${relPath}` }
        }
        return { ok: false as const, code: 'invalid' as const, error: 'Failed to delete skill file.' }
      }
      const detail = await this.getSkill(cleanId)
      if (!detail) {
        return { ok: false as const, code: 'not_found' as const, error: `Skill not found: ${cleanId}` }
      }
      return { ok: true as const, skill: detail }
    })
  }

  /** 删除整个用户自定义技能目录 */
  async deleteUserSkill(rawSkillId: string): Promise<{ ok: true } | CloudSkillMutationError> {
    const cleanId = rawSkillId.trim().toLowerCase()
    if (!isValidCloudSkillId(cleanId)) {
      return { ok: false, code: 'invalid', error: 'Invalid skill id.' }
    }
    if (await this.hasReadOnlySkill(cleanId)) {
      return {
        ok: false,
        code: 'readonly',
        error: `Skill "${cleanId}" is a built-in/read-only skill and cannot be deleted.`,
      }
    }
    const skillDir = path.join(this.userSkillsDir, cleanId)
    return withCloudFileLock(skillDir, async () => {
      if (!existsSync(skillDir)) {
        return { ok: false as const, code: 'not_found' as const, error: `Skill not found: ${cleanId}` }
      }
      await fs.rm(skillDir, { recursive: true, force: true })
      return { ok: true as const }
    })
  }

  /** 从标准 `.zip` 技能包导入/覆盖用户自定义技能（保留 `SKILL.md`、`references/` 与 `scripts/` 文本脚本） */
  async importUserSkillZip(
    zipBytes: Buffer,
    options?: { skillId?: string; overwrite?: boolean }
  ): Promise<CloudSkillImportResult | CloudSkillMutationError> {
    if (!Buffer.isBuffer(zipBytes) || zipBytes.length === 0) {
      return { ok: false, code: 'invalid', error: 'ZIP archive is empty.' }
    }
    if (zipBytes.length > CLOUD_SKILL_MAX_ZIP_BYTES) {
      return {
        ok: false,
        code: 'too_large',
        error: `ZIP archive exceeds ${CLOUD_SKILL_MAX_ZIP_BYTES} bytes limit.`,
      }
    }

    let archive: ZipArchive
    try {
      // 传入紧凑的条目/总解压上限，防伪造中央目录大小的 ZIP Bomb 在内存中展开 64–128 MiB
      archive = ZipArchive.open(zipBytes, {
        maxEntryBytes: CLOUD_SKILL_MAX_FILE_BYTES,
        maxTotalBytes: CLOUD_SKILL_MAX_TOTAL_BYTES,
      })
    } catch (error) {
      const msg = error instanceof ZipError ? error.message : 'Invalid ZIP archive.'
      return { ok: false, code: 'invalid', error: msg }
    }

    const rawEntries = archive
      .names()
      .filter((name) => !name.endsWith('/') && !isMacOsArchiveJunk(name))
    if (rawEntries.length === 0) {
      return { ok: false, code: 'invalid', error: 'ZIP archive contains no usable files.' }
    }

    // 预检路径穿越（任一条目带 `..` 或绝对路径直接整包拒绝）
    for (const rawName of rawEntries) {
      const unified = rawName.replace(/\\/g, '/')
      if (
        unified.startsWith('/') ||
        /^[a-zA-Z]:/.test(unified) ||
        unified.split('/').some((seg) => seg === '..')
      ) {
        return {
          ok: false,
          code: 'invalid',
          error: `ZIP archive contains unsafe path: ${rawName}`,
        }
      }
    }

    // 若所有文件均包在单一顶层目录且该目录下有 SKILL.md，自动剥离顶层目录并提取候选 skillId
    const topFolders = new Set(
      rawEntries.map((name) => {
        const parts = name.replace(/\\/g, '/').split('/').filter(Boolean)
        return parts.length > 1 ? parts[0]! : ''
      })
    )
    let strippedPrefix = ''
    let folderCandidateId = ''
    if (topFolders.size === 1) {
      const only = [...topFolders][0]!
      if (only && rawEntries.some((n) => n.replace(/\\/g, '/') === `${only}/${SKILL_MAIN_FILENAME}`)) {
        strippedPrefix = `${only}/`
        folderCandidateId = only.trim().toLowerCase()
      }
    }

    const extracted = new Map<string, string>()
    const skippedFiles: string[] = []
    let totalBytes = 0

    for (const rawName of rawEntries) {
      const unified = rawName.replace(/\\/g, '/')
      const relRaw = strippedPrefix && unified.startsWith(strippedPrefix)
        ? unified.slice(strippedPrefix.length)
        : unified
      const relPath = normalizeSkillRelativePath(relRaw)
      if (!relPath) {
        skippedFiles.push(relRaw)
        continue
      }
      const declaredSize = archive.entrySize(rawName) ?? 0
      if (declaredSize > CLOUD_SKILL_MAX_FILE_BYTES) {
        return {
          ok: false,
          code: 'too_large',
          error: `File "${relPath}" exceeds ${CLOUD_SKILL_MAX_FILE_BYTES} bytes limit.`,
        }
      }
      let buf: Buffer | null
      try {
        buf = archive.read(rawName)
      } catch (error) {
        const msg = error instanceof ZipError ? error.message : `Failed to extract ${relPath}`
        return { ok: false, code: 'invalid', error: msg }
      }
      if (!buf) continue
      if (buf.length > CLOUD_SKILL_MAX_FILE_BYTES) {
        return {
          ok: false,
          code: 'too_large',
          error: `File "${relPath}" exceeds ${CLOUD_SKILL_MAX_FILE_BYTES} bytes limit.`,
        }
      }
      if (containsBinaryNullByte(buf)) {
        skippedFiles.push(relPath)
        continue
      }
      totalBytes += buf.length
      if (totalBytes > CLOUD_SKILL_MAX_TOTAL_BYTES) {
        return {
          ok: false,
          code: 'too_large',
          error: `Extracted skill exceeds ${CLOUD_SKILL_MAX_TOTAL_BYTES} bytes total limit.`,
        }
      }
      extracted.set(relPath, buf.toString('utf8'))
      if (extracted.size > CLOUD_SKILL_MAX_FILES_PER_SKILL) {
        return {
          ok: false,
          code: 'too_large',
          error: `Skill archive exceeds ${CLOUD_SKILL_MAX_FILES_PER_SKILL} files limit.`,
        }
      }
    }

    const mainContent = extracted.get(SKILL_MAIN_FILENAME)
    if (!mainContent || !mainContent.trim()) {
      return {
        ok: false,
        code: 'invalid',
        error: 'ZIP archive must contain a non-empty SKILL.md at its root or single top-level folder.',
      }
    }

    const meta = parseSkillFrontmatterMeta(mainContent)
    const explicitId = options?.skillId?.trim().toLowerCase() || ''
    const inferredId = (explicitId || meta.name?.trim().toLowerCase() || folderCandidateId).trim()
    if (!isValidCloudSkillId(inferredId)) {
      return {
        ok: false,
        code: 'invalid',
        error:
          'Unable to determine a valid skill id (must be lowercase a-z, 0-9, hyphens, 1-64 chars). Specify a valid "name" in SKILL.md frontmatter or provide skillId.',
      }
    }

    if (await this.hasReadOnlySkill(inferredId)) {
      return {
        ok: false,
        code: 'readonly',
        error: `Skill "${inferredId}" conflicts with a built-in/read-only skill and cannot be overwritten.`,
      }
    }

    await fs.mkdir(this.userSkillsDir, { recursive: true })
    const targetDir = path.join(this.userSkillsDir, inferredId)
    return withCloudFileLock(targetDir, async () => {
      const alreadyExists = existsSync(targetDir)
      if (alreadyExists && !options?.overwrite) {
        return {
          ok: false as const,
          code: 'conflict' as const,
          error: `Skill "${inferredId}" already exists. Enable overwrite to replace it.`,
        }
      }

      const stagingDir = path.join(
        this.userSkillsDir,
        `.${inferredId}.import-${randomBytes(4).toString('hex')}`
      )
      const backupDir = path.join(
        this.userSkillsDir,
        `.${inferredId}.bak-${randomBytes(4).toString('hex')}`
      )
      try {
        await fs.mkdir(stagingDir, { recursive: true })
        for (const [relPath, text] of extracted.entries()) {
          const dest = path.join(stagingDir, ...relPath.split('/'))
          await fs.mkdir(path.dirname(dest), { recursive: true })
          await fs.writeFile(dest, text, 'utf8')
        }
        if (alreadyExists) {
          await fs.rename(targetDir, backupDir)
        }
        try {
          await fs.rename(stagingDir, targetDir)
        } catch (swapError) {
          if (alreadyExists && existsSync(backupDir)) {
            await fs.rename(backupDir, targetDir).catch(() => undefined)
          }
          throw swapError
        }
        if (existsSync(backupDir)) {
          await fs.rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
        }
      } catch (error) {
        await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
        return {
          ok: false as const,
          code: 'invalid' as const,
          error: error instanceof Error ? error.message : 'Failed to install imported skill.',
        }
      }

      const detail = await this.getSkill(inferredId)
      if (!detail) {
        return { ok: false as const, code: 'invalid' as const, error: 'Skill imported but could not be loaded.' }
      }
      return {
        ok: true as const,
        skill: detail,
        importedFiles: [...extracted.keys()].sort(),
        skippedFiles,
        overwritten: alreadyExists,
      }
    })
  }

  private async hasReadOnlySkill(skillId: string): Promise<boolean> {
    if (this.bundledSkillsDir && existsSync(path.join(this.bundledSkillsDir, skillId, SKILL_MAIN_FILENAME))) {
      return true
    }
    if (existsSync(path.join(this.agentSkillsDir, skillId, SKILL_MAIN_FILENAME))) {
      return true
    }
    return false
  }

  private async discoverAll(): Promise<DiscoveredSkillEntry[]> {
    const byId = new Map<string, DiscoveredSkillEntry>()
    const scanSources: Array<{ dir: string | null; source: CloudSkillSource; editable: boolean }> = [
      { dir: this.bundledSkillsDir, source: 'bundled', editable: false },
      { dir: this.agentSkillsDir, source: 'agent', editable: false },
      { dir: this.userSkillsDir, source: 'user', editable: true },
    ]

    for (const src of scanSources) {
      if (!src.dir || !existsSync(src.dir)) continue
      const loaded = loadSkillsFromDir({ dir: src.dir, source: src.source })
      const diagnosticsByPath = new Map<string, CloudSkillDiagnostic[]>()
      for (const diag of loaded.diagnostics) {
        const key = diag.path ? path.resolve(diag.path) : ''
        if (!key) continue
        const list = diagnosticsByPath.get(key) ?? []
        list.push({
          type: diag.type === 'collision' ? 'collision' : 'warning',
          message: diag.message,
        })
        diagnosticsByPath.set(key, list)
      }

      for (const skill of loaded.skills) {
        const id = extractSkillIdFromSkillRecord(skill)
        if (!isValidCloudSkillId(id)) continue
        // 内置与 agent 只读技能优先，禁止用户目录同名影子覆盖
        if (byId.has(id)) continue
        byId.set(id, {
          id,
          name: skill.name || id,
          description: skill.description || '',
          source: src.source,
          editable: src.editable,
          baseDir: path.resolve(skill.baseDir),
          filePath: path.resolve(skill.filePath),
          diagnostics: diagnosticsByPath.get(path.resolve(skill.filePath)) ?? [],
        })
      }

      // 兜底发现 userSkillsDir 中因 frontmatter 告警被 Pi SDK 跳过的目录，便于用户在 UI 里修正或删除
      if (src.source === 'user') {
        const entries = await fs.readdir(src.dir, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue
          const id = entry.name.trim().toLowerCase()
          if (!isValidCloudSkillId(id) || byId.has(id)) continue
          const baseDir = path.join(src.dir, entry.name)
          const filePath = path.join(baseDir, SKILL_MAIN_FILENAME)
          if (!existsSync(filePath)) continue
          const raw = await fs.readFile(filePath, 'utf8').catch(() => '')
          const meta = parseSkillFrontmatterMeta(raw)
          const diags = diagnosticsByPath.get(path.resolve(filePath)) ?? []
          if (!meta.description) {
            diags.push({
              type: 'warning',
              message: 'Missing required "description" in SKILL.md YAML frontmatter; Pi SDK will skip this skill until added.',
            })
          }
          byId.set(id, {
            id,
            name: meta.name || id,
            description: meta.description || '',
            source: 'user',
            editable: true,
            baseDir,
            filePath,
            diagnostics: diags,
          })
        }
      }
    }

    return [...byId.values()]
  }
}
