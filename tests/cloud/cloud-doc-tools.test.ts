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
  CLOUD_DOC_READ_TOOL_NAME,
  CLOUD_DOC_UPDATE_TOOL_NAME,
  CloudDocApprovalGuard,
  createCloudDocToolsExtension,
  prepareCloudDocUpdateApproval,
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
    params: Record<string, unknown>
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }>
}

type ToolCallHandler = (
  event: { toolName: string; toolCallId: string; input?: unknown },
  ctx?: { signal?: AbortSignal }
) => Promise<{ block: boolean; reason?: string } | undefined>

function collectTools(
  deps: CloudDocToolsDeps,
  roleId: string,
  approvalGuard?: CloudDocApprovalGuard
): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>()
  const factory = createCloudDocToolsExtension(deps, { roleId, approvalGuard })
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

function makeRole(overrides: Partial<CloudRoleRecord> & { id: string; slug: string; name: string }): CloudRoleRecord {
  const now = Date.now()
  return {
    id: overrides.id,
    slug: overrides.slug,
    name: overrides.name,
    avatar: overrides.avatar ?? 'sparkles',
    description: overrides.description ?? '',
    systemPrompt: overrides.systemPrompt ?? '',
    sessionId: null,
    modelId: null,
    thinkingLevel: null,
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

describe('Cloud Agent Markdown Document Tools', () => {
  it('excludes doc tools from companion mode roles and background subagents', () => {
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
    expect(assistantPolicy.toolAllowlist).toContain(CLOUD_DOC_READ_TOOL_NAME)
    expect(assistantPolicy.toolAllowlist).toContain(CLOUD_DOC_UPDATE_TOOL_NAME)

    const companionPolicy = compileRoleToolPolicy(companionRole)
    expect(companionPolicy.toolAllowlist).not.toContain(CLOUD_DOC_READ_TOOL_NAME)
    expect(companionPolicy.toolAllowlist).not.toContain(CLOUD_DOC_UPDATE_TOOL_NAME)

    const subagentPolicy = compileRoleSubagentPolicy(assistantRole)
    expect(subagentPolicy.allowedToolNames).not.toContain(CLOUD_DOC_READ_TOOL_NAME)
    expect(subagentPolicy.allowedToolNames).not.toContain(CLOUD_DOC_UPDATE_TOOL_NAME)
  })

  it('enforces role boundaries, companion runtime block, and pre-approval validation without spurious cards', async () => {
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
    const alwaysAsk = new Set<string>([CLOUD_DOC_UPDATE_TOOL_NAME])
    const builtinAllowed = new Set<string>(
      CLOUD_TOOL_NAMES.filter((name) => !alwaysAsk.has(name))
    )
    const broker = new CloudApprovalBroker({
      store,
      hub: fakeHub,
      logger: silentLogger,
      isBuiltinAllowedTool: (name) => builtinAllowed.has(name),
      isAlwaysAskBuiltinTool: (name) => alwaysAsk.has(name),
      prepareApproval: async ({ toolName, toolCallId, args, roleId }) =>
        toolName === CLOUD_DOC_UPDATE_TOOL_NAME
          ? prepareCloudDocUpdateApproval(deps, guard, { toolCallId, args, roleId })
          : null,
      getMcpToolInfo: () => null,
      isInteractiveTurn: () => true,
    })

    // 1. 陪伴模式运行时强拦截
    const companionTools = collectTools(deps, companionRole.id, guard)
    const compRead = await companionTools
      .get(CLOUD_DOC_READ_TOOL_NAME)!
      .execute('tc-comp-read', { list: true })
    expect(compRead.content[0]?.text).toContain('disabled in companion mode')
    const compHook = attachApprovalHook(broker, companionRole.id)
    const compBlocked = await compHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-comp-write',
      input: { scope: 'role', doc: 'SOUL.md', mode: 'append', content: '新增' },
    })
    expect(compBlocked?.block).toBe(true)
    expect(compBlocked?.reason).toContain('companion mode')

    // 2. 普通助理只能读/改自己，越权请求在弹审批卡前拦截
    const assistantTools = collectTools(deps, assistantRole.id, guard)
    const assistantList = await assistantTools
      .get(CLOUD_DOC_READ_TOOL_NAME)!
      .execute('tc-asst-list', { list: true })
    expect(assistantList.content[0]?.text).toContain('写作助手')
    expect(assistantList.content[0]?.text).not.toContain('AGENTS.md')
    expect(assistantList.content[0]?.text).not.toContain('专属伴侣')

    const assistantGlobalRead = await assistantTools
      .get(CLOUD_DOC_READ_TOOL_NAME)!
      .execute('tc-asst-gread', { scope: 'global', doc: 'USER.md' })
    expect(assistantGlobalRead.content[0]?.text).toContain('Only the default chief role')

    const assistantHook = attachApprovalHook(broker, assistantRole.id)
    const blockGlobal = await assistantHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-asst-gwrite',
      input: { scope: 'global', doc: 'USER.md', mode: 'append', content: '越权' },
    })
    expect(blockGlobal?.block).toBe(true)
    expect(blockGlobal?.reason).toContain('Only the default chief role')

    const blockOtherRole = await assistantHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-asst-other',
      input: {
        scope: 'role',
        targetRole: 'partner',
        doc: 'SOUL.md',
        mode: 'append',
        content: '越权',
      },
    })
    expect(blockOtherRole?.block).toBe(true)
    expect(blockOtherRole?.reason).toContain('only update its own')

    // 3. 主管家前置错误（已归档、patch 未命中、patch 重复、超限、无变更）均不弹审批卡
    const chiefHook = attachApprovalHook(broker, CLOUD_DEFAULT_ROLE_ID)
    const blockArchived = await chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-arch',
      input: {
        scope: 'role',
        targetRole: 'old-bot',
        doc: 'SOUL.md',
        mode: 'replace',
        content: 'hello',
      },
    })
    expect(blockArchived?.block).toBe(true)
    expect(blockArchived?.reason).toContain('archived')

    const blockMissingPatch = await chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-patch-miss',
      input: {
        scope: 'global',
        doc: 'USER.md',
        mode: 'patch',
        oldText: '不存在的句子',
        newText: '替换',
      },
    })
    expect(blockMissingPatch?.block).toBe(true)
    expect(blockMissingPatch?.reason).toContain('was not found')

    const blockNoop = await chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-noop',
      input: {
        scope: 'global',
        doc: 'USER.md',
        mode: 'replace',
        content: '全局用户：叫我阿明',
      },
    })
    expect(blockNoop?.block).toBe(true)
    expect(blockNoop?.reason).toContain('unchanged')

    const blockOversize = await chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-oversize',
      input: {
        scope: 'role',
        targetRole: 'partner',
        doc: 'EXAMPLES.md',
        mode: 'replace',
        content: 'A'.repeat(CLOUD_EXAMPLES_MAX_BYTES + 10),
      },
    })
    expect(blockOversize?.block).toBe(true)
    expect(blockOversize?.reason).toContain('exceeds')

    // 全程未弹出任何无效审批卡
    expect(published.filter((ev) => ev.type === 'approval_request')).toHaveLength(0)

    store.close()
  })

  it('requires one-time approval with diff preview, syncs disk/DB/memory, blocks allow-tool persistence, and guards TOCTOU', async () => {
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
      systemPrompt: '你是温和的伴侣。\n喜欢轻松聊天。',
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
    const alwaysAsk = new Set<string>([CLOUD_DOC_UPDATE_TOOL_NAME])
    const builtinAllowed = new Set<string>(
      CLOUD_TOOL_NAMES.filter((name) => !alwaysAsk.has(name))
    )
    const broker = new CloudApprovalBroker({
      store,
      hub: fakeHub,
      logger: silentLogger,
      isBuiltinAllowedTool: (name) => builtinAllowed.has(name),
      isAlwaysAskBuiltinTool: (name) => alwaysAsk.has(name),
      prepareApproval: async ({ toolName, toolCallId, args, roleId }) =>
        toolName === CLOUD_DOC_UPDATE_TOOL_NAME
          ? prepareCloudDocUpdateApproval(deps, guard, { toolCallId, args, roleId })
          : null,
      getMcpToolInfo: () => null,
      isInteractiveTurn: () => interactive,
    })

    const chiefTools = collectTools(deps, CLOUD_DEFAULT_ROLE_ID, guard)
    const chiefHook = attachApprovalHook(broker, CLOUD_DEFAULT_ROLE_ID)

    // 1. 主管家 list 可见全局文档与陪伴角色
    const listed = await chiefTools
      .get(CLOUD_DOC_READ_TOOL_NAME)!
      .execute('tc-list', { list: true })
    expect(listed.content[0]?.text).toContain('AGENTS.md')
    expect(listed.content[0]?.text).toContain('专属伴侣')
    expect(listed.content[0]?.text).toContain('mode=companion')

    // 2. 主管家修改陪伴角色 SOUL.md（patch），即使伪造 allow-tool 也只降级为 allow-once 且绝不写策略表
    const patchArgs = {
      scope: 'role',
      targetRole: 'partner',
      doc: 'SOUL.md',
      mode: 'patch',
      oldText: '喜欢轻松聊天。',
      newText: '喜欢轻松聊天，偶尔开点小玩笑。',
      reason: '用户要求增加轻松幽默感',
    }
    const pendingPatchPromise = chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-patch-soul',
      input: patchArgs,
    })

    const reqEvent1 = await waitForApprovalRequest(published, 0)
    expect(reqEvent1.approval.onceOnly).toBe(true)
    expect(reqEvent1.approval.rawToolName).toContain('专属伴侣')
    expect(reqEvent1.approval.rawToolName).toContain('SOUL.md')
    expect(reqEvent1.approval.argsPreview).toContain('- 喜欢轻松聊天。')
    expect(reqEvent1.approval.argsPreview).toContain('+ 喜欢轻松聊天，偶尔开点小玩笑。')

    // 验证 cloud-ui frameReducer 正确透传 onceOnly: true
    const uiReduced = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'event',
      seq: 1,
      event: reqEvent1,
    })
    expect(uiReduced.state.pendingApprovals[0]?.onceOnly).toBe(true)

    // 模拟伪造 allow-tool 响应
    expect(broker.respond(reqEvent1.approval.requestId, { action: 'allow-tool' })).toBe(true)
    const hookResult1 = await pendingPatchPromise
    expect(hookResult1).toBeUndefined()

    // 验证服务端降级为 allow-once 且未写入策略表
    const resolved1 = published.find(
      (ev) => ev.type === 'approval_resolved' && ev.requestId === reqEvent1.approval.requestId
    )
    expect(resolved1?.type === 'approval_resolved' && resolved1.action).toBe('allow-once')
    expect(store.getToolApprovalPolicy(CLOUD_DOC_UPDATE_TOOL_NAME)).toBeNull()
    expect(broker.resolvePolicy(CLOUD_DOC_UPDATE_TOOL_NAME)).toBe('ask')

    // 执行写入并验证磁盘、DB 与广播同步
    const exec1 = await chiefTools
      .get(CLOUD_DOC_UPDATE_TOOL_NAME)!
      .execute('tc-patch-soul', patchArgs)
    expect(exec1.content[0]?.text).toContain('Updated 专属伴侣')
    expect(await readRoleSoulFromDisk(dir, companionRole.id)).toContain('偶尔开点小玩笑')
    expect(store.getRole(companionRole.id)?.systemPrompt).toContain('偶尔开点小玩笑')
    expect(onRolesChanged).toHaveBeenCalledTimes(1)

    // 3. 修改全局 AGENTS.md（append）必须再次弹审批卡，且标记 destructive=true
    const agentsArgs = {
      scope: 'global',
      doc: 'AGENTS.md',
      mode: 'append',
      content: '- 修改配置前先复述要点',
      reason: '用户新增全局约定',
    }
    const pendingAgentsPromise = chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-append-agents',
      input: agentsArgs,
    })
    const reqEvent2 = await waitForApprovalRequest(published, 1)
    expect(reqEvent2.approval.onceOnly).toBe(true)
    expect(reqEvent2.approval.destructive).toBe(true)
    broker.respond(reqEvent2.approval.requestId, { action: 'allow-once' })
    expect(await pendingAgentsPromise).toBeUndefined()

    await chiefTools.get(CLOUD_DOC_UPDATE_TOOL_NAME)!.execute('tc-append-agents', agentsArgs)
    const updatedAgents = await memoryStore.readDoc('AGENTS.md')
    expect(updatedAgents.content).toContain('修改配置前先复述要点')
    // 下一轮上下文注入立即读到最新内容
    const ctxBlock = await buildMemoryContextBlock(memoryStore, '你好')
    expect(ctxBlock).toContain('修改配置前先复述要点')

    // 4. 用户拒绝修改全局 USER.md：磁盘零改动
    const denyArgs = {
      scope: 'global',
      doc: 'USER.md',
      mode: 'append',
      content: '- 误加条目',
    }
    const pendingDenyPromise = chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-deny-user',
      input: denyArgs,
    })
    const reqEvent3 = await waitForApprovalRequest(published, 2)
    broker.respond(reqEvent3.approval.requestId, { action: 'deny', reason: '这条不对' })
    const denyResult = await pendingDenyPromise
    expect(denyResult?.block).toBe(true)
    expect(denyResult?.reason).toContain('这条不对')
    expect((await memoryStore.readDoc('USER.md')).content).not.toContain('误加条目')

    // 5. 角色专属 USER.md、EXAMPLES.md 与默认角色 SOUL.md 同步落盘且不污染全局 USER.md
    const roleUserArgs = {
      scope: 'role',
      targetRole: 'partner',
      doc: 'USER.md',
      mode: 'replace',
      content: '在伴侣眼里：叫我小宇，晚上 11 点后常失眠。',
    }
    const pRoleUser = chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-role-user',
      input: roleUserArgs,
    })
    const reqEvent4 = await waitForApprovalRequest(published, 3)
    broker.respond(reqEvent4.approval.requestId, { action: 'allow-once' })
    expect(await pRoleUser).toBeUndefined()
    await chiefTools.get(CLOUD_DOC_UPDATE_TOOL_NAME)!.execute('tc-role-user', roleUserArgs)
    expect(await readRoleUserProfileFromDisk(dir, companionRole.id)).toContain('叫我小宇')
    expect((await memoryStore.readDoc('USER.md')).content).not.toContain('叫我小宇')

    const examplesArgs = {
      scope: 'role',
      targetRole: 'partner',
      doc: 'EXAMPLES.md',
      mode: 'replace',
      content: 'User: 累死了\nAssistant: 先瘫一会儿，别硬撑啦。',
    }
    const pExamples = chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-examples',
      input: examplesArgs,
    })
    const reqEvent5 = await waitForApprovalRequest(published, 4)
    broker.respond(reqEvent5.approval.requestId, { action: 'allow-once' })
    expect(await pExamples).toBeUndefined()
    await chiefTools.get(CLOUD_DOC_UPDATE_TOOL_NAME)!.execute('tc-examples', examplesArgs)
    expect(await readRoleExamplesFromDisk(dir, companionRole.id)).toContain('别硬撑啦')

    const defaultSoulArgs = {
      scope: 'role',
      doc: 'SOUL.md',
      mode: 'replace',
      content: '你是沉稳高效的云端主管家。',
    }
    const pDefaultSoul = chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-default-soul',
      input: defaultSoulArgs,
    })
    const reqEventDefaultSoul = await waitForApprovalRequest(published, 5)
    broker.respond(reqEventDefaultSoul.approval.requestId, { action: 'allow-once' })
    expect(await pDefaultSoul).toBeUndefined()
    await chiefTools.get(CLOUD_DOC_UPDATE_TOOL_NAME)!.execute('tc-default-soul', defaultSoulArgs)
    expect(await readRoleSoulFromDisk(dir, CLOUD_DEFAULT_ROLE_ID)).toBe('你是沉稳高效的云端主管家。')
    expect((await memoryStore.readDoc('SOUL.md')).content).toBe('你是沉稳高效的云端主管家。')
    expect(store.getRole(CLOUD_DEFAULT_ROLE_ID)?.systemPrompt).toBe('你是沉稳高效的云端主管家。')

    // 6. TOCTOU 并发防覆盖校验：等待审批期间文件被手动修改，批准后拒绝静默覆盖
    const toctouArgs = {
      scope: 'role',
      targetRole: 'partner',
      doc: 'USER.md',
      mode: 'append',
      content: '追加一条可能冲突的内容',
    }
    const pToctou = chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-toctou',
      input: toctouArgs,
    })
    const reqEvent6 = await waitForApprovalRequest(published, 6)
    // 模拟用户在审批卡打开期间在文档管理器手改了该文件
    await writeRoleUserProfile(dir, companionRole.id, '用户刚刚手工改写的新内容')
    broker.respond(reqEvent6.approval.requestId, { action: 'allow-once' })
    expect(await pToctou).toBeUndefined()
    const conflictRes = await chiefTools
      .get(CLOUD_DOC_UPDATE_TOOL_NAME)!
      .execute('tc-toctou', toctouArgs)
    expect(conflictRes.content[0]?.text).toContain('was modified on disk while waiting for approval')
    expect(await readRoleUserProfileFromDisk(dir, companionRole.id)).toBe('用户刚刚手工改写的新内容')

    // 7. 非交互轮次（定时任务 / 后台唤醒）直接 fail-closed 拦截，绝不弹审批卡
    interactive = false
    const beforeNonInteractiveCount = published.filter((ev) => ev.type === 'approval_request').length
    const nonInteractiveBlocked = await chiefHook({
      toolName: CLOUD_DOC_UPDATE_TOOL_NAME,
      toolCallId: 'tc-non-interactive',
      input: {
        scope: 'global',
        doc: 'USER.md',
        mode: 'append',
        content: '定时任务试图改档案',
      },
    })
    expect(nonInteractiveBlocked?.block).toBe(true)
    expect(nonInteractiveBlocked?.reason).toContain('interactive user approval')
    expect(published.filter((ev) => ev.type === 'approval_request')).toHaveLength(
      beforeNonInteractiveCount
    )

    store.close()
  })
})
