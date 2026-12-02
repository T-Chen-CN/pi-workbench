import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { CloudEvent, McpToolInfo } from 'pi-bridge'
import {
  INITIAL_CLOUD_SESSION_STATE,
  applyCloudFrame,
} from '../../packages/cloud-ui/src/index.js'
import { CLOUD_DB_SCHEMA_VERSION, CloudStore } from '../../apps/cloud/src/store/store.js'
import { CloudApprovalBroker } from '../../apps/cloud/src/agent/approval-broker.js'
import { CLOUD_TOOL_NAMES } from '../../apps/cloud/src/agent/cloud-session.js'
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

type ToolCallHandler = (
  event: { toolName: string; toolCallId: string; input?: unknown },
  ctx?: { signal?: AbortSignal }
) => Promise<{ block: boolean; reason?: string } | undefined>

function attachExtension(broker: CloudApprovalBroker): ToolCallHandler {
  let handler: ToolCallHandler | null = null
  const factory = broker.createExtension()
  factory({
    on: (name: string, fn: ToolCallHandler) => {
      if (name === 'tool_call') handler = fn
    },
  } as never)
  if (!handler) throw new Error('Expected tool_call handler to be registered')
  return handler
}

describe('Cloud Tool Approval Gate (P0-1)', () => {
  it('enforces per-tool MCP approval policy, destructive badge, allow-once vs allow-tool isolation, timeout, abort, and non-interactive guard', async () => {
    const dir = await makeTempDir('pi-cloud-approval-')
    const store = await CloudStore.open(dir)
    const published: CloudEvent[] = []
    const fakeHub = {
      publish: (event: CloudEvent) => {
        published.push(event)
        return published.length
      },
    } as unknown as Hub

    const mcpTools = new Map<string, McpToolInfo>([
      [
        'mcp__gcal__list_events',
        {
          serverId: 'gcal',
          serverName: 'Google Calendar',
          name: 'list_events',
          qualifiedName: 'mcp__gcal__list_events',
          readOnly: true,
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      [
        'mcp__gcal__create_event',
        {
          serverId: 'gcal',
          serverName: 'Google Calendar',
          name: 'create_event',
          qualifiedName: 'mcp__gcal__create_event',
          readOnly: false,
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      [
        'mcp__gcal__delete_event',
        {
          serverId: 'gcal',
          serverName: 'Google Calendar',
          name: 'delete_event',
          qualifiedName: 'mcp__gcal__delete_event',
          readOnly: false,
          destructive: true,
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    ])

    let interactive = true
    const builtinSet = new Set<string>(CLOUD_TOOL_NAMES)
    const broker = new CloudApprovalBroker({
      store,
      hub: fakeHub,
      logger: silentLogger,
      isBuiltinAllowedTool: (name) => builtinSet.has(name),
      getMcpToolInfo: (name) => mcpTools.get(name) ?? null,
      isInteractiveTurn: () => interactive,
      timeoutMs: 1_000,
    })

    try {
      expect(CLOUD_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(11)
      expect(store.getSchemaVersion()).toBe(CLOUD_DB_SCHEMA_VERSION)

      const onToolCall = attachExtension(broker)

      // 1. Built-in cloud tools (including controlled cloud bash) and read-only MCP tools auto-allow
      expect(await onToolCall({ toolName: 'web_search', toolCallId: 'tc-1' })).toBeUndefined()
      expect(await onToolCall({ toolName: 'spawn_subtask', toolCallId: 'tc-2' })).toBeUndefined()
      expect(await onToolCall({ toolName: 'bash', toolCallId: 'tc-2b' })).toBeUndefined()
      expect(
        await onToolCall({ toolName: 'mcp__gcal__list_events', toolCallId: 'tc-3' })
      ).toBeUndefined()

      // 2. Unknown non-MCP tool fails closed immediately
      const unknownRes = await onToolCall({
        toolName: 'unknown_dangerous_tool',
        toolCallId: 'tc-4',
      })
      expect(unknownRes?.block).toBe(true)

      // 3. Non-interactive turn (e.g. unattended cron) blocks write MCP without hanging or requesting approval
      interactive = false
      const bgRes = await onToolCall({
        toolName: 'mcp__gcal__create_event',
        toolCallId: 'tc-5',
        input: { title: 'Standup' },
      })
      expect(bgRes?.block).toBe(true)
      expect(bgRes?.reason).toContain('interactive user approval')
      expect(published).toHaveLength(0)

      // 4. Interactive turn: destructive MCP tool asks user, includes destructive=true & sanitized preview
      interactive = true
      const deletePromise = onToolCall({
        toolName: 'mcp__gcal__delete_event',
        toolCallId: 'tc-6',
        input: { eventId: 'evt-1\u001b[31m' },
      })
      const pending = broker.listPending()
      expect(pending).toHaveLength(1)
      expect(pending[0].destructive).toBe(true)
      expect(pending[0].serverName).toBe('Google Calendar')
      expect(pending[0].argsPreview).not.toContain('\u001b')
      expect(published[0]?.type).toBe('approval_request')

      // Deny with reason
      expect(
        broker.respond(pending[0].requestId, { action: 'deny', reason: 'Wrong calendar' })
      ).toBe(true)
      const deleteOutcome = await deletePromise
      expect(deleteOutcome?.block).toBe(true)
      expect(deleteOutcome?.reason).toContain('Wrong calendar')
      expect(broker.listPending()).toHaveLength(0)

      // 5. allow-once passes once without persisting policy
      const oncePromise = onToolCall({
        toolName: 'mcp__gcal__create_event',
        toolCallId: 'tc-7',
        input: { title: 'Lunch' },
      })
      const onceReq = broker.listPending()[0]
      expect(broker.respond(onceReq.requestId, { action: 'allow-once' })).toBe(true)
      expect(await oncePromise).toBeUndefined()
      expect(store.getToolApprovalPolicy('mcp__gcal__create_event')).toBeNull()

      // 6. allow-tool persists ONLY for that exact tool; delete_event still requires approval
      const trustPromise = onToolCall({
        toolName: 'mcp__gcal__create_event',
        toolCallId: 'tc-8',
        input: { title: 'Sync' },
      })
      const trustReq = broker.listPending()[0]
      expect(broker.respond(trustReq.requestId, { action: 'allow-tool' })).toBe(true)
      expect(await trustPromise).toBeUndefined()
      expect(store.getToolApprovalPolicy('mcp__gcal__create_event')?.policy).toBe('allow')

      // Second call to create_event auto-allows without prompting
      expect(
        await onToolCall({ toolName: 'mcp__gcal__create_event', toolCallId: 'tc-9' })
      ).toBeUndefined()

      // Sibling destructive tool on the SAME server still asks (and aborts cleanly on AbortSignal)
      const ac = new AbortController()
      const abortPromise = onToolCall(
        { toolName: 'mcp__gcal__delete_event', toolCallId: 'tc-10' },
        { signal: ac.signal }
      )
      expect(broker.listPending()).toHaveLength(1)
      ac.abort()
      const abortOutcome = await abortPromise
      expect(abortOutcome?.block).toBe(true)
      expect(broker.listPending()).toHaveLength(0)

      // 7. Timeout fails closed automatically
      const timeoutOutcome = await onToolCall({
        toolName: 'mcp__gcal__delete_event',
        toolCallId: 'tc-11',
      })
      expect(timeoutOutcome?.block).toBe(true)
      expect(timeoutOutcome?.reason).toContain('timed out')
    } finally {
      broker.dispose()
      store.close()
    }
  })

  it('serves /v1/approvals REST endpoints and synchronizes frameReducer pendingApprovals state', async () => {
    const dir = await makeTempDir('pi-cloud-approval-http-')
    const server = await createCloudServer(
      {
        dataDir: dir,
        host: '127.0.0.1',
        port: 0,
        encryptionKey: randomBytes(32),
        cookieSecret: 'test-cookie-secret',
      },
      { webAccessExtensionPaths: () => [] }
    )
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`

    try {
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
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

      // Set per-tool policy via PUT /v1/approvals/policies
      const putRes = await fetch(`${base}/v1/approvals/policies`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie, origin: base },
        body: JSON.stringify({ toolName: 'mcp__gmail__send_email', policy: 'deny' }),
      })
      expect(putRes.status).toBe(200)

      // Reject non-MCP tool name
      const badPut = await fetch(`${base}/v1/approvals/policies`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie, origin: base },
        body: JSON.stringify({ toolName: 'web_search', policy: 'deny' }),
      })
      expect(badPut.status).toBe(400)

      // Trigger a pending approval and resolve it over REST POST /v1/approvals/:id/respond
      const pendingPromise = server.approvalBroker.request('mcp__gmail__draft_email', 'tc-http', {
        to: 'alice@example.com',
      })
      const listRes = await fetch(`${base}/v1/approvals`, { headers: { cookie } })
      expect(listRes.status).toBe(200)
      const listData = (await listRes.json()) as {
        pending: Array<{ requestId: string; toolName: string }>
        policies: Array<{ toolName: string; policy: string }>
      }
      expect(listData.pending).toHaveLength(1)
      expect(listData.policies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ toolName: 'mcp__gmail__send_email', policy: 'deny' }),
        ])
      )

      const respondRes = await fetch(
        `${base}/v1/approvals/${encodeURIComponent(listData.pending[0].requestId)}/respond`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie, origin: base },
          body: JSON.stringify({ action: 'allow-once' }),
        }
      )
      expect(respondRes.status).toBe(200)
      expect((await pendingPromise).action).toBe('allow-once')

      // Delete policy override
      const delRes = await fetch(
        `${base}/v1/approvals/policies/${encodeURIComponent('mcp__gmail__send_email')}`,
        { method: 'DELETE', headers: { cookie, origin: base } }
      )
      expect(delRes.status).toBe(200)

      // Verify frameReducer handles approval_request and approval_resolved frames
      const reqFrame = {
        v: 1,
        type: 'event',
        seq: 10,
        event: {
          type: 'approval_request',
          approval: {
            requestId: 'cappr-1',
            toolCallId: 'tc-1',
            toolName: 'mcp__gmail__send_email',
            serverName: 'Gmail',
            rawToolName: 'send_email',
            destructive: true,
            summary: 'send_email',
            createdAt: 1000,
            expiresAt: 301000,
          },
        },
      }
      const afterReq = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, reqFrame, {
        incrementUnreadOnEvents: true,
      })
      expect(afterReq.unreadWorthy).toBe(true)
      expect(afterReq.state.pendingApprovals).toHaveLength(1)
      expect(afterReq.state.unreadCount).toBe(1)

      const resolvedFrame = {
        v: 1,
        type: 'event',
        seq: 11,
        event: {
          type: 'approval_resolved',
          requestId: 'cappr-1',
          toolName: 'mcp__gmail__send_email',
          action: 'allow-once',
          at: 2000,
        },
      }
      const afterResolved = applyCloudFrame(afterReq.state, resolvedFrame)
      expect(afterResolved.state.pendingApprovals).toHaveLength(0)
    } finally {
      await server.close()
    }
  })
})
