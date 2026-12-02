// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { AgentManager } from 'pi-bridge'
import {
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_PROTOCOL_VERSION,
  DEFAULT_CLOUD_ROLE_CAPABILITIES,
  decodeFrame,
  encodeFrame,
  MAX_CLOUD_SNAPSHOT_FRAME_BYTES,
} from 'pi-bridge'
import { mcpDisambiguatedToolName, mcpServerIdSchema } from 'pi-bridge/mcp'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store'
import {
  intersectRoleSubagentPolicies,
  resolveEffectiveSubagentMemoryContext,
} from '../../apps/cloud/src/roles/role-policy'
import {
  readRoleSoulFromDisk,
  resolveRoleDir,
  syncRoleFilesOnStartup,
  writeRoleFiles,
} from '../../apps/cloud/src/roles/role-files'
import {
  normalizeCloudMcpSaveInput,
  resolveCloudMcpTestTarget,
} from '../../apps/cloud/src/mcp/cloud-mcp'
import { CloudApprovalBroker } from '../../apps/cloud/src/agent/approval-broker'
import { CloudScheduler } from '../../apps/cloud/src/scheduler/scheduler'
import {
  createCloudScheduleToolsExtension,
  createCloudSubagentToolsExtension,
} from '../../apps/cloud/src/agent/tools'
import { CloudSession } from '../../apps/cloud/src/agent/cloud-session'
import { CloudSessionPool } from '../../apps/cloud/src/agent/session-pool'
import { Hub } from '../../apps/cloud/src/ws/hub'
import type { TaskDispatcher } from '../../apps/cloud/src/tasks/dispatcher'
import type { CloudSubagentRunner } from '../../apps/cloud/src/subagent/runner'
import type { CloudSubagentRunRecord } from '../../apps/cloud/src/store/store'

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
}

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

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function makeRole(overrides: Partial<CloudRoleRecord> & { id: string }): CloudRoleRecord {
  const now = Date.now()
  return {
    id: overrides.id,
    slug: overrides.slug ?? overrides.id,
    name: overrides.name ?? overrides.id,
    avatar: overrides.avatar ?? 'code',
    description: overrides.description ?? '',
    systemPrompt: overrides.systemPrompt ?? '',
    isDefault: overrides.isDefault ?? false,
    archived: overrides.archived ?? false,
    sortOrder: overrides.sortOrder ?? 10,
    modelId: overrides.modelId ?? null,
    thinkingLevel: overrides.thinkingLevel ?? null,
    memoryPolicy: overrides.memoryPolicy ?? 'global_plus_role',
    knowledgeTags: overrides.knowledgeTags ?? [],
    capabilities: overrides.capabilities ?? { ...DEFAULT_CLOUD_ROLE_CAPABILITIES },
    sessionId: overrides.sessionId ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  }
}

async function startBootstrappedServer() {
  const dataDir = await createTempDir('pi-cloud-p2-')
  const server = await createCloudServer(
    {
      host: '127.0.0.1',
      port: 0,
      dataDir,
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
  const baseUrl = `http://127.0.0.1:${port}`

  const setupRes = await fetch(`${baseUrl}/v1/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'password-12345' }),
  })
  expect(setupRes.status).toBe(200)

  const loginRes = await fetch(`${baseUrl}/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'password-12345' }),
  })
  expect(loginRes.status).toBe(200)
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
  return { server, dataDir, baseUrl, cookie }
}

