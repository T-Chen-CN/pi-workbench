/**
 * Phase 6 回归测试：
 * - 6.1 frameReducer 状态归并（snapshot 非默认角色清理、role_rewound、authorizations_updated、
 *       cloud_status 收敛与 error 落地、mid-turn steer、u- 回显不覆写助手气泡、roles_updated 清理缓存、
 *       tool_end 空预览保摘要、重复 approval 去重、2000 行翻页防死循环、hydrateCloudRoleHistory 尾巴合并与去重、
 *       mergeCloudSubagentRuns 防陈旧 GET 覆盖实时 WS）
 * - 6.2 StreamdownLinkProvider 桌面外链拦截、StreamingTranscript 向前翻页不误弹新消息角标
 * - 6.3 static.ts HEAD + ETag/If-None-Match 304 + webDir 缓存隔离、部署脚本与 sw.js 安全护栏
 */

// @vitest-environment jsdom

import { promises as fs } from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { ServerResponse } from 'http'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CLOUD_DEFAULT_ROLE_ID,
  INITIAL_CLOUD_SESSION_STATE,
  applyCloudFrame,
  extractEarliestHistoryIndex,
  hydrateCloudRoleHistory,
  mergeCloudSubagentRuns,
  prependCloudHistoryMessages,
  type CloudChatRow,
  type CloudSessionState,
  type CloudSubagentRunRow,
} from '@pi-workbench/cloud-ui'
import {
  StreamdownLinkProvider,
  StreamdownView,
  StreamingTranscript,
} from '@pi-workbench/ui'
import { clearStaticCache, serveStatic } from '../../apps/cloud/src/http/static'

afterEach(() => {
  cleanup()
  clearStaticCache()
  vi.restoreAllMocks()
})

function mkFakeRes() {
  let statusCode = 0
  let headers: Record<string, string> = {}
  const chunks: Buffer[] = []
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      headers = Object.fromEntries(
        Object.entries(hdrs ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])
      )
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
    },
  } as unknown as ServerResponse
  return {
    res,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBody: () => Buffer.concat(chunks),
  }
}

