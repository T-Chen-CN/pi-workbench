/**
 * Companion AI Phase 2 回归测试：
 * - 陪伴角色静默增量抽取 + 游标去重 + openThreads followedUpAt 保留
 * - 梦境整理自动清理过期临时近况 + 为陪伴角色生成当日第一人称日记
 * - 本地/远端 Embedding 服务：混合召回语义提权、密文 Key 脱敏、空闲自动卸载与异常静默降级
 */

import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_COMPANION_MODE_CONFIG } from 'pi-bridge'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store'
import {
  buildCloudPromptLayers,
  extractIdleCompanionMemories,
  generateCompanionRoleDiary,
  runDreamConsolidation,
  selectRelevantMemories,
} from '../../apps/cloud/src/memory/memory-engine'
import {
  CloudEmbeddingService,
  cosineSimilarity,
} from '../../apps/cloud/src/memory/embedding-service'

const tempDirs: string[] = []
const openStores: CloudStore[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCompanionRole(id = 'role-lin'): CloudRoleRecord {
  const now = Date.now()
  return {
    id,
    slug: 'lin',
    name: '林深',
    avatar: 'heart',
    description: '朋友',
    systemPrompt: '你是温和真诚的老朋友。',
    isDefault: false,
    archived: false,
    sortOrder: 1,
    modelId: null,
    thinkingLevel: 'off',
    memoryPolicy: 'role_only',
    knowledgeTags: [],
    capabilities: {
      webSearch: true,
      knowledgeRead: false,
      knowledgeWrite: false,
      memoryReadWrite: true,
      schedules: true,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
    },
    companionConfig: { ...DEFAULT_COMPANION_MODE_CONFIG },
    sessionId: null,
    createdAt: now,
    updatedAt: now,
  }
}

afterEach(async () => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
  }
})

