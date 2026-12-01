/**
 * 云端 UI P0–P1 回归测试（jsdom）：
 * - CloudMcpManager：点击「测试连接」后发现的工具仍展示审批策略下拉框并可修改
 * - CloudMemoryManager：SOUL.md 提示当前角色归属、保存透传 roleId、梦境支持范围切换
 * - CloudSubtaskManager：展示发起角色标签、按角色筛选、点击知识库徽章跳转
 * - CloudView：按角色隔离草稿输入、配对页「测试连接」反馈、pendingModal='subtasks' 自动弹窗
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  CloudMcpManager,
  CloudMemoryManager,
  CloudSubtaskManager,
  type CloudRoleSummaryRow,
  type CloudSubagentRunRow,
} from '@pi-workbench/cloud-ui'
import type { McpServerStatus } from 'pi-bridge/mcp'
import { CloudView } from '../../src/components/cloud/CloudView'
import { useCloudStore } from '../../src/store/cloudStore'
import { api } from '../../src/api'

const sampleRoles: CloudRoleSummaryRow[] = [
  {
    id: 'default',
    slug: 'default',
    name: '默认助手',
    description: '总控',
    avatar: 'sparkles',
    isDefault: true,
    archived: false,
    sortOrder: 0,
    modelId: null,
    thinkingLevel: null,
    memoryPolicy: 'global_plus_role',
    knowledgeTags: [],
    unreadCount: 0,
    status: 'idle',
    canStopReply: false,
    createdAt: 1,
    updatedAt: 1,
    capabilities: {
      webSearch: true,
      knowledgeRead: true,
      knowledgeWrite: true,
      memoryReadWrite: true,
      schedules: true,
      desktopDispatch: true,
      subagents: true,
      mcpMode: 'all',
      allowAsSubagent: false,
    },
  },
  {
    id: 'coder',
    slug: 'coder',
    name: '架构师',
    description: '专精代码',
    avatar: 'code',
    isDefault: false,
    archived: false,
    sortOrder: 1,
    modelId: null,
    thinkingLevel: null,
    memoryPolicy: 'global_plus_role',
    knowledgeTags: [],
    unreadCount: 0,
    status: 'idle',
    canStopReply: false,
    createdAt: 1,
    updatedAt: 1,
    capabilities: {
      webSearch: true,
      knowledgeRead: true,
      knowledgeWrite: true,
      memoryReadWrite: true,
      schedules: true,
      desktopDispatch: true,
      subagents: true,
      mcpMode: 'all',
      allowAsSubagent: true,
    },
  },
]

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('CloudMcpManager / CloudMemoryManager / CloudSubtaskManager P0–P1 UX', () => {
  it('renders approval policy selector in TestResultBanner after testing MCP connection', async () => {
    const onSetToolPolicy = vi.fn(async () => ({ ok: true }))
    const server: McpServerStatus = {
      id: 'gcal',
      name: 'Google Calendar',
      transport: 'http',
      enabled: true,
      source: 'cloud',
      url: 'https://mcp.example.com',
      state: 'connected',
      tools: [],
    }

    render(
      <CloudMcpManager
        language="zh"
        servers={[server]}
        toolPolicies={[]}
        onSetToolPolicy={onSetToolPolicy}
        onRefresh={vi.fn(async () => undefined)}
        onSave={vi.fn(async () => ({ ok: true }))}
        onToggle={vi.fn(async () => ({ ok: true }))}
        onDelete={vi.fn(async () => ({ ok: true }))}
        onTest={vi.fn(async () => ({
          ok: true,
          latencyMs: 25,
          tools: [
            {
              serverId: 'gcal',
              serverName: 'Google Calendar',
              name: 'create_event',
              qualifiedName: 'mcp__gcal__create_event',
              readOnly: false,
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }))}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    const policySelect = await screen.findByLabelText('create_event policy')
    fireEvent.change(policySelect, { target: { value: 'allow' } })
    await waitFor(() => {
      expect(onSetToolPolicy).toHaveBeenCalledWith('mcp__gcal__create_event', 'allow')
    })
  })

  it('shows active role on SOUL.md, forwards roleId on save, and supports dream scope selector', async () => {
    const onSaveDoc = vi.fn(async () => ({ ok: true }))
    const onRunDream = vi.fn(async () => ({ ok: true, summary: 'done' }))

    render(
      <CloudMemoryManager
        memories={[]}
        docs={[{ name: 'SOUL.md', content: 'Be crisp', exists: true, updatedAt: Date.now() }]}
        dreams={[]}
        docDrafts={{}}
        roles={sampleRoles}
        activeRoleId="coder"
        language="zh"
        layout="cards"
        onDocDraftChange={vi.fn()}
        onRefresh={vi.fn(async () => undefined)}
        onAddMemory={vi.fn(async () => ({ ok: true }))}
        onUpdateMemory={vi.fn(async () => ({ ok: true }))}
        onDeleteMemory={vi.fn(async () => ({ ok: true }))}
        onSaveDoc={onSaveDoc}
        onRunDream={onRunDream}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'SOUL.md' }))
    expect(screen.getByText(/当前编辑角色「架构师」的人格/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保存文档' }))
    await waitFor(() => {
      expect(onSaveDoc).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'SOUL.md', roleId: 'coder' })
      )
    })

    // Select dream scope = current role and trigger dream
    const dreamScopeSelect = screen.getByDisplayValue('整理全部角色')
    fireEvent.change(dreamScopeSelect, { target: { value: 'current' } })
    fireEvent.click(screen.getByRole('button', { name: '立即整理（梦境）' }))
    await waitFor(() => {
      expect(onRunDream).toHaveBeenCalledWith('coder')
    })
  })

  it('filters subtasks by role and invokes onOpenKnowledgeDoc when clicking archived report badge', () => {
    const onOpenKnowledgeDoc = vi.fn()
    const runs: CloudSubagentRunRow[] = [
      {
        id: 'run-1',
        title: '调研框架 A',
        status: 'completed',
        callerRoleId: 'coder',
        targetRoleId: 'coder',
        targetRoleName: '架构师',
        toolCallsCount: 2,
        createdAt: Date.now() - 5000,
        startedAt: Date.now() - 5000,
        finishedAt: Date.now(),
        knowledgeDocId: 'kb-doc-42',
      },
      {
        id: 'run-2',
        title: '默认任务 B',
        status: 'completed',
        callerRoleId: 'default',
        toolCallsCount: 1,
        createdAt: Date.now() - 4000,
        startedAt: Date.now() - 4000,
        finishedAt: Date.now(),
      },
    ]

    render(
      <CloudSubtaskManager
        runs={runs}
        roles={sampleRoles}
        language="zh"
        onRefresh={vi.fn()}
        onCancel={vi.fn()}
        onOpenKnowledgeDoc={onOpenKnowledgeDoc}
      />
    )

    expect(screen.getByText('调研框架 A')).toBeTruthy()
    expect(screen.getByText('默认任务 B')).toBeTruthy()
    expect(screen.getByText('发起：架构师')).toBeTruthy()

    // Filter to coder only
    const filterSelect = screen.getByDisplayValue('全部角色')
    fireEvent.change(filterSelect, { target: { value: 'coder' } })
    expect(screen.getByText('调研框架 A')).toBeTruthy()
    expect(screen.queryByText('默认任务 B')).toBeNull()

    // Click archived knowledge badge
    fireEvent.click(screen.getByRole('button', { name: '已归档知识库' }))
    expect(onOpenKnowledgeDoc).toHaveBeenCalledWith('kb-doc-42')
  })
})

describe('Desktop CloudView P0–P1 isolation & pairing UX', () => {
  it('isolates chat drafts per role and opens subtasks modal from pendingModal', async () => {
    vi.spyOn(api, 'cloudLinkStatus').mockResolvedValue({
      success: true,
      link: {
        linked: true,
        baseUrl: 'https://cloud.example.com',
        deviceId: 'dev-1',
        deviceName: 'Win',
      },
      state: { status: 'online', pending: 0 },
    })
    vi.spyOn(api, 'cloudRolesList').mockResolvedValue({
      success: true,
      roles: sampleRoles.map((r) => ({ ...r, systemPrompt: '' })),
      templates: [],
    })
    vi.spyOn(api, 'cloudSessionStatus').mockResolvedValue({ success: true })
    vi.spyOn(api, 'cloudSessionHistory').mockResolvedValue({
      success: true,
      page: { total: 0, messages: [], hasMore: false, nextBefore: null },
    })
    vi.spyOn(api, 'cloudSubtasksList').mockResolvedValue({ success: true, runs: [] })

    useCloudStore.setState({
      link: { linked: true, baseUrl: 'https://cloud.example.com', deviceId: 'dev-1', deviceName: 'Win' },
      deviceState: { status: 'online', pending: 0 },
      clientState: { status: 'open', lastSeq: 0 },
      initialized: true,
      error: null,
      pendingModal: null,
      roles: sampleRoles,
      activeRoleId: 'default',
      roleChats: {
        default: { messages: [], loadedHistory: true, agentStatus: 'idle', canStopReply: false },
        coder: { messages: [], loadedHistory: true, agentStatus: 'idle', canStopReply: false },
      },
      messages: [],
      tasks: [],
      units: [],
      devices: [],
      authorizations: [],
      pendingApprovals: [],
      subagentRuns: [],
      notices: [],
      init: vi.fn(async () => undefined),
    })

    render(<CloudView onBackHome={vi.fn()} />)

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'Draft for default role' } })
    expect(textarea.value).toBe('Draft for default role')

    // Switch to coder role via sidebar
    const coderButtons = screen.getAllByText('架构师')
    fireEvent.click(coderButtons[0])
    await waitFor(() => {
      expect(useCloudStore.getState().activeRoleId).toBe('coder')
    })
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Draft for coder' } })

    // Switch back to default -> original draft preserved
    const defaultButtons = screen.getAllByText('默认助手')
    fireEvent.click(defaultButtons[0])
    await waitFor(() => {
      expect(useCloudStore.getState().activeRoleId).toBe('default')
    })
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Draft for default role')

    // Trigger pendingModal = 'subtasks' -> opens subtasks modal & clears flag
    useCloudStore.getState().requestOpenModal('subtasks')
    await waitFor(() => {
      expect(useCloudStore.getState().pendingModal).toBeNull()
      expect(screen.getByRole('dialog')).toBeTruthy()
    })
  })

  it('tests cloud server connectivity in PairingPane', async () => {
    const testSpy = vi.spyOn(api, 'cloudTestConnection').mockResolvedValue({
      success: true,
      version: '0.12.3',
      ready: true,
      latencyMs: 42,
    })

    useCloudStore.setState({
      link: { linked: false },
      deviceState: { status: 'unlinked', pending: 0 },
      clientState: { status: 'closed' },
      initialized: true,
      error: null,
      init: vi.fn(async () => undefined),
    })

    render(<CloudView onBackHome={vi.fn()} />)
    fireEvent.change(screen.getByPlaceholderText('https://cloud.example.com'), {
      target: { value: 'https://cloud.example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))

    await waitFor(() => {
      expect(testSpy).toHaveBeenCalledWith('https://cloud.example.com')
      expect(screen.getByText(/42ms.*v0\.12\.3/)).toBeTruthy()
    })
  })
})
