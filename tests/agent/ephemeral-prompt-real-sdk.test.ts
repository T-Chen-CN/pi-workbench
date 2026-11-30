// @vitest-environment node

/**
 * 真实 Pi SDK（不 mock `@earendil-works/pi-coding-agent`）+ 真实本地 Streamable HTTP MCP 服务器集成测试：
 * 1. `AgentManager.runEphemeralPrompt()` 真实走完 `SessionManager.inMemory()`、`createAgentSession()`、
 *    `bindExtensions()`、`setActiveToolsByName()` 与 `tool_call` 纵深防御：
 *    - 仅暴露白名单只读工具 + `readOnlyHint: true` 的 MCP 工具，绝不暴露 `bash`/`write`/写 MCP
 *    - 真实调用只读 MCP 与自定义只读工具，并触发 `onProgress`
 *    - 即使模型幻觉请求未授权写工具也被 `tool_call` 拦截（远端写 MCP 零调用）
 *    - 不在 `{agentDir}/sessions/` 写任何 JSONL 文件
 * 2. `maxToolCalls` 步数硬上限拦截
 * 3. `AbortSignal` 运行中取消并释放 `activeEphemeralAborts`
 * 4. 真实 Pi SDK 会话挂载 `CloudApprovalBroker` 拦截写 MCP（`readOnlyHint: false, destructiveHint: true`）：
 *    - 只读 MCP 自动放行
 *    - 写 MCP 触发 `approval_request`（`destructive: true`），`deny` 阻止执行、`allow-once` 真实执行
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from '@earendil-works/pi-ai'
import { ModelRuntime, type ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  AgentManager,
  createFileCredentialStore,
  type AgentLogger,
  type CloudEvent,
  type McpServerConfig,
} from '../../pi-bridge/src/index'
import { CloudStore } from '../../apps/cloud/src/store/store'
import { CloudApprovalBroker } from '../../apps/cloud/src/agent/approval-broker'
import type { Hub } from '../../apps/cloud/src/ws/hub'

const silentLogger: AgentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
}

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (closeables.length > 0) {
    const close = closeables.pop()!
    await Promise.resolve(close()).catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

interface TestMcpFixture {
  url: string
  getReadCalls: () => number
  getWriteCalls: () => number
  close: () => Promise<void>
}

async function startLocalHttpMcpServer(): Promise<TestMcpFixture> {
  let readCalls = 0
  let writeCalls = 0

  const httpServer = http.createServer(async (req, res) => {
    const mcpServer = new Server(
      { name: 'test-real-sdk-mcp', version: '1.0.0' },
      { capabilities: { tools: {} } }
    )

    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'read_metric',
          description: 'Read a server metric (read-only)',
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: 'object',
            properties: { key: { type: 'string' } },
            required: ['key'],
          },
        },
        {
          name: 'drop_record',
          description: 'Permanently delete a record (destructive write)',
          annotations: { readOnlyHint: false, destructiveHint: true },
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          },
        },
      ],
    }))

    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {} } = request.params
      if (name === 'read_metric') {
        readCalls += 1
        return {
          content: [{ type: 'text', text: `metric(${String(args.key ?? '')})=42%` }],
        }
      }
      if (name === 'drop_record') {
        writeCalls += 1
        return {
          content: [{ type: 'text', text: `dropped(${String(args.id ?? '')})` }],
        }
      }
      return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] }
    })

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => {
      void transport.close().catch(() => undefined)
      void mcpServer.close().catch(() => undefined)
    })
    await mcpServer.connect(transport)
    await transport.handleRequest(req, res)
  })

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
  const address = httpServer.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local MCP HTTP server')
  }
  const url = `http://127.0.0.1:${address.port}/mcp`
  const close = () =>
    new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
    })
  closeables.push(close)
  return {
    url,
    getReadCalls: () => readCalls,
    getWriteCalls: () => writeCalls,
    close,
  }
}

function emptyUsage(): AssistantMessage['usage'] {
  return {
    input: 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function buildAssistantMessage(
  model: { api: string; provider: string; id: string },
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
  errorMessage?: string
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api as AssistantMessage['api'],
    provider: model.provider as AssistantMessage['provider'],
    model: model.id,
    usage: emptyUsage(),
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  }
}

function emitImmediateStream(
  model: { api: string; provider: string; id: string },
  content: AssistantMessage['content'],
  stopReason: 'stop' | 'toolUse'
) {
  const stream = createAssistantMessageEventStream()
  const message = buildAssistantMessage(model, content, stopReason)
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: message })
    content.forEach((part, idx) => {
      if (part.type === 'text') {
        stream.push({ type: 'text_start', contentIndex: idx, partial: message })
        stream.push({ type: 'text_delta', contentIndex: idx, delta: part.text, partial: message })
        stream.push({ type: 'text_end', contentIndex: idx, content: part.text, partial: message })
      } else if (part.type === 'toolCall') {
        stream.push({ type: 'toolcall_start', contentIndex: idx, partial: message })
        stream.push({ type: 'toolcall_end', contentIndex: idx, toolCall: part, partial: message })
      }
    })
    stream.push({ type: 'done', reason: stopReason, message })
  })
  return stream
}

async function createRealAgentManager(options: {
  workspaceDir: string
  agentDir: string
  mcpServers?: McpServerConfig[]
  extensionFactories?: ExtensionFactory[]
  toolAllowlist?: readonly string[]
}): Promise<AgentManager> {
  const credsPath = path.join(options.agentDir, 'test-creds.json')
  const credentials = createFileCredentialStore({
    path: credsPath,
    cipher: { encrypt: (s) => s, decrypt: (s) => s },
    logger: silentLogger,
  })
  await credentials.modify('openai', async () => ({ type: 'api_key', key: 'sk-test-real-sdk' }))

  const manager = new AgentManager()
  const initRes = await manager.initialize({
    workspaceDir: options.workspaceDir,
    agentDir: options.agentDir,
    apiConfig: { providerId: 'openai', modelId: 'gpt-4o' },
    credentials,
    logger: silentLogger,
    allowModelNetwork: false,
    webAccessExtensionPaths: [],
    mcpServers: options.mcpServers,
    allowMcpTools: true,
    extensionFactories: options.extensionFactories,
    ...(options.toolAllowlist ? { toolAllowlist: [...options.toolAllowlist] } : {}),
    builtinExtensions: {
      approval: false,
      plan: false,
      worktree: false,
    },
    getDefaultPermissionLevel: () => 'auto',
  })
  if (!initRes.success) {
    throw new Error(`AgentManager.initialize failed: ${initRes.error}`)
  }
  closeables.push(() => manager.dispose())
  return manager
}

describe('Real Pi SDK integration for P0-1 & P0-2', () => {
  it('runs runEphemeralPrompt() via real SessionManager.inMemory(), enforces read-only tool & MCP isolation, blocks hallucinated writes, and writes zero JSONL files', async () => {
    const root = await makeTempDir('pi-real-ephemeral-')
    const workspaceDir = path.join(root, 'workspace')
    const agentDir = path.join(root, 'agent')
    await fs.mkdir(workspaceDir, { recursive: true })

    const mcp = await startLocalHttpMcpServer()
    const manager = await createRealAgentManager({
      workspaceDir,
      agentDir,
      mcpServers: [
        {
          id: 'local-mcp',
          name: 'Local MCP',
          transport: 'http',
          url: mcp.url,
          enabled: true,
        },
      ],
    })

    // Record session files before ephemeral run
    const sessionsDir = path.join(agentDir, 'sessions')
    const filesBefore = await fs.readdir(sessionsDir).catch(() => [] as string[])

    let customReadCalls = 0
    let customWriteCalls = 0
    const customExt: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: 'search_notes',
        label: 'Search Notes',
        description: 'Read-only search over notes',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        } as never,
        async execute(_id, params: any) {
          customReadCalls += 1
          return {
            content: [{ type: 'text', text: `note_hit(${String(params.query)})` }],
            details: {},
          }
        },
      })
      pi.registerTool({
        name: 'forbidden_write',
        label: 'Forbidden Write',
        description: 'A write tool that must NEVER be callable by a read-only subagent',
        parameters: {
          type: 'object',
          properties: { data: { type: 'string' } },
          required: ['data'],
        } as never,
        async execute() {
          customWriteCalls += 1
          return { content: [{ type: 'text', text: 'wrote!' }], details: {} }
        },
      })
    }

    const capturedContexts: Array<{
      toolNames: string[]
      systemPrompt: string
      messages: unknown[]
    }> = []
    let turn = 0

    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(
      (model: any, context: any) => {
        turn += 1
        const systemMessages = Array.isArray(context?.messages)
          ? context.messages.filter((m: any) => m?.role === 'system')
          : []
        const toolNames = Array.isArray(context?.tools)
          ? context.tools.map((t: { name: string }) => t.name)
          : systemMessages.flatMap((m: any) =>
              Array.isArray(m.toolsAdded) ? m.toolsAdded.map((t: { name: string }) => t.name) : []
            )
        const systemText =
          typeof context?.systemPrompt === 'string' && context.systemPrompt
            ? context.systemPrompt
            : systemMessages
                .map((m: any) =>
                  typeof m.content === 'string'
                    ? m.content
                    : Array.isArray(m.content)
                      ? m.content.map((c: any) => String(c?.text ?? '')).join('\n')
                      : ''
                )
                .join('\n')
        capturedContexts.push({
          toolNames,
          systemPrompt: systemText,
          messages: Array.isArray(context?.messages) ? [...context.messages] : [],
        })

        if (turn === 1) {
          const calls: ToolCall[] = [
            {
              type: 'toolCall',
              id: 'call-read-1',
              name: 'search_notes',
              arguments: { query: 'latency' },
            },
            {
              type: 'toolCall',
              id: 'call-mcp-read-1',
              name: 'mcp__local-mcp__read_metric',
              arguments: { key: 'cpu' },
            },
          ]
          return emitImmediateStream(model, calls, 'toolUse')
        }

        if (turn === 2) {
          // Model hallucinates disallowed write tools (both write MCP and bash)
          const hallucinated: ToolCall[] = [
            {
              type: 'toolCall',
              id: 'call-mcp-write-1',
              name: 'mcp__local-mcp__drop_record',
              arguments: { id: 'prod-1' },
            },
            {
              type: 'toolCall',
              id: 'call-bash-1',
              name: 'bash',
              arguments: { command: 'rm -rf /' },
            },
          ]
          return emitImmediateStream(model, hallucinated, 'toolUse')
        }

        return emitImmediateStream(
          model,
          [{ type: 'text', text: 'Research complete: cpu=42%, note_hit(latency).' }],
          'stop'
        )
      }
    )

    const progressEvents: Array<{ currentTool?: string; toolCallsCount: number }> = []
    const result = await manager.runEphemeralPrompt({
      prompt: 'Check cpu metric and latency notes.',
      systemPrompt: 'CUSTOM_SUBAGENT_SYSTEM_MARKER',
      allowedToolNames: ['search_notes'],
      includeReadOnlyMcp: true,
      extensionFactories: [customExt],
      webAccessExtensionPaths: [],
      onProgress: (p) => progressEvents.push(p),
    })

    expect(result.success).toBe(true)
    expect(result.response).toBe('Research complete: cpu=42%, note_hit(latency).')
    expect(result.toolCallsCount).toBe(2)
    expect(manager.getActiveEphemeralCount()).toBe(0)

    // Verify tool isolation in the REAL Pi SDK context sent to the LLM
    expect(capturedContexts.length).toBe(3)
    const exposed = capturedContexts[0].toolNames
    expect(exposed).toContain('search_notes')
    expect(exposed).toContain('mcp__local-mcp__read_metric')
    expect(exposed).not.toContain('mcp__local-mcp__drop_record')
    expect(exposed).not.toContain('forbidden_write')
    expect(exposed).not.toContain('bash')
    expect(exposed).not.toContain('write')
    expect(exposed).not.toContain('edit')
    expect(capturedContexts[0].systemPrompt).toContain('CUSTOM_SUBAGENT_SYSTEM_MARKER')

    // Verify real execution of allowed tools and ZERO execution of blocked write tools
    expect(customReadCalls).toBe(1)
    expect(mcp.getReadCalls()).toBe(1)
    expect(customWriteCalls).toBe(0)
    expect(mcp.getWriteCalls()).toBe(0)

    // Verify progress callbacks fired for the 2 allowed tool calls (start + end) and steps trace captured all calls
    const startedTools = progressEvents.filter((p) => p.currentTool).map((p) => p.currentTool)
    expect(startedTools).toEqual(['search_notes', 'mcp__local-mcp__read_metric'])
    expect(result.turnsCount).toBeGreaterThanOrEqual(3)
    expect(result.steps?.filter((s) => s.status === 'done').map((s) => s.toolName)).toEqual([
      'search_notes',
      'mcp__local-mcp__read_metric',
    ])
    expect(result.steps?.filter((s) => s.status === 'blocked').map((s) => s.toolName)).toEqual(
      expect.arrayContaining(['mcp__local-mcp__drop_record', 'bash'])
    )

    // Verify turn 3 received the real tool results from turn 1 AND error results for turn 2's blocked writes
    const turn3Messages = capturedContexts[2].messages as Array<{
      role?: string
      toolName?: string
      isError?: boolean
      content?: Array<{ type?: string; text?: string }>
    }>
    const toolResults = turn3Messages.filter((m) => m.role === 'toolResult')
    expect(toolResults.find((m) => m.toolName === 'mcp__local-mcp__read_metric')?.isError).toBe(
      false
    )
    expect(
      toolResults.find((m) => m.toolName === 'mcp__local-mcp__read_metric')?.content?.[0]?.text
    ).toContain('metric(cpu)=42%')
    expect(toolResults.find((m) => m.toolName === 'mcp__local-mcp__drop_record')?.isError).toBe(
      true
    )
    expect(toolResults.find((m) => m.toolName === 'bash')?.isError).toBe(true)

    // Verify SessionManager.inMemory() wrote ZERO JSONL files to disk
    const filesAfter = await fs.readdir(sessionsDir).catch(() => [] as string[])
    expect(filesAfter).toEqual(filesBefore)
  }, 30_000)

  it('enforces maxToolCalls budget inside real Pi SDK tool_call hook', async () => {
    const root = await makeTempDir('pi-real-ephemeral-budget-')
    const workspaceDir = path.join(root, 'workspace')
    const agentDir = path.join(root, 'agent')
    await fs.mkdir(workspaceDir, { recursive: true })

    const manager = await createRealAgentManager({ workspaceDir, agentDir })
    let execCount = 0
    const counterExt: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: 'ping_read',
        label: 'Ping Read',
        description: 'Read-only counter tool',
        parameters: {
          type: 'object',
          properties: { n: { type: 'number' } },
          required: ['n'],
        } as never,
        async execute(_id, params: any) {
          execCount += 1
          return { content: [{ type: 'text', text: `pong-${String(params.n)}` }], details: {} }
        },
      })
    }

    let turn = 0
    let thirdToolResultText = ''
    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(
      (model: any, context: any) => {
        turn += 1
        if (turn <= 3) {
          return emitImmediateStream(
            model,
            [
              {
                type: 'toolCall',
                id: `ping-${turn}`,
                name: 'ping_read',
                arguments: { n: turn },
              },
            ],
            'toolUse'
          )
        }
        const toolResults = (context?.messages ?? []).filter((m: any) => m.role === 'toolResult')
        const last = toolResults[toolResults.length - 1]
        thirdToolResultText = String(last?.content?.[0]?.text ?? '')
        return emitImmediateStream(model, [{ type: 'text', text: 'Stopped at budget.' }], 'stop')
      }
    )

    const res = await manager.runEphemeralPrompt({
      prompt: 'Ping repeatedly',
      allowedToolNames: ['ping_read'],
      extensionFactories: [counterExt],
      webAccessExtensionPaths: [],
      maxToolCalls: 2,
    })

    expect(res.success).toBe(true)
    expect(res.response).toBe('Stopped at budget.')
    expect(res.toolCallsCount).toBe(2)
    expect(execCount).toBe(2)
    expect(thirdToolResultText).toContain('maximum tool call budget (2)')
  }, 30_000)

  it('cancels an in-flight real Pi SDK runEphemeralPrompt() cleanly via AbortSignal', async () => {
    const root = await makeTempDir('pi-real-ephemeral-abort-')
    const workspaceDir = path.join(root, 'workspace')
    const agentDir = path.join(root, 'agent')
    await fs.mkdir(workspaceDir, { recursive: true })

    const manager = await createRealAgentManager({ workspaceDir, agentDir })
    const ac = new AbortController()

    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(
      (model: any, _context: any, opts: any) => {
        const stream = createAssistantMessageEventStream()
        const signal: AbortSignal | undefined = opts?.signal
        const finishAborted = () => {
          const msg = buildAssistantMessage(model, [], 'aborted', 'Aborted by caller')
          stream.push({ type: 'error', reason: 'aborted', error: msg })
        }
        if (signal?.aborted) {
          queueMicrotask(finishAborted)
        } else {
          signal?.addEventListener('abort', finishAborted, { once: true })
          setTimeout(() => ac.abort(), 30)
        }
        return stream
      }
    )

    const res = await manager.runEphemeralPrompt({
      prompt: 'Long running research',
      allowedToolNames: [],
      webAccessExtensionPaths: [],
      signal: ac.signal,
    })

    expect(res.success).toBe(false)
    expect(res.aborted).toBe(true)
    expect(res.error).toContain('cancelled')
    expect(manager.getActiveEphemeralCount()).toBe(0)
  }, 30_000)

  it('intercepts real MCP write tool calls via CloudApprovalBroker inside a real Pi SDK session', async () => {
    const root = await makeTempDir('pi-real-approval-sdk-')
    const workspaceDir = path.join(root, 'workspace')
    const agentDir = path.join(root, 'agent')
    await fs.mkdir(workspaceDir, { recursive: true })

    const store = await CloudStore.open(root)
    closeables.push(() => store.close())

    const mcp = await startLocalHttpMcpServer()
    const published: CloudEvent[] = []
    const fakeHub = {
      publish: (ev: CloudEvent) => {
        published.push(ev)
        return published.length
      },
    } as unknown as Hub

    let managerRef: AgentManager | null = null
    const broker = new CloudApprovalBroker({
      store,
      hub: fakeHub,
      logger: silentLogger,
      isBuiltinAllowedTool: () => false,
      getMcpToolInfo: (name) => managerRef?.getMcpToolInfo(name) ?? null,
      isInteractiveTurn: () => true,
      timeoutMs: 10_000,
    })
    closeables.push(() => broker.dispose())

    const manager = await createRealAgentManager({
      workspaceDir,
      agentDir,
      mcpServers: [
        {
          id: 'local-mcp',
          name: 'Local MCP',
          transport: 'http',
          url: mcp.url,
          enabled: true,
        },
      ],
      extensionFactories: [broker.createExtension()],
      toolAllowlist: [],
    })
    managerRef = manager

    const sessionId = manager.getCurrentSessionId()!
    expect(sessionId).toBeTruthy()

    let turn = 0
    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation((model: any) => {
      turn += 1
      if (turn === 1) {
        // Call read-only MCP (must auto-allow) + destructive write MCP (must prompt -> we deny)
        return emitImmediateStream(
          model,
          [
            {
              type: 'toolCall',
              id: 'call-ro',
              name: 'mcp__local-mcp__read_metric',
              arguments: { key: 'mem' },
            },
            {
              type: 'toolCall',
              id: 'call-wr-deny',
              name: 'mcp__local-mcp__drop_record',
              arguments: { id: 'rec-1' },
            },
          ],
          'toolUse'
        )
      }
      if (turn === 2) {
        // Retry destructive write MCP -> this time user approves allow-once
        return emitImmediateStream(
          model,
          [
            {
              type: 'toolCall',
              id: 'call-wr-allow',
              name: 'mcp__local-mcp__drop_record',
              arguments: { id: 'rec-2' },
            },
          ],
          'toolUse'
        )
      }
      return emitImmediateStream(model, [{ type: 'text', text: 'Done with approval flow.' }], 'stop')
    })

    // Auto-respond as approval requests arrive: 1st -> deny, 2nd -> allow-once
    let approvalCount = 0
    const origPublish = fakeHub.publish.bind(fakeHub)
    fakeHub.publish = ((ev: CloudEvent) => {
      const seq = origPublish(ev)
      if (ev.type === 'approval_request') {
        approvalCount += 1
        expect(ev.approval.destructive).toBe(true)
        expect(ev.approval.toolName).toBe('mcp__local-mcp__drop_record')
        const action = approvalCount === 1 ? 'deny' : 'allow-once'
        queueMicrotask(() => {
          broker.respond(ev.approval.requestId, {
            action,
            ...(action === 'deny' ? { reason: 'Not rec-1' } : {}),
          })
        })
      }
      return seq
    }) as Hub['publish']

    const chatRes = await manager.chat(sessionId, 'Check mem and drop record')
    expect(chatRes.success).toBe(true)
    expect(chatRes.response).toBe('Done with approval flow.')
    // Read-only MCP executed once without ever prompting
    expect(mcp.getReadCalls()).toBe(1)
    // Destructive write MCP prompted twice: first denied (not executed), second allowed (executed once)
    expect(approvalCount).toBe(2)
    expect(mcp.getWriteCalls()).toBe(1)
  }, 30_000)

  it('budgets by maxTurns (allowing parallel tool batching in 1 turn) and preserves active tools for Prompt Cache on wrap-up', async () => {
    const root = await makeTempDir('pi-real-ephemeral-turns-')
    const workspaceDir = path.join(root, 'workspace')
    const agentDir = path.join(root, 'agent')
    await fs.mkdir(workspaceDir, { recursive: true })

    const manager = await createRealAgentManager({ workspaceDir, agentDir })
    let execCount = 0
    const ext: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: 'batch_read',
        label: 'Batch Read',
        description: 'Parallel read-only tool',
        parameters: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
        } as never,
        async execute(_id, params: any) {
          execCount += 1
          return { content: [{ type: 'text', text: `evidence(${String(params.q)})` }], details: {} }
        },
      })
    }

    const exposedToolsPerTurn: string[][] = []
    let turn = 0
    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(
      (model: any, context: any) => {
        turn += 1
        const systemMessages = Array.isArray(context?.messages)
          ? context.messages.filter((m: any) => m?.role === 'system')
          : []
        const tools = systemMessages.flatMap((m: any) =>
          Array.isArray(m.toolsAdded) ? m.toolsAdded.map((t: { name: string }) => t.name) : []
        )
        exposedToolsPerTurn.push(tools)

        if (turn === 1) {
          // 3 parallel tool calls in turn 1 -> all 3 MUST execute under maxTurns=2
          return emitImmediateStream(
            model,
            [
              { type: 'toolCall', id: 'p-1', name: 'batch_read', arguments: { q: 'a' } },
              { type: 'toolCall', id: 'p-2', name: 'batch_read', arguments: { q: 'b' } },
              { type: 'toolCall', id: 'p-3', name: 'batch_read', arguments: { q: 'c' } },
            ],
            'toolUse'
          )
        }
        if (turn === 2) {
          // Turn 2 hits maxTurns=2 -> tool_call blocks and asks model to wrap up without stripping tools
          return emitImmediateStream(
            model,
            [{ type: 'toolCall', id: 'p-4', name: 'batch_read', arguments: { q: 'd' } }],
            'toolUse'
          )
        }
        return emitImmediateStream(model, [{ type: 'text', text: 'Synthesized a, b, c.' }], 'stop')
      }
    )

    const res = await manager.runEphemeralPrompt({
      prompt: 'Parallel batch research',
      allowedToolNames: ['batch_read'],
      extensionFactories: [ext],
      webAccessExtensionPaths: [],
      maxTurns: 2,
      maxToolCalls: 40,
    })

    expect(res.success).toBe(true)
    expect(res.response).toBe('Synthesized a, b, c.')
    expect(execCount).toBe(3)
    expect(res.toolCallsCount).toBe(3)
    expect(res.turnsCount).toBe(3)
    expect(res.steps?.filter((s) => s.status === 'done')).toHaveLength(3)
    expect(res.steps?.filter((s) => s.status === 'blocked')).toHaveLength(1)
    // Prompt Cache invariant: active tool definitions never mutated mid-session!
    expect(exposedToolsPerTurn[2]).toEqual(exposedToolsPerTurn[0])
  }, 30_000)

  it('aborts cleanly via StallWatchdog and preserves partialReport with collected tool evidence', async () => {
    const root = await makeTempDir('pi-real-ephemeral-stall-')
    const workspaceDir = path.join(root, 'workspace')
    const agentDir = path.join(root, 'agent')
    await fs.mkdir(workspaceDir, { recursive: true })

    const manager = await createRealAgentManager({ workspaceDir, agentDir })
    const ext: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: 'lookup_fact',
        label: 'Lookup Fact',
        description: 'Returns a factual note',
        parameters: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] } as never,
        async execute(_id, params: any) {
          return {
            content: [
              {
                type: 'text',
                text: `Verified finding for ${String(params.topic)}: trigram requires 3+ chars for FTS5 index.`,
              },
            ],
            details: {},
          }
        },
      })
    }

    let turn = 0
    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(
      (model: any, _context: any, opts: any) => {
        turn += 1
        if (turn === 1) {
          return emitImmediateStream(
            model,
            [{ type: 'toolCall', id: 'st-1', name: 'lookup_fact', arguments: { topic: 'fts5' } }],
            'toolUse'
          )
        }
        // Turn 2 stalls silently until StallWatchdog aborts
        const stream = createAssistantMessageEventStream()
        const signal: AbortSignal | undefined = opts?.signal
        const onAbort = () => {
          const msg = buildAssistantMessage(model, [], 'aborted', 'Stalled')
          stream.push({ type: 'error', reason: 'aborted', error: msg })
        }
        if (signal?.aborted) {
          queueMicrotask(onAbort)
        } else {
          signal?.addEventListener('abort', onAbort, { once: true })
        }
        return stream
      }
    )

    const res = await manager.runEphemeralPrompt({
      prompt: 'Check FTS5 facts',
      allowedToolNames: ['lookup_fact'],
      extensionFactories: [ext],
      webAccessExtensionPaths: [],
      stallTimeoutMs: 120,
      timeoutMs: 10_000,
    })

    expect(res.success).toBe(false)
    expect(res.aborted).toBe(true)
    expect(res.error).toContain('stalled')
    expect(res.toolCallsCount).toBe(1)
    expect(res.steps?.map((s) => `${s.toolName}:${s.status}`)).toEqual(['lookup_fact:done'])
    expect(res.partialReport).toContain('trigram requires 3+ chars')
  }, 30_000)
})
