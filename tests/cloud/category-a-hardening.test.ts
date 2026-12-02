import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  CLOUD_DEFAULT_ROLE_ID,
  DEFAULT_CLOUD_ROLE_CAPABILITIES,
  DEFAULT_COMPANION_MODE_CONFIG,
} from 'pi-bridge'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store.js'
import {
  CloudMemoryStore,
  MAX_MEMORIES_PER_SCOPE,
} from '../../apps/cloud/src/memory/memory-store.js'
import {
  buildCloudPromptLayers,
  createCloudMemoryExtension,
} from '../../apps/cloud/src/memory/memory-engine.js'
import { CloudProactiveEngine } from '../../apps/cloud/src/companion/proactive-engine.js'
import {
  CLOUD_EXAMPLES_MAX_BYTES,
  decodeUtf8SafeSlice,
  readRoleSoulFromDisk,
  resolveRoleDir,
} from '../../apps/cloud/src/roles/role-files.js'
import {
  createCloudKnowledgeToolsExtension,
  createCloudMemoryToolsExtension,
} from '../../apps/cloud/src/agent/tools.js'
import { CloudKnowledgeService } from '../../apps/cloud/src/knowledge/knowledge-service.js'
import { CloudEmbeddingService } from '../../apps/cloud/src/memory/embedding-service.js'
import { normalizeWizardDraftPatch } from '../../apps/cloud/src/roles/role-wizard.js'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main.js'

const tempDirs: string[] = []
const openStores: CloudStore[] = []
const openServers: CloudServer[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => undefined)
  }
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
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
    capabilities: overrides.capabilities ?? { ...DEFAULT_CLOUD_ROLE_CAPABILITIES },
    memoryPolicy: overrides.memoryPolicy ?? 'global_plus_role',
    knowledgeTags: [],
    useGlobalUserProfile: overrides.useGlobalUserProfile ?? true,
    ...(overrides.companionConfig ? { companionConfig: overrides.companionConfig } : {}),
    isDefault: overrides.isDefault ?? false,
    archived: overrides.archived ?? false,
    sortOrder: overrides.sortOrder ?? 1,
    createdAt: now,
    updatedAt: now,
  }
}

