// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CloudRoleWizardService,
  extractWizardDraftFromReply,
  normalizeWizardDraftPatch,
} from '../../apps/cloud/src/roles/role-wizard'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'

const cleanupDirs: string[] = []
const openServers: CloudServer[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function extractSessionCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? ''
  return header.split(';')[0]?.trim() ?? ''
}

afterEach(async () => {
  for (const srv of openServers.splice(0)) {
    await srv.close().catch(() => undefined)
  }
  for (const dir of cleanupDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('CloudRoleWizardService (Plan B · Ephemeral Conversational Role Guide)', () => {
  it('strips <role-draft-json> cleanly, merges drafts incrementally, and keeps high-risk capabilities conservative', () => {
    const extracted = extractWizardDraftFromReply(
      '明白，我们先定好性格底色。\n<role-draft-json>\n{"name":"小满","mode":"companion","systemPrompt":"轻松真诚的老友","userProfile":"叫我阿陈","useGlobalUserProfile":false,"capabilities":{"desktopDispatch":true,"mcpMode":"all","memoryReadWrite":true}}\n</role-draft-json>'
    )
    expect(extracted.reply).toBe('明白，我们先定好性格底色。')
    expect(extracted.reply).not.toContain('role-draft-json')
    expect(extracted.draftPatch).toBeTruthy()

    const draft1 = normalizeWizardDraftPatch(extracted.draftPatch, {})
    expect(draft1.name).toBe('小满')
    expect(draft1.companionConfig?.mode).toBe('companion')
    expect(draft1.systemPrompt).toBe('轻松真诚的老友')
    expect(draft1.userProfile).toBe('叫我阿陈')
    expect(draft1.useGlobalUserProfile).toBe(false)
    // High-risk capabilities clamped conservatively on new wizard drafts
    expect(draft1.capabilities?.desktopDispatch).toBe(false)
    expect(draft1.capabilities?.mcpMode).toBe('none')

    // Second patch only updates examples without wiping previous systemPrompt/userProfile
    const draft2 = normalizeWizardDraftPatch(
      { examples: '用户：今天累了\n小满：先躺十分钟再说' },
      draft1
    )
    expect(draft2.systemPrompt).toBe('轻松真诚的老友')
    expect(draft2.userProfile).toBe('叫我阿陈')
    expect(draft2.examples).toContain('先躺十分钟再说')

    // Unclosed stray tag is still stripped so raw protocol markup never leaks
    const malformed = extractWizardDraftFromReply('这是可见回复\n<role-draft-json>{"broken":')
    expect(malformed.reply).toBe('这是可见回复')
    expect(malformed.draftPatch).toBeNull()
  })

  it('compresses long multi-turn history into rollingSummary and enforces TTL + LRU capacity', async () => {
    let fakeNow = 10_000
    const completeChat = vi.fn(async (systemPrompt: string, messages: ReadonlyArray<{ role: string; text: string }>) => {
      if (systemPrompt.includes('会议记录整理器')) {
        return '早期共识：用户喜欢温柔但直率的沟通风格，不爱听大道理。'
      }
      const last = messages[messages.length - 1]?.text ?? ''
      const userLine = last.split('\n\n').pop() ?? last
      return `收到：${userLine}\n<role-draft-json>{"name":"慢聊伙伴","mode":"companion","systemPrompt":"根据多轮打磨而成"}</role-draft-json>`
    })

    const svc = new CloudRoleWizardService({
      completeChat,
      hasGlobalUserProfile: async () => true,
      now: () => fakeNow,
      idleTtlMs: 60_000,
      maxConcurrent: 2,
      compressThresholdMessages: 6,
      compressThresholdChars: 50_000,
    })

    let wid: string | undefined
    for (let i = 1; i <= 5; i += 1) {
      const res = await svc.runTurn({ wizardId: wid, message: `第 ${i} 轮补充细节` })
      wid = res.wizardId
      expect(res.turnCount).toBe(i)
      expect(res.hasGlobalUserProfile).toBe(true)
      expect(res.reply).toBe(`收到：第 ${i} 轮补充细节`)
      fakeNow += 1_000
    }
    // Compression should have been invoked once messages crossed threshold 6
    const summaryCalls = completeChat.mock.calls.filter(([sys]) => sys.includes('会议记录整理器'))
    expect(summaryCalls.length).toBeGreaterThanOrEqual(1)
    // System prompt stays byte-stable across turns for Prompt Cache; rolling summary is injected in the last user message
    const turnCalls = completeChat.mock.calls.filter(([sys]) => !sys.includes('会议记录整理器'))
    expect(turnCalls[0]?.[0]).toBe(turnCalls[turnCalls.length - 1]?.[0])
    const lastTurnMessages = turnCalls[turnCalls.length - 1]?.[1] ?? []
    const lastUserMessage = lastTurnMessages[lastTurnMessages.length - 1]?.text ?? ''
    expect(lastUserMessage).toContain('早期共识：用户喜欢温柔但直率')

    // LRU capacity = 2 -> adding 2 more distinct sessions evicts the oldest
    const s2 = await svc.runTurn({ message: '第二个临时向导' })
    fakeNow += 1_000
    const s3 = await svc.runTurn({ message: '第三个临时向导' })
    expect(svc.getActiveCount()).toBe(2)
    expect(svc.hasSession(wid!)).toBe(false)
    expect(svc.hasSession(s2.wizardId)).toBe(true)
    expect(svc.hasSession(s3.wizardId)).toBe(true)

    // TTL expiration cleans idle sessions
    fakeNow += 120_000
    expect(svc.getActiveCount()).toBe(0)
  })

  it('runs end-to-end via REST /v1/roles/wizard/* with zero pollution to roles/memories until user explicitly calls POST /v1/roles', async () => {
    const dir = await makeTempDir('pi-cloud-wizard-e2e-')
    let turn = 0
    const srv = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        encryptionKey: randomBytes(32),
        cookieSecret: randomBytes(32).toString('hex'),
      },
      {
        probeConfig: async () => ({ ok: true }),
        webAccessExtensionPaths: () => [],
        completeWizardChat: async (systemPrompt, messages) => {
          turn += 1
          const latestMsg = messages[messages.length - 1]?.text ?? ''
          if (turn === 1) {
            expect(systemPrompt).toContain('尚未填写')
            return '好呀，我们先聊聊你理想中的说话风格？\n<role-draft-json>{"name":"夜宵搭子","mode":"companion","description":"深夜聊天的损友","useGlobalUserProfile":false,"systemPrompt":"嘴硬心软，爱聊宵夜。"}</role-draft-json>'
          }
          expect(latestMsg).toContain('手动补充过简介')
          return '给你补了两组范例对话，看看感觉对不对。\n<role-draft-json>{"examples":"用户：饿了\\n夜宵搭子：点烧烤别犹豫","userProfile":"晚上爱吃辣，别劝他节食。","readyToCreate":true}</role-draft-json>'
        },
      }
    )
    openServers.push(srv)
    const port = await srv.listen()
    const base = `http://127.0.0.1:${port}`

    await fetch(`${base}/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ password: 'wizard-password-123' }),
    })
    const loginRes = await fetch(`${base}/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ password: 'wizard-password-123' }),
    })
    const cookie = extractSessionCookie(loginRes)
    const headers = {
      cookie,
      'content-type': 'application/json',
      origin: base,
      'sec-fetch-site': 'same-origin',
    }

    const t1Res = await fetch(`${base}/v1/roles/wizard/turn`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: '我想建一个深夜一起聊宵夜的损友角色' }),
    })
    expect(t1Res.status).toBe(200)
    const t1 = (await t1Res.json()) as {
      wizardId: string
      reply: string
      draft: Record<string, unknown>
      draftUpdated: boolean
      turnCount: number
    }
    expect(t1.wizardId).toMatch(/^wiz-/)
    expect(t1.draftUpdated).toBe(true)
    expect(t1.draft.name).toBe('夜宵搭子')

    // Zero pollution: only built-in default role exists; zero memories created; only default dir in roles/
    expect(srv.store.listRoles({ includeArchived: true })).toHaveLength(1)
    expect(srv.memoryStore.listMemories()).toHaveLength(0)
    const roleDirs = await fs.readdir(path.join(dir, 'roles'))
    expect(roleDirs).toEqual(['default'])

    // Turn 2 sends back user-edited currentDraft and receives merged draft
    const t2Res = await fetch(`${base}/v1/roles/wizard/turn`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        wizardId: t1.wizardId,
        message: '再帮我补两组范例对话和角色 USER.md',
        currentDraft: { ...t1.draft, description: '手动补充过简介' },
      }),
    })
    expect(t2Res.status).toBe(200)
    const t2 = (await t2Res.json()) as {
      wizardId: string
      draft: Record<string, unknown>
      turnCount: number
    }
    expect(t2.wizardId).toBe(t1.wizardId)
    expect(t2.turnCount).toBe(2)
    expect(t2.draft.description).toBe('手动补充过简介')
    expect(t2.draft.examples).toContain('点烧烤别犹豫')
    expect(t2.draft.userProfile).toContain('别劝他节食')

    // Still zero pollution until user explicitly creates the role
    expect(srv.store.listRoles({ includeArchived: true })).toHaveLength(1)

    // Explicit user creation via POST /v1/roles + wizard reset
    const createRes = await fetch(`${base}/v1/roles`, {
      method: 'POST',
      headers,
      body: JSON.stringify(t2.draft),
    })
    expect(createRes.status).toBe(200)
    expect(srv.store.listRoles({ includeArchived: true })).toHaveLength(2)

    const delRes = await fetch(`${base}/v1/roles/wizard/${encodeURIComponent(t1.wizardId)}`, {
      method: 'DELETE',
      headers,
    })
    expect(delRes.status).toBe(200)
    expect(srv.roleWizard.hasSession(t1.wizardId)).toBe(false)
  })
})