describe('Phase 6.1: frameReducer 状态同步与边界修复', () => {
  it('snapshot 将非默认角色切片置 loadedHistory=false 并收敛残留 streaming/running 工具', () => {
    const prev: CloudSessionState = {
      ...INITIAL_CLOUD_SESSION_STATE,
      activeRoleId: 'architect',
      roles: [
        {
          id: 'default',
          slug: 'default',
          name: '主管家',
          avatar: 'sparkles',
          description: '',
          isDefault: true,
          archived: false,
          sortOrder: 0,
          modelId: null,
          thinkingLevel: null,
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
          memoryPolicy: 'global_plus_role',
          knowledgeTags: [],
          status: 'idle',
          canStopReply: false,
          unreadCount: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'architect',
          slug: 'architect',
          name: '架构师',
          avatar: 'code',
          description: '',
          isDefault: false,
          archived: false,
          sortOrder: 1,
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
          status: 'replying',
          canStopReply: true,
          unreadCount: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      roleChats: {
        architect: {
          loadedHistory: true,
          agentStatus: 'replying',
          canStopReply: true,
          messages: [
            {
              id: 'a-stale',
              role: 'assistant',
              text: '断线前未完成',
              at: 100,
              streaming: true,
              pendingTrace: true,
              traces: [{ id: 'tc-1', toolName: 'web_search', summary: 'q', status: 'running' }],
            },
          ],
        },
      },
    }

    const { state } = applyCloudFrame(prev, {
      v: 1,
      type: 'snapshot',
      seq: 20,
      snapshot: {
        lastSeq: 20,
        cloud: { status: 'idle', canStopReply: false },
        messages: [],
        roles: [
          { id: 'default', name: '主管家', isDefault: true, status: 'idle', canStopReply: false },
          { id: 'architect', name: '架构师', status: 'idle', canStopReply: false },
        ],
        tasks: [],
        devices: [],
        units: [],
        authorizations: [],
      },
    })

    const archSlice = state.roleChats['architect']
    expect(archSlice.loadedHistory).toBe(false)
    expect(archSlice.messages[0].streaming).toBe(false)
    expect(archSlice.messages[0].pendingTrace).toBe(false)
    expect(archSlice.messages[0].traces[0].status).toBe('ok')
  })

  it('处理 role_rewound 与 authorizations_updated 事件', () => {
    let state: CloudSessionState = {
      ...INITIAL_CLOUD_SESSION_STATE,
      activeRoleId: 'architect',
      roleChats: {
        architect: {
          loadedHistory: true,
          agentStatus: 'idle',
          canStopReply: false,
          messages: [
            { id: 'h-0', role: 'user', text: '旧问题', at: 1, traces: [] },
            { id: 'h-1', role: 'assistant', text: '旧回答', at: 2, traces: [] },
          ],
        },
      },
      messages: [
        { id: 'h-0', role: 'user', text: '旧问题', at: 1, traces: [] },
        { id: 'h-1', role: 'assistant', text: '旧回答', at: 2, traces: [] },
      ],
    }

    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 5,
      event: {
        type: 'role_rewound',
        roleId: 'architect',
        messages: [{ id: 'h-0', role: 'user', text: '回退后的历史', at: 1 }],
      },
    }).state

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toBe('回退后的历史')
    expect(state.roleChats['architect'].loadedHistory).toBe(true)

    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 6,
      event: {
        type: 'authorizations_updated',
        authorizations: [
          {
            id: 'auth-99',
            items: [{ deviceId: 'dev-1', workspacePath: '/repo' }],
            quota: 3,
            used: 1,
            confirmedAt: 10,
            expiresAt: 1000,
            confirmedSummary: '允许改测试',
          },
        ],
      },
    }).state

    expect(state.authorizations).toHaveLength(1)
    expect(state.authorizations[0]).toMatchObject({ id: 'auth-99', quota: 3, used: 1 })
  })

  it('cloud_status 切回 error/idle 时收敛残留流式气泡与运行中工具并落盘错误提示', () => {
    let state = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'event',
      seq: 1,
      event: {
        type: 'trace',
        trace: { type: 'tool_start', toolCallId: 'tc-1', toolName: 'web_search', argsSummary: 'test' },
      },
    }).state

    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 2,
      event: { type: 'cloud_status', status: 'error', error: 'Upstream 502' },
    }).state

    expect(state.messages[0].streaming).toBe(false)
    expect(state.messages[0].pendingTrace).toBe(false)
    expect(state.messages[0].traces[0].status).toBe('error')
    expect(state.messages[0].error).toBe('Upstream 502')

    // 无残留助手行时，cloud_status 的 error 仍通过 notice 展现
    const errNoRow = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'event',
      seq: 3,
      event: { type: 'cloud_status', status: 'error', error: 'Quota exceeded' },
    }).state
    expect(errNoRow.notices[0]).toMatchObject({ level: 'error', text: 'Quota exceeded' })
  })

  it('中途 steer 插入用户气泡后，trace 与 message_start 仍能向后定位未完成 pendingTrace 助手行', () => {
    let state = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'event',
      seq: 1,
      event: {
        type: 'trace',
        trace: { type: 'tool_start', toolCallId: 'tc-1', toolName: 'list_devices', argsSummary: 'devices' },
      },
    }).state
    // 用户在工具执行中 steer 插话
    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 2,
      event: { type: 'message_start', messageId: 'u-steer-1', role: 'user', at: 20 },
    }).state
    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 3,
      event: { type: 'message_end', messageId: 'u-steer-1', text: '顺便看下日志', at: 21 },
    }).state
    // 随后 tool_end（空 resultPreview 保留 argsSummary）与 assistant message_start 到达
    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 4,
      event: {
        type: 'trace',
        trace: { type: 'tool_end', toolCallId: 'tc-1', toolName: 'list_devices', status: 'ok', resultPreview: '   ' },
      },
    }).state
    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 5,
      event: { type: 'message_start', messageId: 'a-real', role: 'assistant', at: 30 },
    }).state

    expect(state.messages).toHaveLength(2)
    expect(state.messages[0]).toMatchObject({ id: 'a-real', role: 'assistant', streaming: true, pendingTrace: false })
    expect(state.messages[0].traces[0]).toMatchObject({ status: 'ok', summary: 'devices' })
    expect(state.messages[1]).toMatchObject({ id: 'u-steer-1', role: 'user', text: '顺便看下日志' })
  })

  it('未匹配到 id 的 u- 用户回显 message_end 绝不覆盖正在流式生成的助手气泡', () => {
    let state = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'event',
      seq: 1,
      event: { type: 'message_start', messageId: 'a-1', role: 'assistant', at: 10 },
    }).state
    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 2,
      event: { type: 'text_delta', messageId: 'a-1', delta: '助手正在回复' },
    }).state
    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 3,
      event: { type: 'message_end', messageId: 'u-missing', text: '我是用户回显', at: 12 },
    }).state

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]).toMatchObject({
      id: 'a-1',
      role: 'assistant',
      text: '助手正在回复',
      streaming: true,
    })
  })

  it('roles_updated 清理已删除角色缓存；重复 approval_request 不重复计未读；2000 条上限停止翻页', () => {
    let state: CloudSessionState = {
      ...INITIAL_CLOUD_SESSION_STATE,
      roleChats: {
        [CLOUD_DEFAULT_ROLE_ID]: { messages: [], loadedHistory: true, agentStatus: 'idle', canStopReply: false },
        ghost: {
          messages: [{ id: 'h-0', role: 'user', text: '旧角色消息', at: 1, traces: [] }],
          loadedHistory: true,
          agentStatus: 'idle',
          canStopReply: false,
        },
      },
    }
    state = applyCloudFrame(state, {
      v: 1,
      type: 'event',
      seq: 1,
      event: {
        type: 'roles_updated',
        roles: [{ id: CLOUD_DEFAULT_ROLE_ID, name: '主管家', isDefault: true }],
      },
    }).state
    expect(state.roleChats['ghost']).toBeUndefined()

    const approvalFrame = {
      v: 1,
      type: 'event',
      seq: 2,
      event: {
        type: 'approval_request',
        approval: { requestId: 'req-1', toolName: 'mcp__gh__create_issue', summary: 'create' },
      },
    }
    const first = applyCloudFrame(state, approvalFrame, { incrementUnreadOnEvents: true })
    expect(first.unreadWorthy).toBe(true)
    expect(first.state.unreadCount).toBe(1)
    const duplicate = applyCloudFrame(first.state, { ...approvalFrame, seq: 3 }, { incrementUnreadOnEvents: true })
    expect(duplicate.unreadWorthy).toBe(false)
    expect(duplicate.state.unreadCount).toBe(1)

    // 触达 2000 条消息上限时不再暴露翻页索引且 prepend 保持稳定
    const fullRows: CloudChatRow[] = Array.from({ length: 2000 }, (_, i) => ({
      id: `h-${100 + i}`,
      role: 'assistant',
      text: `msg-${i}`,
      at: i,
      traces: [],
    }))
    expect(extractEarliestHistoryIndex(fullRows)).toBeNull()
    const prepended = prependCloudHistoryMessages(fullRows, [
      { id: 'h-99', role: 'user', text: 'older', at: 0, traces: [] },
    ])
    expect(prepended[0].id).toBe('h-100')
  })

  it('hydrateCloudRoleHistory 保留 u-/刚完成的非流式尾巴并去重已落盘乐观气泡', () => {
    const base: CloudSessionState = {
      ...INITIAL_CLOUD_SESSION_STATE,
      activeRoleId: 'architect',
      roleChats: {
        architect: {
          loadedHistory: false,
          agentStatus: 'idle',
          canStopReply: false,
          messages: [
            // 已落盘在 historyRows 里的乐观气泡 -> 应去重
            { id: 'c-dup', role: 'user', text: '已落盘提问', at: 1000, traces: [] },
            // 拉历史期间刚到达的新用户回显与刚完成的助手回复 -> 应保留
            { id: 'u-live', role: 'user', text: '新插话', at: 2000, traces: [] },
            { id: 'm-live', role: 'assistant', text: '刚收尾的回复', at: 2100, streaming: false, traces: [] },
          ],
        },
      },
      messages: [
        { id: 'c-dup', role: 'user', text: '已落盘提问', at: 1000, traces: [] },
        { id: 'u-live', role: 'user', text: '新插话', at: 2000, traces: [] },
        { id: 'm-live', role: 'assistant', text: '刚收尾的回复', at: 2100, streaming: false, traces: [] },
      ],
    }

    const historyRows: CloudChatRow[] = [
      { id: 'h-0', role: 'user', text: '已落盘提问', at: 1010, traces: [] },
      { id: 'h-1', role: 'assistant', text: '历史回复', at: 1100, traces: [] },
    ]
    const hydrated = hydrateCloudRoleHistory(base, 'architect', historyRows)
    expect(hydrated.messages.map((m) => m.id)).toEqual(['h-0', 'h-1', 'u-live', 'm-live'])
  })

  it('mergeCloudSubagentRuns 绝不用陈旧 running GET 覆写实时 WS 已完成的子任务', () => {
    const fetched: CloudSubagentRunRow[] = [
      {
        id: 'sub-1',
        title: '调研',
        status: 'running',
        toolCallsCount: 1,
        createdAt: 100,
      },
    ]
    const live: CloudSubagentRunRow[] = [
      {
        id: 'sub-1',
        title: '调研',
        status: 'completed',
        toolCallsCount: 4,
        summary: '完成',
        createdAt: 100,
        finishedAt: 500,
      },
    ]
    const merged = mergeCloudSubagentRuns(fetched, live)
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ id: 'sub-1', status: 'completed', summary: '完成' })
  })
})

