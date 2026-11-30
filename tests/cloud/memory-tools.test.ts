import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { CloudStore } from '../../apps/cloud/src/store/store.js'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store.js'
import { createCloudMemoryToolsExtension } from '../../apps/cloud/src/agent/tools.js'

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

function registerMemoryTools(memoryStore: CloudMemoryStore) {
  const tools = new Map<string, { execute: (id: string, params: any) => Promise<any> }>()
  const factory = createCloudMemoryToolsExtension(memoryStore)
  factory({
    registerTool(def: any) {
      tools.set(def.name, def)
    },
  } as any)
  return tools
}

describe('Cloud Agent Active Memory Tools (M1)', () => {
  it('saves, deduplicates, searches across >20 items, and protects manual memories on forget', async () => {
    const dir = await makeTempDir('pi-cloud-mem-tools-')
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)

    try {
      const tools = registerMemoryTools(memoryStore)
      const remember = tools.get('remember')!
      const search = tools.get('search_memories')!
      const forget = tools.get('forget_memory')!
      expect(remember).toBeDefined()
      expect(search).toBeDefined()
      expect(forget).toBeDefined()

      // Seed a manual memory that must be protected by default
      const manual = await memoryStore.addMemory({
        kind: 'preference',
        content: '用户习惯中文简洁回复',
        tags: ['style'],
        source: 'manual',
        pinned: true,
      })

      // Agent remembers a new item (stored as source='auto')
      const res1 = await remember.execute('c1', {
        kind: 'project',
        content: '个人云端 Agent 部署在新加坡 VPS',
        tags: ['vps', 'deploy'],
      })
      expect(res1.isError).toBe(false)
      expect(res1.content[0].text).toContain('Saved memory mem-')

      // Duplicate call does not create a second item
      const countAfterFirst = memoryStore.listMemories().length
      const resDup = await remember.execute('c2', {
        kind: 'project',
        content: '个人云端 Agent 部署在新加坡 VPS！',
      })
      expect(resDup.isError).toBe(false)
      expect(resDup.content[0].text).toContain('Already remembered as')
      expect(memoryStore.listMemories().length).toBe(countAfterFirst)

      // Seed 25 extra items to verify search_memories retrieves beyond default 16-item injection cap
      for (let i = 0; i < 25; i += 1) {
        await memoryStore.addMemory({
          kind: 'fact',
          content: `日常记录条目编号 ${i}`,
          source: 'auto',
        })
      }

      const foundVps = await search.execute('c3', { query: '新加坡 VPS', kind: 'project' })
      expect(foundVps.isError).toBe(false)
      expect(foundVps.content[0].text).toContain('新加坡 VPS')

      const foundNone = await search.execute('c4', { query: '完全不存在的关键词XYZ' })
      expect(foundNone.isError).toBe(false)
      expect(foundNone.content[0].text).toContain('No memories matched')

      // Manual memory is protected unless confirmManual=true
      const blockedForget = await forget.execute('c5', { id: manual.id })
      expect(blockedForget.isError).toBe(true)
      expect(memoryStore.findMemory(manual.id)).toBeDefined()

      // Deleting an auto memory works directly
      const vpsItem = memoryStore.listMemories().find((m) => m.content.includes('新加坡 VPS'))!
      const deletedAuto = await forget.execute('c6', { id: vpsItem.id })
      expect(deletedAuto.isError).toBe(false)
      expect(memoryStore.findMemory(vpsItem.id)).toBeUndefined()

      // Deleting manual memory with explicit confirmManual=true succeeds
      const deletedManual = await forget.execute('c7', { id: manual.id, confirmManual: true })
      expect(deletedManual.isError).toBe(false)
      expect(memoryStore.findMemory(manual.id)).toBeUndefined()
    } finally {
      store.close()
    }
  })
})
