/**
 * Personal Agent P0 共享 UI 组件渲染与交互测试（jsdom + Testing Library）：
 * - `CloudApprovalCard`：普通/高危危险标识、参数预览、允许一次 / 始终允许此工具 / 带原因拒绝、中英文切换
 * - `CloudSubtaskStrip` & `CloudSubtaskManager`：运行条显示/隐藏/停止/跳转、任务列表多状态、知识库归档角标、按需加载完整报告展开与收起
 * - `CloudMcpManager`：单工具审批策略下拉（默认 / 允许 / 每次询问 / 禁止）与回调联动
 * - `CloudScheduleManager`：后台子任务模式角标显示、新建与编辑选择 `executionMode: 'subagent'`
 */

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CloudApprovalCard,
  CloudMcpManager,
  CloudScheduleManager,
  CloudSubtaskManager,
  CloudSubtaskStrip,
  type CloudPendingApprovalRow,
  type CloudScheduleItem,
  type CloudSubagentRunRow,
} from '@pi-workbench/cloud-ui'
import type { McpServerStatus } from 'pi-bridge/mcp'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('CloudApprovalCard (P0-1)', () => {
  const destructiveApproval: CloudPendingApprovalRow = {
    requestId: 'cappr-dest-1',
    toolCallId: 'tc-1',
    toolName: 'mcp__gcal__delete_event',
    serverName: 'Google Calendar',
    rawToolName: 'delete_event',
    destructive: true,
    summary: 'Delete calendar event evt-42',
    argsPreview: '{"eventId":"evt-42"}',
    createdAt: Date.now() - 2_000,
    expiresAt: Date.now() + 240_000,
  }

  it('renders destructive badge, server name, args preview, and dispatches deny with custom reason', async () => {
    const onRespond = vi.fn(async () => undefined)
    render(
      <CloudApprovalCard approval={destructiveApproval} language="zh" onRespond={onRespond} />
    )

    expect(screen.getByText('Google Calendar')).toBeTruthy()
    expect(screen.getByText('高危写操作')).toBeTruthy()
    expect(screen.getByText('delete_event')).toBeTruthy()
    expect(screen.getByText('{"eventId":"evt-42"}')).toBeTruthy()

    const reasonInput = screen.getByPlaceholderText('可选：补充拒绝原因，引导 Agent 调整方案…')
    fireEvent.change(reasonInput, { target: { value: '不要删这个会议' } })
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))

    await waitFor(() => {
      expect(onRespond).toHaveBeenCalledWith('cappr-dest-1', 'deny', '不要删这个会议')
    })
  })

  it('dispatches allow-once and allow-tool actions and supports English locale', async () => {
    const onRespond = vi.fn(async () => undefined)
    const normalApproval: CloudPendingApprovalRow = {
      ...destructiveApproval,
      requestId: 'cappr-normal-1',
      rawToolName: 'create_event',
      toolName: 'mcp__gcal__create_event',
      destructive: false,
    }

    render(<CloudApprovalCard approval={normalApproval} language="en" onRespond={onRespond} />)

    expect(screen.queryByText('Destructive')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    await waitFor(() => {
      expect(onRespond).toHaveBeenCalledWith('cappr-normal-1', 'allow-once', undefined)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Always trust tool' }))
    await waitFor(() => {
      expect(onRespond).toHaveBeenCalledWith('cappr-normal-1', 'allow-tool', undefined)
    })
  })
})

describe('CloudSubtaskStrip & CloudSubtaskManager (P0-2)', () => {
  const runningRun: CloudSubagentRunRow = {
    id: 'sub-run-1',
    title: 'SQLite FTS5 Benchmark',
    status: 'running',
    currentTool: 'web_search',
    toolCallsCount: 2,
    createdAt: Date.now() - 12_000,
    startedAt: Date.now() - 10_000,
  }

  const completedRun: CloudSubagentRunRow = {
    id: 'sub-done-2',
    title: 'MCP Ecosystem Report',
    status: 'completed',
    turnsCount: 3,
    toolCallsCount: 5,
    steps: [
      {
        toolName: 'web_search',
        argsPreview: 'MCP protocol spec',
        status: 'done',
        durationMs: 1200,
        startedAt: Date.now() - 50_000,
      },
      {
        toolName: 'fetch_content',
        argsPreview: 'https://modelcontextprotocol.io',
        status: 'done',
        durationMs: 1800,
        startedAt: Date.now() - 40_000,
      },
    ],
    summary: 'Short summary snippet.',
    knowledgeDocId: 'kb-doc-99',
    createdAt: Date.now() - 60_000,
    startedAt: Date.now() - 55_000,
    finishedAt: Date.now() - 5_000,
  }

  it('CloudSubtaskStrip hides when idle and triggers stop / view-all when running', async () => {
    const onCancel = vi.fn(async () => undefined)
    const onOpenPanel = vi.fn()

    const { rerender } = render(
      <CloudSubtaskStrip
        runs={[completedRun]}
        language="zh"
        onCancel={onCancel}
        onOpenPanel={onOpenPanel}
      />
    )
    expect(screen.queryByText('SQLite FTS5 Benchmark')).toBeNull()

    rerender(
      <CloudSubtaskStrip
        runs={[runningRun, completedRun]}
        language="zh"
        onCancel={onCancel}
        onOpenPanel={onOpenPanel}
      />
    )
    expect(screen.getByText('SQLite FTS5 Benchmark')).toBeTruthy()
    expect(screen.getByText('web_search')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith('sub-run-1'))

    fireEvent.click(screen.getByRole('button', { name: '查看全部' }))
    expect(onOpenPanel).toHaveBeenCalledTimes(1)
  })

  it('CloudSubtaskManager renders empty state, stops running tasks, and lazily loads & toggles full reports', async () => {
    const onRefresh = vi.fn(async () => undefined)
    const onCancel = vi.fn(async () => undefined)
    const onLoadFullReport = vi.fn(async (id: string) => ({
      ...completedRun,
      id,
      report: 'FULL_ARCHIVED_REPORT_CONTENT_XYZ',
    }))

    const { rerender } = render(
      <CloudSubtaskManager
        runs={[]}
        language="zh"
        onRefresh={onRefresh}
        onCancel={onCancel}
        onLoadFullReport={onLoadFullReport}
      />
    )
    expect(screen.getByText('暂无后台任务记录')).toBeTruthy()

    rerender(
      <CloudSubtaskManager
        runs={[runningRun, completedRun]}
        language="zh"
        onRefresh={onRefresh}
        onCancel={onCancel}
        onLoadFullReport={onLoadFullReport}
      />
    )

    expect(screen.getByText('SQLite FTS5 Benchmark')).toBeTruthy()
    expect(screen.getByText('MCP Ecosystem Report')).toBeTruthy()
    expect(screen.getByText('3 轮')).toBeTruthy()
    expect(screen.getByText('已归档知识库')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith('sub-run-1'))

    fireEvent.click(screen.getByRole('button', { name: '查看报告' }))
    await waitFor(() => expect(onLoadFullReport).toHaveBeenCalledWith('sub-done-2'))
    await waitFor(() => {
      expect(screen.getByText('执行轨迹（2 步）')).toBeTruthy()
      expect(screen.getByText('MCP protocol spec')).toBeTruthy()
      expect(screen.getByText(/FULL_ARCHIVED_REPORT_CONTENT_XYZ/)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: '收起报告' }))
    expect(screen.queryByText(/FULL_ARCHIVED_REPORT_CONTENT_XYZ/)).toBeNull()
  })
})

describe('CloudMcpManager per-tool approval policy controls (P0-1)', () => {
  it('allows changing a write MCP tool policy and resetting back to default', async () => {
    const onSetToolPolicy = vi.fn(async () => ({ ok: true }))
    const onDeleteToolPolicy = vi.fn(async () => ({ ok: true }))
    const servers: McpServerStatus[] = [
      {
        id: 'gmail',
        name: 'Gmail MCP',
        transport: 'http',
        enabled: true,
        source: 'cloud',
        url: 'https://mcp.gmail.example.com',
        state: 'connected',
        tools: [
          {
            serverId: 'gmail',
            serverName: 'Gmail MCP',
            name: 'list_messages',
            qualifiedName: 'mcp__gmail__list_messages',
            readOnly: true,
            inputSchema: { type: 'object', properties: {} },
          },
          {
            serverId: 'gmail',
            serverName: 'Gmail MCP',
            name: 'send_email',
            qualifiedName: 'mcp__gmail__send_email',
            readOnly: false,
            destructive: true,
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    ]

    render(
      <CloudMcpManager
        servers={servers}
        language="zh"
        toolPolicies={[
          { toolName: 'mcp__gmail__send_email', policy: 'ask', updatedAt: Date.now() },
        ]}
        onSetToolPolicy={onSetToolPolicy}
        onDeleteToolPolicy={onDeleteToolPolicy}
        onRefresh={vi.fn()}
        onSave={vi.fn(async () => ({ ok: true }))}
        onToggle={vi.fn(async () => ({ ok: true }))}
        onDelete={vi.fn(async () => ({ ok: true }))}
        onTest={vi.fn(async () => ({ ok: true, tools: [], latencyMs: 10 }))}
      />
    )

    expect(screen.getByText('已发现工具（2）')).toBeTruthy()

    const policySelect = screen.getByLabelText('send_email policy') as HTMLSelectElement
    expect(policySelect.value).toBe('ask')

    fireEvent.change(policySelect, { target: { value: 'allow' } })
    await waitFor(() => {
      expect(onSetToolPolicy).toHaveBeenCalledWith('mcp__gmail__send_email', 'allow')
    })

    fireEvent.change(policySelect, { target: { value: 'default' } })
    await waitFor(() => {
      expect(onDeleteToolPolicy).toHaveBeenCalledWith('mcp__gmail__send_email')
    })
  })
})

describe('CloudScheduleManager executionMode=subagent UI (P0-2)', () => {
  it('displays subagent badge and submits executionMode=subagent when creating a schedule', async () => {
    const onCreate = vi.fn(async () => ({ ok: true }))
    const existing: CloudScheduleItem[] = [
      {
        id: 'sch-1',
        title: 'Daily AI Brief',
        kind: 'cron',
        cronExpr: '0 9 * * *',
        runAt: null,
        timezone: 'Asia/Shanghai',
        prompt: 'Summarize AI releases',
        executionMode: 'subagent',
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        lastStatus: null,
        lastError: null,
        createdBy: 'user',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]

    render(
      <CloudScheduleManager
        schedules={existing}
        language="zh"
        onRefresh={vi.fn()}
        onCreate={onCreate}
        onUpdate={vi.fn(async () => ({ ok: true }))}
        onDelete={vi.fn(async () => ({ ok: true }))}
        onRunNow={vi.fn(async () => ({ ok: true }))}
      />
    )

    // 列表展示后台研究角标
    expect(screen.getByText('后台研究')).toBeTruthy()

    // 点击新建并选择后台子任务执行模式
    fireEvent.click(screen.getByRole('button', { name: '新建定时任务' }))
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '每周论文汇总' } })
    fireEvent.change(screen.getByLabelText('执行指令'), {
      target: { value: '汇总本周数据库论文' },
    })
    fireEvent.change(screen.getByLabelText('执行方式'), { target: { value: 'subagent' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '每周论文汇总',
          prompt: '汇总本周数据库论文',
          executionMode: 'subagent',
        })
      )
    })
  })
})
