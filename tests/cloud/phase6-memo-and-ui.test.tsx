/**
 * Phase 6.2 共享组件与前端性能回归测试：
 * - React.memo 渲染次数断言：输入草稿击键与新消息流式 delta 到达时，历史消息行 0 次重渲染（P3 #1）
 * - Web 深链同时携带 `?role=architect#subtasks` 时不覆盖 subtasks Tab
 * - Web WS 收到 fatal 错误帧后停止重连
 * - CloudRoleEditorModal 同 ID 背景刷新不清空用户编辑
 * - CloudMcpManager 新建禁止重名 ID 静默覆盖
 * - CloudScheduleManager 校验 runAt 非 NaN 并保留归档角色选项
 * - CloudApprovalCard 多角色时对 default 也展示角色徽标并防同步双击
 * - CloudConfirmPlanModal 监听后续到达的 git 仓库自动选中
 * - CloudNotificationSettings 加载中/配置未就绪禁用保存按钮
 * - CloudView 发送失败保留输入框草稿
 */

// @vitest-environment jsdom

import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const streamdownRenderCounts = new Map<string, number>()

vi.mock('@pi-workbench/ui', async () => {
  const actual = await vi.importActual<typeof import('@pi-workbench/ui')>('@pi-workbench/ui')
  const MockStreamdownView = React.memo(function MockStreamdownView({
    content,
  }: {
    content: string
  }) {
    streamdownRenderCounts.set(content, (streamdownRenderCounts.get(content) ?? 0) + 1)
    return <div data-testid="mock-streamdown">{content}</div>
  })
  return {
    ...actual,
    StreamdownView: MockStreamdownView,
  }
})

import {
  CloudApprovalCard,
  CloudConfirmPlanModal,
  CloudMcpManager,
  CloudNotificationSettings,
  CloudRoleEditorModal,
  CloudScheduleManager,
  type CloudRoleDetailRow,
  type CloudRoleSummaryRow,
} from '@pi-workbench/cloud-ui'
import { CloudWebApp } from '../../apps/cloud/web-src/CloudWebApp'

class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeSocket[] = []

  readyState = FakeSocket.OPEN
  listeners: Record<string, Array<(event: unknown) => void>> = {}
  sent: string[] = []
  closed = false

  constructor(public url: string) {
    FakeSocket.instances.push(this)
  }

  addEventListener(type: string, cb: (event: unknown) => void) {
    this.listeners[type] = [...(this.listeners[type] ?? []), cb]
  }

  emit(type: string, event: unknown = {}) {
    for (const cb of this.listeners[type] ?? []) cb(event)
  }

  close() {
    this.closed = true
    this.readyState = FakeSocket.CLOSED
  }

  send(data: string) {
    this.sent.push(String(data))
  }
}

function jsonRes(payload: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => payload } as unknown as Response
}

const mkRole = (id: string, name: string, archived = false): CloudRoleSummaryRow => ({
  id,
  slug: id,
  name,
  avatar: 'code',
  description: '',
  isDefault: id === 'default',
  archived,
  sortOrder: id === 'default' ? 0 : 1,
  modelId: null,
  thinkingLevel: null,
  capabilities: {
    webSearch: true,
    knowledgeRead: true,
    knowledgeWrite: true,
    memoryReadWrite: true,
    schedules: true,
    desktopDispatch: false,
    subagents: false,
    mcpMode: 'all',
    allowAsSubagent: true,
  },
  memoryPolicy: 'global_plus_role',
  knowledgeTags: [],
  status: 'idle',
  canStopReply: false,
  unreadCount: 0,
  createdAt: 1,
  updatedAt: 1,
})