describe('Phase 6.2: StreamdownLinkProvider 与 StreamingTranscript', () => {
  it('StreamdownLinkProvider 拦截安全外链并交由宿主打开，危险协议保持剥离', () => {
    const openSpy = vi.fn()
    render(
      <StreamdownLinkProvider onOpenExternalLink={openSpy}>
        <StreamdownView content="查看 [官网](https://example.com/docs) 与 [坏链](javascript:alert(1))" />
      </StreamdownLinkProvider>
    )

    const link = screen.getByRole('link', { name: '官网' })
    fireEvent.click(link)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('https://example.com/docs')
    expect(screen.queryByRole('link', { name: '坏链' })).toBeNull()
  })

  it('StreamingTranscript 传入 tailKey 时向前翻页加载更早历史不弹「N 条新消息」', () => {
    const { rerender } = render(
      <StreamingTranscript
        messageCount={2}
        tailKey="h-11"
        scrollToBottomLabel="回到底部"
        newMessagesLabel={(n) => `${n} 条新消息`}
      >
        <div>msg1</div>
        <div>msg2</div>
      </StreamingTranscript>
    )

    const scroller = document.querySelector('.overflow-y-auto') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', { value: 100, writable: true, configurable: true })
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: '回到底部' })).toBeTruthy()

    // 向前翻页增加 5 条更早历史，但末尾最新消息 tailKey 不变 -> 不得弹出「5 条新消息」
    rerender(
      <StreamingTranscript
        messageCount={7}
        tailKey="h-11"
        scrollToBottomLabel="回到底部"
        newMessagesLabel={(n) => `${n} 条新消息`}
      >
        <div>older</div>
      </StreamingTranscript>
    )
    expect(screen.queryByText(/条新消息/)).toBeNull()

    // 真正追加 1 条最新消息（tailKey 变化）-> 弹出「1 条新消息」
    rerender(
      <StreamingTranscript
        messageCount={8}
        tailKey="m-new"
        scrollToBottomLabel="回到底部"
        newMessagesLabel={(n) => `${n} 条新消息`}
      >
        <div>newer</div>
      </StreamingTranscript>
    )
    expect(screen.getByRole('button', { name: '1 条新消息' })).toBeTruthy()
  })
})

