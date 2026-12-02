// @vitest-environment node

/**
 * Pi Cloud 多角色 Personal Agent 端到端与核心单元测试：
 * 1. SQLite Schema v8 → v9 无损迁移 + 角色独立目录（role.json / SOUL.md / sessions/）与启动磁盘同步
 * 2. 角色能力白名单与后台委派严格只读交集（compileRoleToolPolicy / compileRoleSubagentPolicy）
 * 3. 分层记忆隔离（global_plus_role / role_only / global_only、跨角色越权拦截、作用域梦境整理）
 * 4. 后台专家委派（list_roles / spawn_subtask({ role })、模型/人设透传、拒绝禁用/归档角色）
 * 5. 控制面 REST（/v1/roles CRUD、50 活跃上限、默认角色保护、SOUL 双向同步、级联删记忆）
 * 6. CloudSessionPool 分角色 sessionDir 隔离与 LRU 闲置回收
 * 7. @pi-workbench/cloud-ui 多角色 WS 帧归并器（分角色流、未读、切角色、热缓存保留与 roles_updated 回落）
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import type { AgentManager, EphemeralPromptOptions } from 'pi-bridge'
import {
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_MAX_ACTIVE_ROLES,
  CLOUD_PROTOCOL_VERSION,
  DEFAULT_CLOUD_ROLE_CAPABILITIES,
} from 'pi-bridge/protocol'
import {
  INITIAL_CLOUD_SESSION_STATE,
  applyCloudFrame,
  hydrateCloudRoleHistory,
  prependCloudRoleHistory,
  switchCloudActiveRole,
} from '@pi-workbench/cloud-ui'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'
import {
  CLOUD_DB_SCHEMA_VERSION,
  CloudStore,
  type CloudRoleRecord,
} from '../../apps/cloud/src/store/store'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store'
import {
  CLOUD_ROLE_TEMPLATES,
  compileRoleSubagentPolicy,
  compileRoleToolPolicy,
} from '../../apps/cloud/src/roles/role-policy'
import {
  readRoleSoulFromDisk,
  resolveRoleDir,
  resolveRoleSessionDir,
  syncRoleFilesOnStartup,
  writeRoleFiles,
} from '../../apps/cloud/src/roles/role-files'
import { buildMemoryContextBlock } from '../../apps/cloud/src/memory/memory-engine'
import {
  createCloudMemoryToolsExtension,
  createCloudSubagentToolsExtension,
} from '../../apps/cloud/src/agent/tools'
import { CloudSubagentRunner } from '../../apps/cloud/src/subagent/runner'
import { CloudSessionPool } from '../../apps/cloud/src/agent/session-pool'
import type { Hub } from '../../apps/cloud/src/ws/hub'
import type { TaskDispatcher } from '../../apps/cloud/src/tasks/dispatcher'
import type { CloudAttachmentStore } from '../../apps/cloud/src/knowledge/attachments'

const requireFromHere = createRequire(import.meta.url)

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
}

const cleanupDirs: string[] = []
const serversToClose: CloudServer[] = []

afterEach(async () => {
  while (serversToClose.length > 0) {
    await serversToClose.pop()!.close().catch(() => undefined)
  }
  while (cleanupDirs.length > 0) {
    await fs.rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function makeRoleRecord(overrides: Partial<CloudRoleRecord> & { id: string }): CloudRoleRecord {
  const now = Date.now()
  return {
    id: overrides.id,
    slug: overrides.slug ?? overrides.id,
    name: overrides.name ?? overrides.id,
    avatar: overrides.avatar ?? 'code',
    description: overrides.description ?? '',
    systemPrompt: overrides.systemPrompt ?? '',
    isDefault: overrides.isDefault ?? false,
    archived: overrides.archived ?? false,
    sortOrder: overrides.sortOrder ?? 1,
    modelId: overrides.modelId ?? null,
    thinkingLevel: overrides.thinkingLevel ?? null,
    memoryPolicy: overrides.memoryPolicy ?? 'global_plus_role',
    knowledgeTags: overrides.knowledgeTags ?? [],
    capabilities: overrides.capabilities ?? { ...DEFAULT_CLOUD_ROLE_CAPABILITIES },
    sessionId: overrides.sessionId ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  }
}

describe('Multi-Role Schema v9 migration & per-role disk assets', () => {
  it('migrates a live v8 database losslessly and syncs default + custom role files on disk', async () => {
    const dir = await createTempDir('pi-cloud-mr-mig-')
    const agentDir = path.join(dir, 'agent')
    const dbPath = path.join(dir, 'cloud.db')

    // Build an initial DB with realistic legacy data, then roll it back to true v8 (user_version = 8)
    const bootstrap = await CloudStore.open(dir)
    const bootstrapMem = await CloudMemoryStore.open(dir, bootstrap)
    await bootstrap.setReadState(42, 1_700_000_000_000)
    await bootstrapMem.addMemory({
      kind: 'preference',
      content: 'User prefers concise Chinese replies',
      tags: ['style'],
      pinned: true,
    })
    bootstrap.upsertSchedule({
      id: 'sched-legacy',
      title: 'Morning Brief',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      runAt: null,
      timezone: 'Asia/Shanghai',
      prompt: 'Summarize news',
      executionMode: 'main',
      roleId: CLOUD_DEFAULT_ROLE_ID,
      enabled: true,
      lastRunAt: null,
      nextRunAt: Date.now() + 60_000,
      lastStatus: null,
      lastError: null,
      createdBy: 'user',
      createdAt: 1000,
      updatedAt: 1000,
    })
    await bootstrap.saveTask({
      id: 't-1',
      status: 'done',
      idempotencyKey: 'idem-t-1',
      createdAt: 1000,
      updatedAt: 2000,
      spec: {
        workUnitId: 'u-1',
        deviceId: 'd-1',
        repo: { workspacePath: '/repo' },
        title: 'Legacy Task',
        background: 'bg',
        goal: 'goal',
        acceptance: 'done',
        output: { summary: true, changeList: true, testResult: false },
        commit: false,
        authorizationId: 'auth-legacy',
      },
      progress: { step: 1, lastEventAt: 2000 },
    })
    bootstrap.close()

    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite')
    const legacyDb = new DatabaseSync(dbPath)
    legacyDb.exec(`
      DROP TABLE IF EXISTS roles;
      DROP TABLE IF EXISTS role_read_state;
      DROP INDEX IF EXISTS idx_memories_role_pinned;
      DROP INDEX IF EXISTS idx_memories_role_pinned_updated;
      DROP INDEX IF EXISTS idx_schedules_role;
      DROP INDEX IF EXISTS idx_tasks_role;
      DROP INDEX IF EXISTS idx_tasks_role_status;
      DROP INDEX IF EXISTS idx_subagent_runs_schedule;
      ALTER TABLE memories DROP COLUMN role_id;
      ALTER TABLE schedules DROP COLUMN role_id;
      ALTER TABLE subagent_runs DROP COLUMN caller_role_id;
      ALTER TABLE subagent_runs DROP COLUMN target_role_id;
      ALTER TABLE tasks DROP COLUMN role_id;
      PRAGMA user_version = 8;
    `)
    legacyDb.close()

    // Legacy memory/SOUL.md
    const legacyMemDir = path.join(dir, 'memory')
    await fs.mkdir(legacyMemDir, { recursive: true })
    await fs.writeFile(path.join(legacyMemDir, 'SOUL.md'), '# Legacy Soul\nAlways stay calm.', 'utf-8')

    // Reopen via CloudStore (triggers real v8 -> v9 -> v10 -> v11 migration)
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    expect(CLOUD_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(11)
    expect(store.getSchemaVersion()).toBe(CLOUD_DB_SCHEMA_VERSION)

    // Built-in default role auto-seeded; legacy data preserved
    const defaultRole = store.getRole(CLOUD_DEFAULT_ROLE_ID)
    expect(defaultRole).not.toBeNull()
    expect(defaultRole?.isDefault).toBe(true)
    expect(store.getRoleReadState(CLOUD_DEFAULT_ROLE_ID)?.lastReadSeq).toBe(42)

    const legacyMems = memoryStore.listMemories()
    expect(legacyMems).toHaveLength(1)
    expect(legacyMems[0].content).toBe('User prefers concise Chinese replies')
    expect(legacyMems[0].roleId ?? null).toBeNull()

    const legacyScheds = store.listSchedules()
    expect(legacyScheds).toHaveLength(1)
    expect(legacyScheds[0].roleId).toBe(CLOUD_DEFAULT_ROLE_ID)

    const legacyTasks = store.listTasks()
    expect(legacyTasks).toHaveLength(1)
    expect(legacyTasks[0].id).toBe('t-1')

    // Sync files on startup: default role picks up legacy memory/SOUL.md and writes roles/default/
    await syncRoleFilesOnStartup({ dataDir: dir, agentDir, store, memoryStore, logger: silentLogger })
    const syncedDefault = store.getRole(CLOUD_DEFAULT_ROLE_ID)!
    expect(syncedDefault.systemPrompt).toContain('Always stay calm.')

    const defaultRoleJson = JSON.parse(
      await fs.readFile(path.join(resolveRoleDir(dir, CLOUD_DEFAULT_ROLE_ID), 'role.json'), 'utf-8')
    ) as Record<string, unknown>
    expect(defaultRoleJson.id).toBe(CLOUD_DEFAULT_ROLE_ID)
    expect(defaultRoleJson).not.toHaveProperty('apiKey')
    expect(defaultRoleJson).not.toHaveProperty('token')

    const diskSoul = await readRoleSoulFromDisk(dir, CLOUD_DEFAULT_ROLE_ID)
    expect(diskSoul).toContain('Always stay calm.')

    // Edit SOUL.md externally on disk (with mtime newer than DB updatedAt + 1.5s debounce) -> startup sync updates SQLite (roles/default/SOUL.md is canonical; legacy memory/SOUL.md is no longer reverse-mirrored)
    const defaultSoulPath = path.join(resolveRoleDir(dir, CLOUD_DEFAULT_ROLE_ID), 'SOUL.md')
    await fs.writeFile(defaultSoulPath, '# Updated On Disk\nBe concise and structured.', 'utf-8')
    const future = new Date(Date.now() + 5_000)
    await fs.utimes(defaultSoulPath, future, future)
    await syncRoleFilesOnStartup({ dataDir: dir, agentDir, store, memoryStore, logger: silentLogger })
    expect(store.getRole(CLOUD_DEFAULT_ROLE_ID)?.systemPrompt).toContain('Be concise and structured.')
    expect(await readRoleSoulFromDisk(dir, CLOUD_DEFAULT_ROLE_ID)).toContain(
      'Be concise and structured.'
    )

    // External custom role folder on disk -> imported into SQLite on startup
    const customDir = resolveRoleDir(dir, 'custom-analyst')
    await fs.mkdir(path.join(customDir, 'sessions'), { recursive: true })
    await fs.writeFile(
      path.join(customDir, 'role.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'custom-analyst',
        slug: 'custom-analyst',
        name: 'Custom Analyst',
        avatar: 'cpu',
        description: 'Imported from disk',
        isDefault: false,
        archived: false,
        sortOrder: 5,
        modelId: null,
        thinkingLevel: 'medium',
        memoryPolicy: 'role_only',
        knowledgeTags: ['finance'],
        capabilities: { ...DEFAULT_CLOUD_ROLE_CAPABILITIES, desktopDispatch: false },
        createdAt: 1000,
        updatedAt: 2000,
      }),
      'utf-8'
    )
    await fs.writeFile(path.join(customDir, 'SOUL.md'), 'You analyze financial metrics.', 'utf-8')

    await syncRoleFilesOnStartup({ dataDir: dir, agentDir, store, memoryStore, logger: silentLogger })
    const imported = store.getRole('custom-analyst')
    expect(imported).not.toBeNull()
    expect(imported?.name).toBe('Custom Analyst')
    expect(imported?.memoryPolicy).toBe('role_only')
    expect(imported?.systemPrompt).toBe('You analyze financial metrics.')

    // Session dir separation: default keeps agentDir/sessions, custom gets roles/<id>/sessions
    expect(resolveRoleSessionDir(dir, agentDir, CLOUD_DEFAULT_ROLE_ID)).toBe(
      path.join(agentDir, 'sessions')
    )
    expect(resolveRoleSessionDir(dir, agentDir, 'custom-analyst')).toBe(
      path.join(dir, 'roles', 'custom-analyst', 'sessions')
    )
    store.close()
  })
})

describe('Role tool policy & read-only Sub-Agent security boundary', () => {
  it('compiles capability switches into exact toolAllowlist and MCP server scope', () => {
    const role = makeRoleRecord({
      id: 'architect',
      capabilities: {
        webSearch: false,
        knowledgeRead: true,
        knowledgeWrite: false,
        memoryReadWrite: false,
        schedules: false,
        desktopDispatch: false,
        subagents: true,
        mcpMode: 'selected',
        mcpServerIds: ['notion', 'linear'],
        allowAsSubagent: true,
      },
    })
    const policy = compileRoleToolPolicy(role)

    expect(policy.toolAllowlist).toContain('search_knowledge')
    expect(policy.toolAllowlist).toContain('read_knowledge_doc')
    expect(policy.toolAllowlist).not.toContain('save_knowledge_note')
    expect(policy.toolAllowlist).not.toContain('web_search')
    expect(policy.toolAllowlist).not.toContain('remember')
    expect(policy.toolAllowlist).not.toContain('manage_schedule')
    expect(policy.toolAllowlist).not.toContain('dispatch_task')
    expect(policy.toolAllowlist).not.toContain('list_roles')
    expect(policy.toolAllowlist).toContain('spawn_subtask')
    expect(policy.toolAllowlist).toContain('manage_subtask')
    expect(policy.allowMcpTools).toBe(true)
    expect(policy.allowedMcpServerIds).toEqual(['notion', 'linear'])

    const noMcp = compileRoleToolPolicy(
      makeRoleRecord({
        id: 'nomcp',
        capabilities: { ...DEFAULT_CLOUD_ROLE_CAPABILITIES, mcpMode: 'none' },
      })
    )
    expect(noMcp.allowMcpTools).toBe(false)
  })

  it('strictly intersects target role policy with read-only subagent tools (Depth = 1)', () => {
    const subPolicy = compileRoleSubagentPolicy(
      makeRoleRecord({
        id: 'full-power',
        capabilities: {
          webSearch: true,
          knowledgeRead: true,
          knowledgeWrite: true,
          memoryReadWrite: true,
          schedules: true,
          desktopDispatch: true,
          subagents: true,
          mcpMode: 'selected',
          mcpServerIds: ['github'],
          allowAsSubagent: true,
        },
      })
    )

    // Read-only allowed
    expect(subPolicy.allowedToolNames).toContain('web_search')
    expect(subPolicy.allowedToolNames).toContain('fetch_content')
    expect(subPolicy.allowedToolNames).toContain('search_knowledge')
    expect(subPolicy.allowedToolNames).toContain('read_knowledge_doc')
    expect(subPolicy.allowedToolNames).toContain('search_memories')
    expect(subPolicy.includeReadOnlyMcp).toBe(true)
    expect(subPolicy.allowedMcpServerIds).toEqual(['github'])

    // Write / dispatch / schedule mutation / nested spawn MUST be stripped
    expect(subPolicy.allowedToolNames).not.toContain('save_knowledge_note')
    expect(subPolicy.allowedToolNames).not.toContain('remember')
    expect(subPolicy.allowedToolNames).not.toContain('forget_memory')
    expect(subPolicy.allowedToolNames).not.toContain('dispatch_task')
    expect(subPolicy.allowedToolNames).not.toContain('create_schedule')
    expect(subPolicy.allowedToolNames).not.toContain('spawn_subtask')
    expect(subPolicy.allowedToolNames).not.toContain('list_roles')
  })
})

describe('Layered shared + role-private memory & isolation', () => {
  it('enforces global_plus_role, role_only, global_only visibility and prevents cross-role memory mutation', async () => {
    const dir = await createTempDir('pi-cloud-mr-mem-')
    const agentDir = path.join(dir, 'agent')
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)

    const archRole = makeRoleRecord({
      id: 'architect',
      name: '技术架构师',
      description: '系统设计专家',
      systemPrompt: '你是资深技术架构师。',
      memoryPolicy: 'role_only',
      knowledgeTags: ['tech'],
      capabilities: { ...DEFAULT_CLOUD_ROLE_CAPABILITIES, allowAsSubagent: true },
    })
    const writerRole = makeRoleRecord({
      id: 'writer',
      name: '写作搭档',
      avatar: 'pen-tool',
      description: '润色与大纲专家',
      systemPrompt: '你是克制的写作搭档。',
      memoryPolicy: 'global_only',
      capabilities: { ...DEFAULT_CLOUD_ROLE_CAPABILITIES, allowAsSubagent: true },
    })
    store.upsertRole(archRole)
    store.upsertRole(writerRole)
    await syncRoleFilesOnStartup({ dataDir: dir, agentDir, store, memoryStore, logger: silentLogger })

    const globalMem = await memoryStore.addMemory({
      kind: 'fact',
      content: 'Global fact: lives in Shanghai',
      roleId: null,
    })
    const archMem = await memoryStore.addMemory({
      kind: 'decision',
      content: 'Architect note: prefer SQLite WAL',
      roleId: 'architect',
    })
    const otherMem = await memoryStore.addMemory({
      kind: 'fact',
      content: 'Default private note: morning alarm 7:30',
      roleId: 'default',
    })

    // 1. global_plus_role sees global + own role memories, NOT other role memories
    const defaultBlock = await buildMemoryContextBlock(memoryStore, 'Shanghai alarm WAL', undefined, {
      role: store.getRole('default')!,
      delegatableRoles: [archRole, writerRole],
    })
    expect(defaultBlock).toContain('Global fact: lives in Shanghai')
    expect(defaultBlock).toContain('Default private note: morning alarm 7:30')
    expect(defaultBlock).not.toContain('Architect note: prefer SQLite WAL')
    expect(defaultBlock).toContain('architect')
    expect(defaultBlock).toContain('技术架构师')

    // 2. role_only sees ONLY its own role memories, NOT global
    const archBlock = await buildMemoryContextBlock(memoryStore, 'Shanghai WAL', undefined, {
      role: archRole,
    })
    expect(archBlock).toContain('Architect note: prefer SQLite WAL')
    expect(archBlock).not.toContain('Global fact: lives in Shanghai')
    expect(archBlock).not.toContain('Default private note')

    // 3. global_only sees ONLY global memories
    const writerBlock = await buildMemoryContextBlock(memoryStore, 'Shanghai WAL', undefined, {
      role: writerRole,
    })
    expect(writerBlock).toContain('Global fact: lives in Shanghai')
    expect(writerBlock).not.toContain('Architect note')

    // 4. Memory tools respect scope & block cross-role deletion
    const archTools = new Map<
      string,
      (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
    >()
    createCloudMemoryToolsExtension(memoryStore, {
      getRoleContext: () => ({
        roleId: 'architect',
        isDefault: false,
        memoryPolicy: 'role_only',
      }),
    })({
      registerTool: (def: {
        name: string
        execute: (
          id: string,
          params: Record<string, unknown>
        ) => Promise<{ content: Array<{ text: string }> }>
      }) => {
        archTools.set(def.name, def.execute)
      },
    } as never)

    // Architect (role_only) cannot forget global memory or default's private memory
    const denyGlobal = await archTools.get('forget_memory')!('tc-1', { id: globalMem.id })
    expect(denyGlobal.content[0].text).toContain("outside this role's memory scope")
    const denyOther = await archTools.get('forget_memory')!('tc-2', { id: otherMem.id })
    expect(denyOther.content[0].text).toContain('belongs to another role')

    // Architect can forget its own memory (confirmManual=true for user-authored entry)
    const allowOwn = await archTools.get('forget_memory')!('tc-3', {
      id: archMem.id,
      confirmManual: true,
    })
    expect(allowOwn.content[0].text).toContain('Deleted memory')
    expect(memoryStore.listMemories().some((m) => m.id === archMem.id)).toBe(false)
    expect(memoryStore.listMemories().some((m) => m.id === globalMem.id)).toBe(true)

    // Dream consolidation on role scope never touches global memories
    const dreamRes = await memoryStore.applyDreamConsolidation(
      {
        upsert: [{ kind: 'decision', content: 'Use Zod at boundaries', tags: ['arch'] }],
        removeIds: [globalMem.id],
      },
      Date.now(),
      'architect'
    )
    expect(dreamRes.added).toBe(1)
    expect(dreamRes.removed).toBe(0)
    expect(memoryStore.listMemories().some((m) => m.id === globalMem.id)).toBe(true)
    expect(memoryStore.listMemories({ roleId: 'architect', scope: 'role' })).toHaveLength(1)
    store.close()
  })
})

describe('Background specialist delegation (list_roles & spawn_subtask with role)', () => {
  it('routes spawn_subtask({ role }) using target persona/model/read-only tools and rejects non-delegatable roles', async () => {
    const dir = await createTempDir('pi-cloud-mr-deleg-')
    const agentDir = path.join(dir, 'agent')
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)

    const archRole = makeRoleRecord({
      id: 'architect',
      name: '技术架构师',
      description: '系统设计专家',
      systemPrompt: '你是资深技术架构师，强调边界清晰。',
      modelId: 'deepseek-reasoner',
      thinkingLevel: 'high',
      knowledgeTags: ['tech'],
      capabilities: {
        ...DEFAULT_CLOUD_ROLE_CAPABILITIES,
        webSearch: true,
        knowledgeRead: true,
        desktopDispatch: true,
        mcpMode: 'selected',
        mcpServerIds: ['docs-mcp'],
        allowAsSubagent: true,
      },
    })
    const privateRole = makeRoleRecord({
      id: 'private-butler',
      name: '私人生活管家',
      avatar: 'calendar',
      description: '不可被其他角色委派',
      systemPrompt: '仅直接对话使用。',
      memoryPolicy: 'role_only',
      capabilities: { ...DEFAULT_CLOUD_ROLE_CAPABILITIES, allowAsSubagent: false },
    })
    store.upsertRole(archRole)
    store.upsertRole(privateRole)
    await syncRoleFilesOnStartup({ dataDir: dir, agentDir, store, memoryStore, logger: silentLogger })

    const capturedCalls: EphemeralPromptOptions[] = []
    const completed: Array<{ callerRoleId?: string; targetRoleId?: string; targetRoleName?: string }> = []

    const runner = new CloudSubagentRunner({
      store,
      hub: { publish: vi.fn() } as unknown as Hub,
      logger: silentLogger,
      ensureReady: async () => true,
      runPrompt: async (opts) => {
        capturedCalls.push(opts)
        return {
          success: true,
          text: '## Architecture Review\nLooks solid.',
          toolCallsCount: 1,
          turnsCount: 1,
        }
      },
      buildExtensionFactories: () => [],
      readRoleSoul: async (role) => role.systemPrompt,
      onCompleted: async (run) => {
        completed.push({
          callerRoleId: run.callerRoleId,
          targetRoleId: run.targetRoleId,
          targetRoleName: run.targetRoleName,
        })
      },
    })

    const tools = new Map<
      string,
      (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
    >()
    createCloudSubagentToolsExtension(runner, {
      callerRoleId: 'default',
    })({
      registerTool: (def: {
        name: string
        execute: (
          id: string,
          params: Record<string, unknown>
        ) => Promise<{ content: Array<{ text: string }> }>
      }) => {
        tools.set(def.name, def.execute)
      },
    } as never)

    // list_roles removed (delegatable specialist roster is injected directly into static system prompt)
    expect(tools.has('list_roles')).toBe(false)
    expect(tools.has('spawn_subtask')).toBe(true)
    expect(tools.has('manage_subtask')).toBe(true)

    // Rejects calling private-butler (allowAsSubagent: false)
    const denied = await tools.get('spawn_subtask')!('tc-deny', {
      title: 'Private Task',
      prompt: 'Check schedule',
      role: 'private-butler',
    })
    expect(denied.content[0].text).toContain('not enabled for background delegation')

    // Succeeds calling architect with its model/thinking/read-only tools
    const ok = await tools.get('spawn_subtask')!('tc-ok', {
      title: 'Review Queue Design',
      prompt: 'Evaluate WAL concurrency',
      role: 'architect',
    })
    expect(ok.content[0].text).toContain('技术架构师')

    await vi.waitFor(() => {
      expect(completed).toHaveLength(1)
    })
    expect(completed[0]).toEqual({
      callerRoleId: 'default',
      targetRoleId: 'architect',
      targetRoleName: '技术架构师',
    })
    expect(capturedCalls).toHaveLength(1)
    expect(capturedCalls[0].modelId).toBe('deepseek-reasoner')
    expect(capturedCalls[0].thinkingLevel).toBe('high')
    expect(capturedCalls[0].allowedMcpServerIds).toEqual(['docs-mcp'])
    expect(capturedCalls[0].allowedToolNames).not.toContain('dispatch_task')
    expect(capturedCalls[0].allowedToolNames).not.toContain('spawn_subtask')
    expect(capturedCalls[0].systemPrompt).toContain('你是资深技术架构师，强调边界清晰。')
    expect(capturedCalls[0].prompt).toBe('Evaluate WAL concurrency')
    store.close()
  })
})

describe('Multi-Role HTTP Control Plane (/v1/roles, cap 50, SOUL sync, cleanup)', () => {
  it('supports full role CRUD, disk isolation, SOUL sync, scoped memories/schedules, and active role limit', async () => {
    const tmpRoot = await createTempDir('pi-cloud-mr-http-')
    const dataDir = path.join(tmpRoot, 'data')

    const server = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir,
        cookieSecret: randomBytes(32).toString('hex'),
        encryptionKey: randomBytes(32),
        secureCookies: false,
      },
      {
        probeConfig: async () => ({ ok: true }),
        webAccessExtensionPaths: () => [],
      }
    )
    serversToClose.push(server)
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`

    await fetch(`${base}/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'password-1234' }),
    })
    const loginRes = await fetch(`${base}/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'password-1234' }),
    })
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    const authHeaders = { cookie, origin: base, 'content-type': 'application/json' }

    // 1. List roles -> built-in default + 4 starter templates
    const list1 = await fetch(`${base}/v1/roles`, { headers: { cookie } })
    expect(list1.status).toBe(200)
    const list1Body = (await list1.json()) as {
      roles: Array<{ id: string; isDefault: boolean }>
      templates: Array<{ key: string }>
    }
    expect(list1Body.roles.map((r) => r.id)).toEqual([CLOUD_DEFAULT_ROLE_ID])
    expect(list1Body.templates.map((t) => t.key)).toEqual(CLOUD_ROLE_TEMPLATES.map((t) => t.key))

    // 2. Create custom role -> writes roles/architect/role.json, SOUL.md, sessions/
    const createRes = await fetch(`${base}/v1/roles`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: '技术架构师',
        slug: 'architect',
        avatar: 'code',
        description: '架构评估专家',
        systemPrompt: '注重系统可靠性与边界。',
        memoryPolicy: 'global_plus_role',
        knowledgeTags: ['tech', 'arch'],
        capabilities: {
          webSearch: true,
          knowledgeRead: true,
          knowledgeWrite: true,
          memoryReadWrite: true,
          schedules: true,
          desktopDispatch: false,
          subagents: true,
          mcpMode: 'none',
          allowAsSubagent: true,
        },
      }),
    })
    expect(createRes.status).toBe(200)
    const created = (await createRes.json()) as { role: { id: string; slug: string; name: string } }
    expect(created.role.id).toBe('architect')

    const roleJsonRaw = await fs.readFile(
      path.join(dataDir, 'roles', 'architect', 'role.json'),
      'utf-8'
    )
    expect(JSON.parse(roleJsonRaw)).toMatchObject({ id: 'architect', name: '技术架构师' })
    expect(
      await fs.readFile(path.join(dataDir, 'roles', 'architect', 'SOUL.md'), 'utf-8')
    ).toBe('注重系统可靠性与边界。')

    // 3. Cannot delete or archive default role
    const delDefault = await fetch(`${base}/v1/roles/default`, {
      method: 'DELETE',
      headers: authHeaders,
    })
    expect(delDefault.status).toBe(400)

    const archDefault = await fetch(`${base}/v1/roles/default`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ archived: true }),
    })
    expect(archDefault.status).toBe(400)

    // 4. Legacy PUT /v1/cloud-docs/SOUL.md syncs default role SOUL.md
    const docPut = await fetch(`${base}/v1/cloud-docs/SOUL.md`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ content: '# Synced Chief Soul' }),
    })
    expect(docPut.status).toBe(200)
    expect(
      await fs.readFile(path.join(dataDir, 'roles', 'default', 'SOUL.md'), 'utf-8')
    ).toBe('# Synced Chief Soul')

    // 5. Role-scoped memories & schedules
    const globalMemRes = await fetch(`${base}/v1/memories`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ kind: 'fact', content: 'Global memory item', roleId: null }),
    })
    expect(globalMemRes.status).toBe(200)

    const roleMemRes = await fetch(`${base}/v1/memories`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ kind: 'decision', content: 'Architect memory item', roleId: 'architect' }),
    })
    expect(roleMemRes.status).toBe(200)

    const roleMemList = (await (
      await fetch(`${base}/v1/memories?roleId=architect&scope=role`, { headers: { cookie } })
    ).json()) as { memories: Array<{ content: string; roleId?: string | null }> }
    expect(roleMemList.memories).toHaveLength(1)
    expect(roleMemList.memories[0].content).toBe('Architect memory item')

    const schedRes = await fetch(`${base}/v1/schedules`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Arch Weekly Check',
        kind: 'cron',
        cronExpr: '0 10 * * 1',
        prompt: 'Audit dependencies',
        roleId: 'architect',
      }),
    })
    expect(schedRes.status).toBe(200)
    const schedBody = (await schedRes.json()) as { schedule: { roleId: string } }
    expect(schedBody.schedule.roleId).toBe('architect')

    // 6. Delete role with deleteMemories=1 cleans directory & role-private memories while preserving global memory
    const delArch = await fetch(`${base}/v1/roles/architect?deleteMemories=1`, {
      method: 'DELETE',
      headers: authHeaders,
    })
    expect(delArch.status).toBe(200)
    await expect(fs.stat(path.join(dataDir, 'roles', 'architect'))).rejects.toThrow()

    const remainingMems = (await (
      await fetch(`${base}/v1/memories`, { headers: { cookie } })
    ).json()) as { memories: Array<{ content: string }> }
    expect(remainingMems.memories.map((m) => m.content)).toEqual(['Global memory item'])

    // 7. Enforce active role limit (CLOUD_MAX_ACTIVE_ROLES = 50); archiving frees a slot
    for (let i = 1; i < CLOUD_MAX_ACTIVE_ROLES; i += 1) {
      const r = await fetch(`${base}/v1/roles`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: `Role ${i}`, slug: `role-${i}` }),
      })
      expect(r.status).toBe(200)
    }
    const overCap = await fetch(`${base}/v1/roles`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Role Over Cap', slug: 'role-over' }),
    })
    expect(overCap.status).toBe(400)

    // Archive one role -> frees 1 slot -> creating succeeds again
    const archiveOne = await fetch(`${base}/v1/roles/role-1`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ archived: true }),
    })
    expect(archiveOne.status).toBe(200)

    const afterArchive = await fetch(`${base}/v1/roles`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Role Slot Freed', slug: 'role-freed' }),
    })
    expect(afterArchive.status).toBe(200)
  })
})

describe('CloudSessionPool LRU idle eviction & sessionDir isolation', () => {
  it('opens isolated per-role sessions and evicts only LRU idle controllers past maxHotSessions', async () => {
    const dir = await createTempDir('pi-cloud-mr-pool-')
    const agentDir = path.join(dir, 'agent')
    const store = await CloudStore.open(dir)

    for (const slug of ['architect', 'researcher']) {
      const rec = makeRoleRecord({ id: slug, name: slug })
      store.upsertRole(rec)
      await writeRoleFiles(dir, agentDir, rec)
    }

    const createdDirs = new Map<string, string>()
    const closedSessionIds: string[] = []
    const fakeAgent = {
      isInitialized: () => true,
      isSessionBusy: () => false,
      subscribeTrace: vi.fn(async () => () => undefined),
      createSession: vi.fn(
        async (_root?: string, opts?: { sessionDir?: string; sessionId?: string }) => {
          const id = opts?.sessionId ?? `s-${createdDirs.size + 1}`
          createdDirs.set(id, opts?.sessionDir ?? '')
          return { success: true, session: { id }, history: [] }
        }
      ),
      openSession: vi.fn(async (id?: string, opts?: { sessionDir?: string }) => {
        const sid = id ?? `s-default-${createdDirs.size + 1}`
        createdDirs.set(sid, opts?.sessionDir ?? '')
        return { success: true, session: { id: sid }, history: [] }
      }),
      closeSession: vi.fn(async (id: string) => {
        closedSessionIds.push(id)
        return { success: true }
      }),
      getSessionSettings: vi.fn(() => ({ modelId: 'deepseek-chat', thinkingLevel: 'low' })),
      setSessionModel: vi.fn(async () => ({ success: true })),
      setSessionThinkingLevel: vi.fn(async () => ({ success: true })),
      applySessionToolPolicy: vi.fn(() => undefined),
    } as unknown as AgentManager

    const pool = new CloudSessionPool({
      dataDir: dir,
      agentDir,
      agent: fakeAgent,
      store,
      getHub: () => ({ publish: vi.fn() }) as unknown as Hub,
      getDispatcher: () => ({}) as unknown as TaskDispatcher,
      attachments: {} as unknown as CloudAttachmentStore,
      ensureAgent: async () => true,
      maxHotSessions: 2,
      logger: silentLogger,
    })

    const openDefault = await pool.ensureOpen('default')
    expect(openDefault.ok).toBe(true)
    const openArch = await pool.ensureOpen('architect')
    expect(openArch.ok).toBe(true)

    const defaultSid = openDefault.ok ? openDefault.session.currentSessionId! : ''
    const archSid = openArch.ok ? openArch.session.currentSessionId! : ''
    expect(defaultSid).toBeTruthy()
    expect(archSid).toBeTruthy()
    expect(createdDirs.get(defaultSid)).toBe(path.join(agentDir, 'sessions'))
    expect(createdDirs.get(archSid)).toBe(path.join(dir, 'roles', 'architect', 'sessions'))

    // Opening 3rd role past maxHotSessions=2 evicts oldest non-default idle role ('architect')
    const openRes = await pool.ensureOpen('researcher')
    expect(openRes.ok).toBe(true)
    expect(closedSessionIds).toContain(archSid)
    expect(openArch.ok ? openArch.session.currentSessionId : 'still-open').toBeNull()
    expect(openDefault.ok ? openDefault.session.currentSessionId : null).toBe(defaultSid)
    expect(openRes.ok ? openRes.session.currentSessionId : null).toBeTruthy()
    store.close()
  })
})

describe('Multi-Role @pi-workbench/cloud-ui frameReducer', () => {
  it('routes streams per role, isolates background unread badges, switches active role, and falls back on archive', () => {
    const baseRole = {
      id: 'default',
      slug: 'chief',
      name: '主管家',
      avatar: 'sparkles',
      description: '',
      isDefault: true,
      archived: false,
      sortOrder: 0,
      modelId: null,
      thinkingLevel: null,
      memoryPolicy: 'global_plus_role',
      knowledgeTags: [],
      capabilities: DEFAULT_CLOUD_ROLE_CAPABILITIES,
      status: 'idle',
      canStopReply: false,
      unreadCount: 0,
      createdAt: 1,
      updatedAt: 1,
    }
    const archRole = {
      ...baseRole,
      id: 'architect',
      slug: 'architect',
      name: '技术架构师',
      avatar: 'code',
      isDefault: false,
      sortOrder: 1,
    }

    // 1. Initial snapshot populates default chat and roles roster
    const snap = applyCloudFrame(
      INITIAL_CLOUD_SESSION_STATE,
      {
        v: CLOUD_PROTOCOL_VERSION,
        type: 'snapshot',
        seq: 10,
        snapshot: {
          lastSeq: 10,
          unreadCount: 0,
          messages: [{ id: 'h-0', role: 'assistant', text: 'Default hello', at: 100 }],
          roles: [baseRole, archRole],
        },
      },
      { incrementUnreadOnEvents: true }
    )
    expect(snap.state.activeRoleId).toBe('default')
    expect(snap.state.messages).toHaveLength(1)
    expect(snap.state.roles).toHaveLength(2)

    // 2. Background role receives a reply -> updates architect slice & unread without disturbing default messages
    const bgStart = applyCloudFrame(
      snap.state,
      {
        v: CLOUD_PROTOCOL_VERSION,
        type: 'event',
        seq: 11,
        event: {
          type: 'message_start',
          roleId: 'architect',
          messageId: 'm-arch-1',
          role: 'assistant',
          at: 200,
        },
      },
      { incrementUnreadOnEvents: true }
    )
    const bgEnd = applyCloudFrame(
      bgStart.state,
      {
        v: CLOUD_PROTOCOL_VERSION,
        type: 'event',
        seq: 12,
        event: {
          type: 'message_end',
          roleId: 'architect',
          messageId: 'm-arch-1',
          text: 'Architecture advice ready',
          at: 210,
        },
      },
      { incrementUnreadOnEvents: true }
    )
    expect(bgEnd.state.messages.map((m) => m.text)).toEqual(['Default hello'])
    expect(bgEnd.state.roleChats.architect.messages.map((m) => m.text)).toEqual([
      'Architecture advice ready',
    ])
    expect(bgEnd.state.roles.find((r) => r.id === 'architect')?.unreadCount).toBe(1)
    expect(bgEnd.state.unreadCount).toBe(1)

    // 3. Switch to architect & hydrate older history + prepend pagination
    let switched = switchCloudActiveRole(bgEnd.state, 'architect')
    expect(switched.activeRoleId).toBe('architect')
    expect(switched.messages.map((m) => m.text)).toEqual(['Architecture advice ready'])

    switched = hydrateCloudRoleHistory(switched, 'architect', [
      { id: 'h-1', role: 'user', text: 'History Q', at: 150, traces: [] },
      { id: 'h-2', role: 'assistant', text: 'Architecture advice ready', at: 210, traces: [] },
    ])
    switched = prependCloudRoleHistory(switched, 'architect', [
      { id: 'h-0', role: 'user', text: 'Earlier Q', at: 50, traces: [] },
    ])
    expect(switched.messages.map((m) => m.id)).toEqual(['h-0', 'h-1', 'h-2'])

    // 4. Scoped read_state clears architect unread count
    const readRes = applyCloudFrame(switched, {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'event',
      seq: 13,
      event: {
        type: 'read_state',
        roleId: 'architect',
        roleUnreadCount: 0,
        unreadCount: 0,
        lastReadSeq: 12,
        at: 220,
      },
    })
    expect(readRes.state.roles.find((r) => r.id === 'architect')?.unreadCount).toBe(0)
    expect(readRes.state.unreadCount).toBe(0)

    // 5. roles_updated removes/archives active role -> automatically falls back to default
    const archived = applyCloudFrame(readRes.state, {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'event',
      seq: 14,
      event: {
        type: 'roles_updated',
        roles: [baseRole],
      },
    })
    expect(archived.state.activeRoleId).toBe('default')
    expect(archived.state.messages.map((m) => m.text)).toEqual(['Default hello'])
  })
})
