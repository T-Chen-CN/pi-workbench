/**
 * Multi-Role Personal Agent 共享 UI 组件测试（jsdom + Testing Library）：
 * - `CloudRoleSidebar` & `CloudRoleMobileBar`：角色列表、未读徽章、归档折叠、切换与编辑回调
 * - `CloudRoleEditorModal`：套用快速模板、能力权限与 MCP 范围切换、创建/编辑保存、删除与级联删除记忆
 * - `CloudApprovalCard` & `CloudMemoryManager`：来源角色徽章与分层记忆作用域筛选
 */

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CloudApprovalCard,
  CloudMemoryManager,
  CloudRoleEditorModal,
  CloudRoleMobileBar,
  CloudRoleSidebar,
  type CloudMemoryItem,
  type CloudRoleDetailRow,
  type CloudRoleSummaryRow,
  type CloudRoleTemplateRow,
} from '@pi-workbench/cloud-ui'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const defaultRole: CloudRoleSummaryRow = {
  id: 'default',
  slug: 'chief',
  name: '主管家',
  avatar: 'sparkles',
  description: '个人总助理',
  isDefault: true,
  archived: false,
  sortOrder: 0,
  modelId: null,
  thinkingLevel: null,
  memoryPolicy: 'global_plus_role',
  knowledgeTags: [],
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
  status: 'idle',
  canStopReply: false,
  unreadCount: 0,
  createdAt: 1,
  updatedAt: 1,
}

const architectRole: CloudRoleDetailRow = {
  ...defaultRole,
  id: 'architect',
  slug: 'architect',
  name: '技术架构师',
  avatar: 'code',
  description: '代码评审与系统设计',
  systemPrompt: '注重系统可靠性。',
  isDefault: false,
  sortOrder: 1,
  unreadCount: 3,
  capabilities: {
    ...defaultRole.capabilities,
    desktopDispatch: false,
    allowAsSubagent: true,
  },
}

const archivedRole: CloudRoleSummaryRow = {
  ...defaultRole,
  id: 'old-writer',
  slug: 'old-writer',
  name: '旧写作搭档',
  avatar: 'pen-tool',
  isDefault: false,
  archived: true,
  sortOrder: 2,
}

const researcherTemplate: CloudRoleTemplateRow = {
  key: 'researcher',
  slug: 'researcher',
  name: '深度研究员',
  avatar: 'book-open',
  description: '多源交叉验证与竞品调研',
  systemPrompt: '你是深度研究员。',
  memoryPolicy: 'global_plus_role',
  knowledgeTags: ['research', 'notes'],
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
}

describe('CloudRoleSidebar & CloudRoleMobileBar', () => {
  it('renders active roles with unread badges, archived collapsible section, and handles select/create/edit', () => {
    const onSelectRole = vi.fn()
    const onCreateRole = vi.fn()
    const onEditRole = vi.fn()

    render(
      <CloudRoleSidebar
        roles={[defaultRole, architectRole]}
        archivedRoles={[archivedRole]}
        activeRoleId="default"
        language="zh"
        onSelectRole={onSelectRole}
        onCreateRole={onCreateRole}
        onEditRole={onEditRole}
      />
    )

    expect(screen.getByText('主管家')).toBeTruthy()
    expect(screen.getByText('技术架构师')).toBeTruthy()
    expect(screen.getByText('3')).toBeTruthy()

    fireEvent.click(screen.getByText('技术架构师'))
    expect(onSelectRole).toHaveBeenCalledWith('architect')

    fireEvent.click(screen.getAllByRole('button', { name: '新建角色' })[0])
    expect(onCreateRole).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '编辑角色 技术架构师' }))
    expect(onEditRole).toHaveBeenCalledWith('architect')

    // Expand archived roles
    expect(screen.queryByText('旧写作搭档')).toBeNull()
    fireEvent.click(screen.getByText('查看已归档 (1)'))
    expect(screen.getByText('旧写作搭档')).toBeTruthy()
  })

  it('opens mobile role switcher modal and switches role', () => {
    const onSelectRole = vi.fn()

    render(
      <CloudRoleMobileBar
        roles={[defaultRole, architectRole]}
        activeRoleId="default"
        language="zh"
        onSelectRole={onSelectRole}
        onCreateRole={vi.fn()}
        onEditRole={vi.fn()}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }))
    fireEvent.click(screen.getByText('技术架构师'))
    expect(onSelectRole).toHaveBeenCalledWith('architect')
  })
})

