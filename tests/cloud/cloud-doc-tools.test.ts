import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CLOUD_DEFAULT_ROLE_ID,
  normalizeCloudRoleCompanionConfig,
  type CloudEvent,
} from 'pi-bridge'
import {
  INITIAL_CLOUD_SESSION_STATE,
  applyCloudFrame,
} from '../../packages/cloud-ui/src/index.js'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store.js'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store.js'
import { buildMemoryContextBlock } from '../../apps/cloud/src/memory/memory-engine.js'
import { CloudApprovalBroker } from '../../apps/cloud/src/agent/approval-broker.js'
import { CLOUD_TOOL_NAMES } from '../../apps/cloud/src/agent/cloud-session.js'
import {
  CLOUD_FILE_EDIT_TOOL_NAME,
  CLOUD_FILE_WRITE_TOOL_NAME,
  CLOUD_FILE_WRITE_TOOL_NAMES,
  CloudDocApprovalGuard,
  createCloudFileWriteToolsExtension,
  isCloudFileWriteToolName,
  prepareCloudFileWriteApproval,
  type CloudDocToolsDeps,
} from '../../apps/cloud/src/agent/doc-tools.js'
import {
  compileRoleSubagentPolicy,
  compileRoleToolPolicy,
} from '../../apps/cloud/src/roles/role-policy.js'
import {
  CLOUD_EXAMPLES_MAX_BYTES,
  readRoleExamplesFromDisk,
  readRoleSoulFromDisk,
  readRoleUserProfileFromDisk,
  writeRoleFiles,
  writeRoleUserProfile,
} from '../../apps/cloud/src/roles/role-files.js'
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

async function waitForApprovalRequest(
  published: CloudEvent[],
  previousCount: number
): Promise<Extract<CloudEvent, { type: 'approval_request' }>> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const requests = published.filter(
      (ev): ev is Extract<CloudEvent, { type: 'approval_request' }> =>
        ev.type === 'approval_request'
    )
    if (requests.length > previousCount) {
      return requests[requests.length - 1]!
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for approval_request event')
}

type RegisteredTool = {
  name: string
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { cwd?: string }
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }>
}

type ToolCallHandler = (
  event: { toolName: string; toolCallId: string; input?: unknown },
  ctx?: { cwd?: string; signal?: AbortSignal }
) => Promise<{ block: boolean; reason?: string } | undefined>

function collectTools(
  deps: CloudDocToolsDeps,
  roleId: string,
  approvalGuard?: CloudDocApprovalGuard
): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>()
  const factory = createCloudFileWriteToolsExtension(deps, { roleId, approvalGuard })
  factory({
    registerTool: (tool: RegisteredTool) => {
      tools.set(tool.name, tool)
    },
  } as never)
  return tools
}

function attachApprovalHook(broker: CloudApprovalBroker, roleId: string): ToolCallHandler {
  let handler: ToolCallHandler | null = null
  const factory = broker.createExtension(roleId)
  factory({
    on: (name: string, fn: ToolCallHandler) => {
      if (name === 'tool_call') handler = fn
    },
  } as never)
  if (!handler) throw new Error('Expected tool_call handler to be registered')
  return handler
}

function makeRole(
  overrides: Partial<CloudRoleRecord> & { id: string; slug: string; name: string }
): CloudRoleRecord {
  const now = Date.now()
  return {
    id: overrides.id,
    slug: overrides.slug,
    name: overrides.name,
    avatar: overrides.avatar ?? 'sparkles',
    description: overrides.description ?? '',
    systemPrompt: overrides.systemPrompt ?? '',
    sessionId: null,
    modelId: overrides.modelId ?? null,
    thinkingLevel: overrides.thinkingLevel ?? null,
    capabilities: overrides.capabilities ?? {
      desktopDispatch: false,
      webSearch: true,
      memoryReadWrite: true,
      schedules: false,
      knowledgeRead: true,
      knowledgeWrite: false,
      subagents: false,
      allowAsSubagent: true,
      mcpMode: 'none',
    },
    memoryPolicy: overrides.memoryPolicy ?? 'global_plus_role',
    knowledgeTags: [],
    useGlobalUserProfile: overrides.useGlobalUserProfile ?? true,
    ...(overrides.companionConfig ? { companionConfig: overrides.companionConfig } : {}),
    isDefault: overrides.isDefault ?? false,
    archived: overrides.archived ?? false,
    sortOrder: overrides.sortOrder ?? 1,
    createdAt: now,
    updatedAt: now,
  }
}

