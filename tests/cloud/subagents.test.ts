import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { CloudEvent, CloudSubagentRunSnapshot, EphemeralPromptOptions } from 'pi-bridge'
import {
  INITIAL_CLOUD_SESSION_STATE,
  applyCloudFrame,
} from '../../packages/cloud-ui/src/index.js'
import { CloudStore } from '../../apps/cloud/src/store/store.js'
import { CloudKnowledgeService } from '../../apps/cloud/src/knowledge/knowledge-service.js'
import {
  AUTO_ARCHIVE_REPORT_CHARS,
  CloudSubagentRunner,
  MAX_CONCURRENT_SUBAGENTS,
  SUBAGENT_READONLY_TOOL_NAMES,
} from '../../apps/cloud/src/subagent/runner.js'
import { createCloudSubagentToolsExtension } from '../../apps/cloud/src/agent/tools.js'
import { CloudScheduler } from '../../apps/cloud/src/scheduler/scheduler.js'
import { createCloudServer } from '../../apps/cloud/src/main.js'
import type { Hub } from '../../apps/cloud/src/ws/hub.js'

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

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Cloud Background Sub-Agents (P0-2)', () => {
  it('locks subtask tools to read-only (no recursion/writes), archives long reports to FTS5 knowledge base, and wakes main session', async () => {
    const dir = await makeTempDir('pi-cloud-subagent-')
    const store = await CloudStore.open(dir)
    const knowledge = new CloudKnowledgeService(store)
    const published: CloudEvent[] = []
    const completedRuns: CloudSubagentRunSnapshot[] = []
    let capturedOptions: EphemeralPromptOptions | null = null
    let idleCount = 0

    const fakeHub = {
      publish: (event: CloudEvent) => {
        published.push(event)
        return published.length
      },
    } as unknown as Hub

    const longReport = `# Executive Summary\nSQLite FTS5 trigram benchmarks.\n\n${'Detailed citation findings. '.repeat(320)}`
    expect(longReport.length).toBeGreaterThan(AUTO_ARCHIVE_REPORT_CHARS)

    const runner = new CloudSubagentRunner({
      store,
      hub: fakeHub,
      knowledge,
      logger: silentLogger,
      ensureReady: async () => true,
      buildExtensionFactories: () => [],
      runPrompt: async (options) => {
        capturedOptions = options
        const step1 = {
          toolName: 'web_search',
          argsPreview: 'SQLite FTS5',
          status: 'done' as const,
          durationMs: 420,
          startedAt: Date.now() - 500,
        }
        const step2 = {
          toolName: 'fetch_content',
          argsPreview: 'https://www.sqlite.org/fts5.html',
          status: 'done' as const,
          durationMs: 850,
          startedAt: Date.now() - 200,
        }
        options.onProgress?.({ currentTool: 'web_search', turnsCount: 1, toolCallsCount: 1, steps: [step1] })
        options.onProgress?.({ currentTool: 'fetch_content', turnsCount: 1, toolCallsCount: 2, steps: [step1, step2] })
        return {
          success: true,
          response: longReport,
          turnsCount: 2,
          toolCallsCount: 2,
          steps: [step1, step2],
        }
      },
      onCompleted: (run) => {
        completedRuns.push(run)
      },
      onAllIdle: () => {
        idleCount += 1
      },
    })

    try {
      // Security invariant: depth=1 (no spawn_subtask), no write/dispatch tools
      expect(SUBAGENT_READONLY_TOOL_NAMES).not.toContain('spawn_subtask')
      expect(SUBAGENT_READONLY_TOOL_NAMES).not.toContain('dispatch_task')
      expect(SUBAGENT_READONLY_TOOL_NAMES).not.toContain('forget_memory')
      expect(SUBAGENT_READONLY_TOOL_NAMES).not.toContain('create_schedule')
      expect(SUBAGENT_READONLY_TOOL_NAMES).toContain('web_search')
      expect(SUBAGENT_READONLY_TOOL_NAMES).toContain('search_knowledge')

      const spawned = await runner.spawn({
        title: 'Vector DB Comparison',
        prompt: 'Compare SQLite FTS5 vs vector engines.',
      })
      expect(spawned.ok).toBe(true)
      if (!spawned.ok) return
      expect(spawned.run.status).toBe('running')

      await waitFor(() => completedRuns.length === 1)

      expect(capturedOptions).not.toBeNull()
      expect(capturedOptions!.includeReadOnlyMcp).toBe(true)
      expect(capturedOptions!.allowedToolNames).toEqual([
        'read',
        ...SUBAGENT_READONLY_TOOL_NAMES,
        'bash',
      ])

      const finished = completedRuns[0]
      expect(finished.status).toBe('completed')
      expect(finished.turnsCount).toBe(2)
      expect(finished.toolCallsCount).toBe(2)
      expect(finished.steps?.length).toBe(2)
      expect(finished.knowledgeDocId).toBeTruthy()
      expect(idleCount).toBe(1)

      // Verify turnsCount and steps persisted to SQLite Schema v7
      const persisted = store.getSubagentRun(finished.id)
      expect(persisted?.turnsCount).toBe(2)
      expect(persisted?.steps?.map((s) => s.toolName)).toEqual(['web_search', 'fetch_content'])

      // Verify auto-archived report is immediately searchable in FTS5 knowledge base
      const hits = knowledge.search('SQLite FTS5 trigram')
      expect(hits.length).toBeGreaterThan(0)
      expect(hits[0].docId).toBe(finished.knowledgeDocId)

      // Verify progress events were published
      const subEvents = published.filter((ev) => ev.type === 'subagent_run')
      expect(subEvents.length).toBeGreaterThanOrEqual(3)
    } finally {
      runner.dispose()
      store.close()
    }
  })

  it('enforces max concurrency (3), supports user cancel via AbortSignal, and recovers stale running rows on restart', async () => {
    const dir = await makeTempDir('pi-cloud-subagent-limits-')
    const store = await CloudStore.open(dir)
    const fakeHub = { publish: () => 1 } as unknown as Hub
    const resolvers = new Map<string, () => void>()
    const completed: CloudSubagentRunSnapshot[] = []

    const runner = new CloudSubagentRunner({
      store,
      hub: fakeHub,
      logger: silentLogger,
      ensureReady: async () => true,
      buildExtensionFactories: () => [],
      runPrompt: (options) =>
        new Promise((resolve) => {
          const onAbort = () =>
            resolve({ success: false, toolCallsCount: 0, aborted: true, error: 'Cancelled' })
          options.signal?.addEventListener('abort', onAbort, { once: true })
          resolvers.set(options.prompt, () => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve({ success: true, response: `done:${options.prompt}`, toolCallsCount: 1 })
          })
        }),
      onCompleted: (run) => {
        completed.push(run)
      },
    })

    try {
      const r1 = await runner.spawn({ title: 'T1', prompt: 'p1' })
      const r2 = await runner.spawn({ title: 'T2', prompt: 'p2' })
      const r3 = await runner.spawn({ title: 'T3', prompt: 'p3' })
      expect(r1.ok && r2.ok && r3.ok).toBe(true)
      expect(runner.activeCount).toBe(MAX_CONCURRENT_SUBAGENTS)

      // 4th concurrent run must be rejected cleanly
      const r4 = await runner.spawn({ title: 'T4', prompt: 'p4' })
      expect(r4.ok).toBe(false)
      if (!r4.ok) expect(r4.error).toContain('Maximum')

      // Cancel T2 via AbortSignal
      if (r2.ok) {
        expect(runner.cancel(r2.run.id)).toBe(true)
        await waitFor(() => runner.get(r2.run.id)?.status === 'cancelled')
      }

      // Finish T1 & T3
      resolvers.get('p1')?.()
      resolvers.get('p3')?.()
      await waitFor(() => runner.activeCount === 0)
      // Cancelled run should NOT trigger failure/completion wake callback
      expect(completed.map((c) => c.title).sort()).toEqual(['T1', 'T3'])

      // Simulate crash leaving a running row in SQLite, then recoverStaleRuns() on restart
      store.upsertSubagentRun({
        id: 'sub-stale-1',
        title: 'Stale Run',
        prompt: 'stale',
        status: 'running',
        summary: null,
        report: null,
        error: null,
        toolCallsCount: 1,
        knowledgeDocId: null,
        scheduleId: null,
        saveToKnowledge: false,
        createdAt: Date.now() - 10_000,
        startedAt: Date.now() - 10_000,
        finishedAt: null,
      })
      const recovered = runner.recoverStaleRuns()
      expect(recovered).toBe(1)
      expect(runner.get('sub-stale-1')?.status).toBe('interrupted')
    } finally {
      runner.dispose()
      store.close()
    }
  })

  it('wires /v1/subtasks REST API, schedule executionMode=subagent, and frameReducer subagent_run updates', async () => {
    const dir = await makeTempDir('pi-cloud-subagent-http-')
    let seenPrompt = ''
    const server = await createCloudServer(
      {
        dataDir: dir,
        host: '127.0.0.1',
        port: 0,
        encryptionKey: randomBytes(32),
        cookieSecret: 'test-cookie-secret',
      },
      {
        webAccessExtensionPaths: () => [],
        runEphemeralPrompt: async (options) => {
          seenPrompt = options.prompt
          return {
            success: true,
            response: '## Daily Briefing\n- Item 1\n- Item 2',
            toolCallsCount: 1,
          }
        },
      }
    )

    // Stub ensureReady / cloud config so subagent spawn passes readiness check without hitting real LLM
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`

    try {
      await fetch(`${base}/v1/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ username: 'admin', password: 'password-1234' }),
      })
      const loginRes = await fetch(`${base}/v1/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ password: 'password-1234' }),
      })
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

      // Create schedule with executionMode: 'subagent' via REST
      const createRes = await fetch(`${base}/v1/schedules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, origin: base },
        body: JSON.stringify({
          title: 'Morning Research',
          kind: 'cron',
          cronExpr: '0 9 * * *',
          timezone: 'Asia/Shanghai',
          prompt: 'Gather top 3 engineering releases today.',
          executionMode: 'subagent',
        }),
      })
      expect(createRes.status).toBe(200)
      const createdData = (await createRes.json()) as {
        schedule: { id: string; executionMode: string }
      }
      expect(createdData.schedule.executionMode).toBe('subagent')

      // Verify GET /v1/subtasks is auth-protected and works
      const unauth = await fetch(`${base}/v1/subtasks`)
      expect(unauth.status).toBe(401)
      const listRes = await fetch(`${base}/v1/subtasks`, { headers: { cookie } })
      expect(listRes.status).toBe(200)
      const listData = (await listRes.json()) as { runs: CloudSubagentRunSnapshot[] }
      expect(listData.runs).toEqual([])

      // Test schedule runNow with subagent mode when agent is not configured -> clean failure recorded
      const runUnready = await fetch(
        `${base}/v1/schedules/${encodeURIComponent(createdData.schedule.id)}/run`,
        { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base }, body: '{}' }
      )
      expect(runUnready.status).toBe(200)
      const unreadyPayload = (await runUnready.json()) as {
        run: { status: string; error?: string }
      }
      expect(unreadyPayload.run.status).toBe('failed')
      expect(seenPrompt).toBe('')

      // Verify frameReducer merges subagent_run events and unreadCount on terminal status
      const runStart = applyCloudFrame(
        INITIAL_CLOUD_SESSION_STATE,
        {
          v: 1,
          type: 'event',
          seq: 1,
          event: {
            type: 'subagent_run',
            run: {
              id: 'sub-1',
              title: 'Deep Dive',
              status: 'running',
              currentTool: 'web_search',
              toolCallsCount: 1,
              createdAt: 1000,
              startedAt: 1000,
            },
          },
        },
        { incrementUnreadOnEvents: true }
      )
      expect(runStart.unreadWorthy).toBe(false)
      expect(runStart.state.subagentRuns).toHaveLength(1)
      expect(runStart.state.subagentRuns[0].currentTool).toBe('web_search')

      const runDone = applyCloudFrame(
        runStart.state,
        {
          v: 1,
          type: 'event',
          seq: 2,
          event: {
            type: 'subagent_run',
            run: {
              id: 'sub-1',
              title: 'Deep Dive',
              status: 'completed',
              toolCallsCount: 4,
              summary: 'Summary here',
              knowledgeDocId: 'kb-abc',
              createdAt: 1000,
              startedAt: 1000,
              finishedAt: 5000,
            },
          },
        },
        { incrementUnreadOnEvents: true }
      )
      expect(runDone.unreadWorthy).toBe(true)
      expect(runDone.state.unreadCount).toBe(1)
      expect(runDone.state.subagentRuns[0].status).toBe('completed')
      expect(runDone.state.subagentRuns[0].knowledgeDocId).toBe('kb-abc')
    } finally {
      await server.close()
    }
  })

  it('registers spawn/list/get/cancel agent tools and routes executionMode=subagent schedules to CloudSubagentRunner', async () => {
    const dir = await makeTempDir('pi-cloud-subagent-tools-')
    const store = await CloudStore.open(dir)
    const knowledge = new CloudKnowledgeService(store)
    const fakeHub = { publish: () => 1 } as unknown as Hub
    const completed: CloudSubagentRunSnapshot[] = []

    const runner = new CloudSubagentRunner({
      store,
      hub: fakeHub,
      knowledge,
      logger: silentLogger,
      ensureReady: async () => true,
      buildExtensionFactories: () => [],
      runPrompt: async (opts) => ({
        success: true,
        response: `Report for: ${opts.prompt}`,
        toolCallsCount: 1,
      }),
      onCompleted: (run) => {
        completed.push(run)
      },
    })

    const tools = new Map<
      string,
      (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
    >()
    const ext = createCloudSubagentToolsExtension(runner)
    ext({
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

    const scheduler = new CloudScheduler({
      store,
      logger: silentLogger,
      onFire: async (schedule) => {
        if (schedule.executionMode === 'subagent') {
          const spawned = await runner.spawn({
            title: schedule.title,
            prompt: schedule.prompt,
            scheduleId: schedule.id,
            saveToKnowledge: true,
          })
          return spawned.ok
            ? { ok: true, summary: spawned.run.id }
            : { ok: false, error: spawned.error }
        }
        return { ok: true }
      },
    })

    try {
      expect([...tools.keys()].sort()).toEqual(['manage_subtask', 'spawn_subtask'])

      const spawnRes = await tools.get('spawn_subtask')!('tc-1', {
        title: 'Tool Spawn Test',
        prompt: 'Research Node 24 sqlite',
        saveToKnowledge: true,
      })
      expect(spawnRes.content[0].text).toContain('Started background subtask')
      await waitFor(() => completed.length === 1)

      const listRes = await tools.get('manage_subtask')!('tc-2', { action: 'list' })
      expect(listRes.content[0].text).toContain('Tool Spawn Test')

      const getRes = await tools.get('manage_subtask')!('tc-3', {
        action: 'get',
        runId: completed[0].id,
      })
      expect(getRes.content[0].text).toContain('Report for: Research Node 24 sqlite')
      expect(completed[0].knowledgeDocId).toBeTruthy()

      // Schedule with executionMode: 'subagent' triggers runner and archives report
      const schedCreated = scheduler.create({
        title: 'Daily AI Digest',
        kind: 'cron',
        cronExpr: '0 9 * * *',
        prompt: 'Compile top AI launches',
        executionMode: 'subagent',
      })
      expect(schedCreated.ok).toBe(true)
      if (!schedCreated.ok) return
      const runNowRes = await scheduler.runNow(schedCreated.schedule.id)
      expect(runNowRes.ok).toBe(true)
      await waitFor(() => completed.length === 2)
      expect(completed[1].scheduleId).toBe(schedCreated.schedule.id)
      expect(completed[1].knowledgeDocId).toBeTruthy()
    } finally {
      scheduler.stop()
      runner.dispose()
      store.close()
    }
  })

  it('preserves partial findings and step trace when a subtask stalls or times out (graceful degradation)', async () => {
    const dir = await makeTempDir('pi-cloud-subagent-partial-')
    const store = await CloudStore.open(dir)
    const knowledge = new CloudKnowledgeService(store)
    const fakeHub = { publish: () => 1 } as unknown as Hub
    const completed: CloudSubagentRunSnapshot[] = []

    const runner = new CloudSubagentRunner({
      store,
      hub: fakeHub,
      knowledge,
      logger: silentLogger,
      ensureReady: async () => true,
      buildExtensionFactories: () => [],
      runPrompt: async () => ({
        success: false,
        aborted: true,
        error: 'Subtask stalled with no progress for 120s.',
        turnsCount: 3,
        toolCallsCount: 4,
        steps: [
          { toolName: 'web_search', status: 'done', durationMs: 900, startedAt: 1000 },
          { toolName: 'fetch_content', status: 'error', durationMs: 120_000, startedAt: 2000 },
        ],
        partialReport: '## Partial Findings\nSQLite FTS5 trigram supports case_sensitive 0/1.',
      }),
      onCompleted: (run) => {
        completed.push(run)
      },
    })

    try {
      const res = await runner.spawn({
        title: 'Partial Research',
        prompt: 'Research FTS5',
        saveToKnowledge: true,
      })
      expect(res.ok).toBe(true)
      await waitFor(() => completed.length === 1)

      const run = completed[0]
      expect(run.status).toBe('failed')
      expect(run.error).toContain('stalled')
      expect(run.turnsCount).toBe(3)
      expect(run.steps).toHaveLength(2)
      expect(run.summary).toContain('case_sensitive 0/1')
      expect(run.report).toContain('Partial Findings')
      expect(run.knowledgeDocId).toBeTruthy()

      const hits = knowledge.search('case_sensitive')
      expect(hits.length).toBeGreaterThan(0)
      expect(hits[0].docId).toBe(run.knowledgeDocId)
    } finally {
      runner.dispose()
      store.close()
    }
  })
})
