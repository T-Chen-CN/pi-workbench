/**
 * Personal Agent Phase 1 & Phase 2 共享 UI 组件测试（jsdom + Testing Library）：
 * - `CloudKnowledgeManager`：全文阅读器弹窗（Markdown 渲染 + .md 导出）与笔记编辑 / 上传文件只读正文提示
 * - `CloudSessionControls`：上下文百分比展示、思考档位切换、忙碌态禁用压缩、导出回调
 * - `CloudNotificationSettings`：Web PWA 推送订阅/取消订阅 + iOS 提示、4 类事件与免打扰保存、测试推送反馈、Desktop 模式提示
 */

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CloudKnowledgeManager,
  CloudNotificationSettings,
  CloudSessionControls,
  type CloudKnowledgeDocItem,
  type CloudNotificationConfigView,
  type CloudSessionStatusView,
} from '@pi-workbench/cloud-ui'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('CloudKnowledgeManager reader & editor (Phase 2)', () => {
  const noteDoc: CloudKnowledgeDocItem = {
    id: 'kb-note-1',
    title: '架构备忘',
    filename: '架构备忘.md',
    mimeType: 'text/markdown',
    sizeBytes: 512,
    tags: ['arch'],
    chunkCount: 1,
    charCount: 120,
    source: 'note',
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now(),
  }

  const uploadDoc: CloudKnowledgeDocItem = {
    id: 'kb-pdf-1',
    title: '年度财报',
    filename: 'report.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 204_800,
    tags: ['finance'],
    chunkCount: 12,
    charCount: 15_000,
    source: 'upload',
    createdAt: Date.now() - 20_000,
    updatedAt: Date.now(),
  }

  it('opens full document reader and edits note title, tags, and content', async () => {
    const onReadDoc = vi.fn(async (id: string) => ({
      doc: id === noteDoc.id ? noteDoc : uploadDoc,
      content: '## 关键结论\n使用 SQLite WAL 与 FTS5。',
    }))
    const onUpdateDoc = vi.fn(async () => ({ ok: true, doc: { ...noteDoc, title: '架构备忘 v2' } }))

    render(
      <CloudKnowledgeManager
        docs={[noteDoc, uploadDoc]}
        language="zh"
        onRefresh={vi.fn()}
        onUploadFile={vi.fn(async () => ({ ok: true }))}
        onAddNote={vi.fn(async () => ({ ok: true }))}
        onReadDoc={onReadDoc}
        onUpdateDoc={onUpdateDoc}
        onDelete={vi.fn(async () => ({ ok: true }))}
        onSearch={vi.fn(async () => [])}
      />
    )

    // Click document title to open full Markdown reader
    fireEvent.click(screen.getByRole('button', { name: '架构备忘' }))
    await waitFor(() => {
      expect(onReadDoc).toHaveBeenCalledWith('kb-note-1')
      expect(screen.getByText(/使用 SQLite WAL 与 FTS5/)).toBeTruthy()
    })
    expect(screen.getByRole('button', { name: '导出 .md' })).toBeTruthy()

    // Click Edit inside reader footer -> transitions into edit modal with loaded content
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    const titleInput = await screen.findByDisplayValue('架构备忘')
    fireEvent.change(titleInput, { target: { value: '架构备忘 v2' } })
    const contentArea = screen.getByLabelText('正文内容') as HTMLTextAreaElement
    expect(contentArea.value).toBe('## 关键结论\n使用 SQLite WAL 与 FTS5。')
    fireEvent.change(contentArea, { target: { value: '## 更新结论\n已升级至 Schema v8。' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(onUpdateDoc).toHaveBeenCalledWith('kb-note-1', {
        title: '架构备忘 v2',
        tags: ['arch'],
        content: '## 更新结论\n已升级至 Schema v8。',
      })
    })
  })

  it('shows read-only content hint when editing an uploaded document', async () => {
    const onUpdateDoc = vi.fn(async () => ({ ok: true }))

    render(
      <CloudKnowledgeManager
        docs={[uploadDoc]}
        language="zh"
        onRefresh={vi.fn()}
        onUploadFile={vi.fn(async () => ({ ok: true }))}
        onAddNote={vi.fn(async () => ({ ok: true }))}
        onReadDoc={vi.fn(async () => ({ doc: uploadDoc, content: 'PDF extracted text' }))}
        onUpdateDoc={onUpdateDoc}
        onDelete={vi.fn(async () => ({ ok: true }))}
        onSearch={vi.fn(async () => [])}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(
      await screen.findByText('上传文件仅支持修改标题与标签；正文为自动提取内容。')
    ).toBeTruthy()

    const titleInput = screen.getByDisplayValue('年度财报')
    fireEvent.change(titleInput, { target: { value: '2026 年度财报' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(onUpdateDoc).toHaveBeenCalledWith('kb-pdf-1', {
        title: '2026 年度财报',
        tags: ['finance'],
      })
    })
  })
})

describe('CloudSessionControls (Phase 2)', () => {
  const readyStatus: CloudSessionStatusView = {
    ready: true,
    sessionId: 'sess-1',
    busy: false,
    status: 'idle',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    thinkingLevel: 'medium',
    contextUsage: {
      tokens: 44_000,
      contextWindow: 128_000,
      percent: 34,
    },
    stats: {
      tokens: 148_000,
      input: 120_000,
      output: 28_000,
      cost: 0.184,
      toolCalls: 19,
      messages: 62,
    },
  }

  it('displays context usage, cumulative token/cost stats, history search modal, and control callbacks', async () => {
    const onCompact = vi.fn(async () => ({ ok: true }))
    const onChangeThinking = vi.fn(async () => ({ ok: true }))
    const onExportMarkdown = vi.fn(async () => ({ ok: true }))
    const onSearchHistory = vi.fn(async (query: string) => ({
      total: 245,
      hasMore: false,
      nextBefore: null,
      query,
      messages: [
        {
          id: 'h-3',
          role: 'assistant' as const,
          text: '京都赏枫行程建议：清水寺与岚山。',
          at: Date.now() - 86_400_000,
          traces: [],
        },
      ],
    }))

    render(
      <CloudSessionControls
        status={readyStatus}
        language="zh"
        onRefresh={vi.fn()}
        onCompact={onCompact}
        onChangeThinking={onChangeThinking}
        onExportMarkdown={onExportMarkdown}
        onSearchHistory={onSearchHistory}
      />
    )

    expect(screen.getByText(/34%/)).toBeTruthy()
    expect(screen.getByText(/44k \/ 128k/)).toBeTruthy()
    const statsChip = screen.getByText(/累计 148k · \$0\.18/)
    expect(statsChip.getAttribute('title')).toContain('输入 120k')
    expect(statsChip.getAttribute('title')).toContain('工具调用 19 次')

    const select = screen.getByLabelText('思考档位') as HTMLSelectElement
    expect(select.value).toBe('medium')
    fireEvent.change(select, { target: { value: 'high' } })
    await waitFor(() => {
      expect(onChangeThinking).toHaveBeenCalledWith('high')
    })

    fireEvent.click(screen.getByRole('button', { name: '压缩上下文' }))
    await waitFor(() => {
      expect(onCompact).toHaveBeenCalledTimes(1)
    })

    fireEvent.click(screen.getByRole('button', { name: '导出 .md' }))
    await waitFor(() => {
      expect(onExportMarkdown).toHaveBeenCalledTimes(1)
    })

    // Open history search modal and query
    fireEvent.click(screen.getByRole('button', { name: '搜索历史' }))
    const searchInput = await screen.findByPlaceholderText(
      '输入关键词检索全量历史对话（空格分隔多词）…'
    )
    fireEvent.change(searchInput, { target: { value: '京都 岚山' } })
    fireEvent.keyDown(searchInput, { key: 'Enter' })

    await waitFor(() => {
      expect(onSearchHistory).toHaveBeenCalledWith('京都 岚山')
      expect(screen.getByText(/找到 1 条匹配（全会话共 245 条）/)).toBeTruthy()
      expect(screen.getByText(/京都赏枫行程建议/)).toBeTruthy()
    })
  })

  it('disables compact button while session is busy', () => {
    render(
      <CloudSessionControls
        status={{ ...readyStatus, busy: true }}
        busy
        language="en"
        onRefresh={vi.fn()}
        onCompact={vi.fn(async () => ({ ok: true }))}
        onChangeThinking={vi.fn(async () => ({ ok: true }))}
        onExportMarkdown={vi.fn(async () => ({ ok: true }))}
      />
    )

    const compactBtn = screen.getByRole('button', { name: 'Compact' }) as HTMLButtonElement
    expect(compactBtn.disabled).toBe(true)
  })
})

describe('CloudNotificationSettings (Phase 1)', () => {
  const sampleConfig: CloudNotificationConfigView = {
    vapidPublicKey: 'BP_test_vapid_public_key',
    prefs: {
      enabled: true,
      approvalRequired: true,
      subagentFinished: true,
      scheduleFired: true,
      taskAttention: true,
      quietHoursEnabled: false,
      quietStartHour: 23,
      quietEndHour: 8,
      quietTimezone: 'Asia/Shanghai',
      approvalBypassQuiet: true,
      updatedAt: Date.now(),
    },
    subscriptions: [
      {
        id: 'push-1',
        kind: 'web_push',
        deviceLabel: 'iOS · Safari',
        endpointHost: 'web.push.apple.com',
        userAgent: 'Mozilla/5.0 (iPhone)',
        createdAt: Date.now() - 60_000,
        lastOkAt: Date.now() - 5_000,
      },
    ],
  }

  it('handles web push subscription, quiet hours preferences save, and test push delivery feedback', async () => {
    const onSubscribe = vi.fn(async () => undefined)
    const onSavePrefs = vi.fn(async () => ({ ok: true, prefs: sampleConfig.prefs }))
    const onDeleteSubscription = vi.fn(async () => ({ ok: true }))
    const onSendTest = vi.fn(async () => ({
      ok: true,
      result: { attempted: 1, delivered: 1, removed: 0, errors: [] },
    }))

    render(
      <CloudNotificationSettings
        mode="web"
        language="zh"
        config={sampleConfig}
        browserPush={{
          supported: true,
          permission: 'default',
          subscribed: false,
          busy: false,
          onSubscribe,
          onUnsubscribe: vi.fn(async () => undefined),
        }}
        onRefresh={vi.fn()}
        onSavePrefs={onSavePrefs}
        onDeleteSubscription={onDeleteSubscription}
        onSendTest={onSendTest}
      />
    )

    // Web Push subscribe button & iOS hint visible
    expect(screen.getByText(/添加到主屏幕/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '在此设备开启推送' }))
    await waitFor(() => {
      expect(onSubscribe).toHaveBeenCalledTimes(1)
    })

    // Toggle quiet hours and save
    fireEvent.click(screen.getByLabelText('开启免打扰时段'))
    expect(screen.getByLabelText('开始小时')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保存通知设置' }))
    await waitFor(() => {
      expect(onSavePrefs).toHaveBeenCalledWith(
        expect.objectContaining({
          enabled: true,
          quietHoursEnabled: true,
          quietStartHour: 23,
          quietEndHour: 8,
          approvalBypassQuiet: true,
        })
      )
    })

    // Send test push
    fireEvent.click(screen.getAllByRole('button', { name: '发送测试推送' })[0])
    await waitFor(() => {
      expect(onSendTest).toHaveBeenCalledWith(undefined)
      expect(screen.getByText('测试推送已送达 1/1 台设备')).toBeTruthy()
    })

    // Delete subscribed device
    fireEvent.click(screen.getByRole('button', { name: '移除设备' }))
    await waitFor(() => {
      expect(onDeleteSubscription).toHaveBeenCalledWith('push-1')
    })
  })

  it('shows built-in desktop OS notification hint in desktop mode', () => {
    render(
      <CloudNotificationSettings
        mode="desktop"
        framed={false}
        language="en"
        config={sampleConfig}
        onRefresh={vi.fn()}
        onSavePrefs={vi.fn(async () => ({ ok: true }))}
        onDeleteSubscription={vi.fn(async () => ({ ok: true }))}
        onSendTest={vi.fn(async () => ({ ok: true }))}
      />
    )

    expect(screen.getByText(/Desktop native OS notifications are built-in/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Enable push on this device' })).toBeNull()
  })
})