describe('CloudRoleEditorModal', () => {
  it('applies starter template, configures capabilities and selected MCP servers, and saves new role', async () => {
    const onSave = vi.fn(async () => ({ ok: true }))
    const onClose = vi.fn()

    render(
      <CloudRoleEditorModal
        open
        role={null}
        templates={[researcherTemplate]}
        catalogModels={[{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }]}
        mcpServers={[
          { id: 'notion', name: 'Notion', enabled: true },
          { id: 'github', name: 'GitHub', enabled: true },
        ]}
        language="zh"
        onClose={onClose}
        onSave={onSave}
      />
    )

    // Apply researcher template
    fireEvent.click(screen.getByRole('button', { name: '深度研究员' }))
    expect((screen.getByLabelText('角色名称') as HTMLInputElement).value).toBe('深度研究员')

    // Switch MCP mode to selected and choose Notion
    fireEvent.change(screen.getByLabelText('云端 MCP 工具权限'), {
      target: { value: 'selected' },
    })
    fireEvent.click(screen.getByLabelText(/Notion/))

    fireEvent.click(screen.getByRole('button', { name: '创建角色' }))

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1)
    })
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '深度研究员',
        slug: 'researcher',
        avatar: 'book-open',
        knowledgeTags: ['research', 'notes'],
        capabilities: expect.objectContaining({
          mcpMode: 'selected',
          mcpServerIds: ['notion'],
          allowAsSubagent: true,
        }),
      }),
      undefined
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('supports editing an existing role and confirming hard delete with deleteMemories checkbox', async () => {
    const onDelete = vi.fn(async () => ({ ok: true }))
    const onClose = vi.fn()

    render(
      <CloudRoleEditorModal
        open
        role={architectRole}
        language="zh"
        onClose={onClose}
        onSave={vi.fn(async () => ({ ok: true }))}
        onDelete={onDelete}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '删除角色' }))
    const checkbox = await screen.findByLabelText('同时删除归属该角色的私有记忆')
    fireEvent.click(checkbox)

    const confirmButtons = screen.getAllByRole('button', { name: '删除角色' })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])

    await waitFor(() => {
      expect(onDelete).toHaveBeenCalledWith('architect', { deleteMemories: true })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('CloudApprovalCard & CloudMemoryManager multi-role attribution', () => {
  it('displays initiating role badge on approval card and scopes memories in CloudMemoryManager', async () => {
    render(
      <CloudApprovalCard
        approval={{
          requestId: 'req-1',
          toolCallId: 'tc-1',
          roleId: 'architect',
          toolName: 'mcp__github__create_issue',
          rawToolName: 'create_issue',
          serverName: 'GitHub',
          summary: 'Create bug issue',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }}
        roles={[defaultRole, architectRole]}
        language="zh"
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByText('来自角色：技术架构师')).toBeTruthy()

    const onAddMemory = vi.fn(async () => ({ ok: true }))
    const memories: CloudMemoryItem[] = [
      {
        id: 'm-global',
        kind: 'fact',
        content: 'Global user city',
        tags: [],
        source: 'manual',
        pinned: false,
        roleId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'm-arch',
        kind: 'decision',
        content: 'Architect prefers WAL mode',
        tags: [],
        source: 'manual',
        pinned: false,
        roleId: 'architect',
        createdAt: 2,
        updatedAt: 2,
      },
    ]

    render(
      <CloudMemoryManager
        memories={memories}
        docs={[]}
        dreams={[]}
        docDrafts={{}}
        roles={[defaultRole, architectRole]}
        activeRoleId="architect"
        language="zh"
        layout="tabs"
        onDocDraftChange={vi.fn()}
        onRefresh={vi.fn(async () => undefined)}
        onAddMemory={onAddMemory}
        onUpdateMemory={vi.fn(async () => ({ ok: true }))}
        onDeleteMemory={vi.fn(async () => ({ ok: true }))}
        onSaveDoc={vi.fn(async () => ({ ok: true }))}
        onRunDream={vi.fn(async () => ({ ok: true }))}
      />
    )

    // Both visible initially under "全部记忆"
    expect(screen.getByText('Global user city')).toBeTruthy()
    expect(screen.getByText('Architect prefers WAL mode')).toBeTruthy()

    // Filter to current role only -> hides global memory
    fireEvent.click(screen.getByRole('button', { name: '技术架构师' }))
    expect(screen.queryByText('Global user city')).toBeNull()
    expect(screen.getByText('Architect prefers WAL mode')).toBeTruthy()
  })
})