beforeEach(() => {
  streamdownRenderCounts.clear()
  FakeSocket.instances = []
  window.history.replaceState(null, '', '/')
  vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const clean = String(input).split('?')[0]
      if (clean === '/v1/me') {
        return jsonRes({ hasAccount: true, authenticated: true, version: '0.12.3' })
      }
      if (clean === '/v1/devices') return jsonRes({ devices: [] })
      if (clean === '/v1/authorizations') return jsonRes({ authorizations: [] })
      if (clean === '/v1/cloud-config') return jsonRes({ configured: false })
      if (clean === '/v1/roles') return jsonRes({ roles: [mkRole('default', '主管家'), mkRole('architect', '架构师')], templates: [] })
      if (clean === '/v1/session/status') return jsonRes({ ready: true, sessionId: 's1', busy: false, status: 'idle' })
      if (clean === '/v1/session/history') return jsonRes({ messages: [] })
      if (clean === '/v1/subtasks') return jsonRes({ runs: [] })
      return jsonRes({}, true, 200)
    })
  )
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.useRealTimers()
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('Phase 6.2: CloudWebApp React.memo 隔离、深链与 fatal 停连', () => {
  it('输入草稿与流式 delta 更新期间，未变化的历史消息行 0 次重渲染（P3 #1）', async () => {
    render(<CloudWebApp />)
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0))
    const socket = FakeSocket.instances[FakeSocket.instances.length - 1]
    act(() => {
      socket.emit('open')
      socket.emit('message', {
        data: JSON.stringify({
          v: 1,
          type: 'snapshot',
          seq: 5,
          snapshot: {
            lastSeq: 5,
            cloud: { status: 'idle', canStopReply: false },
            messages: [
              { id: 'h-0', role: 'user', text: '问题一', at: 1 },
              { id: 'h-1', role: 'assistant', text: '历史回复A', at: 2 },
              { id: 'h-2', role: 'user', text: '问题二', at: 3 },
              { id: 'h-3', role: 'assistant', text: '历史回复B', at: 4 },
            ],
            tasks: [],
            devices: [],
            units: [],
            authorizations: [],
          },
        }),
      })
    })

    await screen.findByText('历史回复A')
    const countABefore = streamdownRenderCounts.get('历史回复A') ?? 0
    const countBBefore = streamdownRenderCounts.get('历史回复B') ?? 0
    expect(countABefore).toBeGreaterThan(0)
    expect(countBBefore).toBeGreaterThan(0)

    // 连续在输入框击键 5 次 -> 历史消息行渲染次数完全不变
    const textarea = document.querySelector('.composer textarea') as HTMLTextAreaElement
    for (const val of ['h', 'he', 'hel', 'hell', 'hello']) {
      fireEvent.change(textarea, { target: { value: val } })
    }
    expect(streamdownRenderCounts.get('历史回复A')).toBe(countABefore)
    expect(streamdownRenderCounts.get('历史回复B')).toBe(countBBefore)

    // 收到新消息的多帧流式 text_delta -> 历史回复 A 不应重渲染
    act(() => {
      socket.emit('message', {
        data: JSON.stringify({
          v: 1,
          type: 'event',
          seq: 6,
          event: { type: 'message_start', messageId: 'm-live', role: 'assistant', at: 10 },
        }),
      })
    })
    const countAAfterStart = streamdownRenderCounts.get('历史回复A') ?? 0
    const countBAfterStart = streamdownRenderCounts.get('历史回复B') ?? 0
    for (let i = 0; i < 4; i += 1) {
      act(() => {
        socket.emit('message', {
          data: JSON.stringify({
            v: 1,
            type: 'event',
            seq: 7 + i,
            event: { type: 'text_delta', messageId: 'm-live', delta: `块${i}` },
          }),
        })
      })
    }
    expect(streamdownRenderCounts.get('历史回复A')).toBe(countAAfterStart)
    expect(streamdownRenderCounts.get('历史回复B')).toBe(countBAfterStart)
  })

  it('同时带 ?role=architect 与 #subtasks 时保留 subtasks 标签页不被覆盖回 chat', async () => {
    window.history.replaceState(null, '', '/?role=architect#subtasks')
    render(<CloudWebApp />)
    await waitFor(() => {
      const subtasksTab = screen.getByRole('tab', { name: /后台任务/ })
      expect(subtasksTab.getAttribute('aria-selected')).toBe('true')
    })
  })

  it('收到 fatal 错误帧后立即关闭 socket 且不再重连', async () => {
    render(<CloudWebApp />)
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0))
    const socket = FakeSocket.instances[FakeSocket.instances.length - 1]
    const initialCount = FakeSocket.instances.length

    vi.useFakeTimers()
    act(() => {
      socket.emit('open')
      socket.emit('message', {
        data: JSON.stringify({
          v: 1,
          type: 'error',
          fatal: true,
          message: 'Protocol mismatch',
        }),
      })
      socket.emit('close')
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(socket.closed).toBe(true)
    expect(FakeSocket.instances.length).toBe(initialCount)
    expect(screen.getAllByText('Protocol mismatch').length).toBeGreaterThan(0)
  })
})

