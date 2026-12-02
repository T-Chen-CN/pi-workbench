// @vitest-environment node

/**
 * P0 真实 WebSocket 多端端到端测试：
 * - 多端（浏览器 Cookie + 桌面端 Bearer clientToken + 后连重连客户端）同时接入 `/v1/client/ws`
 * - 校验 `hello` / `snapshot` 协议能力包含 `tool-approval` 与 `subagents`
 * - P0-1：审批请求多端广播、`snapshot.pendingApprovals` 断线重连恢复、WS `approval_response` 决策同步消卡、
 *   `allow-tool` 单工具持久化、重复响应提示与非法帧拒绝
 * - P0-2：后台 Sub-Agent 运行态与进度多端推流、`snapshot.subagentRuns` 恢复、WS `cancel_subtask` 实时中止、
 *   长报告自动归档 FTS5 知识库、`GET /v1/subtasks/:id` 详情查看及 `subagent-event` 主会话异步唤醒汇报
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import {
  CLOUD_PROTOCOL_VERSION,
  type EphemeralPromptOptions,
  type EphemeralPromptResult,
} from 'pi-bridge'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'
import { AUTO_ARCHIVE_REPORT_CHARS } from '../../apps/cloud/src/subagent/runner'

let tmpRoot: string
let server: CloudServer
let base: string
let wsUrl: string
let cookie: string
let clientToken: string
const openSockets: WebSocket[] = []

let activePromptHandler: (options: EphemeralPromptOptions) => Promise<EphemeralPromptResult> =
  async () => ({ success: true, response: 'ok', toolCallsCount: 0 })

async function waitFor<T>(
  probe: () => T | Promise<T>,
  timeoutMs = 5_000,
  label = 'condition'
): Promise<T> {
  const started = Date.now()
  for (;;) {
    const val = await probe()
    if (val) return val
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

function openWs(headers: Record<string, string>, frames: any[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers })
    openSockets.push(ws)
    ws.on('message', (raw) => {
      frames.push(JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')))
    })
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

function mockStreamSimpleReply(replyText: string) {
  return vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation((model: any) => {
    const stream = createAssistantMessageEventStream()
    const message: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: replyText }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 5,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 10,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    }
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'text_start', contentIndex: 0, partial: message })
      stream.push({ type: 'text_delta', contentIndex: 0, delta: replyText, partial: message })
      stream.push({ type: 'text_end', contentIndex: 0, content: replyText, partial: message })
      stream.push({ type: 'done', reason: 'stop', message })
    })
    return stream
  })
}

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-p0-ws-e2e-'))
  server = await createCloudServer(
    {
      dataDir: tmpRoot,
      workspaceDir: path.join(tmpRoot, 'workspace'),
      agentDir: path.join(tmpRoot, 'agent'),
      host: '127.0.0.1',
      port: 0,
      encryptionKey: randomBytes(32),
      cookieSecret: 'p0-ws-e2e-secret',
      secureCookies: false,
    },
    {
      probeConfig: async () => ({ ok: true }),
      webAccessExtensionPaths: () => [],
      runEphemeralPrompt: (opts) => activePromptHandler(opts),
    }
  )
  const port = await server.listen()
  base = `http://127.0.0.1:${port}`
  wsUrl = `ws://127.0.0.1:${port}/client/ws`

  // 建账号并登录拿浏览器 Cookie
  const setupRes = await fetch(`${base}/v1/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: 'admin', password: 'password-1234' }),
  })
  expect(setupRes.status).toBe(200)
  const loginRes = await fetch(`${base}/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ password: 'password-1234' }),
  })
  expect(loginRes.status).toBe(200)
  cookie = (loginRes.headers.getSetCookie?.()?.[0] ?? loginRes.headers.get('set-cookie') ?? '').split(
    ';'
  )[0]

  // 配对拿到桌面端 clientToken
  const codeRes = await fetch(`${base}/v1/pair/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: base },
  })
  const { code } = (await codeRes.json()) as { code: string }
  const pairRes = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code,
      deviceName: 'desktop-e2e',
      platform: 'win32',
      workspaces: [],
    }),
  })
  expect(pairRes.status).toBe(200)
  const pairBody = (await pairRes.json()) as { clientToken: string }
  clientToken = pairBody.clientToken
}, 30_000)

afterAll(async () => {
  vi.restoreAllMocks()
  for (const ws of openSockets) {
    try {
      ws.close()
    } catch {
      // ignore
    }
  }
  await server?.close().catch(() => undefined)
  await new Promise((r) => setTimeout(r, 150))
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
})

describe('P0 Real WebSocket Multi-Client E2E', () => {
  it('syncs approval_request / approval_response / approval_resolved across multiple WS clients and restores pendingApprovals on reconnect snapshot', async () => {
    const framesA: any[] = []
    const framesB: any[] = []
    const clientA = await openWs({ cookie, origin: base }, framesA)
    const clientB = await openWs({ authorization: `Bearer ${clientToken}` }, framesB)

    const snapA = await waitFor(
      () => framesA.find((f) => f.type === 'snapshot'),
      3_000,
      'snapshot A'
    )
    expect(snapA.snapshot.capabilities).toEqual(
      expect.arrayContaining(['tool-approval', 'subagents'])
    )
    await waitFor(() => framesB.some((f) => f.type === 'snapshot'), 3_000, 'snapshot B')

    // 触发真实待审批请求
    const approvalPromise = server.approvalBroker.request(
      'mcp__gmail__send_email',
      'tc-ws-1',
      { to: 'bob@example.com', subject: 'Hello' }
    )

    // A 与 B 同时实时收到 approval_request
    const reqA = await waitFor(
      () => framesA.find((f) => f.type === 'event' && f.event?.type === 'approval_request'),
      3_000,
      'approval_request on A'
    )
    const reqB = await waitFor(
      () => framesB.find((f) => f.type === 'event' && f.event?.type === 'approval_request'),
      3_000,
      'approval_request on B'
    )
    const requestId = reqA.event.approval.requestId as string
    expect(reqB.event.approval.requestId).toBe(requestId)

    // 后连客户端 C 通过 snapshot 恢复待审批卡
    const framesC: any[] = []
    await openWs({ cookie, origin: base }, framesC)
    const snapC = await waitFor(
      () => framesC.find((f) => f.type === 'snapshot'),
      3_000,
      'snapshot on late client C'
    )
    expect(snapC.snapshot.pendingApprovals).toEqual(
      expect.arrayContaining([expect.objectContaining({ requestId, toolName: 'mcp__gmail__send_email' })])
    )

    // A 发送非法 action 帧 -> 服务端返回 invalid-frame 错误且不崩溃
    clientA.send(
      JSON.stringify({
        v: CLOUD_PROTOCOL_VERSION,
        type: 'approval_response',
        requestId,
        action: 'allow-everything',
      })
    )
    const errA = await waitFor(
      () => framesA.find((f) => f.type === 'error' && f.code === 'invalid-frame'),
      3_000,
      'invalid-frame error on A'
    )
    expect(errA.code).toBe('invalid-frame')

    // A 通过 WS 发送 allow-tool 批准
    clientA.send(
      JSON.stringify({
        v: CLOUD_PROTOCOL_VERSION,
        type: 'approval_response',
        requestId,
        action: 'allow-tool',
      })
    )
    const decision = await approvalPromise
    expect(decision.action).toBe('allow-tool')

    // A / B / C 三端同步收到 approval_resolved 消卡
    for (const [label, frames] of [
      ['A', framesA],
      ['B', framesB],
      ['C', framesC],
    ] as const) {
      const resolved = await waitFor(
        () =>
          frames.find(
            (f) =>
              f.type === 'event' &&
              f.event?.type === 'approval_resolved' &&
              f.event?.requestId === requestId
          ),
        3_000,
        `approval_resolved on ${label}`
      )
      expect(resolved.event.action).toBe('allow-tool')
    }

    // 验证单工具策略已持久化到 SQLite
    const listRes = await fetch(`${base}/v1/approvals`, { headers: { cookie } })
    const listBody = (await listRes.json()) as {
      pending: unknown[]
      policies: Array<{ toolName: string; policy: string }>
    }
    expect(listBody.pending).toHaveLength(0)
    expect(listBody.policies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolName: 'mcp__gmail__send_email', policy: 'allow' }),
      ])
    )

    // B 重复响应已处理的 requestId -> 广播温和提示，不崩溃
    clientB.send(
      JSON.stringify({
        v: CLOUD_PROTOCOL_VERSION,
        type: 'approval_response',
        requestId,
        action: 'deny',
      })
    )
    const missNotice = await waitFor(
      () =>
        framesB.find(
          (f) =>
            f.type === 'event' &&
            f.event?.type === 'notice' &&
            f.event?.key === `approval-miss-${requestId}`
        ),
      3_000,
      'duplicate approval notice on B'
    )
    expect(missNotice.event.text).toContain('已处理')
  }, 20_000)

  it('streams subagent_run progress across WS clients, restores on snapshot, cancels via WS cancel_subtask, and wakes main session on completion with FTS5 archive', async () => {
    mockStreamSimpleReply('已收到后台调研完成通知，完整报告已归档至知识库。')

    // 配置云端模型让 ensureAgent() 正常初始化
    const saveCfg = await fetch(`${base}/v1/cloud-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie, origin: base },
      body: JSON.stringify({ providerId: 'openai', model: 'gpt-4o', apiKey: 'sk-ws-e2e-key' }),
    })
    expect(saveCfg.status).toBe(200)

    const framesA: any[] = []
    const framesB: any[] = []
    await openWs({ cookie, origin: base }, framesA)
    const clientB = await openWs({ authorization: `Bearer ${clientToken}` }, framesB)
    await waitFor(() => framesA.some((f) => f.type === 'snapshot'), 3_000, 'snap A')
    await waitFor(() => framesB.some((f) => f.type === 'snapshot'), 3_000, 'snap B')

    // 子任务 1：暂停在运行中，测试进度广播 + 后连 snapshot 恢复 + WS cancel_subtask 取消
    activePromptHandler = (opts) =>
      new Promise<EphemeralPromptResult>((resolve) => {
        opts.onProgress?.({
          currentTool: 'web_search',
          turnsCount: 1,
          toolCallsCount: 1,
          steps: [{ toolName: 'web_search', status: 'running', startedAt: Date.now() }],
        })
        opts.signal?.addEventListener(
          'abort',
          () => resolve({ success: false, turnsCount: 1, toolCallsCount: 1, steps: [], aborted: true, error: 'Cancelled' }),
          { once: true }
        )
      })

    const spawn1 = await server.subagents.spawn({
      title: 'WS Cancelable Research',
      prompt: 'Investigate streaming protocols',
    })
    expect(spawn1.ok).toBe(true)
    if (!spawn1.ok) return
    const run1Id = spawn1.run.id

    // A & B 均收到 running + currentTool=web_search 进度
    for (const [label, frames] of [
      ['A', framesA],
      ['B', framesB],
    ] as const) {
      await waitFor(
        () =>
          frames.find(
            (f) =>
              f.type === 'event' &&
              f.event?.type === 'subagent_run' &&
              f.event?.run?.id === run1Id &&
              f.event?.run?.currentTool === 'web_search'
          ),
        3_000,
        `running progress on ${label}`
      )
    }

    // 后连客户端 D 的 snapshot 包含运行中的子任务
    const framesD: any[] = []
    await openWs({ cookie, origin: base }, framesD)
    const snapD = await waitFor(
      () => framesD.find((f) => f.type === 'snapshot'),
      3_000,
      'snapshot on D'
    )
    expect(snapD.snapshot.subagentRuns).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: run1Id, status: 'running' })])
    )

    // B 通过 WS 发送 cancel_subtask -> 广播 cancelled 到所有端
    clientB.send(
      JSON.stringify({
        v: CLOUD_PROTOCOL_VERSION,
        type: 'cancel_subtask',
        runId: run1Id,
      })
    )
    for (const [label, frames] of [
      ['A', framesA],
      ['B', framesB],
      ['D', framesD],
    ] as const) {
      await waitFor(
        () =>
          frames.find(
            (f) =>
              f.type === 'event' &&
              f.event?.type === 'subagent_run' &&
              f.event?.run?.id === run1Id &&
              f.event?.run?.status === 'cancelled'
          ),
        3_000,
        `cancelled event on ${label}`
      )
    }

    // 子任务 2：正常完成产出长报告 -> 自动归档 FTS5 + 唤醒主会话推送回复
    const longReport = `# Market Analysis\nKey finding: Edge SQLite latency.\n\n${'Evidence paragraph. '.repeat(420)}`
    expect(longReport.length).toBeGreaterThan(AUTO_ARCHIVE_REPORT_CHARS)
    activePromptHandler = async (opts) => {
      const steps = [
        { toolName: 'fetch_content', status: 'done' as const, durationMs: 320, startedAt: Date.now() },
      ]
      opts.onProgress?.({ currentTool: 'fetch_content', turnsCount: 1, toolCallsCount: 2, steps })
      return { success: true, response: longReport, turnsCount: 2, toolCallsCount: 2, steps }
    }

    const spawn2 = await server.subagents.spawn({
      title: 'Edge SQLite Report',
      prompt: 'Benchmark edge sqlite',
    })
    expect(spawn2.ok).toBe(true)
    if (!spawn2.ok) return
    const run2Id = spawn2.run.id

    const doneEvent = await waitFor(
      () =>
        framesA.find(
          (f) =>
            f.type === 'event' &&
            f.event?.type === 'subagent_run' &&
            f.event?.run?.id === run2Id &&
            f.event?.run?.status === 'completed'
        ),
      5_000,
      'completed subagent_run on A'
    )
    expect(doneEvent.event.run.knowledgeDocId).toBeTruthy()

    // 验证 REST /v1/subtasks/:id 返回完整长报告与 knowledgeDocId
    const detailRes = await fetch(`${base}/v1/subtasks/${encodeURIComponent(run2Id)}`, {
      headers: { cookie },
    })
    expect(detailRes.status).toBe(200)
    const detailBody = (await detailRes.json()) as {
      run: { id: string; status: string; report: string; knowledgeDocId: string }
    }
    expect(detailBody.run.status).toBe('completed')
    expect(detailBody.run.report).toContain('Edge SQLite latency')
    expect(detailBody.run.knowledgeDocId).toBe(doneEvent.event.run.knowledgeDocId)

    // 验证主会话被 subagent-event 异步唤醒并在 WS 上广播 message_end 助手回复
    const wakeMsg = await waitFor(
      () =>
        framesA.find(
          (f) =>
            f.type === 'event' &&
            f.event?.type === 'message_end' &&
            String(f.event?.text ?? '').includes('已收到后台调研完成通知')
        ),
      8_000,
      'main session subagent-event wakeup assistant message_end'
    )
    expect(wakeMsg.event.text).toContain('已收到后台调研完成通知')
  }, 30_000)
})