describe('Cloud Agent Sandboxed edit / write Tools', () => {
  it('allows sandboxed read for assistant & companion roles while restricting edit/write to assistant roles only', () => {
    const assistantRole = makeRole({
      id: 'role-assistant',
      slug: 'research',
      name: '调研助理',
    })
    const companionRole = makeRole({
      id: 'role-partner',
      slug: 'partner',
      name: '专属伴侣',
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion' }),
    })

    const assistantPolicy = compileRoleToolPolicy(assistantRole)
    expect(assistantPolicy.toolAllowlist).toContain('read')
    expect(assistantPolicy.toolAllowlist).toContain(CLOUD_FILE_EDIT_TOOL_NAME)
    expect(assistantPolicy.toolAllowlist).toContain(CLOUD_FILE_WRITE_TOOL_NAME)

    const companionPolicy = compileRoleToolPolicy(companionRole)
    expect(companionPolicy.toolAllowlist).toContain('read')
    expect(companionPolicy.toolAllowlist).not.toContain(CLOUD_FILE_EDIT_TOOL_NAME)
    expect(companionPolicy.toolAllowlist).not.toContain(CLOUD_FILE_WRITE_TOOL_NAME)

    const subagentPolicy = compileRoleSubagentPolicy(assistantRole)
    expect(subagentPolicy.allowedToolNames).toContain('read')
    expect(subagentPolicy.allowedToolNames).toContain('bash')
    expect(subagentPolicy.allowedToolNames).not.toContain(CLOUD_FILE_EDIT_TOOL_NAME)
    expect(subagentPolicy.allowedToolNames).not.toContain(CLOUD_FILE_WRITE_TOOL_NAME)

    const companionSubagentPolicy = compileRoleSubagentPolicy(companionRole)
    expect(companionSubagentPolicy.allowedToolNames).toContain('read')
    expect(companionSubagentPolicy.allowedToolNames).not.toContain('bash')
    expect(companionSubagentPolicy.allowedToolNames).not.toContain(CLOUD_FILE_EDIT_TOOL_NAME)
    expect(companionSubagentPolicy.allowedToolNames).not.toContain(CLOUD_FILE_WRITE_TOOL_NAME)
  })

  it('enforces role boundaries, path sandbox, companion runtime block, and pre-approval validation without spurious cards', async () => {
    const dir = await makeTempDir('pi-cloud-doc-scope-')
    const agentDir = path.join(dir, 'agent')
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const published: CloudEvent[] = []
    const fakeHub = {
      publish: (event: CloudEvent) => {
        published.push(event)
        return published.length
      },
    } as unknown as Hub

    const assistantRole = makeRole({
      id: 'role-writer',
      slug: 'writer',
      name: '写作助手',
      systemPrompt: '你是写作助手。',
    })
    const companionRole = makeRole({
      id: 'role-partner',
      slug: 'partner',
      name: '专属伴侣',
      systemPrompt: '你是温柔伴侣。',
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion' }),
    })
    const archivedRole = makeRole({
      id: 'role-archived',
      slug: 'old-bot',
      name: '旧助手',
      archived: true,
    })
    store.upsertRole(assistantRole)
    store.upsertRole(companionRole)
    store.upsertRole(archivedRole)
    await writeRoleFiles(dir, agentDir, assistantRole)
    await writeRoleFiles(dir, agentDir, companionRole)
    await memoryStore.writeDoc('USER.md', '全局用户：叫我阿明')
    await memoryStore.writeDoc('AGENTS.md', '全局规则：简洁回答')

    const guard = new CloudDocApprovalGuard()
    const deps: CloudDocToolsDeps = { store, memoryStore, dataDir: dir, agentDir }
    const alwaysAsk = new Set<string>(CLOUD_FILE_WRITE_TOOL_NAMES)
    const builtinAllowed = new Set<string>(
      CLOUD_TOOL_NAMES.filter((name) => !alwaysAsk.has(name))
    )
    const broker = new CloudApprovalBroker({
      store,
      hub: fakeHub,
      logger: silentLogger,
      isBuiltinAllowedTool: (name) => builtinAllowed.has(name),
      isAlwaysAskBuiltinTool: (name) => alwaysAsk.has(name),
      prepareApproval: async ({ toolName, toolCallId, args, roleId, cwd }) =>
        isCloudFileWriteToolName(toolName)
          ? prepareCloudFileWriteApproval(deps, guard, { toolName, toolCallId, args, roleId, cwd })
          : null,
      getMcpToolInfo: () => null,
      isInteractiveTurn: () => true,
    })

    const globalUserPath = path.join(dir, 'memory', 'USER.md')
    const legacySoulPath = path.join(dir, 'memory', 'SOUL.md')
    const partnerSoulPath = path.join(dir, 'roles', companionRole.id, 'SOUL.md')
    const partnerRoleJsonPath = path.join(dir, 'roles', companionRole.id, 'role.json')
    const partnerExamplesPath = path.join(dir, 'roles', companionRole.id, 'EXAMPLES.md')
    const archivedSoulPath = path.join(dir, 'roles', archivedRole.id, 'SOUL.md')
    const archivedRoleJsonPath = path.join(dir, 'roles', archivedRole.id, 'role.json')
    const unknownRoleFilePath = path.join(dir, 'roles', assistantRole.id, 'secret.json')
    const dbPath = path.join(dir, 'cloud.db')

    // 1. 陪伴模式运行时强拦截写工具（含 SOUL.md 与 role.json）
    const companionTools = collectTools(deps, companionRole.id, guard)
    const compDirectWrite = await companionTools
      .get(CLOUD_FILE_WRITE_TOOL_NAME)!
      .execute('tc-comp-direct', { path: partnerSoulPath, content: '新增' })
    expect(compDirectWrite.content[0]?.text).toContain('disabled in companion mode')
    const compHook = attachApprovalHook(broker, companionRole.id)
    const compBlocked = await compHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-comp-write',
      input: { path: partnerSoulPath, content: '新增' },
    })
    expect(compBlocked?.block).toBe(true)
    expect(compBlocked?.reason).toContain('companion mode')
    const compBlockedRoleJson = await compHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-comp-rolejson',
      input: { path: partnerRoleJsonPath, content: '{}' },
    })
    expect(compBlockedRoleJson?.block).toBe(true)
    expect(compBlockedRoleJson?.reason).toContain('companion mode')

    // 2. 普通助理只能改自己，越权请求在弹审批卡前拦截（含他角色 SOUL.md 与 role.json）
    const assistantHook = attachApprovalHook(broker, assistantRole.id)
    const blockGlobal = await assistantHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-asst-gwrite',
      input: { path: globalUserPath, content: '越权' },
    })
    expect(blockGlobal?.block).toBe(true)
    expect(blockGlobal?.reason).toContain('Only the default chief role')

    const blockOtherRole = await assistantHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-asst-other',
      input: { path: partnerSoulPath, content: '越权' },
    })
    expect(blockOtherRole?.block).toBe(true)
    expect(blockOtherRole?.reason).toContain('only edit its own')

    const blockOtherRoleJson = await assistantHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-asst-other-rolejson',
      input: { path: partnerRoleJsonPath, content: '{}' },
    })
    expect(blockOtherRoleJson?.block).toBe(true)
    expect(blockOtherRoleJson?.reason).toContain('only edit its own')

    // 3. 非白名单文件（角色目录任意未知 json / cloud.db / legacy memory/SOUL.md / 路径穿越）均前置拦截
    const chiefHook = attachApprovalHook(broker, CLOUD_DEFAULT_ROLE_ID)
    for (const badPath of [unknownRoleFilePath, dbPath, legacySoulPath, path.join(dir, '..', 'outside.md')]) {
      const blocked = await chiefHook({
        toolName: CLOUD_FILE_WRITE_TOOL_NAME,
        toolCallId: `tc-bad-${badPath}`,
        input: { path: badPath, content: 'evil' },
      })
      expect(blocked?.block).toBe(true)
    }

    // 4. 主管家前置错误（已归档 SOUL.md & role.json、edit 未命中、edit 重叠、无变更、超限）均不弹审批卡
    const blockArchived = await chiefHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-arch',
      input: { path: archivedSoulPath, content: 'hello' },
    })
    expect(blockArchived?.block).toBe(true)
    expect(blockArchived?.reason).toContain('archived')
    const blockArchivedRoleJson = await chiefHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-arch-rolejson',
      input: { path: archivedRoleJsonPath, content: '{}' },
    })
    expect(blockArchivedRoleJson?.block).toBe(true)
    expect(blockArchivedRoleJson?.reason).toContain('archived')

    const blockMissingEdit = await chiefHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-edit-miss',
      input: {
        path: globalUserPath,
        edits: [{ oldText: '不存在的句子', newText: '替换' }],
      },
    })
    expect(blockMissingEdit?.block).toBe(true)
    expect(blockMissingEdit?.reason).toContain('was not found')

    const blockOverlap = await chiefHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-edit-overlap',
      input: {
        path: globalUserPath,
        edits: [
          { oldText: '全局用户：叫我', newText: 'A' },
          { oldText: '叫我阿明', newText: 'B' },
        ],
      },
    })
    expect(blockOverlap?.block).toBe(true)
    expect(blockOverlap?.reason).toContain('overlap')

    const blockNoop = await chiefHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-noop',
      input: { path: globalUserPath, content: '全局用户：叫我阿明' },
    })
    expect(blockNoop?.block).toBe(true)
    expect(blockNoop?.reason).toContain('unchanged')

    const blockOversize = await chiefHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-oversize',
      input: { path: partnerExamplesPath, content: 'A'.repeat(CLOUD_EXAMPLES_MAX_BYTES + 10) },
    })
    expect(blockOversize?.block).toBe(true)
    expect(blockOversize?.reason).toContain('exceeds')

    // 全程未弹出任何无效审批卡
    expect(published.filter((ev) => ev.type === 'approval_request')).toHaveLength(0)

    store.close()
  })

  it('requires one-time approval with diff preview for edit & write, supports multi-hunk edit, syncs disk/DB, blocks allow-tool persistence, and guards TOCTOU', async () => {
    const dir = await makeTempDir('pi-cloud-doc-flow-')
    const agentDir = path.join(dir, 'agent')
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const onRolesChanged = vi.fn()
    const published: CloudEvent[] = []
    const fakeHub = {
      publish: (event: CloudEvent) => {
        published.push(event)
        return published.length
      },
    } as unknown as Hub

    const companionRole = makeRole({
      id: 'role-partner',
      slug: 'partner',
      name: '专属伴侣',
      systemPrompt: '你是温和的伴侣。\n平时称呼自然。\n喜欢轻松聊天。',
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion' }),
    })
    store.upsertRole(companionRole)
    await writeRoleFiles(dir, agentDir, companionRole)
    await memoryStore.writeDoc('USER.md', '# 用户档案\n- 称呼：阿明\n- 城市：上海')
    await memoryStore.writeDoc('AGENTS.md', '# 工作规则\n- 默认中文回复')

    let interactive = true
    const guard = new CloudDocApprovalGuard()
    const deps: CloudDocToolsDeps = {
      store,
      memoryStore,
      dataDir: dir,
      agentDir,
      onRolesChanged,
    }
    const alwaysAsk = new Set<string>(CLOUD_FILE_WRITE_TOOL_NAMES)
    const builtinAllowed = new Set<string>(
      CLOUD_TOOL_NAMES.filter((name) => !alwaysAsk.has(name))
    )
    const broker = new CloudApprovalBroker({
      store,
      hub: fakeHub,
      logger: silentLogger,
      isBuiltinAllowedTool: (name) => builtinAllowed.has(name),
      isAlwaysAskBuiltinTool: (name) => alwaysAsk.has(name),
      prepareApproval: async ({ toolName, toolCallId, args, roleId, cwd }) =>
        isCloudFileWriteToolName(toolName)
          ? prepareCloudFileWriteApproval(deps, guard, { toolName, toolCallId, args, roleId, cwd })
          : null,
      getMcpToolInfo: () => null,
      isInteractiveTurn: () => interactive,
    })

    const chiefTools = collectTools(deps, CLOUD_DEFAULT_ROLE_ID, guard)
    const chiefHook = attachApprovalHook(broker, CLOUD_DEFAULT_ROLE_ID)

    const partnerSoulPath = path.join(dir, 'roles', companionRole.id, 'SOUL.md')
    const partnerUserPath = path.join(dir, 'roles', companionRole.id, 'USER.md')
    const partnerExamplesPath = path.join(dir, 'roles', companionRole.id, 'EXAMPLES.md')
    const defaultSoulPath = path.join(dir, 'roles', CLOUD_DEFAULT_ROLE_ID, 'SOUL.md')
    const globalAgentsPath = path.join(dir, 'memory', 'AGENTS.md')
    const globalUserPath = path.join(dir, 'memory', 'USER.md')

    // 1. 多处精准 edit 修改陪伴角色 SOUL.md，伪造 allow-tool 降级为 allow-once 且绝不落策略表
    const editArgs = {
      path: partnerSoulPath,
      edits: [
        { oldText: '你是温和的伴侣。', newText: '你是温柔体贴的伴侣。' },
        { oldText: '喜欢轻松聊天。', newText: '喜欢轻松聊天，偶尔开点小玩笑。' },
      ],
    }
    const pendingEditPromise = chiefHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-edit-soul',
      input: editArgs,
    })

    const reqEvent1 = await waitForApprovalRequest(published, 0)
    expect(reqEvent1.approval.onceOnly).toBe(true)
    expect(reqEvent1.approval.rawToolName).toContain('专属伴侣')
    expect(reqEvent1.approval.rawToolName).toContain('SOUL.md')
    expect(reqEvent1.approval.summary).toContain('局部编辑（2 处）')
    expect(reqEvent1.approval.argsPreview).toContain('- 喜欢轻松聊天。')
    expect(reqEvent1.approval.argsPreview).toContain('+ 喜欢轻松聊天，偶尔开点小玩笑。')

    const uiReduced = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'event',
      seq: 1,
      event: reqEvent1,
    })
    expect(uiReduced.state.pendingApprovals[0]?.onceOnly).toBe(true)

    expect(broker.respond(reqEvent1.approval.requestId, { action: 'allow-tool' })).toBe(true)
    expect(await pendingEditPromise).toBeUndefined()

    const resolved1 = published.find(
      (ev) => ev.type === 'approval_resolved' && ev.requestId === reqEvent1.approval.requestId
    )
    expect(resolved1?.type === 'approval_resolved' && resolved1.action).toBe('allow-once')
    expect(store.getToolApprovalPolicy(CLOUD_FILE_EDIT_TOOL_NAME)).toBeNull()
    expect(broker.resolvePolicy(CLOUD_FILE_EDIT_TOOL_NAME)).toBe('ask')

    const exec1 = await chiefTools.get(CLOUD_FILE_EDIT_TOOL_NAME)!.execute('tc-edit-soul', editArgs)
    expect(exec1.content[0]?.text).toContain('Updated 专属伴侣')
    const updatedPartnerSoul = await readRoleSoulFromDisk(dir, companionRole.id)
    expect(updatedPartnerSoul).toContain('温柔体贴的伴侣')
    expect(updatedPartnerSoul).toContain('偶尔开点小玩笑')
    expect(store.getRole(companionRole.id)?.systemPrompt).toContain('偶尔开点小玩笑')
    expect(onRolesChanged).toHaveBeenCalledTimes(1)

    // 2. edit 修改全局 AGENTS.md 必须再次弹审批卡，且标记 destructive=true
    const agentsArgs = {
      path: globalAgentsPath,
      edits: [{ oldText: '- 默认中文回复', newText: '- 默认中文回复\n- 修改配置前先复述要点' }],
    }
    const pendingAgentsPromise = chiefHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-edit-agents',
      input: agentsArgs,
    })
    const reqEvent2 = await waitForApprovalRequest(published, 1)
    expect(reqEvent2.approval.onceOnly).toBe(true)
    expect(reqEvent2.approval.destructive).toBe(true)
    broker.respond(reqEvent2.approval.requestId, { action: 'allow-once' })
    expect(await pendingAgentsPromise).toBeUndefined()

    await chiefTools.get(CLOUD_FILE_EDIT_TOOL_NAME)!.execute('tc-edit-agents', agentsArgs)
    expect((await memoryStore.readDoc('AGENTS.md')).content).toContain('修改配置前先复述要点')
    const ctxBlock = await buildMemoryContextBlock(memoryStore, '你好')
    expect(ctxBlock).toContain('修改配置前先复述要点')

    // 3. 用户拒绝修改全局 USER.md：磁盘零改动
    const denyArgs = {
      path: globalUserPath,
      edits: [{ oldText: '- 城市：上海', newText: '- 城市：上海\n- 误加条目' }],
    }
    const pendingDenyPromise = chiefHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-deny-user',
      input: denyArgs,
    })
    const reqEvent3 = await waitForApprovalRequest(published, 2)
    broker.respond(reqEvent3.approval.requestId, { action: 'deny', reason: '这条不对' })
    const denyResult = await pendingDenyPromise
    expect(denyResult?.block).toBe(true)
    expect(denyResult?.reason).toContain('这条不对')
    expect((await memoryStore.readDoc('USER.md')).content).not.toContain('误加条目')

    // 4. write 创建/覆写角色专属 USER.md、EXAMPLES.md 与规范 roles/default/SOUL.md
    const roleUserArgs = {
      path: partnerUserPath,
      content: '在伴侣眼里：叫我小宇，晚上 11 点后常失眠。',
    }
    const pRoleUser = chiefHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-role-user',
      input: roleUserArgs,
    })
    const reqEvent4 = await waitForApprovalRequest(published, 3)
    broker.respond(reqEvent4.approval.requestId, { action: 'allow-once' })
    expect(await pRoleUser).toBeUndefined()
    await chiefTools.get(CLOUD_FILE_WRITE_TOOL_NAME)!.execute('tc-role-user', roleUserArgs)
    expect(await readRoleUserProfileFromDisk(dir, companionRole.id)).toContain('叫我小宇')
    expect((await memoryStore.readDoc('USER.md')).content).not.toContain('叫我小宇')

    const examplesArgs = {
      path: partnerExamplesPath,
      content: 'User: 累死了\nAssistant: 先瘫一会儿，别硬撑啦。',
    }
    const pExamples = chiefHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-examples',
      input: examplesArgs,
    })
    const reqEvent5 = await waitForApprovalRequest(published, 4)
    broker.respond(reqEvent5.approval.requestId, { action: 'allow-once' })
    expect(await pExamples).toBeUndefined()
    await chiefTools.get(CLOUD_FILE_WRITE_TOOL_NAME)!.execute('tc-examples', examplesArgs)
    expect(await readRoleExamplesFromDisk(dir, companionRole.id)).toContain('别硬撑啦')

    const defaultSoulArgs = {
      path: defaultSoulPath,
      content: '你是沉稳高效的云端主管家。',
    }
    const pDefaultSoul = chiefHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-default-soul',
      input: defaultSoulArgs,
    })
    const reqEventDefaultSoul = await waitForApprovalRequest(published, 5)
    broker.respond(reqEventDefaultSoul.approval.requestId, { action: 'allow-once' })
    expect(await pDefaultSoul).toBeUndefined()
    await chiefTools.get(CLOUD_FILE_WRITE_TOOL_NAME)!.execute('tc-default-soul', defaultSoulArgs)
    expect(await readRoleSoulFromDisk(dir, CLOUD_DEFAULT_ROLE_ID)).toBe('你是沉稳高效的云端主管家。')
    expect(store.getRole(CLOUD_DEFAULT_ROLE_ID)?.systemPrompt).toBe('你是沉稳高效的云端主管家。')

    // 5. TOCTOU 并发防覆盖校验：等待审批期间文件被手动修改，批准后拒绝静默覆盖
    const toctouArgs = {
      path: partnerUserPath,
      edits: [{ oldText: '叫我小宇', newText: '叫我阿宇' }],
    }
    const pToctou = chiefHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-toctou',
      input: toctouArgs,
    })
    const reqEvent6 = await waitForApprovalRequest(published, 6)
    await writeRoleUserProfile(dir, companionRole.id, '用户刚刚手工改写的新内容')
    broker.respond(reqEvent6.approval.requestId, { action: 'allow-once' })
    expect(await pToctou).toBeUndefined()
    const conflictRes = await chiefTools
      .get(CLOUD_FILE_EDIT_TOOL_NAME)!
      .execute('tc-toctou', toctouArgs)
    expect(conflictRes.content[0]?.text).toContain('was modified on disk while waiting for approval')
    expect(await readRoleUserProfileFromDisk(dir, companionRole.id)).toBe('用户刚刚手工改写的新内容')

    // 6. 非交互轮次直接 fail-closed 拦截，绝不弹审批卡
    interactive = false
    const beforeNonInteractiveCount = published.filter((ev) => ev.type === 'approval_request').length
    const nonInteractiveBlocked = await chiefHook({
      toolName: CLOUD_FILE_WRITE_TOOL_NAME,
      toolCallId: 'tc-non-interactive',
      input: { path: globalUserPath, content: '定时任务试图改档案' },
    })
    expect(nonInteractiveBlocked?.block).toBe(true)
    expect(nonInteractiveBlocked?.reason).toContain('interactive user approval')
    expect(published.filter((ev) => ev.type === 'approval_request')).toHaveLength(
      beforeNonInteractiveCount
    )

    store.close()
  })

  it('supports approval-gated role.json self-editing with schema validation, metadata locks, TOCTOU, and hot sync', async () => {
    const dir = await makeTempDir('pi-cloud-role-json-edit-')
    const agentDir = path.join(dir, 'agent')
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const guard = new CloudDocApprovalGuard()

    const defaultRole = store.getRole(CLOUD_DEFAULT_ROLE_ID)!
    const assistantRole = makeRole({
      id: 'researcher',
      slug: 'researcher',
      name: '调研助理',
      description: '旧简介',
      systemPrompt: '原始 SOUL 内容，绝不应被改写。',
      thinkingLevel: 'low',
    })
    const companionRole = makeRole({
      id: 'partner',
      slug: 'partner',
      name: '知心伴侣',
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion', replyLength: 'short' }),
    })
    store.upsertRole(assistantRole)
    store.upsertRole(companionRole)
    await writeRoleFiles(dir, agentDir, defaultRole)
    await writeRoleFiles(dir, agentDir, assistantRole)
    await writeRoleFiles(dir, agentDir, companionRole)

    const updatedRoles: string[] = []
    const archivedRoles: string[] = []
    let broadcastCount = 0
    const deps: CloudDocToolsDeps = {
      store,
      memoryStore,
      dataDir: dir,
      agentDir,
      onRolesChanged: () => {
        broadcastCount += 1
      },
      onRoleUpdated: (roleId) => {
        updatedRoles.push(roleId)
      },
      onRoleArchived: (roleId) => {
        archivedRoles.push(roleId)
      },
    }

    const published: CloudEvent[] = []
    const fakeHub = {
      publish: (event: CloudEvent) => {
        published.push(event)
        return published.length
      },
    } as unknown as Hub
    const broker = new CloudApprovalBroker({
      store,
      hub: fakeHub,
      logger: silentLogger,
      isBuiltinAllowedTool: () => false,
      isAlwaysAskBuiltinTool: (name) => isCloudFileWriteToolName(name),
      prepareApproval: async ({ toolName, toolCallId, args, roleId, cwd }) =>
        isCloudFileWriteToolName(toolName)
          ? prepareCloudFileWriteApproval(deps, guard, { toolName, toolCallId, args, roleId, cwd })
          : null,
      getMcpToolInfo: () => null,
      isInteractiveTurn: () => true,
    })

    const defaultRoleJsonPath = path.join(dir, 'roles', CLOUD_DEFAULT_ROLE_ID, 'role.json')
    const assistantRoleJsonPath = path.join(dir, 'roles', assistantRole.id, 'role.json')
    const companionRoleJsonPath = path.join(dir, 'roles', companionRole.id, 'role.json')

    const assistantHook = attachApprovalHook(broker, assistantRole.id)
    const assistantTools = collectTools(deps, assistantRole.id, guard)
    const chiefHook = attachApprovalHook(broker, CLOUD_DEFAULT_ROLE_ID)
    const chiefTools = collectTools(deps, CLOUD_DEFAULT_ROLE_ID, guard)

    // 1. 普通助理自改自身 role.json（非敏感字段 description / thinkingLevel）：
    //    弹一次性 Diff 审批卡（destructive=false，无 updatedAt 噪声），批准后同步 SQLite + role.json 且不覆写 SOUL.md
    const selfEditArgs = {
      path: assistantRoleJsonPath,
      edits: [
        { oldText: '"description": "旧简介"', newText: '"description": "专注深度技术调研"' },
        { oldText: '"thinkingLevel": "low"', newText: '"thinkingLevel": "high"' },
      ],
    }
    const pSelf = assistantHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-rolejson-self',
      input: selfEditArgs,
    })
    const reqSelf = await waitForApprovalRequest(published, 0)
    expect(reqSelf.approval.serverName).toBe('角色配置')
    expect(reqSelf.approval.onceOnly).toBe(true)
    expect(reqSelf.approval.destructive).toBeFalsy()
    expect(reqSelf.approval.summary).toContain('description')
    expect(reqSelf.approval.summary).toContain('thinkingLevel')
    expect(reqSelf.approval.argsPreview).toContain('-   "thinkingLevel": "low"')
    expect(reqSelf.approval.argsPreview).toContain('+   "thinkingLevel": "high"')
    expect(reqSelf.approval.argsPreview).not.toContain('updatedAt')
    broker.respond(reqSelf.approval.requestId, { action: 'allow-once' })
    expect(await pSelf).toBeUndefined()

    const selfExec = await assistantTools
      .get(CLOUD_FILE_EDIT_TOOL_NAME)!
      .execute('tc-rolejson-self', selfEditArgs)
    expect(selfExec.content[0]?.text).toContain('Synced to SQLite and UI')
    expect(store.getRole(assistantRole.id)?.description).toBe('专注深度技术调研')
    expect(store.getRole(assistantRole.id)?.thinkingLevel).toBe('high')
    expect(updatedRoles).toEqual([assistantRole.id])
    expect(broadcastCount).toBe(1)
    expect(await readRoleSoulFromDisk(dir, assistantRole.id)).toBe('原始 SOUL 内容，绝不应被改写。')
    const diskAfterSelf = JSON.parse(await fs.readFile(assistantRoleJsonPath, 'utf8')) as Record<string, unknown>
    expect(diskAfterSelf.description).toBe('专注深度技术调研')
    expect(diskAfterSelf.thinkingLevel).toBe('high')

    // 2. 主管家改其他角色（含陪伴角色）的 capabilities 与 knowledgeTags：标 destructive=true 并热同步
    const chiefEditCompanionArgs = {
      path: companionRoleJsonPath,
      edits: [
        { oldText: '"bash": false', newText: '"bash": true,\n    "disabledSkillIds": ["doc-ops"]' },
        { oldText: '"knowledgeTags": []', newText: '"knowledgeTags": ["diary", "life"]' },
      ],
    }
    const pChiefEdit = chiefHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-rolejson-chief',
      input: chiefEditCompanionArgs,
    })
    const reqChief = await waitForApprovalRequest(published, 1)
    expect(reqChief.approval.destructive).toBe(true)
    expect(reqChief.approval.summary).toContain('capabilities')
    expect(reqChief.approval.summary).toContain('knowledgeTags')
    broker.respond(reqChief.approval.requestId, { action: 'allow-once' })
    expect(await pChiefEdit).toBeUndefined()

    await chiefTools
      .get(CLOUD_FILE_EDIT_TOOL_NAME)!
      .execute('tc-rolejson-chief', chiefEditCompanionArgs)
    const updatedPartner = store.getRole(companionRole.id)!
    expect(updatedPartner.capabilities.bash).toBe(true)
    expect(updatedPartner.capabilities.disabledSkillIds).toEqual(['doc-ops'])
    expect(updatedPartner.knowledgeTags).toEqual(['diary', 'life'])
    expect(updatedRoles).toContain(companionRole.id)

    // 3. 前置校验：语法错误、未知字段、未知 capability、篡改只读元数据、非法思考档位/头像、slug 冲突、归档 default、仅改 updatedAt 均不弹审批卡
    const beforeBadCount = published.filter((ev) => ev.type === 'approval_request').length
    const latestAssistantRaw = await fs.readFile(assistantRoleJsonPath, 'utf8')
    const latestAssistantObj = JSON.parse(latestAssistantRaw) as Record<string, unknown>
    const latestDefaultObj = JSON.parse(
      await fs.readFile(defaultRoleJsonPath, 'utf8')
    ) as Record<string, unknown>

    const invalidCases: Array<{ label: string; path: string; content: string; expectReason: string }> = [
      { label: 'invalid-json', path: assistantRoleJsonPath, content: '{broken', expectReason: 'Invalid JSON' },
      {
        label: 'unknown-top-key',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, mysteryField: 1 }, null, 2),
        expectReason: 'Unknown field',
      },
      {
        label: 'unknown-cap-key',
        path: assistantRoleJsonPath,
        content: JSON.stringify(
          {
            ...latestAssistantObj,
            capabilities: { ...(latestAssistantObj.capabilities as Record<string, unknown>), allowBash: true },
          },
          null,
          2
        ),
        expectReason: 'Unknown field(s) in capabilities',
      },
      {
        label: 'tamper-id',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, id: 'hacked' }, null, 2),
        expectReason: '"id" is immutable',
      },
      {
        label: 'tamper-isDefault',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, isDefault: true }, null, 2),
        expectReason: '"isDefault" is immutable',
      },
      {
        label: 'tamper-sessionId',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, sessionId: 'hijacked-sid' }, null, 2),
        expectReason: '"sessionId" is system-managed',
      },
      {
        label: 'tamper-sessionDirHint',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, sessionDirHint: '../../etc' }, null, 2),
        expectReason: '"sessionDirHint" is system-managed',
      },
      {
        label: 'tamper-createdAt',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, createdAt: 12345 }, null, 2),
        expectReason: '"createdAt" is immutable',
      },
      {
        label: 'bad-thinking',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, thinkingLevel: 'ultra' }, null, 2),
        expectReason: 'Invalid thinkingLevel',
      },
      {
        label: 'bad-avatar',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, avatar: 'dragon' }, null, 2),
        expectReason: 'Invalid role avatar',
      },
      {
        label: 'slug-conflict',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, slug: companionRole.slug }, null, 2),
        expectReason: 'already in use',
      },
      {
        label: 'archive-default',
        path: defaultRoleJsonPath,
        content: JSON.stringify({ ...latestDefaultObj, archived: true }, null, 2),
        expectReason: 'chief role cannot be archived',
      },
      {
        label: 'change-default-slug',
        path: defaultRoleJsonPath,
        content: JSON.stringify({ ...latestDefaultObj, slug: 'boss' }, null, 2),
        expectReason: 'chief role slug cannot be changed',
      },
      {
        label: 'only-updatedAt',
        path: assistantRoleJsonPath,
        content: JSON.stringify({ ...latestAssistantObj, updatedAt: Date.now() + 99999 }, null, 2),
        expectReason: 'is unchanged',
      },
    ]

    for (const c of invalidCases) {
      const blocked = await chiefHook({
        toolName: CLOUD_FILE_WRITE_TOOL_NAME,
        toolCallId: `tc-invalid-${c.label}`,
        input: { path: c.path, content: c.content },
      })
      expect(blocked?.block, `expected block for ${c.label}`).toBe(true)
      expect(blocked?.reason, `unexpected reason for ${c.label}`).toContain(c.expectReason)
    }
    expect(published.filter((ev) => ev.type === 'approval_request')).toHaveLength(beforeBadCount)

    // 4. TOCTOU 保护：审批等待期间磁盘 role.json 被改写，批准后拒绝静默覆盖
    const toctouRoleArgs = {
      path: assistantRoleJsonPath,
      edits: [{ oldText: '"description": "专注深度技术调研"', newText: '"description": "二次修改"' }],
    }
    const pToctou = assistantHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-rolejson-toctou',
      input: toctouRoleArgs,
    })
    const reqToctou = await waitForApprovalRequest(published, 2)
    const manualRole: CloudRoleRecord = {
      ...store.getRole(assistantRole.id)!,
      description: '用户在界面刚改的新简介',
      updatedAt: Date.now() + 5000,
    }
    store.upsertRole(manualRole)
    await writeRoleFiles(dir, agentDir, manualRole, { writeSoul: false })
    broker.respond(reqToctou.approval.requestId, { action: 'allow-once' })
    expect(await pToctou).toBeUndefined()
    const toctouRes = await assistantTools
      .get(CLOUD_FILE_EDIT_TOOL_NAME)!
      .execute('tc-rolejson-toctou', toctouRoleArgs)
    expect(toctouRes.content[0]?.text).toContain('was modified on disk while waiting for approval')
    expect(store.getRole(assistantRole.id)?.description).toBe('用户在界面刚改的新简介')

    // 5. 主管家通过 role.json 归档非默认角色：触发 onRoleArchived + onRoleUpdated
    const archiveArgs = {
      path: assistantRoleJsonPath,
      edits: [{ oldText: '"archived": false', newText: '"archived": true' }],
    }
    const pArchive = chiefHook({
      toolName: CLOUD_FILE_EDIT_TOOL_NAME,
      toolCallId: 'tc-rolejson-archive',
      input: archiveArgs,
    })
    const reqArchive = await waitForApprovalRequest(published, 3)
    expect(reqArchive.approval.destructive).toBe(true)
    broker.respond(reqArchive.approval.requestId, { action: 'allow-once' })
    expect(await pArchive).toBeUndefined()
    await chiefTools
      .get(CLOUD_FILE_EDIT_TOOL_NAME)!
      .execute('tc-rolejson-archive', archiveArgs)
    expect(store.getRole(assistantRole.id)?.archived).toBe(true)
    expect(archivedRoles).toEqual([assistantRole.id])

    store.close()
  })
})