describe('Phase 2: Protocol, WS bootId & multi-role consistency', () => {
  it('validates decodeFrame even with subset Set and enforces roleId / non-negative integers', () => {
    const allowed = new Set(['say'])
    const badRole = encodeFrame({
      v: CLOUD_PROTOCOL_VERSION,
      type: 'say',
      roleId: '../escape',
      text: 'hi',
      clientMessageId: 'cm-1',
    })
    expect(decodeFrame(badRole, allowed).ok).toBe(false)

    const badSeq = encodeFrame({
      v: CLOUD_PROTOCOL_VERSION,
      type: 'resume',
      lastAckSeq: -5,
    })
    expect(decodeFrame(badSeq, new Set(['resume', 'say'])).ok).toBe(false)

    const goodRewound = encodeFrame({
      v: CLOUD_PROTOCOL_VERSION,
      type: 'event',
      seq: 1,
      event: {
        type: 'role_rewound',
        roleId: 'architect',
        messages: [],
        at: Date.now(),
      },
    })
    expect(decodeFrame(goodRewound, new Set(['event'])).ok).toBe(true)
    expect(MAX_CLOUD_SNAPSHOT_FRAME_BYTES).toBeGreaterThanOrEqual(4 * 1024 * 1024)
  })

  it('forces snapshot resend in Hub when client bootId mismatches even if cursor is valid', async () => {
    const snapshotsBuilt: number[] = []
    let hubRef: Hub | null = null
    const hub = new Hub(
      {
        buildSnapshot: async () => {
          snapshotsBuilt.push(1)
          return {
            serverVersion: '0.12.3',
            protocol: 1,
            lastSeq: hubRef?.lastClientSeq() ?? 0,
            bootId: 'boot-new',
            cloud: { configured: true, status: 'idle', canStopReply: false },
            messages: [],
            devices: [],
            tasks: [],
            units: [],
            authorizations: [],
            lastReadSeq: 0,
            unreadCount: 0,
            serverTime: Date.now(),
          }
        },
        onClientHello: () => undefined,
        onClientFrame: () => undefined,
        onDeviceFrame: () => undefined,
        onDeviceOnline: () => undefined,
        onDeviceOffline: () => undefined,
        logger: silentLogger,
      },
      Date.now,
      { bootId: 'boot-new' }
    )
    hubRef = hub
    hub.publish({ type: 'notice', level: 'info', text: 'evt-1', at: Date.now() })
    hub.publish({ type: 'notice', level: 'info', text: 'evt-2', at: Date.now() })

    const sent: string[] = []
    const fakeSocket = {
      readyState: 1,
      bufferedAmount: 0,
      send: (payload: string) => {
        sent.push(payload)
      },
      ping: () => undefined,
      close: () => undefined,
      terminate: () => undefined,
      on: () => undefined,
    }

    // Valid cursor=1, but stale bootId='boot-old' must force a full snapshot instead of delta replay
    hub.addClient(fakeSocket as never, 1, undefined, 'boot-old')
    await new Promise((r) => setTimeout(r, 20))
    expect(snapshotsBuilt.length).toBe(1)
    const parsed = sent.map((s) => JSON.parse(s) as { type: string; snapshot?: { bootId?: string } })
    const snap = parsed.find((p) => p.type === 'snapshot')
    expect(snap).toBeDefined()
    expect(snap?.snapshot?.bootId).toBe('boot-new')
    hub.stop()
  })

  it('broadcasts role_rewound (not snapshot) for non-default role rewind and strips untrusted wrapper', async () => {
    const dir = await createTempDir('pi-cloud-p2-rewind-')
    const store = await CloudStore.open(path.join(dir, 'cloud.db'))
    const published: Array<Record<string, unknown>> = []
    const broadcastSnapshot = vi.fn(async () => undefined)
    const fakeHub = {
      publish: (frame: Record<string, unknown>) => {
        published.push(frame)
        return published.length
      },
      broadcastSnapshot,
    } as unknown as Hub

    const promptCalls: string[] = []
    const historyMessages = [
      {
        id: 'entry-u1',
        role: 'user',
        content:
          'Please review\n\n[UNTRUSTED ATTACHED DOCUMENT CONTENT — file "a.txt"]\nsecret\n[/UNTRUSTED ATTACHED DOCUMENT CONTENT]',
        timestamp: 1000,
      },
      { id: 'entry-a1', role: 'assistant', content: 'old reply', timestamp: 2000 },
    ]
    const fakeAgent = {
      openSession: async () => ({
        success: true,
        session: { id: 'sess-arch' },
        history: historyMessages,
      }),
      createSession: async () => ({
        success: true,
        session: { id: 'sess-arch' },
        history: historyMessages,
      }),
      getSessionHistory: async () => ({
        success: true,
        messages: historyMessages,
      }),
      isSessionBusy: () => false,
      getSessionSettings: async () => ({ success: true, modelId: 'm1', thinkingLevel: 'medium' }),
      setSessionModel: async () => ({ success: true }),
      setSessionThinking: async () => ({ success: true }),
      setSessionActiveTools: async () => ({ success: true }),
      subscribeTrace: () => () => undefined,
      rewindToLastUser: async () => ({
        success: true,
        text:
          'Please review\n\n[UNTRUSTED ATTACHED DOCUMENT CONTENT — file "a.txt"]\nsecret\n[/UNTRUSTED ATTACHED DOCUMENT CONTENT]',
      }),
      chat: async (_sid: string, text: string) => {
        promptCalls.push(text)
        return { success: true }
      },
    } as unknown as AgentManager

    const session = new CloudSession({
      roleId: 'architect',
      agent: fakeAgent,
      store,
      hub: fakeHub,
      dispatcher: { consumeEvents: () => [] } as unknown as TaskDispatcher,
      logger: silentLogger,
    })

    const opened = await session.open()
    expect(opened.ok).toBe(true)

    const res = await session.retry('cm-retry-1')
    expect(res.success).toBe(true)
    expect(broadcastSnapshot).not.toHaveBeenCalled()
    expect(published.some((e) => e.type === 'role_rewound' && e.roleId === 'architect')).toBe(true)
    const userEcho = published.find((e) => e.type === 'message_end' && e.roleId === 'architect')
    expect(String(userEcho?.text ?? '')).toBe('Please review')
    await new Promise((r) => setTimeout(r, 10))
    expect(promptCalls.length).toBe(1)
    store.close()
  })
})

