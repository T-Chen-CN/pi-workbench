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
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'
import { CloudSession } from '../../apps/cloud/src/agent/cloud-session'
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
    }
    expect(statusJson.ready).toBe(true)
    expect(statusJson.thinkingLevel).toBe('medium')
    expect(statusJson.contextUsage.percent).toBe(18.75)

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
      subagentEventThrottleMs: 120,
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

    // Two parallel subtasks finish 20ms apart within the 120ms debounce window
    await session.triggerSubagentEvent(run1)
    await new Promise((r) => setTimeout(r, 20))
    await session.triggerSubagentEvent(run2)

    // Not yet delivered before debounce expires
    expect(delivered).toHaveLength(0)

    await new Promise((r) => setTimeout(r, 180))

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
