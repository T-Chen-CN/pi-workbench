// @vitest-environment node

/**
 * 云端知识库全文阅读/编辑、会话控制（状态/压缩/思考档位/导出）与并行子任务完成防抖聚合测试（Phase 2）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { AgentManager, CloudSubagentRunSnapshot } from 'pi-bridge'
import {
  extractEarliestHistoryIndex,
  hydrateCloudMessage,
  prependCloudHistoryMessages,
} from '@pi-workbench/cloud-ui'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'
import { CLOUD_TOOL_NAMES, CloudSession } from '../../apps/cloud/src/agent/cloud-session'
import { createCloudKnowledgeToolsExtension } from '../../apps/cloud/src/agent/tools'
import { CloudKnowledgeService } from '../../apps/cloud/src/knowledge/knowledge-service'
import { CloudStore } from '../../apps/cloud/src/store/store'
import type { Hub } from '../../apps/cloud/src/ws/hub'
import type { TaskDispatcher } from '../../apps/cloud/src/tasks/dispatcher'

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

describe('Knowledge Base read/edit & Cloud Session controls HTTP endpoints', () => {
  it('reads full document, edits note with FTS5 re-index, restricts upload content edit, and serves session controls', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-p2-http-'))
    cleanupDirs.push(tmpRoot)

    const server = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: path.join(tmpRoot, 'data'),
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

    // 1. Add note -> read full document -> edit content -> verify FTS5 search reflects edit
    const createNoteRes = await fetch(`${base}/v1/knowledge`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        mode: 'note',
        title: 'API Key Policy',
        content: '# Original\nLegacy token rotation rule alpha-111.',
        tags: ['security'],
      }),
    })
    expect(createNoteRes.status).toBe(200)
    const createdNote = (await createNoteRes.json()) as { doc: { id: string; source: string } }
    expect(createdNote.doc.source).toBe('note')

    const readRes = await fetch(`${base}/v1/knowledge/${createdNote.doc.id}`, {
      headers: { cookie },
    })
    expect(readRes.status).toBe(200)
    const readBody = (await readRes.json()) as { doc: { title: string }; content: string }
    expect(readBody.doc.title).toBe('API Key Policy')
    expect(readBody.content).toContain('alpha-111')

    const updateRes = await fetch(`${base}/v1/knowledge/${createdNote.doc.id}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Updated Key Policy',
        tags: ['security', 'ops'],
        content: '# Updated\nNew rotation rule omega-999.',
      }),
    })
    expect(updateRes.status).toBe(200)
    const updatedBody = (await updateRes.json()) as {
      doc: { title: string; tags: string[] }
    }
    expect(updatedBody.doc.title).toBe('Updated Key Policy')
    expect(updatedBody.doc.tags).toEqual(['security', 'ops'])

    const searchNew = await fetch(`${base}/v1/knowledge/search?q=omega-999`, {
      headers: { cookie },
    })
    const searchNewBody = (await searchNew.json()) as { hits: Array<{ docId: string }> }
    expect(searchNewBody.hits.some((h) => h.docId === createdNote.doc.id)).toBe(true)

    const searchOld = await fetch(`${base}/v1/knowledge/search?q=alpha-111`, {
      headers: { cookie },
    })
    const searchOldBody = (await searchOld.json()) as { hits: Array<{ docId: string }> }
    expect(searchOldBody.hits).toHaveLength(0)

    // 2. Upload file -> title & tags update allowed, content update rejected with 400
    const uploadRes = await fetch(`${base}/v1/knowledge`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        filename: 'guide.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from('Uploaded handbook text content.').toString('base64'),
        tags: ['docs'],
      }),
    })
    expect(uploadRes.status).toBe(200)
    const uploadedDoc = (await uploadRes.json()) as { doc: { id: string; source: string } }
    expect(uploadedDoc.doc.source).toBe('upload')

    const uploadEditMeta = await fetch(`${base}/v1/knowledge/${uploadedDoc.doc.id}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Handbook v2', tags: ['docs', 'v2'] }),
    })
    expect(uploadEditMeta.status).toBe(200)

    const uploadEditContent = await fetch(`${base}/v1/knowledge/${uploadedDoc.doc.id}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ content: 'Illegal override' }),
    })
    expect(uploadEditContent.status).toBe(400)

    // 3. Session status & controls endpoints
    // Stub session control methods on server.session to verify HTTP validation, status codes & download mode
    vi.spyOn(server.session, 'getSessionStatus').mockResolvedValue({
      ready: true,
      sessionId: 'sess-cloud-1',
      busy: false,
      status: 'idle',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      thinkingLevel: 'medium',
      contextUsage: { tokens: 24_000, contextWindow: 128_000, percent: 18.75 },
      stats: {
        tokens: 96_500,
        input: 80_000,
        output: 16_500,
        cost: 0.12,
        toolCalls: 14,
        messages: 245,
      },
    })
    vi.spyOn(server.session, 'getHistoryPage').mockImplementation(async (opts) => {
      if (opts?.query) {
        return {
          total: 245,
          hasMore: false,
          nextBefore: null,
          query: opts.query,
          messages: [
            { id: 'h-3', role: 'assistant', text: `Matched ${opts.query}`, at: 1_700_000_000_000 },
          ],
        }
      }
      return {
        total: 245,
        hasMore: (opts?.before ?? 45) > 30,
        nextBefore: 15,
        messages: [{ id: 'h-15', role: 'user', text: 'Earlier message', at: 1_700_000_000_000 }],
      }
    })
    vi.spyOn(server.session, 'setThinkingLevel').mockImplementation(async (level) => ({
      ok: true,
      thinkingLevel: level,
    }))
    const compactSpy = vi.spyOn(server.session, 'compactSession')
    vi.spyOn(server.session, 'exportMarkdown').mockResolvedValue({
      ok: true,
      title: 'Cloud Session',
      filename: 'Cloud Session.md',
      content: '# Cloud Session\n\nHello from Pi Cloud.',
    })

    const statusRes = await fetch(`${base}/v1/session/status`, { headers: { cookie } })
    expect(statusRes.status).toBe(200)
    const statusJson = (await statusRes.json()) as {
      ready: boolean
      thinkingLevel: string
      contextUsage: { percent: number }
      stats: { tokens: number; cost: number; messages: number }
    }
    expect(statusJson.ready).toBe(true)
    expect(statusJson.thinkingLevel).toBe('medium')
    expect(statusJson.contextUsage.percent).toBe(18.75)
    expect(statusJson.stats.tokens).toBe(96_500)
    expect(statusJson.stats.cost).toBe(0.12)
    expect(statusJson.stats.messages).toBe(245)

    // History pagination & search endpoint
    const pageRes = await fetch(`${base}/v1/session/history?before=45&limit=30`, {
      headers: { cookie },
    })
    expect(pageRes.status).toBe(200)
    const pageJson = (await pageRes.json()) as {
      total: number
      hasMore: boolean
      nextBefore: number | null
      messages: Array<{ id: string }>
    }
    expect(pageJson.total).toBe(245)
    expect(pageJson.hasMore).toBe(true)
    expect(pageJson.nextBefore).toBe(15)
    expect(pageJson.messages[0]?.id).toBe('h-15')

    const histSearchRes = await fetch(`${base}/v1/session/history?q=kyoto&limit=10`, {
      headers: { cookie },
    })
    expect(histSearchRes.status).toBe(200)
    const histSearchJson = (await histSearchRes.json()) as {
      query: string
      messages: Array<{ id: string; text: string }>
    }
    expect(histSearchJson.query).toBe('kyoto')
    expect(histSearchJson.messages[0]?.text).toContain('kyoto')

    // Invalid thinking level rejected with 400
    const badThinking = await fetch(`${base}/v1/session/thinking`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ level: 'ultra-turbo' }),
    })
    expect(badThinking.status).toBe(400)

    const goodThinking = await fetch(`${base}/v1/session/thinking`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ level: 'high' }),
    })
    expect(goodThinking.status).toBe(200)
    expect(((await goodThinking.json()) as { thinkingLevel: string }).thinkingLevel).toBe('high')

    // Compact returns 409 when busy, 200 when idle
    compactSpy.mockResolvedValueOnce({ ok: false, busy: true, error: 'Session is busy' })
    const busyCompact = await fetch(`${base}/v1/session/compact`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    })
    expect(busyCompact.status).toBe(409)

    compactSpy.mockResolvedValueOnce({ ok: true, tokensBefore: 42_000, estimatedTokensAfter: 9_000 })
    const okCompact = await fetch(`${base}/v1/session/compact`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    })
    expect(okCompact.status).toBe(200)
    expect(((await okCompact.json()) as { tokensBefore: number }).tokensBefore).toBe(42_000)

    // Export JSON & direct download mode
    const exportJsonRes = await fetch(`${base}/v1/session/export?lang=en`, { headers: { cookie } })
    expect(exportJsonRes.status).toBe(200)
    const exportJson = (await exportJsonRes.json()) as { filename: string; content: string }
    expect(exportJson.filename).toBe('Cloud Session.md')
    expect(exportJson.content).toContain('Hello from Pi Cloud')

    const exportDownloadRes = await fetch(`${base}/v1/session/export?lang=zh&download=1`, {
      headers: { cookie },
    })
    expect(exportDownloadRes.status).toBe(200)
    expect(exportDownloadRes.headers.get('content-type')).toContain('text/markdown')
    expect(exportDownloadRes.headers.get('content-disposition')).toContain('attachment;')
    expect(await exportDownloadRes.text()).toContain('Hello from Pi Cloud')
  })
})

describe('CloudSession parallel subagent-event coalescing', () => {
  it('merges simultaneous subagent completions into a single custom message and notes remaining siblings', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-coalesce-'))
    cleanupDirs.push(dir)
    const store = await CloudStore.open(dir)

    const delivered: Array<{ customType: string; content: string; details: unknown }> = []
    const fakeAgent = {
      openSession: vi.fn(async () => ({ success: true, session: { id: 'sess-1' } })),
      subscribeTrace: vi.fn(async () => undefined),
      isSessionBusy: vi.fn(() => false),
      sendCustomMessage: vi.fn(async (_sid: string, msg: { customType: string; content: string; details: unknown }) => {
        delivered.push(msg)
        return { success: true }
      }),
    } as unknown as AgentManager

    const fakeHub = {
      publish: vi.fn(),
    } as unknown as Hub
    const fakeDispatcher = {} as unknown as TaskDispatcher

    let remainingSiblings = 1
    const session = new CloudSession({
      agent: fakeAgent,
      store,
      hub: fakeHub,
      dispatcher: fakeDispatcher,
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      },
      subagentEventThrottleMs: 300,
      getActiveSubagentCount: () => remainingSiblings,
    })

    const opened = await session.open()
    expect(opened.ok).toBe(true)

    const run1: CloudSubagentRunSnapshot = {
      id: 'sub-a',
      title: 'Subtask A',
      status: 'completed',
      turnsCount: 2,
      toolCallsCount: 3,
      summary: 'Finding A summary',
      createdAt: Date.now(),
    }
    const run2: CloudSubagentRunSnapshot = {
      id: 'sub-b',
      title: 'Subtask B',
      status: 'completed',
      turnsCount: 3,
      toolCallsCount: 4,
      summary: 'Finding B summary',
      createdAt: Date.now(),
    }

    // Two parallel subtasks finish within the 300ms debounce window
    await session.triggerSubagentEvent(run1)
    await session.triggerSubagentEvent(run2)

    // Not yet delivered before debounce expires
    expect(delivered).toHaveLength(0)

    const deliverDeadline = Date.now() + 2_000
    while (Date.now() < deliverDeadline && delivered.length === 0) {
      await new Promise((r) => setTimeout(r, 20))
    }

    // Delivered as ONE merged custom message with both runs + sibling-still-running brief-ack instruction
    expect(delivered).toHaveLength(1)
    expect(delivered[0].content).toContain('批量完成 (2)')
    expect(delivered[0].content).toContain('Subtask A')
    expect(delivered[0].content).toContain('Subtask B')
    expect(delivered[0].content).toContain('Sibling subtasks still running in background: 1')
    expect(delivered[0].content).toContain('progress acknowledgment')

    // When the last sibling finishes (remainingSiblings = 0), asks for full synthesis
    remainingSiblings = 0
    await session.triggerSubagentEvent({
      id: 'sub-c',
      title: 'Subtask C',
      status: 'completed',
      turnsCount: 2,
      toolCallsCount: 2,
      summary: 'Finding C summary',
      createdAt: Date.now(),
    })
    await session.flushSubagentEvents()

    expect(delivered).toHaveLength(2)
    expect(delivered[1].content).toContain('Subtask C')
    expect(delivered[1].content).not.toContain('Sibling subtasks still running')

    session.dispose()
    store.close()
  })
})

describe('save_knowledge_note tool, CloudSession history pagination/search & stats', () => {
  it('registers save_knowledge_note only when allowWrite=true, supports create/update, and blocks overwriting uploaded files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-kb-tool-'))
    cleanupDirs.push(dir)
    const store = await CloudStore.open(dir)
    const knowledge = new CloudKnowledgeService(store)

    expect(CLOUD_TOOL_NAMES).toContain('save_knowledge_note')

    // 1. Sub-agent read-only mode (default) does NOT register save_knowledge_note
    const roTools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>()
    createCloudKnowledgeToolsExtension(knowledge)({
      registerTool: (def: { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }) => {
        roTools.set(def.name, def)
      },
    } as never)
    expect([...roTools.keys()].sort()).toEqual(['read_knowledge_doc', 'search_knowledge'])

    // 2. Main session mode (allowWrite: true) registers save_knowledge_note
    const rwTools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>()
    createCloudKnowledgeToolsExtension(knowledge, { allowWrite: true })({
      registerTool: (def: { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }) => {
        rwTools.set(def.name, def)
      },
    } as never)
    const saveTool = rwTools.get('save_knowledge_note')
    expect(saveTool).toBeDefined()

    // Create a note
    const created = await saveTool!.execute('tc-1', {
      title: 'Japan Autumn Itinerary',
      content: '# Day 1\nArrive in Tokyo and visit Shinjuku.',
      tags: ['travel', 'japan'],
    })
    expect(created.isError).toBeFalsy()
    const docIdMatch = /kb-[a-f0-9]+/.exec(created.content[0].text)
    expect(docIdMatch).toBeTruthy()
    const noteId = docIdMatch![0]
    expect(knowledge.search('Shinjuku')).toHaveLength(1)

    // Update the note in place by docId -> FTS5 re-indexed
    const updated = await saveTool!.execute('tc-2', {
      docId: noteId,
      title: 'Japan Autumn Itinerary v2',
      content: '# Day 1\nArrive in Osaka and visit Kyoto Arashiyama.',
      tags: ['travel', 'kyoto'],
    })
    expect(updated.isError).toBeFalsy()
    expect(knowledge.search('Arashiyama')).toHaveLength(1)
    expect(knowledge.search('Shinjuku')).toHaveLength(0)

    // Refuse overwriting an uploaded file
    const uploaded = await knowledge.addFromBuffer({
      bytes: Buffer.from('Immutable contract PDF text'),
      filename: 'contract.txt',
      mimeType: 'text/plain',
    })
    const blocked = await saveTool!.execute('tc-3', {
      docId: uploaded.doc.id,
      content: 'Attempted overwrite',
    })
    expect(blocked.isError).toBe(true)
    expect(blocked.content[0].text).toContain('Only manual notes')

    store.close()
  })

  it('paginates >200 history messages without offset drift, searches full history, and exposes session stats', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-hist-page-'))
    cleanupDirs.push(dir)
    const store = await CloudStore.open(dir)

    // Build 245 user/assistant messages interleaved with a custom message to verify stable seqIndex
    const rawHistory: Array<{
      role: string
      content: string
      timestamp: number
      parts?: unknown[]
    }> = []
    for (let i = 0; i < 245; i += 1) {
      if (i === 5) {
        rawHistory.push({ role: 'custom', content: 'internal event', timestamp: 1_700_000_000_000 })
      }
      rawHistory.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content:
          i === 3
            ? 'Early secret note about Kyoto Arashiyama autumn leaves'
            : `Message number ${i}`,
        timestamp: 1_700_000_000_000 + i * 1_000,
      })
    }

    const fakeAgent = {
      openSession: vi.fn(async () => ({
        success: true,
        session: { id: 'sess-hist' },
        history: rawHistory,
      })),
      subscribeTrace: vi.fn(async () => undefined),
      isSessionBusy: vi.fn(() => false),
      getContextUsage: vi.fn(async () => ({
        success: true,
        usage: { tokens: 32_000, contextWindow: 128_000, percent: 25 },
      })),
      getSessionSettings: vi.fn(async () => ({
        success: true,
        modelId: 'gemini-4-carbon',
        thinkingLevel: 'high',
      })),
      getSessionStats: vi.fn(async () => ({
        success: true,
        stats: {
          tokens: 185_000,
          input: 150_000,
          output: 35_000,
          cost: 0.42,
          toolCalls: 27,
          messages: 245,
        },
      })),
    } as unknown as AgentManager

    const session = new CloudSession({
      agent: fakeAgent,
      store,
      hub: { publish: vi.fn() } as unknown as Hub,
      dispatcher: {} as unknown as TaskDispatcher,
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      },
    })
    await session.open()

    // 1. Status includes cumulative stats
    const status = await session.getSessionStatus()
    expect(status.stats).toEqual({
      tokens: 185_000,
      input: 150_000,
      output: 35_000,
      cost: 0.42,
      toolCalls: 27,
      messages: 245,
    })

    // 2. Snapshot history returns latest 200 (h-45 .. h-244)
    const snapMessages = await session.history()
    expect(snapMessages).toHaveLength(200)
    expect(snapMessages[0].id).toBe('h-45')
    expect(snapMessages[199].id).toBe('h-244')

    const earliest = extractEarliestHistoryIndex(snapMessages.map((m) => hydrateCloudMessage(m)))
    expect(earliest).toBe(45)

    // 3. Load earlier page (before=45, limit=30) -> h-15..h-44
    const page1 = await session.getHistoryPage({ before: 45, limit: 30 })
    expect(page1.total).toBe(245)
    expect(page1.hasMore).toBe(true)
    expect(page1.nextBefore).toBe(15)
    expect(page1.messages).toHaveLength(30)
    expect(page1.messages[0].id).toBe('h-15')
    expect(page1.messages[29].id).toBe('h-44')

    // 4. Load final earliest page (before=15, limit=30) -> h-0..h-14
    const page2 = await session.getHistoryPage({ before: 15, limit: 30 })
    expect(page2.hasMore).toBe(false)
    expect(page2.nextBefore).toBeNull()
    expect(page2.messages).toHaveLength(15)
    expect(page2.messages[0].id).toBe('h-0')

    // 5. prependCloudHistoryMessages deduplicates and preserves chronological order
    const merged = prependCloudHistoryMessages(
      snapMessages.map((m) => hydrateCloudMessage(m)),
      page1.messages.map((m) => hydrateCloudMessage(m))
    )
    expect(merged).toHaveLength(230)
    expect(merged[0].id).toBe('h-15')
    expect(merged[229].id).toBe('h-244')

    // 6. Full history keyword search finds h-3 (outside the 200 snapshot window)
    const searchRes = await session.getHistoryPage({ query: 'kyoto arashiyama' })
    expect(searchRes.total).toBe(245)
    expect(searchRes.messages).toHaveLength(1)
    expect(searchRes.messages[0].id).toBe('h-3')
    expect(searchRes.messages[0].text).toContain('Kyoto Arashiyama')

    session.dispose()
    store.close()
  })
})