describe('Category A Hardening Regressions', () => {
  it('A1: keeps staticPrompt byte-identical across turns/timestamps while injecting volatile context ephemerally via context hook', async () => {
    const dir = await makeTempDir('pi-cat-a1-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memStore = await CloudMemoryStore.open(dir, store)

    await memStore.writeDoc('AGENTS.md', '始终用中文回答。')
    await memStore.writeDoc('USER.md', '称呼：阿陈')
    await memStore.addMemory({
      kind: 'fact',
      content: '核心服务运行在新加坡节点。',
      source: 'auto',
      tags: ['deploy'],
    })

    const role = makeRole({
      id: CLOUD_DEFAULT_ROLE_ID,
      slug: CLOUD_DEFAULT_ROLE_ID,
      name: '总管家',
      systemPrompt: '你是高效的个人云端管家。',
      isDefault: true,
    })

    const turn1 = await buildCloudPromptLayers(memStore, '新加坡部署', {
      role,
      roleSoulText: role.systemPrompt,
      temporalContext: { nowMs: Date.UTC(2026, 11, 2, 1, 0), timezone: 'Asia/Shanghai' },
    })
    const turn2 = await buildCloudPromptLayers(memStore, '完全不同的话题', {
      role,
      roleSoulText: role.systemPrompt,
      temporalContext: { nowMs: Date.UTC(2026, 11, 2, 14, 45), timezone: 'Asia/Shanghai' },
    })

    // 静态提示跨轮字节一致，确保 Prompt Cache 前缀稳定命中
    expect(turn1.staticPrompt).toBe(turn2.staticPrompt)
    expect(turn1.staticPrompt).toContain('<cloud-user-docs>')
    expect(turn1.staticPrompt).not.toContain('<temporal-context>')
    expect(turn1.staticPrompt).not.toContain('新加坡节点')
    // 动态层包含时钟与带随机 nonce 的召回记忆
    expect(turn1.volatileContext).toContain('<temporal-context>')
    expect(turn1.volatileContext).toContain('新加坡节点')
    expect(turn1.volatileContext).not.toBe(turn2.volatileContext)

    // 验证 extension 冻结本轮易变上下文并在 agent_settled 清空
    const handlers = new Map<string, (ev: unknown) => unknown>()
    createCloudMemoryExtension(memStore, {
      resolveRoleContext: () => ({
        role,
        roleSoulText: role.systemPrompt,
        temporalContext: { nowMs: Date.UTC(2026, 11, 2, 1, 0), timezone: 'Asia/Shanghai' },
      }),
    })({
      on: (name: string, fn: (ev: unknown) => unknown) => {
        handlers.set(name, fn)
      },
    } as never)

    await handlers.get('before_agent_start')!({ prompt: '新加坡部署', systemPrompt: 'BASE' })
    const msg = { role: 'user', content: '新加坡部署' }
    const call1 = handlers.get('context')!({ messages: [msg] }) as {
      messages: Array<{ content: string }>
    }
    const call2 = handlers.get('context')!({ messages: [msg] }) as {
      messages: Array<{ content: string }>
    }
    // 同一轮多次工具调用间易变上下文保持冻结一致
    expect(call1.messages[0].content).toBe(call2.messages[0].content)
    expect(msg.content).toBe('新加坡部署')

    handlers.get('agent_settled')!({})
    expect(handlers.get('context')!({ messages: [msg] })).toBeUndefined()
  })

  it('A4: keeps sent proactive_logs intact after 70+ suppressed heartbeat ticks so Guardrail 4 backoff never resets', async () => {
    const dir = await makeTempDir('pi-cat-a4-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memStore = await CloudMemoryStore.open(dir, store)

    const companion = makeRole({
      id: 'buddy',
      slug: 'buddy',
      name: '小满',
      companionConfig: {
        ...DEFAULT_COMPANION_MODE_CONFIG,
        proactive: { level: 'gentle', maxPerDay: 2, minGapHours: 4 },
      },
    })
    store.upsertRole(companion)

    const baseTime = Date.UTC(2026, 11, 1, 4, 0) // 12:00 Asia/Shanghai
    // 先记录 2 条未获用户回复的主动关怀 sent 记录
    store.appendProactiveLog({
      id: 'sent-1',
      roleId: companion.id,
      at: baseTime,
      status: 'sent',
      trigger: 'gentle_checkin',
      reason: 'first check-in',
      preview: '中午吃啥呀',
    })
    store.appendProactiveLog({
      id: 'sent-2',
      roleId: companion.id,
      at: baseTime + 5 * 3600_000,
      status: 'sent',
      trigger: 'gentle_checkin',
      reason: 'second check-in',
      preview: '晚上顺不顺',
    })

    // 模拟 75 次非 sent 心跳记录（超过每桶 50 条上限）
    for (let i = 0; i < 75; i += 1) {
      store.appendProactiveLog({
        id: `sup-${i}`,
        roleId: companion.id,
        at: baseTime + 6 * 3600_000 + i * 30 * 60_000,
        status: 'suppressed_quiet',
        trigger: null,
        reason: 'Within quiet hours',
        preview: null,
      })
    }

    // sent 记录绝不被非 sent 挤出
    const recentSent = store.listRecentProactiveSent(companion.id, 5)
    expect(recentSent.map((row) => row.id)).toEqual(['sent-2', 'sent-1'])

    // 确认 ProactiveEngine 护栏 4 仍然准确命中 suppressed_backoff
    const engine = new CloudProactiveEngine({
      store,
      memoryStore: memStore,
      sessionPool: {
        getIfLoaded: () => undefined,
        ensureOpen: vi.fn(),
      } as never,
      pushService: { notify: vi.fn() } as never,
      completeAuxiliary: async () => null,
      isAgentReady: () => true,
      logger: { info: () => undefined, warn: () => undefined },
    })
    const evalNow = Date.UTC(2026, 11, 3, 6, 0) // 14:00 Asia/Shanghai (outside quiet hours)
    const outcome = await engine.evaluateRole(companion.id, evalNow)
    expect(outcome.status).toBe('suppressed_backoff')
  })

  it('A5: retains up to 500 memories per scope incrementally without wiping other roles or manual entries', async () => {
    const dir = await makeTempDir('pi-cat-a5-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memStore = await CloudMemoryStore.open(dir, store)

    const manualA = await memStore.addMemory({
      kind: 'preference',
      content: '角色A的手工置顶偏好',
      source: 'manual',
      pinned: true,
      roleId: 'role-a',
      now: 1000,
    })
    const roleBItem = await memStore.addMemory({
      kind: 'fact',
      content: '角色B的私有记忆绝不应被角色A挤掉',
      source: 'auto',
      roleId: 'role-b',
      now: 1000,
    })

    // 向 role-a 批量写入 520 条 auto 记忆
    const batch = Array.from({ length: 520 }, (_, i) => ({
      kind: 'fact',
      content: `角色A自动记忆条目编号 ${i}`,
      tags: ['auto'],
    }))
    await memStore.mergeAutoMemories(batch, 'auto', 2000, 'role-a', 'role')

    const roleAMems = memStore.listMemories({ scope: 'role', roleId: 'role-a' })
    const roleBMems = memStore.listMemories({ scope: 'role', roleId: 'role-b' })
    expect(roleAMems.length).toBe(MAX_MEMORIES_PER_SCOPE)
    expect(memStore.findMemory(manualA.id)).toBeDefined()
    expect(roleBMems.map((m) => m.id)).toContain(roleBItem.id)
    expect(memStore.hasAutoMemoryUpdatedAfter(1500)).toBe(true)
    expect(memStore.hasAutoMemoryUpdatedAfter(2500)).toBe(false)
  })

  it('A6: decodes truncated large UTF-8 files without U+FFFD and enforces consistent REST size validation', async () => {
    const dir = await makeTempDir('pi-cat-a6-')
    const roleDir = resolveRoleDir(dir, 'default')
    await fs.mkdir(roleDir, { recursive: true })
    // 写入 > 128 KiB 纯中文文件，使 64 KiB 截断落在多字节 UTF-8 字符中间
    const hugeCjk = '中'.repeat(50_000) // 150,000 bytes (> 64 KiB * 2)
    await fs.writeFile(path.join(roleDir, 'SOUL.md'), hugeCjk, 'utf8')
    const readBack = await readRoleSoulFromDisk(dir, 'default')
    expect(readBack.length).toBeGreaterThan(20_000)
    expect(readBack).not.toContain('\uFFFD')

    // 直接测单字节/双字节/三字节/四字节末尾截断
    const emojiBuf = Buffer.from('你好😀', 'utf8') // 3 + 3 + 4 = 10 bytes
    expect(decodeUtf8SafeSlice(emojiBuf, 7)).toBe('你好')
    expect(decodeUtf8SafeSlice(emojiBuf, 8)).toBe('你好')
    expect(decodeUtf8SafeSlice(emojiBuf, 9)).toBe('你好')
    expect(decodeUtf8SafeSlice(emojiBuf, 10)).toBe('你好😀')

    // REST 路由 /v1/roles/:id/examples 与 /v1/roles/:id/user-profile 超限返回 400（不静默截断）
    const srv = await createCloudServer({
      dataDir: dir,
      host: '127.0.0.1',
      port: 0,
      cookieSecret: 'cat-a6-cookie-secret-32-chars-min!!',
      encryptionKey: randomBytes(32),
      secureCookies: false,
    })
    openServers.push(srv)
    const port = await srv.listen()
    const base = `http://127.0.0.1:${port}`
    const setupRes = await fetch(`${base}/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: 'admin', password: 'password1234' }),
    })
    expect(setupRes.status).toBe(200)
    const loginRes = await fetch(`${base}/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: 'admin', password: 'password1234' }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).toContain('=')

    const badExamples = await fetch(`${base}/v1/roles/default/examples`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie, origin: base },
      body: JSON.stringify({ content: 'E'.repeat(CLOUD_EXAMPLES_MAX_BYTES + 20) }),
    })
    expect(badExamples.status).toBe(400)

    // GET /v1/cloud-docs 始终读取规范 roles/default/SOUL.md
    const canonicalSoulPath = path.join(resolveRoleDir(dir, CLOUD_DEFAULT_ROLE_ID), 'SOUL.md')
    await fs.writeFile(canonicalSoulPath, '# Canonical Default Soul\nSingle source of truth.', 'utf8')
    const docsRes = await fetch(`${base}/v1/cloud-docs`, {
      headers: { cookie, origin: base },
    })
    expect(docsRes.status).toBe(200)
    const docsBody = (await docsRes.json()) as { docs: Array<{ name: string; content: string }> }
    expect(docsBody.docs.find((d) => d.name === 'SOUL.md')?.content).toContain(
      'Single source of truth.'
    )
  })

  it('A7: wires remember metadata, semantic search_memories, empty-query search_knowledge, remote embedding timeout, and assistant wizard caps', async () => {
    const dir = await makeTempDir('pi-cat-a7-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memStore = await CloudMemoryStore.open(dir, store)
    const kb = new CloudKnowledgeService(store)

    // 1. remember 支持 milestone + eventAt / expiresAt / salience，search_memories 接入语义打分
    const memTools = new Map<
      string,
      (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>
    >()
    let savedId = ''
    createCloudMemoryToolsExtension(memStore, {
      scoreQuery: async (query) => {
        if (query === '前端栈') return new Map([[savedId, 0.92]])
        return undefined
      },
    })({
      registerTool: (def: {
        name: string
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>
      }) => {
        memTools.set(def.name, def.execute)
      },
    } as never)

    const remRes = await memTools.get('remember')!('r1', {
      kind: 'milestone',
      content: '项目迁移到 React 19 完成',
      eventAt: '2026-12-20T00:00:00Z',
      expiresAt: '2027-01-20T00:00:00Z',
      salience: 1.8,
    })
    expect(remRes.isError).not.toBe(true)
    const stored = memStore.listMemories()[0]!
    savedId = stored.id
    expect(stored.kind).toBe('milestone')
    expect(stored.eventAt).toBe(Date.parse('2026-12-20T00:00:00Z'))
    expect(stored.expiresAt).toBe(Date.parse('2027-01-20T00:00:00Z'))
    expect(stored.salience).toBe(1.8)

    // 无字面子串重合时，仍能通过语义向量高分命中
    const semHit = await memTools.get('search_memories')!('s1', { query: '前端栈' })
    expect(semHit.content[0].text).toContain('React 19')

    // 2. search_knowledge 空查询支持列举文档（含 tag 过滤）
    kb.addNote({ title: '部署手册', content: '使用 systemd 运行服务。', tags: ['ops'] })
    kb.addNote({ title: '旅行清单', content: '带上转换插头。', tags: ['life'] })
    const kbTools = new Map<
      string,
      (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>
    >()
    createCloudKnowledgeToolsExtension(kb)({
      registerTool: (def: {
        name: string
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>
      }) => {
        kbTools.set(def.name, def.execute)
      },
    } as never)
    const listedAll = await kbTools.get('search_knowledge')!('k1', {})
    expect(listedAll.isError).not.toBe(true)
    expect(listedAll.content[0].text).toContain('部署手册')
    expect(listedAll.content[0].text).toContain('旅行清单')
    const listedOps = await kbTools.get('search_knowledge')!('k2', { tag: 'ops' })
    expect(listedOps.content[0].text).toContain('部署手册')
    expect(listedOps.content[0].text).not.toContain('旅行清单')

    // 3. embedRemote 严格遵守调用方 timeoutMs（不再硬编码挂 15s）
    const encKey = randomBytes(32)
    const embSvc = new CloudEmbeddingService({
      store,
      memoryStore: memStore,
      dataDir: dir,
      encryptionKey: encKey,
      logger: { info: () => undefined, warn: () => undefined },
      fetchImpl: ((_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('aborted'))
          })
        })) as typeof fetch,
    })
    embSvc.saveConfig({
      provider: 'remote',
      remoteBaseUrl: 'https://api.example.com/v1',
      remoteModel: 'text-embedding-3-small',
    })
    store.setMemoryEmbedding(
      savedId,
      Float32Array.from([1, 0, 0]),
      'remote:text-embedding-3-small',
      Date.now()
    )
    const started = Date.now()
    const scores = await embSvc.scoreMemoriesForQuery('hello', { timeoutMs: 120 })
    const elapsed = Date.now() - started
    expect(scores.size).toBe(0)
    expect(elapsed).toBeLessThan(2_000)
    await embSvc.dispose()

    // 4. role-wizard 放行助理角色显式请求的 desktopDispatch / mcpMode，仍锁死陪伴角色
    const assistantDraft = normalizeWizardDraftPatch(
      {
        name: '工程助手',
        mode: 'assistant',
        capabilities: { desktopDispatch: true, mcpMode: 'all' },
      },
      {}
    )
    expect(assistantDraft.capabilities?.desktopDispatch).toBe(true)
    expect(assistantDraft.capabilities?.mcpMode).toBe('all')

    const companionDraft = normalizeWizardDraftPatch(
      {
        name: '树洞',
        mode: 'companion',
        capabilities: { desktopDispatch: true, mcpMode: 'all' },
      },
      {}
    )
    expect(companionDraft.capabilities?.desktopDispatch).toBe(false)
    expect(companionDraft.capabilities?.mcpMode).toBe('none')
  })

  it('custom 唤醒轮次同步提取 query 召回记忆，且 deleteRoleDiaryEntry 按 roleId 严格隔离', async () => {
    const dir = await makeTempDir('pi-polish-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memStore = await CloudMemoryStore.open(dir, store)

    await memStore.addMemory({
      kind: 'fact',
      content: '每周五需要提交季度预算评审表给财务',
      tags: ['预算', '财务'],
      source: 'auto',
      roleId: null,
    })

    const receivedQueries: string[] = []
    const handlers = new Map<string, (event: unknown) => Promise<unknown> | unknown>()
    const ext = createCloudMemoryExtension(memStore, {
      resolveRoleContext: (q) => {
        receivedQueries.push(q)
        return {}
      },
    })
    ext({
      on: (name: string, fn: (event: unknown) => Promise<unknown> | unknown) => {
        handlers.set(name, fn)
      },
    } as never)

    await handlers.get('before_agent_start')!({
      type: 'before_agent_start',
      messageType: 'custom',
      systemPrompt: 'base',
      message: {
        role: 'custom',
        customType: 'schedule-event',
        content: '提醒准备季度预算评审表',
        display: false,
        timestamp: Date.now(),
      },
    })
    expect(receivedQueries[0]).toBe('提醒准备季度预算评审表')
    const ctxOut = (await handlers.get('context')!({
      messages: [{ role: 'custom', content: '提醒准备季度预算评审表' }],
    })) as { messages?: Array<{ content?: string }> }
    expect(ctxOut?.messages?.[0]?.content).toContain('季度预算评审表')

    await handlers.get('before_agent_start')!({
      type: 'before_agent_start',
      messageType: 'custom',
      systemPrompt: 'base',
      message: {
        role: 'custom',
        customType: 'companion-proactive',
        content: [{ type: 'text', text: '问候面试结果' }],
        display: false,
        timestamp: Date.now(),
      },
    })
    expect(receivedQueries[1]).toBe('问候面试结果')

    // deleteRoleDiaryEntry 传 roleId 时不得误删他角色日记
    const now = Date.now()
    const entry = store.upsertRoleDiaryEntry({
      id: 'diary-owner-check',
      roleId: 'role-alpha',
      dateKey: '2026-12-02',
      content: '只属于 alpha 角色的日记',
      mood: '平静',
      createdAt: now,
      updatedAt: now,
    })
    expect(store.deleteRoleDiaryEntry(entry.id, 'role-beta')).toBe(false)
    expect(store.getRoleDiaryByDate('role-alpha', '2026-12-02')?.id).toBe(entry.id)
    expect(store.deleteRoleDiaryEntry(entry.id, 'role-alpha')).toBe(true)
    expect(store.getRoleDiaryByDate('role-alpha', '2026-12-02')).toBeNull()
  })
})
