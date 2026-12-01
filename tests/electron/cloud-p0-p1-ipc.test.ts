/**
 * Electron 主进程云端 P0–P1 回归测试：
 * - extractCloudFrameNotification：按角色前缀展示通知、子任务完成写入 sessionId='cloud:subtasks'
 * - IPC 契约 Zod 校验：新增 5 条 cloud IPC 通道与 cloud:saveConfig 可选 apiKey
 */

// @vitest-environment node

import { describe, expect, it } from 'vitest'
import { extractCloudFrameNotification, type CloudNotificationTrackers } from '../../electron/notifications'
import { IPC_INVOKE_CHANNELS, IPC_INVOKE_SCHEMAS } from '../../electron/ipc/contract'

describe('Cloud notifications role prefix & subtask navigation metadata', () => {
  it('prefixes non-default role names from snapshot/roles_updated and tags subtask clicks', () => {
    const tracker: CloudNotificationTrackers = {
      taskStatuses: new Map(),
      subagentStatuses: new Map(),
      roleNames: new Map(),
    }

    // Snapshot seeds role names
    extractCloudFrameNotification(
      {
        type: 'snapshot',
        snapshot: {
          tasks: [],
          roles: [
            { id: 'default', name: '默认助手', isDefault: true },
            { id: 'researcher', name: '研究员', isDefault: false },
          ],
        },
      },
      tracker,
      'zh'
    )

    // Non-default role message gets [研究员] prefix
    const msgNotice = extractCloudFrameNotification(
      {
        type: 'event',
        event: {
          type: 'message_end',
          roleId: 'researcher',
          messageId: 'm-1',
          text: '调研已完成',
        },
      },
      tracker,
      'zh'
    )
    expect(msgNotice?.title).toContain('[研究员]')
    expect(msgNotice?.target).toBe('cloud')

    // Default role message does not get redundant prefix
    const defaultNotice = extractCloudFrameNotification(
      {
        type: 'event',
        event: {
          type: 'message_end',
          roleId: 'default',
          messageId: 'm-2',
          text: '好的',
        },
      },
      tracker,
      'zh'
    )
    expect(defaultNotice?.title).not.toContain('[默认助手]')

    // Subagent completion tags sessionId = 'cloud:subtasks' and includes caller role prefix
    const subNotice = extractCloudFrameNotification(
      {
        type: 'event',
        event: {
          type: 'subagent_run',
          run: {
            id: 'sub-1',
            title: '竞品对比',
            status: 'completed',
            callerRoleId: 'researcher',
            summary: '共 3 项结论',
          },
        },
      },
      tracker,
      'zh'
    )
    expect(subNotice?.sessionId).toBe('cloud:subtasks')
    expect(subNotice?.title).toContain('[研究员]')
    expect(subNotice?.body).toContain('竞品对比')
  })
})

describe('Cloud IPC contract schemas (P0–P1)', () => {
  it('registers all 5 new cloud channels and allows optional apiKey on cloud:saveConfig', () => {
    expect(IPC_INVOKE_CHANNELS.cloudTestConnection).toBe('cloud:testConnection')
    expect(IPC_INVOKE_CHANNELS.cloudAuthorizationsRevoke).toBe('cloud:authorizations:revoke')
    expect(IPC_INVOKE_CHANNELS.cloudAttachmentsDelete).toBe('cloud:attachments:delete')
    expect(IPC_INVOKE_CHANNELS.cloudAttachmentsOpen).toBe('cloud:attachments:open')
    expect(IPC_INVOKE_CHANNELS.cloudAttachmentsThumbnail).toBe('cloud:attachments:thumbnail')

    expect(IPC_INVOKE_SCHEMAS['cloud:testConnection']?.safeParse(['https://cloud.example.com']).success).toBe(true)
    expect(IPC_INVOKE_SCHEMAS['cloud:testConnection']?.safeParse(['']).success).toBe(false)
    expect(IPC_INVOKE_SCHEMAS['cloud:authorizations:revoke']?.safeParse(['auth-1']).success).toBe(true)
    expect(IPC_INVOKE_SCHEMAS['cloud:attachments:delete']?.safeParse(['att-1']).success).toBe(true)
    expect(
      IPC_INVOKE_SCHEMAS['cloud:attachments:open']?.safeParse([{ id: 'att-1', filename: 'report.pdf' }]).success
    ).toBe(true)
    expect(IPC_INVOKE_SCHEMAS['cloud:attachments:thumbnail']?.safeParse(['att-1']).success).toBe(true)

    // Same-provider switch can omit apiKey
    expect(
      IPC_INVOKE_SCHEMAS['cloud:saveConfig']?.safeParse([{ providerId: 'deepseek', model: 'deepseek-reasoner' }])
        .success
    ).toBe(true)
    // Role-scoped SOUL.md save
    expect(
      IPC_INVOKE_SCHEMAS['cloud:saveDoc']?.safeParse([{ name: 'SOUL.md', content: 'hi', roleId: 'coder' }])
        .success
    ).toBe(true)
  })
})
