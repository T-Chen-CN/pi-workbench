import { afterEach, describe, expect, it } from 'vitest'
import { realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent'
import {
  CLOUD_DEFAULT_ROLE_ID,
  normalizeCloudRoleCompanionConfig,
} from 'pi-bridge'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store.js'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store.js'
import {
  buildCompanionSystemPrompt,
  buildMemoryContextBlock,
} from '../../apps/cloud/src/memory/memory-engine.js'
import {
  createCloudReadGuardExtension,
  resolveCloudReadAccess,
  type CloudReadGuardDeps,
} from '../../apps/cloud/src/agent/read-guard.js'
import { writeRoleFiles, writeRoleUserProfile } from '../../apps/cloud/src/roles/role-files.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function makeRole(
  overrides: Partial<CloudRoleRecord> & { id: string; slug: string; name: string }
): CloudRoleRecord {
  const now = Date.now()
  return {
    id: overrides.id,
    slug: overrides.slug,
    name: overrides.name,
    avatar: overrides.avatar ?? 'sparkles',
    description: overrides.description ?? '',
    systemPrompt: overrides.systemPrompt ?? '',
    sessionId: null,
    modelId: null,
    thinkingLevel: null,
    capabilities: {
      desktopDispatch: false,
      webSearch: true,
      memoryReadWrite: true,
      schedules: false,
      knowledgeRead: true,
      knowledgeWrite: false,
      subagents: false,
      allowAsSubagent: true,
      mcpMode: 'none',
    },
    memoryPolicy: overrides.memoryPolicy ?? 'global_plus_role',
    knowledgeTags: [],
    useGlobalUserProfile: overrides.useGlobalUserProfile ?? true,
    ...(overrides.companionConfig ? { companionConfig: overrides.companionConfig } : {}),
    isDefault: overrides.isDefault ?? false,
    archived: overrides.archived ?? false,
    sortOrder: 1,
    createdAt: now,
    updatedAt: now,
  }
}

