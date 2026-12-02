/**
 * Cloud Skills 全生命周期管理 & 受控云端 Bash & Sub-Agent 继承 回归测试：
 * - CloudSkillService：bundled/user/agent 发现、SKILL.md & 附属文件 CRUD、.zip 导入（剥离单顶层、防穿越/二进制/同名冲突/覆盖）
 * - 按角色 disabledSkillIds 过滤：assistant/companion 统一实时过滤 + 陪伴模式 staticPrompt 注入 <available_skills>
 * - read-guard：允许技能目录附属脚本、按 disabledSkillIds 拦截、Sub-Agent skillsOnly 模式严禁越界读 SOUL/USER/AGENTS
 * - CloudBashRuntime & createCloudBashToolExtension：环境变量清洗剥离 PI_CLOUD_* 与密钥、workspace cwd/HOME、输出脱敏、超时/Abort 终止、陪伴模式默认关闭 bash
 * - CloudSubagentRunner：继承目标角色 Skill + skillsOnly read + caller ∩ target 交集 bash
 * - Cloud Server REST：/v1/skills* CRUD + .zip 导入 + skillsDirty 标脏 + POST /v1/runtime/restart 闲时平滑重启与忙时 409 Conflict
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CLOUD_DEFAULT_ROLE_ID,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
} from 'pi-bridge'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store'
import { createCloudMemoryExtension } from '../../apps/cloud/src/memory/memory-engine'
import {
  CloudSkillService,
  isSkillAllowedForRole,
} from '../../apps/cloud/src/skills/skill-service'
import {
  resolveCloudReadAccess,
  type CloudReadGuardDeps,
} from '../../apps/cloud/src/agent/read-guard'
import {
  CloudBashRuntime,
  buildScrubbedCloudBashEnv,
  createCloudBashToolExtension,
} from '../../apps/cloud/src/agent/bash-tool'
import {
  compileRoleSubagentPolicy,
  compileRoleToolPolicy,
  intersectRoleSubagentPolicies,
} from '../../apps/cloud/src/roles/role-policy'
import { writeRoleFiles } from '../../apps/cloud/src/roles/role-files'
import { CloudSubagentRunner } from '../../apps/cloud/src/subagent/runner'
import { CloudKnowledgeService } from '../../apps/cloud/src/knowledge/knowledge-service'
import { createCloudServer } from '../../apps/cloud/src/main'
import type { EphemeralPromptOptions, EphemeralPromptResult } from 'pi-bridge'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeRole(
  overrides: Omit<Partial<CloudRoleRecord>, 'capabilities'> & {
    id: string
    slug: string
    name: string
    capabilities?: Partial<CloudRoleRecord['capabilities']>
  }
): CloudRoleRecord {
  const now = Date.now()
  const companionConfig = overrides.companionConfig
  const isCompanion = companionConfig?.mode === 'companion'
  return {
    id: overrides.id,
    slug: overrides.slug,
    name: overrides.name,
    avatar: overrides.avatar ?? 'sparkles',
    description: overrides.description ?? '',
    systemPrompt: overrides.systemPrompt ?? '',
    isDefault: overrides.isDefault ?? false,
    archived: overrides.archived ?? false,
    sortOrder: overrides.sortOrder ?? 10,
    modelId: overrides.modelId ?? null,
    thinkingLevel: overrides.thinkingLevel ?? null,
    memoryPolicy: overrides.memoryPolicy ?? 'global_plus_role',
    knowledgeTags: overrides.knowledgeTags ?? [],
    capabilities: normalizeCloudRoleCapabilities(overrides.capabilities, undefined, {
      companion: isCompanion,
    }),
    useGlobalUserProfile: overrides.useGlobalUserProfile ?? true,
    ...(companionConfig ? { companionConfig } : {}),
    sessionId: overrides.sessionId ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for condition')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('CloudSkillService (CRUD, companion files, .zip import)', () => {
  it('lists bundled/user/agent skills, supports multi-file CRUD, and blocks readonly/traversal writes', async () => {
    const dir = await makeTempDir('pi-cloud-skills-svc-')
    const bundledDir = path.join(dir, 'bundled')
    const userDir = path.join(dir, 'skills')
    const agentDir = path.join(dir, 'agent')
    await fs.mkdir(path.join(bundledDir, 'builtin-ops'), { recursive: true })
    await fs.mkdir(path.join(agentDir, 'skills', 'legacy-helper'), { recursive: true })
    await fs.writeFile(
      path.join(bundledDir, 'builtin-ops', 'SKILL.md'),
      '---\nname: builtin-ops\ndescription: Built-in operations guide\n---\n# Ops\n',
      'utf8'
    )
    await fs.writeFile(
      path.join(agentDir, 'skills', 'legacy-helper', 'SKILL.md'),
      '---\nname: legacy-helper\ndescription: Agent dir skill\n---\n# Legacy\n',
      'utf8'
    )

    const store = await CloudStore.open(dir)
    const svc = new CloudSkillService({
      store,
      userSkillsDir: userDir,
      bundledSkillsDir: bundledDir,
      agentDir,
    })

    // 1. Save a new user skill + companion files
    const created = await svc.saveUserSkill(
      'daily-brief',
      '---\nname: daily-brief\ndescription: Morning briefing workflow\n---\nRun scripts/fetch.py\n'
    )
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.skill.source).toBe('user')
    expect(created.skill.editable).toBe(true)

    const savedScript = await svc.saveUserSkillFile(
      'daily-brief',
      'scripts/fetch.py',
      'print("hello brief")\n'
    )
    expect(savedScript.ok).toBe(true)
    const savedRef = await svc.saveUserSkillFile(
      'daily-brief',
      'references/format.md',
      '# Output Format\nKeep it concise.\n'
    )
    expect(savedRef.ok).toBe(true)

    // 2. List discovers all 3 sources with accurate file counts
    const list = await svc.listSkills()
    expect(list.map((s) => `${s.id}:${s.source}:${s.editable}`).sort()).toEqual([
      'builtin-ops:bundled:false',
      'daily-brief:user:true',
      'legacy-helper:agent:false',
    ])
    const briefSummary = list.find((s) => s.id === 'daily-brief')!
    expect(briefSummary.fileCount).toBe(3)
    expect(briefSummary.assignedRoleCount).toBe(1) // default role

    // 3. Read companion file & delete companion file
    const readPy = await svc.readSkillFile('daily-brief', 'scripts/fetch.py')
    expect(readPy.ok).toBe(true)
    if (readPy.ok) expect(readPy.content).toContain('hello brief')

    const delMain = await svc.deleteUserSkillFile('daily-brief', 'SKILL.md')
    expect(delMain.ok).toBe(false)

    const delRef = await svc.deleteUserSkillFile('daily-brief', 'references/format.md')
    expect(delRef.ok).toBe(true)
    if (delRef.ok) expect(delRef.skill.fileCount).toBe(2)

    // 4. Guardrails: readonly collision, path traversal, binary extension
    const overwriteBundled = await svc.saveUserSkill(
      'builtin-ops',
      '---\nname: builtin-ops\ndescription: Hijack\n---\n'
    )
    expect(overwriteBundled.ok).toBe(false)
    if (!overwriteBundled.ok) expect(overwriteBundled.code).toBe('readonly')

    const delBundled = await svc.deleteUserSkill('builtin-ops')
    expect(delBundled.ok).toBe(false)
    if (!delBundled.ok) expect(delBundled.code).toBe('readonly')

    const traversal = await svc.saveUserSkillFile('daily-brief', '../escape.md', 'nope')
    expect(traversal.ok).toBe(false)

    const binaryExt = await svc.saveUserSkillFile('daily-brief', 'bin/tool.exe', 'MZ')
    expect(binaryExt.ok).toBe(false)

    // 5. Delete custom skill
    const deleted = await svc.deleteUserSkill('daily-brief')
    expect(deleted.ok).toBe(true)
    expect((await svc.getSkill('daily-brief'))).toBeNull()

    store.close()
  })

  it('imports multi-file .zip skill packages with single-wrapper stripping, filtering, and conflict/overwrite handling', async () => {
    const dir = await makeTempDir('pi-cloud-skills-zip-')
    const bundledDir = path.join(dir, 'bundled')
    const userDir = path.join(dir, 'skills')
    const agentDir = path.join(dir, 'agent')
    await fs.mkdir(path.join(bundledDir, 'reserved-skill'), { recursive: true })
    await fs.writeFile(
      path.join(bundledDir, 'reserved-skill', 'SKILL.md'),
      '---\nname: reserved-skill\ndescription: Reserved\n---\n',
      'utf8'
    )

    const store = await CloudStore.open(dir)
    const svc = new CloudSkillService({
      store,
      userSkillsDir: userDir,
      bundledSkillsDir: bundledDir,
      agentDir,
    })

    const zipBytes = Buffer.from(
      zipSync({
        'weather-pack/SKILL.md': strToU8(
          '---\nname: weather-pack\ndescription: Fetch weather forecasts\n---\nUse scripts/check.py.\n'
        ),
        'weather-pack/scripts/check.py': strToU8('print("sunny")\n'),
        'weather-pack/references/cities.json': strToU8('["Beijing","Shanghai"]\n'),
        'weather-pack/.DS_Store': strToU8('junk'),
        'weather-pack/bin/native.exe': strToU8('MZ\x90\x00'),
      })
    )

    const imported = await svc.importUserSkillZip(zipBytes)
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    expect(imported.skill.id).toBe('weather-pack')
    expect(imported.importedFiles.sort()).toEqual([
      'SKILL.md',
      'references/cities.json',
      'scripts/check.py',
    ])
    // .DS_Store is silently ignored as macOS junk; bin/native.exe is reported in skippedFiles
    expect(imported.skippedFiles).toContain('bin/native.exe')
    expect(imported.overwritten).toBe(false)

    // Duplicate import without overwrite returns 409 conflict
    const conflict = await svc.importUserSkillZip(zipBytes)
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.code).toBe('conflict')

    // Overwrite replaces cleanly
    const updatedZip = Buffer.from(
      zipSync({
        'weather-pack/SKILL.md': strToU8(
          '---\nname: weather-pack\ndescription: Updated weather v2\n---\nV2 body\n'
        ),
      })
    )
    const overwritten = await svc.importUserSkillZip(updatedZip, { overwrite: true })
    expect(overwritten.ok).toBe(true)
    if (overwritten.ok) {
      expect(overwritten.overwritten).toBe(true)
      expect(overwritten.skill.description).toBe('Updated weather v2')
      expect(overwritten.skill.fileCount).toBe(1)
    }

    // Bundled skill collision rejected even with overwrite: true
    const bundledCollisionZip = Buffer.from(
      zipSync({
        'reserved-skill/SKILL.md': strToU8(
          '---\nname: reserved-skill\ndescription: Override attempt\n---\n'
        ),
      })
    )
    const blocked = await svc.importUserSkillZip(bundledCollisionZip, { overwrite: true })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe('readonly')

    // Path traversal inside ZIP rejected
    const badZip = Buffer.from(
      zipSync({
        'SKILL.md': strToU8('---\nname: bad-pack\ndescription: Bad\n---\n'),
        '../outside.txt': strToU8('pwned'),
      })
    )
    const badRes = await svc.importUserSkillZip(badZip)
    expect(badRes.ok).toBe(false)

    store.close()
  })
})

describe('Per-role disabledSkillIds, Companion Skill prompt injection, and Sub-Agent skillsOnly read-guard', () => {
  it('filters skills live in before_agent_start for both assistant and companion roles without runtime restart', async () => {
    const dir = await makeTempDir('pi-cloud-skills-prompt-')
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)

    const companionRole = makeRole({
      id: 'role-companion',
      slug: 'luna',
      name: '小月',
      systemPrompt: '你是温柔的朋友',
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion' }),
      capabilities: { disabledSkillIds: ['ops-tool'] },
    })
    const assistantRole = makeRole({
      id: 'role-assistant',
      slug: 'coder',
      name: '工程师',
      capabilities: { disabledSkillIds: ['diary-prompt'] },
    })
    store.upsertRole(companionRole)
    store.upsertRole(assistantRole)

    const sampleSkills = [
      {
        name: 'ops-tool',
        description: 'Ops diagnostics',
        filePath: path.join(dir, 'skills', 'ops-tool', 'SKILL.md'),
        baseDir: path.join(dir, 'skills', 'ops-tool'),
        sourceInfo: { scope: 'user', origin: 'user', path: '' },
        disableModelInvocation: false,
      },
      {
        name: 'diary-prompt',
        description: 'Journaling helper',
        filePath: path.join(dir, 'skills', 'diary-prompt', 'SKILL.md'),
        baseDir: path.join(dir, 'skills', 'diary-prompt'),
        sourceInfo: { scope: 'user', origin: 'user', path: '' },
        disableModelInvocation: false,
      },
    ]

    // 1. Companion mode receives <available_skills> containing only diary-prompt (ops-tool excluded)
    let currentRole: CloudRoleRecord = companionRole
    let beforeStartHook: ((ev: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>) | null =
      null
    createCloudMemoryExtension(memoryStore, {
      resolveRoleContext: async () => ({
        role: currentRole,
        roleSoulText: currentRole.systemPrompt,
      }),
    })({
      on: (name: string, fn: unknown) => {
        if (name === 'before_agent_start') {
          beforeStartHook = fn as typeof beforeStartHook
        }
      },
    } as never)

    expect(beforeStartHook).not.toBeNull()
    const compEvent: Record<string, unknown> = {
      prompt: '今晚聊聊',
      systemPrompt: 'base system prompt',
      systemPromptOptions: { skills: [...sampleSkills] },
    }
    const compResult = await beforeStartHook!(compEvent)
    expect(typeof compResult?.systemPrompt).toBe('string')
    const compSys = String(compResult?.systemPrompt ?? '')
    expect(compSys).toContain('<available_skills>')
    expect(compSys).toContain('diary-prompt')
    expect(compSys).not.toContain('ops-tool')

    // 2. Assistant mode mutates event.systemPromptOptions.skills live before reading event.systemPrompt
    currentRole = assistantRole
    const asstOpts = { skills: [...sampleSkills] }
    const asstEvent: Record<string, unknown> = {
      prompt: '帮我查日志',
      systemPromptOptions: asstOpts,
      get systemPrompt() {
        return `SDK_PROMPT:${asstOpts.skills.map((s) => s.name).join(',')}`
      },
    }
    const asstResult = await beforeStartHook!(asstEvent)
    const asstSys = String(asstResult?.systemPrompt ?? '')
    expect(asstSys).toContain('SDK_PROMPT:ops-tool')
    expect(asstSys).not.toContain('diary-prompt')

    // 3. Companion with ALL skills disabled emits zero <available_skills> block
    currentRole = {
      ...companionRole,
      capabilities: { ...companionRole.capabilities, disabledSkillIds: ['ops-tool', 'diary-prompt'] },
    }
    const compEmptyEvent: Record<string, unknown> = {
      prompt: '晚安',
      systemPrompt: 'base',
      systemPromptOptions: { skills: [...sampleSkills] },
    }
    const compEmptyRes = await beforeStartHook!(compEmptyEvent)
    expect(String(compEmptyRes?.systemPrompt ?? '')).not.toContain('<available_skills>')

    expect(isSkillAllowedForRole(companionRole, 'diary-prompt')).toBe(true)
    expect(isSkillAllowedForRole(companionRole, 'ops-tool')).toBe(false)

    store.close()
  })

  it('enforces skillsOnly read-guard for Sub-Agents (blocks SOUL/USER/AGENTS and excluded skills)', async () => {
    const dir = await makeTempDir('pi-cloud-skills-only-read-')
    const agentDir = path.join(dir, 'agent')
    const workspaceDir = path.join(dir, 'workspace')
    const userSkillsDir = path.join(dir, 'skills')
    await fs.mkdir(path.join(userSkillsDir, 'allowed-skill', 'scripts'), { recursive: true })
    await fs.mkdir(path.join(userSkillsDir, 'blocked-skill'), { recursive: true })
    await fs.mkdir(agentDir, { recursive: true })
    await fs.mkdir(workspaceDir, { recursive: true })

    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    await memoryStore.writeDoc('USER.md', 'private user info')
    await memoryStore.writeDoc('AGENTS.md', 'rules')

    const specialist = makeRole({
      id: 'role-spec',
      slug: 'spec',
      name: '专家',
      systemPrompt: 'secret soul',
      capabilities: { allowAsSubagent: true, disabledSkillIds: ['blocked-skill'] },
    })
    store.upsertRole(specialist)
    await writeRoleFiles(dir, agentDir, specialist)

    const allowedMd = path.join(userSkillsDir, 'allowed-skill', 'SKILL.md')
    const allowedPy = path.join(userSkillsDir, 'allowed-skill', 'scripts', 'run.py')
    const blockedMd = path.join(userSkillsDir, 'blocked-skill', 'SKILL.md')
    await fs.writeFile(allowedMd, '---\nname: allowed-skill\ndescription: ok\n---\n', 'utf8')
    await fs.writeFile(allowedPy, 'print(1)\n', 'utf8')
    await fs.writeFile(blockedMd, '---\nname: blocked-skill\ndescription: no\n---\n', 'utf8')

    const deps: CloudReadGuardDeps = {
      store,
      dataDir: dir,
      agentDir,
      workspaceDir,
      userSkillsDir,
    }

    // skillsOnly: true allows authorized skill & script, blocks SOUL/USER/AGENTS & excluded skill
    expect((await resolveCloudReadAccess(deps, allowedMd, specialist.id, undefined, { skillsOnly: true })).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, allowedPy, specialist.id, undefined, { skillsOnly: true })).allowed).toBe(true)
    expect((await resolveCloudReadAccess(deps, blockedMd, specialist.id, undefined, { skillsOnly: true })).allowed).toBe(false)
    expect(
      (await resolveCloudReadAccess(deps, path.join(dir, 'roles', specialist.id, 'SOUL.md'), specialist.id, undefined, { skillsOnly: true }))
        .allowed
    ).toBe(false)
    expect(
      (await resolveCloudReadAccess(deps, path.join(dir, 'memory', 'USER.md'), specialist.id, undefined, { skillsOnly: true }))
        .allowed
    ).toBe(false)
    expect(
      (await resolveCloudReadAccess(deps, path.join(dir, 'memory', 'AGENTS.md'), specialist.id, undefined, { skillsOnly: true }))
        .allowed
    ).toBe(false)

    store.close()
  })
})

describe('Controlled Cloud Bash & Sub-Agent Bash/Skill Inheritance', () => {
  it('scrubs PI_CLOUD_* and secrets from env, runs inside workspaceDir, redacts output, and respects companion default bash=false', async () => {
    const dir = await makeTempDir('pi-cloud-bash-')
    const workspaceDir = path.join(dir, 'workspace')
    const userSkillsDir = path.join(dir, 'skills')
    await fs.mkdir(workspaceDir, { recursive: true })
    await fs.mkdir(userSkillsDir, { recursive: true })

    // 1. Env scrubber unit test
    const scrubbed = buildScrubbedCloudBashEnv({
      workspaceDir,
      userSkillsDir,
      sourceEnv: {
        PATH: process.env.PATH,
        PI_CLOUD_ENC_KEY: 'super-secret-enc-key',
        PI_CLOUD_COOKIE_SECRET: 'super-secret-cookie',
        OPENAI_API_KEY: 'sk-live-secret-12345678901234567890',
        DEEPSEEK_API_KEY: 'sk-ds-secret',
        HTTPS_PROXY: 'http://user:pass@proxy.internal:8080',
        HTTP_PROXY: 'http://proxy.safe:8080',
        LANG: 'en_US.UTF-8',
      },
    })
    expect(scrubbed.PI_CLOUD_ENC_KEY).toBeUndefined()
    expect(scrubbed.PI_CLOUD_COOKIE_SECRET).toBeUndefined()
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined()
    expect(scrubbed.DEEPSEEK_API_KEY).toBeUndefined()
    expect(scrubbed.HTTPS_PROXY).toBeUndefined() // credentialed proxy stripped
    expect(scrubbed.HTTP_PROXY).toBe('http://proxy.safe:8080') // safe proxy preserved
    expect(scrubbed.HOME).toBe(workspaceDir)
    expect(scrubbed.PI_CLOUD_WORKSPACE_DIR).toBe(workspaceDir)

    // 2. Real execution + redaction + role capability gate
    const store = await CloudStore.open(dir)
    const companionRole = makeRole({
      id: 'role-comp',
      slug: 'comp',
      name: '陪伴角色',
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion' }),
    })
    store.upsertRole(companionRole)
    expect(companionRole.capabilities.bash).toBe(false)
    expect(compileRoleToolPolicy(companionRole).toolAllowlist).not.toContain('bash')

    const runtime = new CloudBashRuntime({ workspaceDir, userSkillsDir })

    let registeredExec:
      | ((
          toolCallId: string,
          params: { command: string; timeout?: number },
          signal?: AbortSignal
        ) => Promise<{
          content: Array<{ type: string; text: string }>
          isError?: boolean
          details?: Record<string, unknown>
        }>)
      | null = null

    // Companion role execution blocked dynamically
    createCloudBashToolExtension({ store, runtime }, { roleId: companionRole.id })({
      registerTool: (tool: { execute: typeof registeredExec }) => {
        registeredExec = tool.execute
      },
    } as never)
    expect(registeredExec).not.toBeNull()
    const compBlocked = await registeredExec!('tc-1', { command: 'echo hi' })
    expect(compBlocked.isError).toBe(true)
    expect(compBlocked.content[0]?.text).toContain('disabled')

    // Default assistant role executes inside workspaceDir with redacted output
    registeredExec = null
    createCloudBashToolExtension({ store, runtime }, { roleId: CLOUD_DEFAULT_ROLE_ID })({
      registerTool: (tool: { execute: typeof registeredExec }) => {
        registeredExec = tool.execute
      },
    } as never)
    const okRes = await registeredExec!('tc-2', {
      command: `node -e "console.log(process.cwd()); console.log('env=' + String(process.env.PI_CLOUD_ENC_KEY)); console.log('sk-1234567890abcdefghijklmnop')"`,
    })
    const outText = okRes.content[0]?.text ?? ''
    expect(okRes.isError).not.toBe(true)
    expect(outText.toLowerCase()).toContain(path.basename(workspaceDir).toLowerCase())
    expect(outText).toContain('env=undefined')
    expect(outText).not.toContain('sk-1234567890abcdefghijklmnop')

    // AbortSignal terminates sleeping child cleanly
    const abortCtrl = new AbortController()
    const runPromise = registeredExec!(
      'tc-3',
      { command: 'node -e "setTimeout(() => {}, 10000)"', timeout: 10 },
      abortCtrl.signal
    )
    setTimeout(() => abortCtrl.abort(), 150)
    const aborted = await runPromise
    expect(aborted.isError).toBe(true)

    runtime.dispose()
    store.close()
  })

  it('propagates target role skills and caller ∩ target bash intersection into background Sub-Agents', async () => {
    const dir = await makeTempDir('pi-cloud-subagent-skills-')
    const userSkillsDir = path.join(dir, 'skills')
    await fs.mkdir(userSkillsDir, { recursive: true })
    const store = await CloudStore.open(dir)
    const knowledge = new CloudKnowledgeService(store)

    const companionCaller = makeRole({
      id: 'role-comp-caller',
      slug: 'comp-caller',
      name: '陪伴调用者',
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion' }),
      capabilities: { subagents: true, allowAsSubagent: true }, // bash defaults false
    })
    const specialistTarget = makeRole({
      id: 'role-spec-target',
      slug: 'analyst',
      name: '数据分析师',
      capabilities: {
        allowAsSubagent: true,
        bash: true,
        disabledSkillIds: ['forbidden-skill'],
      },
    })
    store.upsertRole(companionCaller)
    store.upsertRole(specialistTarget)

    // Policy intersection checks
    const defaultRole = store.getRole(CLOUD_DEFAULT_ROLE_ID)!
    expect(compileRoleSubagentPolicy(companionCaller).allowedToolNames).not.toContain('bash')
    expect(compileRoleSubagentPolicy(specialistTarget).allowedToolNames).toContain('bash')
    expect(intersectRoleSubagentPolicies(defaultRole, specialistTarget)?.allowedToolNames).toContain('bash')
    expect(intersectRoleSubagentPolicies(companionCaller, specialistTarget)?.allowedToolNames).not.toContain('bash')
    expect(intersectRoleSubagentPolicies(companionCaller, specialistTarget)?.allowedToolNames).toContain('read')

    const captured: Array<{ opts: EphemeralPromptOptions; allowBash: boolean }> = []
    const completed: string[] = []
    const runner = new CloudSubagentRunner({
      store,
      hub: { publish: () => 1 } as never,
      knowledge,
      logger: { info: () => undefined, warn: () => undefined },
      ensureReady: async () => true,
      getSkillPaths: () => [userSkillsDir],
      buildExtensionFactories: (_target, _caller, opts) => {
        captured.push({ opts: {} as EphemeralPromptOptions, allowBash: Boolean(opts?.allowBash) })
        return []
      },
      runPrompt: async (options): Promise<EphemeralPromptResult> => {
        if (captured.length > 0) {
          captured[captured.length - 1]!.opts = options
        }
        return { success: true, response: 'Done', toolCallsCount: 0, aborted: false }
      },
      onCompleted: (run) => {
        completed.push(run.id)
      },
    })

    // Case 1: default assistant (bash: true) delegates to analyst (bash: true, disabledSkillIds: ['forbidden-skill'])
    const r1 = await runner.spawn({
      title: 'Run script analysis',
      prompt: 'Analyze data',
      callerRoleId: CLOUD_DEFAULT_ROLE_ID,
      targetRoleRef: 'analyst',
    })
    expect(r1.ok).toBe(true)

    // Case 2: companion caller (bash: false) delegates to analyst (bash: true) -> NO bash, YES analyst skills
    const r2 = await runner.spawn({
      title: 'Companion delegated lookup',
      prompt: 'Look up info',
      callerRoleId: companionCaller.id,
      targetRoleRef: 'analyst',
    })
    expect(r2.ok).toBe(true)

    await waitFor(() => completed.length === 2)

    expect(captured[0]!.allowBash).toBe(true)
    expect(captured[0]!.opts.allowedToolNames).toContain('bash')
    expect(captured[0]!.opts.allowedToolNames).toContain('read')
    expect(captured[0]!.opts.enableSkills).toBe(true)
    expect(captured[0]!.opts.additionalSkillPaths).toEqual([userSkillsDir])
    expect(
      captured[0]!.opts.skillsFilter?.({ name: 'allowed-skill', filePath: '', baseDir: '' })
    ).toBe(true)
    expect(
      captured[0]!.opts.skillsFilter?.({ name: 'forbidden-skill', filePath: '', baseDir: '' })
    ).toBe(false)

    expect(captured[1]!.allowBash).toBe(false)
    expect(captured[1]!.opts.allowedToolNames).not.toContain('bash')
    expect(captured[1]!.opts.allowedToolNames).toContain('read')
    expect(captured[1]!.opts.enableSkills).toBe(true)
    expect(
      captured[1]!.opts.skillsFilter?.({ name: 'forbidden-skill', filePath: '', baseDir: '' })
    ).toBe(false)

    store.close()
  })
})

describe('Cloud Server REST: /v1/skills* & explicit POST /v1/runtime/restart', () => {
  it('marks skillsDirty on mutations, supports .zip import, returns 409 when busy, and reloads cleanly when idle', async () => {
    const dir = await makeTempDir('pi-cloud-skills-http-')
    const server = await createCloudServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      agentDir: path.join(dir, 'agent'),
      workspaceDir: path.join(dir, 'workspace'),
      userSkillsDir: path.join(dir, 'skills'),
      encryptionKey: Buffer.alloc(32, 7),
      cookieSecret: 'test-cookie-secret-32-chars-minimum-1234',
      worktreeReclaimDelayMs: 60_000,
    })
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`

    try {
      // Setup admin & login to capture session cookie
      const setupRes = await fetch(`${base}/v1/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ username: 'admin', password: 'password1234' }),
      })
      expect(setupRes.status).toBe(200)
      const loginRes = await fetch(`${base}/v1/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ password: 'password1234' }),
      })
      expect(loginRes.status).toBe(200)
      const rawCookie = loginRes.headers.get('set-cookie') ?? ''
      const cookie = rawCookie.split(';')[0] ?? ''
      const headers = {
        cookie,
        origin: base,
        'content-type': 'application/json',
      }

      // 1. Initial GET /v1/skills -> clean runtime status
      const list0 = (await (await fetch(`${base}/v1/skills`, { headers })).json()) as {
        skills: Array<{ id: string }>
        runtime: { skillsDirty: boolean; skillsRevision: number }
      }
      expect(list0.runtime.skillsDirty).toBe(false)

      // 2. PUT /v1/skills/my-guide marks skillsDirty = true without silent auto-restart
      const putSkill = await fetch(`${base}/v1/skills/my-guide`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          content: '---\nname: my-guide\ndescription: Custom workflow\n---\n# Guide\n',
        }),
      })
      expect(putSkill.status).toBe(200)
      const putJson = (await putSkill.json()) as {
        skill: { id: string }
        runtime: { skillsDirty: boolean; skillsRevision: number }
      }
      expect(putJson.skill.id).toBe('my-guide')
      expect(putJson.runtime.skillsDirty).toBe(true)

      // 3. PUT /v1/skills/my-guide/file adds companion script
      const putFile = await fetch(`${base}/v1/skills/my-guide/file`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ path: 'scripts/run.py', content: 'print("ok")\n' }),
      })
      expect(putFile.status).toBe(200)

      // 4. POST /v1/skills/import via JSON base64
      const zipBuf = Buffer.from(
        zipSync({
          'zip-demo/SKILL.md': strToU8('---\nname: zip-demo\ndescription: Zip skill\n---\nHi\n'),
          'zip-demo/references/a.txt': strToU8('hello\n'),
        })
      )
      const importRes = await fetch(`${base}/v1/skills/import`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ base64: zipBuf.toString('base64') }),
      })
      expect(importRes.status).toBe(200)
      const importJson = (await importRes.json()) as {
        skill: { id: string }
        importedFiles: string[]
      }
      expect(importJson.skill.id).toBe('zip-demo')
      expect(importJson.importedFiles.sort()).toEqual(['SKILL.md', 'references/a.txt'])

      // Duplicate import returns 409 Conflict
      const conflictRes = await fetch(`${base}/v1/skills/import`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ base64: zipBuf.toString('base64') }),
      })
      expect(conflictRes.status).toBe(409)

      // 5. POST /v1/runtime/restart when idle succeeds and clears skillsDirty
      const restartRes = await fetch(`${base}/v1/runtime/restart`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
      expect(restartRes.status).toBe(200)
      const restartJson = (await restartRes.json()) as {
        ok: boolean
        runtime: { skillsDirty: boolean }
      }
      expect(restartJson.ok).toBe(true)
      expect(restartJson.runtime.skillsDirty).toBe(false)

      // 6. Simulate busy session -> POST /v1/runtime/restart returns 409 Conflict
      const origHasAnyBusy = server.sessionPool.hasAnyBusy.bind(server.sessionPool)
      server.sessionPool.hasAnyBusy = () => true
      try {
        const busyRes = await fetch(`${base}/v1/runtime/restart`, {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        })
        expect(busyRes.status).toBe(409)
      } finally {
        server.sessionPool.hasAnyBusy = origHasAnyBusy
      }
    } finally {
      await server.close()
    }
  })
})