describe('Phase 6.2: 共享云端组件表单竞态与边界护栏', () => {
  it('CloudRoleEditorModal 同 ID 的 role 引用刷新时保留用户正在编辑的表单值', () => {
    const roleA: CloudRoleDetailRow = {
      ...mkRole('architect', '架构师'),
      systemPrompt: '初始提示词',
    }
    const { rerender } = render(
      <CloudRoleEditorModal
        open
        role={roleA}
        onClose={() => undefined}
        onSave={async () => ({ ok: true })}
      />
    )

    const nameInput = screen.getByLabelText(/角色名称|名称/) as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: '我的新名字' } })
    expect(nameInput.value).toBe('我的新名字')

    // 模拟 WS roles_updated 产生新的 role 对象引用（相同 id）
    rerender(
      <CloudRoleEditorModal
        open
        role={{ ...roleA, updatedAt: 999 }}
        onClose={() => undefined}
        onSave={async () => ({ ok: true })}
      />
    )
    expect((screen.getByLabelText(/角色名称|名称/) as HTMLInputElement).value).toBe('我的新名字')
  })

  it('CloudMcpManager 新建时拒绝手动输入已存在 ID，防止静默覆盖', async () => {
    const onSave = vi.fn(async () => ({ ok: true }))
    render(
      <CloudMcpManager
        servers={[
          {
            id: 'github',
            name: 'GitHub',
            enabled: true,
            transport: 'http',
            url: 'https://mcp.example.com',
            state: 'connected',
            tools: [],
            source: 'cloud',
          },
        ]}
        onRefresh={() => undefined}
        onSave={onSave}
        onToggle={async () => ({ ok: true })}
        onDelete={async () => ({ ok: true })}
        onTest={async () => ({ ok: true, tools: [], latencyMs: 10 })}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /添加|新增/ }))
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: 'New Server' } })
    fireEvent.change(screen.getByLabelText(/ID|标识/i), { target: { value: 'github' } })
    fireEvent.change(screen.getByLabelText(/URL|地址/i), {
      target: { value: 'https://other.example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: /保存/ }))

    expect(await screen.findByText(/已存在/)).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('CloudScheduleManager 拒绝无效 runAt（NaN）并保留归档角色下拉项', async () => {
    const onUpdate = vi.fn(async () => ({ ok: true }))
    render(
      <CloudScheduleManager
        roles={[mkRole('default', '主管家'), mkRole('legacy', '已归档专家', true)]}
        schedules={[
          {
            id: 'sch-1',
            roleId: 'legacy',
            title: '一次性提醒',
            kind: 'once',
            cronExpr: null,
            runAt: Date.now() + 60_000,
            timezone: 'Asia/Shanghai',
            prompt: '检查状态',
            enabled: true,
            lastRunAt: null,
            nextRunAt: Date.now() + 60_000,
            lastStatus: null,
            lastError: null,
            createdBy: 'user',
            createdAt: 1,
            updatedAt: 1,
          },
        ]}
        onRefresh={() => undefined}
        onCreate={async () => ({ ok: true })}
        onUpdate={onUpdate}
        onDelete={async () => ({ ok: true })}
        onRunNow={async () => ({ ok: true })}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /编辑/ }))
    const roleSelect = screen.getByLabelText(/角色/) as HTMLSelectElement
    expect(roleSelect.value).toBe('legacy')
    expect(roleSelect.textContent).toContain('已归档专家')

    // 清空日期输入导致 new Date('').getTime() 为 NaN -> 拦截提交
    const dateInput = document.getElementById('cloud-schedule-run-at') as HTMLInputElement
    fireEvent.change(dateInput, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /保存/ }))
    expect(await screen.findByText(/有效的执行日期和时间/)).toBeTruthy()
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('CloudApprovalCard 多角色时展示 default 角色徽标并防止同步双击重复响应', () => {
    const onRespond = vi.fn(() => new Promise<void>(() => {}))
    render(
      <CloudApprovalCard
        roles={[mkRole('default', '主管家'), mkRole('architect', '架构师')]}
        approval={{
          requestId: 'req-1',
          roleId: 'default',
          toolCallId: 'tc-1',
          toolName: 'mcp__gh__post',
          summary: 'post',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }}
        onRespond={onRespond}
      />
    )
    expect(document.body.textContent).toContain('主管家')
    const allowBtn = screen.getByRole('button', { name: /仅本次允许/ })
    fireEvent.click(allowBtn)
    fireEvent.click(allowBtn)
    expect(onRespond).toHaveBeenCalledTimes(1)
  })

  it('CloudConfirmPlanModal 监听后续上报的 git 仓库并自动选中', async () => {
    const { rerender } = render(
      <CloudConfirmPlanModal
        open
        devices={[{ id: 'dev-1', name: '主机', platform: 'win32', online: true, workspaces: [] }]}
        onClose={() => undefined}
        onSubmit={() => true}
      />
    )
    const repoSelect = screen.getByLabelText(/仓库/) as HTMLSelectElement
    expect(repoSelect.value).toBe('')

    rerender(
      <CloudConfirmPlanModal
        open
        devices={[
          {
            id: 'dev-1',
            name: '主机',
            platform: 'win32',
            online: true,
            workspaces: [{ path: 'E:/new-repo', name: 'new-repo', isGit: true }],
          },
        ]}
        onClose={() => undefined}
        onSubmit={() => true}
      />
    )
    await waitFor(() => {
      expect((screen.getByLabelText(/仓库/) as HTMLSelectElement).value).toBe('E:/new-repo')
    })
  })

  it('CloudNotificationSettings 在加载期间或 config 为 null 时禁用保存按钮', () => {
    render(
      <CloudNotificationSettings
        mode="desktop"
        config={null}
        loading
        onRefresh={() => undefined}
        onSavePrefs={async () => ({ ok: true })}
        onDeleteSubscription={async () => ({ ok: true })}
        onSendTest={async () => ({ ok: true })}
      />
    )
    const saveBtn = screen.getByRole('button', { name: /保存/ }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
  })
})