describe('Cloud Sandboxed read Tool & Native Skills Infrastructure', () => {
  it('enforces strict per-role read sandbox for chief, assistant, and companion roles while blocking sensitive files and escapes', async () => {
    const dir = await makeTempDir('pi-cloud-read-sandbox-')
    const workspaceDir = path.join(dir, 'workspace')
    const agentDir = path.join(dir, 'agent')
    const bundledSkillsDir = path.join(dir, 'bundled-skills')
    const userSkillsDir = path.join(dir, 'skills')
    await fs.mkdir(workspaceDir, { recursive: true })
    await fs.mkdir(agentDir, { recursive: true })
    await fs.mkdir(path.join(bundledSkillsDir, 'builtin-guide'), { recursive: true })
    await fs.mkdir(path.join(userSkillsDir, 'my-notes'), { recursive: true })

    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    await memoryStore.writeDoc('AGENTS.md', 'Global rules')
    await memoryStore.writeDoc('USER.md', 'Global user profile')

    const assistantRole = makeRole({
      id: 'role-writer',
      slug: 'writer',
      name: '写作助手',
      systemPrompt: '你是写作助手',
    })
    const isolatedAssistant = makeRole({
      id: 'role-isolated',
      slug: 'isolated',
      name: '隔离助理',
      memoryPolicy: 'role_only',
      useGlobalUserProfile: false,
    })
    const companionRole = makeRole({
      id: 'role-partner',
      slug: 'partner',
      name: '专属伴侣',
      systemPrompt: '你是温柔伴侣',
      useGlobalUserProfile: true,
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion' }),
    })
    store.upsertRole(assistantRole)
    store.upsertRole(isolatedAssistant)
    store.upsertRole(companionRole)

    await writeRoleFiles(dir, agentDir, assistantRole)
    await writeRoleFiles(dir, agentDir, isolatedAssistant)
    await writeRoleFiles(dir, agentDir, companionRole)
    await writeRoleUserProfile(dir, companionRole.id, '伴侣视角的用户档案')

    // 预留角色扩展 memory/*.md 子目录与各类敏感文件
    const partnerMemoryDir = path.join(dir, 'roles', companionRole.id, 'memory')
    await fs.mkdir(partnerMemoryDir, { recursive: true })
    const partnerDiaryMd = path.join(partnerMemoryDir, '2026-12-02.md')
    await fs.writeFile(partnerDiaryMd, '# 今天的心情\n很好。', 'utf8')

    const bundledSkillFile = path.join(bundledSkillsDir, 'builtin-guide', 'SKILL.md')
    await fs.writeFile(bundledSkillFile, '---\nname: builtin-guide\ndescription: test\n---\nBody', 'utf8')
    const userSkillFile = path.join(userSkillsDir, 'my-notes', 'SKILL.md')
    await fs.writeFile(userSkillFile, '---\nname: my-notes\ndescription: test\n---\nBody', 'utf8')
    const userSkillScript = path.join(userSkillsDir, 'my-notes', 'run.sh')
    await fs.writeFile(userSkillScript, '#!/bin/sh\necho hi', 'utf8')
    const userSkillBinary = path.join(userSkillsDir, 'my-notes', 'payload.bin')
    await fs.writeFile(userSkillBinary, Buffer.from([0x00, 0x01, 0x02, 0x03]))

    const authFile = path.join(agentDir, 'auth.json')
    await fs.writeFile(authFile, '{"secret":"nope"}', 'utf8')
    const fakeSession = path.join(dir, 'roles', companionRole.id, 'sessions', 's1.jsonl')
    await fs.writeFile(fakeSession, '{"msg":"private"}\n', 'utf8')

    const deps: CloudReadGuardDeps = {
      store,
      dataDir: dir,
      agentDir,
      workspaceDir,
      bundledSkillsDir,
      userSkillsDir,
    }

    const globalAgents = path.join(dir, 'memory', 'AGENTS.md')
    const globalUser = path.join(dir, 'memory', 'USER.md')
    const writerSoul = path.join(dir, 'roles', assistantRole.id, 'SOUL.md')
    const writerRoleJson = path.join(dir, 'roles', assistantRole.id, 'role.json')
    const partnerSoul = path.join(dir, 'roles', companionRole.id, 'SOUL.md')
    const partnerUser = path.join(dir, 'roles', companionRole.id, 'USER.md')
    const partnerRoleJson = path.join(dir, 'roles', companionRole.id, 'role.json')
    const partnerExamplesMissing = path.join(dir, 'roles', companionRole.id, 'EXAMPLES.md')
    const cloudDb = path.join(dir, 'cloud.db')

    // 1. 主管家：全局 MD + 任意角色 MD 与 role.json + 预留角色 memory/*.md + 全部技能文本文件
    expect((await resolveCloudReadAccess(deps, globalAgents, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, globalUser, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, partnerSoul, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, partnerRoleJson, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, writerRoleJson, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, partnerDiaryMd, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, bundledSkillFile, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, userSkillFile, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    // 主管家也绝不能读数据库、auth.json、会话 JSONL、二进制文件或沙盒外路径；技能附属脚本文件可读
    expect((await resolveCloudReadAccess(deps, cloudDb, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, authFile, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, fakeSession, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, userSkillScript, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, userSkillBinary, CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, path.join(dir, '..', 'etc', 'passwd'), CLOUD_DEFAULT_ROLE_ID)).allowed).toBe(false)

    // 2. 普通助理：可读自己（含 role.json）+ 全局 MD + 技能，不能读他角色（含他角色 role.json）
    expect((await resolveCloudReadAccess(deps, writerSoul, assistantRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, writerRoleJson, assistantRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, globalUser, assistantRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, globalAgents, assistantRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, bundledSkillFile, assistantRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, partnerSoul, assistantRole.id)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, partnerRoleJson, assistantRole.id)).allowed).toBe(false)
    // 后台 Sub-Agent（skillsOnly）禁止读任何 role.json
    expect(
      (await resolveCloudReadAccess(deps, writerRoleJson, assistantRole.id, undefined, { skillsOnly: true }))
        .allowed
    ).toBe(false)

    // 隔离助理（role_only + useGlobalUserProfile=false）：不能读全局 USER.md 与 AGENTS.md
    expect((await resolveCloudReadAccess(deps, globalUser, isolatedAssistant.id)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, globalAgents, isolatedAssistant.id)).allowed).toBe(false)

    // 3. 陪伴模式：可读自己 SOUL/USER/EXAMPLES(含尚未创建) + 自己 memory/*.md + 全局 USER.md + 全部未剔除技能（含内置与自定义）；
    //    禁止 AGENTS.md、他角色、role.json、sessions，以及通过 disabledSkillIds 显式剔除的技能
    expect((await resolveCloudReadAccess(deps, partnerSoul, companionRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, partnerUser, companionRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, partnerExamplesMissing, companionRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, partnerDiaryMd, companionRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, globalUser, companionRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, userSkillFile, companionRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, bundledSkillFile, companionRole.id)).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, globalAgents, companionRole.id)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, writerSoul, companionRole.id)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, partnerRoleJson, companionRole.id)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, fakeSession, companionRole.id)).allowed).toBe(false)

    // 剔除 builtin-guide 后，陪伴角色立刻失去对该技能的读权限
    store.upsertRole({
      ...companionRole,
      capabilities: {
        ...companionRole.capabilities,
        disabledSkillIds: ['builtin-guide'],
      },
    })
    expect((await resolveCloudReadAccess(deps, bundledSkillFile, companionRole.id)).allowed).toBe(false)
    expect((await resolveCloudReadAccess(deps, userSkillFile, companionRole.id)).allowed).toBe(true)

    // 4. tool_call 扩展拦截测试：非 read 工具透传，越权 read 阻断
    let hook:
      | ((ev: { toolName: string; input?: Record<string, unknown> }) => Promise<{ block: boolean; reason?: string } | undefined>)
      | null = null
    createCloudReadGuardExtension(deps, { roleId: companionRole.id })({
      on: (name: string, fn: typeof hook) => {
        if (name === 'tool_call') hook = fn
      },
    } as never)
    expect(hook).not.toBeNull()
    expect(await hook!({ toolName: 'remember', input: { content: 'ok' } })).toBeUndefined()
    expect(await hook!({ toolName: 'read', input: { path: `@${partnerSoul}` } })).toBeUndefined()
    const blocked = await hook!({ toolName: 'read', input: { path: cloudDb } })
    expect(blocked?.block).toBe(true)

    // 5. 路径索引注入验证（助理模式与陪伴模式各自只看到自己有权读的路径）
    const chiefCtx = await buildMemoryContextBlock(memoryStore, '整理配置', undefined, {
      role: store.getRole(CLOUD_DEFAULT_ROLE_ID),
      docPathIndex: { dataDir: dir, roles: store.listRoles({ includeArchived: false }) },
    })
    expect(chiefCtx).toContain('Cloud Config Document Paths')
    expect(chiefCtx).toContain(globalAgents)
    expect(chiefCtx).toContain(companionRole.id)
    expect(chiefCtx).toContain('role.json')

    const writerCtx = await buildMemoryContextBlock(memoryStore, '写文章', undefined, {
      role: assistantRole,
      docPathIndex: { dataDir: dir },
    })
    expect(writerCtx).toContain(assistantRole.id)
    expect(writerCtx).toContain('role.json')
    expect(writerCtx).not.toContain(companionRole.id)

    const companionCtx = await buildCompanionSystemPrompt(memoryStore, '聊聊', {
      role: companionRole,
      roleSoulText: '你是温柔伴侣',
      docPathIndex: { dataDir: dir },
    })
    expect(companionCtx).toContain(companionRole.id)
    expect(companionCtx).toContain(globalUser)
    expect(companionCtx).not.toContain('AGENTS.md')
    expect(companionCtx).not.toContain('role.json')

    store.close()
  })

  it('discovers native SKILL.md via Pi SDK DefaultResourceLoader and filters bundled skills for companion roles', async () => {
    const dir = await makeTempDir('pi-cloud-native-skills-')
    const workspaceDir = path.join(dir, 'workspace')
    const agentDir = path.join(dir, 'agent')
    const bundledSkillsDir = path.join(dir, 'bundled-skills')
    const userSkillsDir = path.join(dir, 'skills')
    await fs.mkdir(workspaceDir, { recursive: true })
    await fs.mkdir(agentDir, { recursive: true })
    await fs.mkdir(path.join(bundledSkillsDir, 'doc-ops'), { recursive: true })
    await fs.mkdir(path.join(userSkillsDir, 'daily-journal'), { recursive: true })

    await fs.writeFile(
      path.join(bundledSkillsDir, 'doc-ops', 'SKILL.md'),
      '---\nname: doc-ops\ndescription: Builtin doc authoring guide\n---\n# Doc Ops\n',
      'utf8'
    )
    await fs.writeFile(
      path.join(userSkillsDir, 'daily-journal', 'SKILL.md'),
      '---\nname: daily-journal\ndescription: Personal journal style\n---\n# Journal\n',
      'utf8'
    )

    const settingsManager = SettingsManager.create(workspaceDir, agentDir, {
      projectTrusted: false,
    })

    // 助理角色：同时发现内置与用户自定义 Skills
    const assistantLoader = new DefaultResourceLoader({
      cwd: workspaceDir,
      agentDir,
      settingsManager,
      noExtensions: true,
      additionalSkillPaths: [bundledSkillsDir, userSkillsDir],
    })
    await assistantLoader.reload()
    const assistantSkillNames = assistantLoader.getSkills().skills.map((s) => s.name)
    expect(assistantSkillNames).toContain('doc-ops')
    expect(assistantSkillNames).toContain('daily-journal')

    // 陪伴角色：通过 skillsOverride 仅保留用户目录 Skills，排除内置工程类 Skills
    // 两侧必须统一做 realpath，避免 macOS（/var → /private/var）与 Windows 8.3 短路径（RUNNER~1）失配
    const normReal = (p: string) => {
      const resolved = realpathSync(p)
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved
    }
    const userSkillsReal = normReal(userSkillsDir)
    const companionLoader = new DefaultResourceLoader({
      cwd: workspaceDir,
      agentDir,
      settingsManager,
      noExtensions: true,
      additionalSkillPaths: [bundledSkillsDir, userSkillsDir],
      skillsOverride: (base) => ({
        skills: base.skills.filter((skill) => {
          const rel = path.relative(userSkillsReal, normReal(skill.filePath))
          return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
        }),
        diagnostics: base.diagnostics,
      }),
    })
    await companionLoader.reload()
    const companionSkillNames = companionLoader.getSkills().skills.map((s) => s.name)
    expect(companionSkillNames).toContain('daily-journal')
    expect(companionSkillNames).not.toContain('doc-ops')
  })
})