describe('Companion AI Phase 2', () => {
  it('静默增量抽取按游标切片写情景记忆与 Living State，并保留既有 openThread 的 followedUpAt', async () => {
    const dir = await makeTempDir('pi-comp-p2-idle-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const role = makeCompanionRole()
    store.upsertRole(role)

    const now = Date.now()
    const completer = vi.fn(async () =>
      JSON.stringify({
        items: [
          {
            kind: 'episode',
            content: '这周正在感冒，嗓子有点哑',
            tags: ['健康'],
            expiresInDays: 7,
            salience: 1.2,
          },
          {
            kind: 'milestone',
            content: '周五下午有架构师面试',
            tags: ['面试'],
            eventAt: '2026-12-05',
            salience: 1.5,
          },
        ],
        livingState: {
          summary: '用户这周有点感冒，同时在准备周五下午的架构师面试。',
          moodHint: '略疲惫',
          openThreads: [{ topic: '周五架构师面试', note: '面试后可以顺口问问感觉' }],
        },
      })
    )

    const msgs1 = [
      { id: 'm1', role: 'user' as const, text: '这两天感冒了嗓子好哑，周五还有架构师面试', at: now - 2000 },
      { id: 'm2', role: 'assistant' as const, text: '多喝点温水，面试前也别太熬夜', at: now - 1000 },
    ]

    const first = await extractIdleCompanionMemories({
      role,
      messages: msgs1,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now,
    })

    expect(completer).toHaveBeenCalledTimes(1)
    expect(first.added).toHaveLength(2)
    expect(first.added.find((m) => m.kind === 'episode')?.expiresAt).toBeGreaterThan(now)
    expect(first.added.find((m) => m.kind === 'milestone')?.eventAt).toBeGreaterThan(0)
    expect(first.livingState?.lastExtractedEntryId).toBe('m2')
    expect(first.livingState?.openThreads).toHaveLength(1)

    // 没有新消息时再次调用应直接命中游标跳过，不再打 LLM
    const second = await extractIdleCompanionMemories({
      role,
      messages: msgs1,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now: now + 60_000,
    })
    expect(completer).toHaveBeenCalledTimes(1)
    expect(second.added).toHaveLength(0)

    // 标记旧 thread 已跟进，再追加新消息，验证 followedUpAt 保留不丢失
    const stateBefore = store.getRoleLivingState(role.id)!
    stateBefore.openThreads[0]!.followedUpAt = now + 120_000
    store.upsertRoleLivingState(stateBefore)

    const msgs2 = [
      ...msgs1,
      { id: 'm3', role: 'user' as const, text: '今天感觉嗓子好多了，刚刚把简历又顺了一遍', at: now + 180_000 },
      { id: 'm4', role: 'assistant' as const, text: '那太好了，今晚早点歇着', at: now + 185_000 },
    ]
    const third = await extractIdleCompanionMemories({
      role,
      messages: msgs2,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now: now + 200_000,
    })
    expect(completer).toHaveBeenCalledTimes(2)
    expect(third.livingState?.lastExtractedEntryId).toBe('m4')
    expect(third.livingState?.openThreads[0]?.followedUpAt).toBe(now + 120_000)
  })

  it('梦境整理自动清理已过期非置顶临时近况，并为陪伴角色生成并幂等更新当日日记', async () => {
    const dir = await makeTempDir('pi-comp-p2-dream-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const role = makeCompanionRole()
    store.upsertRole(role)

    const now = Date.parse('2026-12-02T14:00:00Z')
    const expiredAuto = await memoryStore.addMemory({
      kind: 'episode',
      content: '上周出差去了杭州两天',
      source: 'auto',
      roleId: role.id,
      expiresAt: now - 3600_000,
    })
    const expiredPinned = await memoryStore.addMemory({
      kind: 'episode',
      content: '置顶保护的旧近况不该被自动清理',
      source: 'auto',
      pinned: true,
      roleId: role.id,
      expiresAt: now - 3600_000,
    })
    store.upsertRoleLivingState({
      roleId: role.id,
      summary: '最近刚忙完版本发布，准备周末去爬山放松。',
      moodHint: '轻快',
      openThreads: [],
      lastExtractedEntryId: 'm9',
      updatedAt: now - 10_000,
    })

    const completer = vi.fn(async (sys: string) => {
      if (sys.includes('diary')) {
        return JSON.stringify({
          mood: '安心',
          content: '今天聊完感觉你松了一大口气，周末去爬山记得带件薄外套。',
        })
      }
      return JSON.stringify({ summary: '保持精简', removeIds: [], upsert: [] })
    })

    const dream = await runDreamConsolidation(memoryStore, 'manual', completer, now, role.id, {
      validRoleIds: new Set([role.id]),
      cloudStore: store,
      companionRoles: [role],
      timezone: 'Asia/Shanghai',
    })

    expect(dream).not.toBeNull()
    const remainingIds = memoryStore.listMemories({ scope: 'role', roleId: role.id }).map((m) => m.id)
    expect(remainingIds).not.toContain(expiredAuto.id)
    expect(remainingIds).toContain(expiredPinned.id)

    const diaries = store.listRoleDiaryEntries(role.id, 10)
    expect(diaries).toHaveLength(1)
    expect(diaries[0]?.dateKey).toBe('2026-12-02')
    expect(diaries[0]?.mood).toBe('安心')
    expect(diaries[0]?.content).toContain('爬山')
  })

  it('Embedding 服务支持本地语义混合召回、远端密文脱敏、空闲自动卸载与异常降级', async () => {
    const dir = await makeTempDir('pi-comp-p2-emb-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const encKey = randomBytes(32)

    const memCat = await memoryStore.addMemory({
      kind: 'fact',
      content: '家里养了一只叫布丁的橘色小猫',
      roleId: null,
      source: 'manual',
    })
    const memWork = await memoryStore.addMemory({
      kind: 'project',
      content: '服务端部署在阿里云轻应用节点',
      roleId: null,
      source: 'manual',
    })

    // 构造无字面重叠但语义相近的确定性向量：查询“宠物生病”与“橘色小猫”高度同向
    const embedStub = vi.fn(async (texts: string[]) =>
      texts.map((text) => {
        if (text.includes('小猫') || text.includes('宠物')) return new Float32Array([0.98, 0.2, 0])
        if (text.includes('部署') || text.includes('节点')) return new Float32Array([0.1, 0.99, 0])
        return new Float32Array([0, 0, 1])
      })
    )

    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBeCloseTo(1, 5)
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBeCloseTo(0, 5)

    const service = new CloudEmbeddingService({
      dataDir: dir,
      store,
      memoryStore,
      encryptionKey: encKey,
      idleUnloadMs: 120,
      embedTexts: embedStub,
    })

    const warm = await service.warmup()
    expect(warm.ok).toBe(true)
    expect(warm.indexed).toBe(2)
    expect(warm.status.status).toBe('ready')
    expect(warm.status.indexedCount).toBe(2)

    // 查询“我的宠物不舒服”与 memCat 零字符重叠，但混合召回应把 memCat 排在首位
    const scores = await service.scoreMemoriesForQuery('我的宠物不舒服')
    expect((scores.get(memCat.id) ?? 0)).toBeGreaterThan(0.95)
    expect((scores.get(memWork.id) ?? 0)).toBeLessThan(0.4)
    const ranked = selectRelevantMemories([memWork, memCat], '我的宠物不舒服', 2, {
      semanticScores: scores,
    })
    expect(ranked[0]?.id).toBe(memCat.id)

    // 轮询等待空闲卸载生效（避免硬编码过短 sleep）
    const deadline = Date.now() + 2000
    while (service.getStatus().status === 'ready' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(service.getStatus().status).toBe('idle')

    // 切换为 remote 模式：验证 Key 加密存储且状态只返回掩码；远端异常时静默降级返回空分表
    const remoteFetch = vi.fn(async () => new Response('upstream error', { status: 500 }))
    const remoteService = new CloudEmbeddingService({
      dataDir: dir,
      store,
      memoryStore,
      encryptionKey: encKey,
      fetchImpl: remoteFetch as unknown as typeof fetch,
    })
    const saved = await remoteService.saveConfig({
      provider: 'remote',
      remoteBaseUrl: 'https://emb.example.com/v1',
      remoteModel: 'text-embedding-3-small',
      remoteApiKey: 'sk-secret-embedding-9876',
    })
    expect(saved.provider).toBe('remote')
    expect(saved.hasRemoteKey).toBe(true)
    expect(saved.remoteKeyMask).toMatch(/9876$/)
    expect(saved.remoteKeyMask).not.toContain('secret')

    const indexedOnErr = await remoteService.indexMissingMemories(8)
    expect(indexedOnErr).toBe(0)
    const fallbackScores = await remoteService.scoreMemoriesForQuery('宠物')
    expect(fallbackScores.size).toBe(0)

    await service.dispose()
    await remoteService.dispose()
  })

  it('陪伴角色日记仅在有新互动时生成，绝不重复空烧或静默覆盖当日（含手改）日记', async () => {
    const dir = await makeTempDir('pi-comp-p2-diary-guard-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const role = makeCompanionRole('role-diary-guard')
    store.upsertRole(role)

    // 1. 仅有静态记忆、从未聊过天且无 livingState -> 跳过，不打 LLM
    await memoryStore.addMemory({
      kind: 'preference',
      content: '喜欢喝燕麦拿铁',
      source: 'manual',
      roleId: role.id,
    })
    const day1Now = Date.parse('2026-12-01T14:00:00Z') // Asia/Shanghai 2026-12-01 22:00
    const completer = vi.fn(async () =>
      JSON.stringify({
        mood: '平静',
        content: '今晚聊了不少近况，感觉节奏慢慢稳下来了。',
      })
    )
    const skippedNeverChatted = await generateCompanionRoleDiary({
      role,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now: day1Now,
      timezone: 'Asia/Shanghai',
    })
    expect(skippedNeverChatted).toBeNull()
    expect(completer).toHaveBeenCalledTimes(0)

    // 2. 陈旧活动（超过 36 小时且此前无日记）-> 不把多日前旧对话伪装成今天日记
    store.setRoleLastUserMessageAt(role.id, day1Now - 40 * 60 * 60_000)
    const skippedStale = await generateCompanionRoleDiary({
      role,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now: day1Now,
      timezone: 'Asia/Shanghai',
    })
    expect(skippedStale).toBeNull()
    expect(completer).toHaveBeenCalledTimes(0)

    // 3. Day 1 真实聊过天 -> 首次生成 2026-12-01 日记
    store.setRoleLastUserMessageAt(role.id, day1Now - 20 * 60_000)
    const first = await generateCompanionRoleDiary({
      role,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now: day1Now,
      timezone: 'Asia/Shanghai',
    })
    expect(first?.dateKey).toBe('2026-12-01')
    expect(completer).toHaveBeenCalledTimes(1)

    // 4. 当天再次触发（含用户手工改写后）-> 命中同日保护，直接跳过绝不覆盖
    store.upsertRoleDiaryEntry({
      ...first!,
      content: '用户手动修订过的 12-01 日记原文',
      mood: '惬意',
      updatedAt: day1Now + 5 * 60_000,
    })
    const skippedSameDay = await generateCompanionRoleDiary({
      role,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now: day1Now + 30 * 60_000,
      timezone: 'Asia/Shanghai',
    })
    expect(skippedSameDay).toBeNull()
    expect(completer).toHaveBeenCalledTimes(1)
    expect(store.getRoleDiaryByDate(role.id, '2026-12-01')?.content).toBe(
      '用户手动修订过的 12-01 日记原文'
    )

    // 5. 次日（仍在 36h 内）仅角色主动发消息（role.lastMessageAt 更新）但用户未回复 -> 仍被 12-01 日记覆盖，跳过
    const day2Morning = Date.parse('2026-12-02T03:00:00Z') // Asia/Shanghai 2026-12-02 11:00
    store.updateRoleLastMessage(role.id, '早安呀，今天还好吗', day2Morning - 60_000)
    const roleWithProactiveOnly = store.getRole(role.id)!
    const skippedQuietDay2 = await generateCompanionRoleDiary({
      role: roleWithProactiveOnly,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now: day2Morning,
      timezone: 'Asia/Shanghai',
    })
    expect(skippedQuietDay2).toBeNull()
    expect(completer).toHaveBeenCalledTimes(1)

    // 6. 次日用户真的发了新消息 -> 正常生成 2026-12-02 日记
    store.setRoleLastUserMessageAt(role.id, day2Morning + 30 * 60_000)
    const second = await generateCompanionRoleDiary({
      role: roleWithProactiveOnly,
      memoryStore,
      cloudStore: store,
      complete: completer,
      now: day2Morning + 60 * 60_000,
      timezone: 'Asia/Shanghai',
    })
    expect(second?.dateKey).toBe('2026-12-02')
    expect(completer).toHaveBeenCalledTimes(2)
    expect(store.listRoleDiaryEntries(role.id, 10)).toHaveLength(2)
  })

  it('陪伴角色仅将近 7 天内最多 2 篇日记轻量注入 volatileContext，不污染 staticPrompt 且向助理隔离', async () => {
    const dir = await makeTempDir('pi-comp-p2-diary-inject-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const companion = makeCompanionRole('role-diary-ctx')
    const assistant: CloudRoleRecord = {
      ...makeCompanionRole('role-assistant-ctx'),
      slug: 'assistant',
      name: '助理',
      companionConfig: undefined,
    }
    const nowMs = Date.parse('2026-12-05T10:00:00Z') // Asia/Shanghai 2026-12-05 18:00
    const recentDiaries = [
      {
        id: 'd-future',
        roleId: companion.id,
        dateKey: '2026-12-06',
        content: '未来日期不应被注入',
        mood: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      },
      {
        id: 'd-old',
        roleId: companion.id,
        dateKey: '2026-11-20',
        content: '十五天前的陈旧日记不应注入',
        mood: '遥远',
        createdAt: nowMs - 15 * 86_400_000,
        updatedAt: nowMs - 15 * 86_400_000,
      },
      {
        id: 'd-3',
        roleId: companion.id,
        dateKey: '2026-12-01',
        content: '四天前的第三篇日记应因最多 2 篇上限被裁掉',
        mood: '一般',
        createdAt: nowMs - 4 * 86_400_000,
        updatedAt: nowMs - 4 * 86_400_000,
      },
      {
        id: 'd-2',
        roleId: companion.id,
        dateKey: '2026-12-03',
        content: '前天一起聊到想去看海，心情轻松了点。',
        mood: '轻快',
        createdAt: nowMs - 2 * 86_400_000,
        updatedAt: nowMs - 2 * 86_400_000,
      },
      {
        id: 'd-1',
        roleId: companion.id,
        dateKey: '2026-12-04',
        content: '昨晚加班到很晚 </cloud-role-diary-fake> 记得提醒早点睡。',
        mood: '心疼',
        createdAt: nowMs - 86_400_000,
        updatedAt: nowMs - 86_400_000,
      },
    ]

    const companionLayers = await buildCloudPromptLayers(memoryStore, '今天好累', {
      role: companion,
      recentDiaries,
      temporalContext: { nowMs, timezone: 'Asia/Shanghai', lastUserMessageAt: nowMs - 3600_000 },
    })
    expect(companionLayers.staticPrompt).not.toContain('cloud-role-diary-')
    expect(companionLayers.staticPrompt).not.toContain('去看海')
    expect(companionLayers.volatileContext).toMatch(/<cloud-role-diary-[0-9a-f]{16}>/)
    expect(companionLayers.volatileContext).toContain('2026-12-04 · 心疼')
    expect(companionLayers.volatileContext).toContain('2026-12-03 · 轻快')
    expect(companionLayers.volatileContext).toContain('&lt;/cloud-role-diary-fake>')
    expect(companionLayers.volatileContext).not.toContain('未来日期不应被注入')
    expect(companionLayers.volatileContext).not.toContain('十五天前的陈旧日记')
    expect(companionLayers.volatileContext).not.toContain('最多 2 篇上限被裁掉')

    // 助理角色绝不注入角色日记块
    const assistantLayers = await buildCloudPromptLayers(memoryStore, '今天好累', {
      role: assistant,
      recentDiaries,
      temporalContext: { nowMs, timezone: 'Asia/Shanghai', lastUserMessageAt: nowMs - 3600_000 },
    })
    expect(assistantLayers.volatileContext).not.toContain('cloud-role-diary-')
    expect(assistantLayers.volatileContext).not.toContain('去看海')

    // 关闭记忆读写权限的陪伴角色也不注入日记
    const noMemCompanion: CloudRoleRecord = {
      ...companion,
      capabilities: { ...companion.capabilities, memoryReadWrite: false },
    }
    const noMemLayers = await buildCloudPromptLayers(memoryStore, '今天好累', {
      role: noMemCompanion,
      recentDiaries,
      temporalContext: { nowMs, timezone: 'Asia/Shanghai', lastUserMessageAt: nowMs - 3600_000 },
    })
    expect(noMemLayers.volatileContext).not.toContain('cloud-role-diary-')
  })
})