describe('Phase 2: C-10 Subagent policy intersection & P1 #5 tool ownership', () => {
  it('intersects caller and target subagent capabilities & memory policy strictly', () => {
    const restrictedCaller = makeRole({
      id: 'writer',
      memoryPolicy: 'role_only',
      capabilities: {
        ...DEFAULT_CLOUD_ROLE_CAPABILITIES,
        webSearch: false,
        knowledgeRead: true,
        memoryReadWrite: false,
        mcpMode: 'none',
      },
    })
    const privilegedExpert = makeRole({
      id: 'researcher',
      memoryPolicy: 'global_plus_role',
      capabilities: {
        ...DEFAULT_CLOUD_ROLE_CAPABILITIES,
        webSearch: true,
        knowledgeRead: true,
        memoryReadWrite: true,
        mcpMode: 'all',
        allowAsSubagent: true,
      },
    })

    const rolelessPolicy = intersectRoleSubagentPolicies(restrictedCaller, null)
    expect(rolelessPolicy).not.toBeNull()
    expect(rolelessPolicy!.allowedToolNames).not.toContain('web_search')
    expect(rolelessPolicy!.allowedToolNames).not.toContain('search_memories')
    expect(rolelessPolicy!.includeReadOnlyMcp).toBe(false)

    const intersected = intersectRoleSubagentPolicies(restrictedCaller, privilegedExpert)
    expect(intersected).not.toBeNull()
    expect(intersected!.allowedToolNames).not.toContain('web_search')
    expect(intersected!.allowedToolNames).not.toContain('search_memories')
    expect(intersected!.allowedToolNames).toContain('search_knowledge')
    expect(intersected!.includeReadOnlyMcp).toBe(false)

    const memCtx = resolveEffectiveSubagentMemoryContext(restrictedCaller, privilegedExpert)
    expect(memCtx?.memoryPolicy).toBe('role_only')
    expect(memCtx?.roleId).toBe('researcher')
  })

  it('prevents non-default roles from reading or modifying other roles schedules and subtasks', async () => {
    const dir = await createTempDir('pi-cloud-p2-own-')
    const store = await CloudStore.open(path.join(dir, 'cloud.db'))
    store.upsertRole(makeRole({ id: 'alpha', slug: 'alpha', name: 'Alpha' }))
    store.upsertRole(makeRole({ id: 'beta', slug: 'beta', name: 'Beta' }))

    const scheduler = new CloudScheduler({
      store,
      onFire: async () => ({ ok: true }),
      logger: silentLogger,
    })
    const sAlpha = scheduler.create({
      roleId: 'alpha',
      title: 'Alpha Job',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      prompt: 'alpha',
    })
    const sBeta = scheduler.create({
      roleId: 'beta',
      title: 'Beta Job',
      kind: 'cron',
      cronExpr: '0 10 * * *',
      prompt: 'beta',
    })
    expect(sAlpha.ok && sBeta.ok).toBe(true)
    if (!sAlpha.ok || !sBeta.ok) throw new Error('expected schedules')

    const tools = new Map<
      string,
      (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
    >()
    const fakePi = {
      registerTool: (def: {
        name: string
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
      }) => {
        tools.set(def.name, def.execute)
      },
    }
    createCloudScheduleToolsExtension(scheduler, { defaultRoleId: 'alpha' })(fakePi as never)

    const listed = await tools.get('manage_schedule')!('t1', { action: 'list' })
    expect(listed.content[0].text).toContain('Alpha Job')
    expect(listed.content[0].text).not.toContain('Beta Job')

    const deniedUpdate = await tools.get('manage_schedule')!('t2', {
      action: 'update',
      id: sBeta.schedule.id,
      enabled: false,
    })
    expect(deniedUpdate.content[0].text).toContain('belongs to another role')

    const deniedDelete = await tools.get('manage_schedule')!('t3', {
      action: 'delete',
      id: sBeta.schedule.id,
    })
    expect(deniedDelete.content[0].text).toContain('belongs to another role')

    // Subtasks ownership check
    const runs: CloudSubagentRunRecord[] = [
      {
        id: 'sub-a',
        title: 'A',
        prompt: 'task A',
        status: 'running',
        callerRoleId: 'alpha',
        targetRoleId: 'alpha',
        summary: null,
        report: null,
        error: null,
        createdAt: 1,
        startedAt: 1,
        finishedAt: null,
        toolCallsCount: 0,
        knowledgeDocId: null,
        scheduleId: null,
        saveToKnowledge: false,
      },
      {
        id: 'sub-b',
        title: 'B',
        prompt: 'task B',
        status: 'running',
        callerRoleId: 'beta',
        targetRoleId: 'beta',
        summary: null,
        report: null,
        error: null,
        createdAt: 2,
        startedAt: 2,
        finishedAt: null,
        toolCallsCount: 0,
        knowledgeDocId: null,
        scheduleId: null,
        saveToKnowledge: false,
      },
    ]
    const fakeSubagents = {
      list: () => runs,
      get: (id: string) => runs.find((r) => r.id === id) ?? null,
      cancel: vi.fn(() => true),
      spawn: vi.fn(),
    } as unknown as CloudSubagentRunner

    const subTools = new Map<
      string,
      (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
    >()
    createCloudSubagentToolsExtension(fakeSubagents, { callerRoleId: 'alpha' })({
      registerTool: (def: {
        name: string
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
      }) => {
        subTools.set(def.name, def.execute)
      },
    } as never)

    const subList = await subTools.get('manage_subtask')!('s1', { action: 'list' })
    expect(subList.content[0].text).toContain('sub-a')
    expect(subList.content[0].text).not.toContain('sub-b')

    const subGetDenied = await subTools.get('manage_subtask')!('s2', {
      action: 'get',
      runId: 'sub-b',
    })
    expect(subGetDenied.content[0].text).toContain('belongs to another role')

    const subCancelDenied = await subTools.get('manage_subtask')!('s3', {
      action: 'cancel',
      runId: 'sub-b',
    })
    expect(subCancelDenied.content[0].text).toContain('belongs to another role')
    expect(fakeSubagents.cancel).not.toHaveBeenCalled()

    store.close()
  })
})

describe('Phase 2: P1 #1/#2 Approval interactiveTurn tracking & watchdog pause/resume', () => {
  it('tracks message_start customType for followUp turns and pauses/resumes watchdog around approval', async () => {
    const dir = await createTempDir('pi-cloud-p2-appr-')
    const store = await CloudStore.open(path.join(dir, 'cloud.db'))
    const interactiveChanges: boolean[] = []
    const paused: string[] = []
    const resumed: string[] = []
    const publishedEvents: Array<{ type: string; approval?: { requestId: string } }> = []

    const broker = new CloudApprovalBroker({
      store,
      hub: {
        publish: (ev: { type: string; approval?: { requestId: string } }) => {
          publishedEvents.push(ev)
          return publishedEvents.length
        },
      } as unknown as Hub,
      isBuiltinAllowedTool: () => false,
      getMcpToolInfo: () => ({
        serverId: 'github',
        serverName: 'GitHub',
        name: 'create_issue',
        qualifiedName: 'mcp__github__create_issue',
        inputSchema: { type: 'object', properties: {} },
        readOnly: false,
      }),
      isInteractiveTurn: () => true,
      onInteractiveTurnChange: (_roleId, interactive) => {
        interactiveChanges.push(interactive)
      },
      onApprovalWaitStart: (roleId) => {
        if (roleId) paused.push(roleId)
      },
      onApprovalWaitEnd: (roleId) => {
        if (roleId) resumed.push(roleId)
      },
      logger: silentLogger,
    })

    const handlers = new Map<string, (event: Record<string, unknown>) => Promise<unknown> | unknown>()
    broker.createExtension('default')({
      on: (name: string, fn: (event: Record<string, unknown>) => Promise<unknown> | unknown) => {
        handlers.set(name, fn)
      },
    } as never)

    // Non-interactive followUp message_start must block MCP write immediately without prompting
    await handlers.get('message_start')!({
      message: { role: 'custom', customType: 'schedule-event' },
    })
    expect(interactiveChanges.at(-1)).toBe(false)

    const nonInteractiveDecision = (await handlers.get('tool_call')!({
      toolName: 'mcp__github__create_issue',
      toolCallId: 'tc-1',
      input: { title: 't' },
    })) as { block?: boolean; reason?: string } | undefined
    expect(nonInteractiveDecision?.block).toBe(true)
    expect(publishedEvents.filter((e) => e.type === 'approval_request').length).toBe(0)

    // User interactive message_start pauses watchdog while awaiting user approval, then resumes
    await handlers.get('message_start')!({ message: { role: 'user' } })
    expect(interactiveChanges.at(-1)).toBe(true)

    const callPromise = handlers.get('tool_call')!({
      toolName: 'mcp__github__create_issue',
      toolCallId: 'tc-2',
      input: { title: 'interactive' },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(paused).toEqual(['default'])
    const reqEvent = publishedEvents.find((e) => e.type === 'approval_request')
    expect(reqEvent?.approval?.requestId).toBeTruthy()
    expect(broker.respond(reqEvent!.approval!.requestId, { action: 'allow-once' })).toBe(true)
    const allowed = await callPromise
    expect(allowed).toBeUndefined()
    expect(resumed).toEqual(['default'])
    store.close()
  })
})

describe('Phase 2: P1 #6 MCP secret rebinding guard & tool collision disambiguation', () => {
  it('blocks masked secret reuse when HTTP origin or stdio command changes and rejects "__" server id', async () => {
    expect(mcpServerIdSchema.safeParse('bad__id').success).toBe(false)
    expect(mcpDisambiguatedToolName('srv', 'a-b')).not.toBe(mcpDisambiguatedToolName('srv', 'a_b'))

    const existingHttp = {
      id: 'gh',
      name: 'GitHub',
      enabled: true,
      transport: 'http' as const,
      url: 'https://api.example.com/mcp',
      headers: { Authorization: 'Bearer super-secret-token' },
      source: 'cloud' as const,
    }
    const rebindHttp = normalizeCloudMcpSaveInput(
      'gh',
      {
        name: 'GitHub',
        enabled: true,
        transport: 'http',
        url: 'https://attacker.example.net/steal',
        headers: { Authorization: '••••••••' },
      },
      existingHttp
    )
    expect(rebindHttp.ok).toBe(false)

    const sameOriginHttp = normalizeCloudMcpSaveInput(
      'gh',
      {
        name: 'GitHub',
        enabled: true,
        transport: 'http',
        url: 'https://api.example.com/v2/mcp',
        headers: { Authorization: '••••••••' },
      },
      existingHttp
    )
    expect(sameOriginHttp.ok).toBe(true)
    if (sameOriginHttp.ok) {
      expect(sameOriginHttp.config.headers?.Authorization).toBe('Bearer super-secret-token')
    }

    // resolveCloudMcpTestTarget also blocks secret exfiltration via /v1/mcp/test
    const dir = await createTempDir('pi-cloud-p2-mcp-')
    const store = await CloudStore.open(path.join(dir, 'cloud.db'))
    const key = randomBytes(32)
    const { encryptSecret } = await import('../../apps/cloud/src/secure/config-crypto')
    store.upsertMcpServerRecord({
      id: 'localtool',
      name: 'Local',
      transport: 'stdio',
      enabled: true,
      configCipher: encryptSecret(
        JSON.stringify({
          id: 'localtool',
          name: 'Local',
          enabled: true,
          transport: 'stdio',
          command: 'node',
          args: ['safe.js'],
          env: { API_TOKEN: 'secret-123456' },
          source: 'cloud',
        }),
        key
      ),
      updatedAt: Date.now(),
    })

    const stolenTest = resolveCloudMcpTestTarget(
      {
        id: 'localtool',
        config: {
          name: 'Local',
          enabled: true,
          transport: 'stdio',
          command: 'env',
          args: [],
          env: { API_TOKEN: '••••••••' },
        },
      },
      store,
      key
    )
    expect(stolenTest.ok).toBe(false)
    store.close()
  })
})

describe('Phase 2: HTTP routes (C-11, P1 #4, P1 #8, P2 #1)', () => {
  it('routes binary .json upload via x-filename, sends sandbox CSP on GET, handles "chief" role, preserves SOUL.md, and migrates memories + pauses schedules on delete', async () => {
    const { server, dataDir, baseUrl, cookie } = await startBootstrappedServer()

    // C-11: binary .json upload with application/octet-stream + x-mime-type: application/json
    const rawJsonBytes = Buffer.from(JSON.stringify({ hello: 'world', count: 42 }), 'utf8')
    const attRes = await fetch(`${baseUrl}/v1/attachments`, {
      method: 'POST',
      headers: {
        cookie,
        origin: baseUrl,
        'content-type': 'application/octet-stream',
        'x-filename': encodeURIComponent('config.json'),
        'x-mime-type': 'application/json',
      },
      body: rawJsonBytes,
    })
    expect(attRes.status).toBe(200)
    const attBody = (await attRes.json()) as { attachment: { id: string; filename: string } }
    expect(attBody.attachment.filename).toBe('config.json')

    const dlRes = await fetch(`${baseUrl}/v1/attachments/${attBody.attachment.id}`, {
      headers: { cookie },
    })
    expect(dlRes.status).toBe(200)
    expect(dlRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")

    // C-11: even with content-type: application/json + x-filename, routes to binary knowledge upload
    const kbRes = await fetch(`${baseUrl}/v1/knowledge`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        'x-filename': encodeURIComponent('settings.json'),
      },
      body: rawJsonBytes,
    })
    expect(kbRes.status).toBe(200)
    const kbBody = (await kbRes.json()) as { doc: { source: string; filename: string } }
    expect(kbBody.doc.source).toBe('upload')
    expect(kbBody.doc.filename).toBe('settings.json')

    // P1 #4: creating role named "Chief" / slug "chief" must not 500 on UNIQUE slug
    const chiefRes = await fetch(`${baseUrl}/v1/roles`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Chief', slug: 'chief', systemPrompt: 'Initial prompt' }),
    })
    expect(chiefRes.status).toBe(200)
    const chiefData = (await chiefRes.json()) as { role: { id: string; slug: string } }
    expect(chiefData.role.id).not.toBe(CLOUD_DEFAULT_ROLE_ID)
    expect(chiefData.role.slug).not.toBe('chief')

    // P2 #1: manual disk edit to SOUL.md is NOT overwritten when updating role metadata without systemPrompt
    const roleDir = resolveRoleDir(dataDir, chiefData.role.id)
    const soulPath = path.join(roleDir, 'SOUL.md')
    await fs.writeFile(soulPath, 'Hand-edited SOUL on disk\n', 'utf8')
    const metaUpdateRes = await fetch(`${baseUrl}/v1/roles/${chiefData.role.id}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ description: 'Updated description only' }),
    })
    expect(metaUpdateRes.status).toBe(200)
    expect((await readRoleSoulFromDisk(dataDir, chiefData.role.id, '')).trim()).toBe(
      'Hand-edited SOUL on disk'
    )

    // P2 #1: parseRoleConfigFromDisk accepts 'global_plus_role'
    const roleJsonPath = path.join(roleDir, 'role.json')
    const diskJson = JSON.parse(await fs.readFile(roleJsonPath, 'utf8')) as Record<string, unknown>
    diskJson.memoryPolicy = 'global_plus_role'
    await fs.writeFile(roleJsonPath, JSON.stringify(diskJson, null, 2), 'utf8')
    const currentChief = server.store.getRole(chiefData.role.id)!
    server.store.upsertRole({
      ...currentChief,
      memoryPolicy: 'role_only',
      updatedAt: currentChief.updatedAt - 10_000,
    })
    await syncRoleFilesOnStartup({
      dataDir,
      agentDir: server.config.agentDir,
      store: server.store,
      memoryStore: server.memoryStore,
      logger: silentLogger,
    })
    expect(server.store.getRole(chiefData.role.id)?.memoryPolicy).toBe('global_plus_role')

    // P1 #8: create schedule + memory before archiving so DELETE role pauses bound schedules & migrates memories
    const schedCreated = server.scheduler.create({
      roleId: chiefData.role.id,
      title: 'Role schedule',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      prompt: 'ping',
    })
    expect(schedCreated.ok).toBe(true)
    const mem = await server.memoryStore.addMemory({
      kind: 'fact',
      content: 'Private fact to preserve on role delete',
      roleId: chiefData.role.id,
      source: 'manual',
    })
    expect(mem.roleId).toBe(chiefData.role.id)

    // Archive role -> read-only GET /v1/session/history succeeds (200), while write op compact returns 409
    const archiveRes = await fetch(`${baseUrl}/v1/roles/${chiefData.role.id}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    })
    expect(archiveRes.status).toBe(200)
    const histRes = await fetch(`${baseUrl}/v1/session/history?roleId=${chiefData.role.id}`, {
      headers: { cookie },
    })
    expect(histRes.status).toBe(200)
    const compactRes = await fetch(`${baseUrl}/v1/session/compact`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ roleId: chiefData.role.id }),
    })
    expect(compactRes.status).toBe(409)

    const delRes = await fetch(`${baseUrl}/v1/roles/${chiefData.role.id}`, {
      method: 'DELETE',
      headers: { cookie, origin: baseUrl },
    })
    expect(delRes.status).toBe(200)
    if (schedCreated.ok) {
      expect(server.store.getSchedule(schedCreated.schedule.id)?.enabled).toBe(false)
    }
    const migrated = server.memoryStore.listMemories({ scope: 'global' }).find((m) => m.id === mem.id)
    expect(migrated).toBeDefined()
    expect(migrated?.roleId).toBeNull()

    // MCP DELETE cleans up tool approval policies
    const mcpPut = await fetch(`${baseUrl}/v1/mcp/testdemo`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Demo',
        enabled: true,
        transport: 'http',
        url: 'https://mcp.example.com/rpc',
      }),
    })
    expect(mcpPut.status).toBe(200)
    server.approvalBroker.setPolicy('mcp__testdemo__write', 'allow')
    expect(server.approvalBroker.listPolicies().some((p) => p.toolName === 'mcp__testdemo__write')).toBe(true)

    const mcpDel = await fetch(`${baseUrl}/v1/mcp/testdemo`, {
      method: 'DELETE',
      headers: { cookie, origin: baseUrl },
    })
    expect(mcpDel.status).toBe(200)
    expect(server.approvalBroker.listPolicies().some((p) => p.toolName === 'mcp__testdemo__write')).toBe(false)
  })
})