describe('Phase 6.3: static.ts HEAD/ETag/304 与部署脚本/SW 安全护栏', () => {
  it('serveStatic 支持 ETag、If-None-Match 304、HEAD 空响应体以及不同 webDir 缓存隔离', async () => {
    const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-static-a-'))
    const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-static-b-'))
    try {
      await fs.writeFile(path.join(dirA, 'index.html'), '<html>A</html>', 'utf-8')
      await fs.writeFile(path.join(dirB, 'index.html'), '<html>B-different</html>', 'utf-8')

      const getA = mkFakeRes()
      expect(await serveStatic(dirA, '/', getA.res)).toBe(true)
      expect(getA.getStatus()).toBe(200)
      const etagA = getA.getHeaders()['etag']
      expect(etagA).toMatch(/^"[A-Za-z0-9_-]+"$/)
      expect(getA.getBody().toString('utf-8')).toBe('<html>A</html>')

      // If-None-Match 命中返回 304 且响应体为空
      const condA = mkFakeRes()
      expect(await serveStatic(dirA, '/', condA.res, undefined, { method: 'GET', ifNoneMatch: etagA })).toBe(true)
      expect(condA.getStatus()).toBe(304)
      expect(condA.getBody().length).toBe(0)

      // HEAD 返回 200、保留 content-length 与 etag，但响应体为空
      const headA = mkFakeRes()
      expect(await serveStatic(dirA, '/', headA.res, undefined, { method: 'HEAD' })).toBe(true)
      expect(headA.getStatus()).toBe(200)
      expect(headA.getHeaders()['etag']).toBe(etagA)
      expect(Number(headA.getHeaders()['content-length'])).toBe(Buffer.byteLength('<html>A</html>'))
      expect(headA.getBody().length).toBe(0)

      // 不同 webDir 缓存严格隔离
      const getB = mkFakeRes()
      expect(await serveStatic(dirB, '/', getB.res)).toBe(true)
      expect(getB.getBody().toString('utf-8')).toBe('<html>B-different</html>')
      expect(getB.getHeaders()['etag']).not.toBe(etagA)
    } finally {
      await fs
        .rm(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        .catch(() => undefined)
      await fs
        .rm(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        .catch(() => undefined)
    }
  })

  it('校验 update.sh、backup.sh、pi-cloud.service、Caddyfile.snippet 与 sw.js 安全加固项', async () => {
    const readText = (rel: string) => fs.readFile(path.resolve(process.cwd(), rel), 'utf-8')
    const [updateSh, backupSh, serviceUnit, caddyfile, swJs] = await Promise.all([
      readText('apps/cloud/deploy/update.sh'),
      readText('apps/cloud/deploy/backup.sh'),
      readText('apps/cloud/deploy/pi-cloud.service'),
      readText('apps/cloud/deploy/Caddyfile.snippet'),
      readText('apps/cloud/web-src/public/sw.js'),
    ])

    // 严格 LF，无 CRLF
    expect(updateSh).not.toContain('\r')
    expect(backupSh).not.toContain('\r')

    // update.sh 加固：服务账号操作 SQLite、--noproxy、拒绝 .. releaseId、清理过期 pre-update
    expect(updateSh).toContain('runuser -u "$SERVICE_USER" --')
    expect(updateSh).toContain('--noproxy 127.0.0.1,localhost')
    expect(updateSh).toContain('m.releaseId !== ".."')
    expect(updateSh).toContain('pre-update-*.db')

    // backup.sh 加固：暂存在 BACKUP_DIR、trap 清理 .part、处理 tar 退出码 1、排除缓存与可重建目录
    expect(backupSh).toContain('mktemp -d "${BACKUP_DIR}/.stage.XXXXXX"')
    expect(backupSh).toContain('${ARCHIVE}.part')
    expect(backupSh).toContain('"$TAR_RC" -eq 1')
    expect(backupSh).toContain("--exclude='./.cache'")
    expect(backupSh).toContain("--exclude='./.npm'")
    expect(backupSh).toContain("--exclude='./.local'")
    expect(backupSh).toContain("--exclude='./models'")
    expect(backupSh).toContain("--exclude='./voice-cache'")

    // systemd 与 Caddy 加固
    expect(serviceUnit).toContain('MemoryHigh=1200M')
    expect(serviceUnit).toContain('NODE_OPTIONS=--max-old-space-size=640')
    expect(caddyfile).toContain('format filter')
    expect(caddyfile).toContain('request>uri query')

    // sw.js 拒绝 // 协议相对 URL 并校验同源
    expect(swJs).toContain("trimmed.startsWith('//')")
    expect(swJs).toContain('parsed.origin !== self.location.origin')
    expect(swJs).toContain('.catch(() => client.focus())')
  })
})