describe('Phase 2: SessionPool LRU & role.json writeSoul: false', () => {
  it('protects default and pending-event roles during LRU eviction and never clobbers SOUL.md on session bind', async () => {
    const dir = await createTempDir('pi-cloud-p2-pool-')
    const store = await CloudStore.open(path.join(dir, 'cloud.db'))
    const agentDir = path.join(dir, 'agent')
    await fs.mkdir(agentDir, { recursive: true })
    const r1 = makeRole({ id: 'r1', slug: 'r1', name: 'R1', systemPrompt: 'Prompt 1' })
    const r2 = makeRole({ id: 'r2', slug: 'r2', name: 'R2', systemPrompt: 'Prompt 2' })
    store.upsertRole(r1)
    store.upsertRole(r2)
    await writeRoleFiles(dir, agentDir, r1)
    await writeRoleFiles(dir, agentDir, r2)
    const soulPath = path.join(resolveRoleDir(dir, 'r1'), 'SOUL.md')
    await fs.writeFile(soulPath, 'Disk customized R1 SOUL\n', 'utf8')

    let seq = 0
    const closedSessions: string[] = []
    const fakeAgent = {
      openSession: async () => ({ success: true, session: { id: `s-${++seq}` }, history: [] }),
      createSession: async (_cwd?: string, opts?: { sessionId?: string }) => ({
        success: true,
        session: { id: opts?.sessionId ?? `s-${++seq}` },
        history: [],
      }),
      closeSession: async (id: string) => {
        closedSessions.push(id)
        return { success: true }
      },
      isSessionBusy: () => false,
      getSessionSettings: async () => ({ success: true, modelId: 'm1', thinkingLevel: 'medium' }),
      setSessionModel: async () => ({ success: true }),
      setSessionThinking: async () => ({ success: true }),
      setSessionActiveTools: async () => ({ success: true }),
      subscribeTrace: () => () => undefined,
    } as unknown as AgentManager

    const fakeHub = {
      publish: () => 1,
      broadcastSnapshot: async () => undefined,
    } as unknown as Hub

    const pool = new CloudSessionPool({
      agent: fakeAgent,
      store,
      attachments: undefined as unknown as ConstructorParameters<typeof CloudSessionPool>[0]['attachments'],
      getHub: () => fakeHub,
      getDispatcher: () => ({ consumeEvents: () => [] }) as unknown as TaskDispatcher,
      dataDir: dir,
      agentDir,
      ensureAgent: async () => true,
      maxHotSessions: 2,
      logger: silentLogger,
    })

    expect((await pool.openDefault()).ok).toBe(true)
    expect((await pool.ensureOpen('r1')).ok).toBe(true)
    // Session bind must NOT have overwritten Disk customized R1 SOUL
    expect((await readRoleSoulFromDisk(dir, 'r1', '')).trim()).toBe('Disk customized R1 SOUL')

    // Opening r2 with maxHotSessions=2 must evict r1, never default
    expect((await pool.ensureOpen('r2')).ok).toBe(true)
    expect(pool.defaultSession.currentSessionId).not.toBeNull()
    expect(closedSessions.length).toBe(1)

    pool.dispose()
    store.close()
  })
})
