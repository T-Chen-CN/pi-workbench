import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NOTIFICATION_PREFS,
  NotificationRouter,
  extractCloudFrameNotification,
  normalizeNotificationPrefs,
  notificationCopy,
  notificationSummary,
  type CloudNotificationTrackers,
} from '../../electron/notifications'

const event = {
  kind: 'approval' as const,
  workspaceDir: 'F:/work',
  sessionId: 'session-1',
  title: '需要审批',
  body: 'write · a.ts',
}

describe('normalizeNotificationPrefs', () => {
  it('falls back to defaults for invalid input', () => {
    expect(normalizeNotificationPrefs(undefined)).toEqual(DEFAULT_NOTIFICATION_PREFS)
    expect(normalizeNotificationPrefs({ enabled: 'yes' })).toEqual(DEFAULT_NOTIFICATION_PREFS)
  })

  it('keeps boolean overrides', () => {
    expect(normalizeNotificationPrefs({ complete: false }).complete).toBe(false)
    expect(normalizeNotificationPrefs({ enabled: false }).enabled).toBe(false)
  })
})

describe('NotificationRouter', () => {
  it('delivers when unfocused and enabled', () => {
    const deliver = vi.fn()
    const router = new NotificationRouter(deliver, () => undefined, () => false)
    expect(router.notify(event)).toBe(true)
    expect(deliver).toHaveBeenCalledWith({
      title: event.title,
      body: event.body,
      workspaceDir: event.workspaceDir,
      sessionId: event.sessionId,
    })
  })

  it('stays quiet while the app is focused', () => {
    const deliver = vi.fn()
    const router = new NotificationRouter(deliver, () => undefined, () => true)
    expect(router.notify(event)).toBe(false)
    expect(deliver).not.toHaveBeenCalled()
  })

  it('respects per-kind switches and the master switch', () => {
    const deliver = vi.fn()
    const disabledKind = new NotificationRouter(
      deliver,
      () => ({ approval: false }),
      () => false
    )
    expect(disabledKind.notify(event)).toBe(false)

    const disabledAll = new NotificationRouter(deliver, () => ({ enabled: false }), () => false)
    expect(disabledAll.notify(event)).toBe(false)
    expect(deliver).not.toHaveBeenCalled()
  })

  it('swallows delivery errors', () => {
    const router = new NotificationRouter(
      () => {
        throw new Error('no notification support')
      },
      () => undefined,
      () => false
    )
    expect(router.notify(event)).toBe(false)
  })
})

describe('notificationCopy', () => {
  it('中文为默认，英文可切换', () => {
    const zh = notificationCopy(undefined)
    expect(zh.approval).toBe('需要审批')

    const en = notificationCopy('en')
    expect(en.approval).toBe('Approval required')
    expect(en.complete).toBe('Session finished')
  })
})

describe('notificationSummary', () => {
  it('压成一行并截断到 120 字，避免锁屏上出现长命令', () => {
    expect(notificationSummary('  rm\n -rf  build ')).toBe('rm -rf build')
    const long = notificationSummary('a'.repeat(400))
    expect(long.endsWith('…')).toBe(true)
    expect(long.length).toBeLessThanOrEqual(120)
  })
})

describe('NotificationRouter logging', () => {
  it('logs skip reasons and delivered notifications', () => {
    const info = vi.fn()
    const deliver = vi.fn()
    const log = { info, warn: vi.fn() }

    new NotificationRouter(deliver, () => undefined, () => true, log).notify(event)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('app is focused'))

    const unfocused = new NotificationRouter(deliver, () => ({ enabled: false }), () => false, log)
    unfocused.notify(event)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('notifications disabled'))

    const delivered = new NotificationRouter(deliver, () => undefined, () => false, log)
    expect(delivered.notify(event)).toBe(true)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('delivered "approval"'))
  })
})

describe('NotificationRouter 退出中静默', () => {
  it('退出中不投递任何类型，且日志写明原因', () => {
    const deliver = vi.fn()
    const info = vi.fn()
    let quitting = true
    const router = new NotificationRouter(
      deliver,
      () => undefined,
      () => false,
      { info, warn: vi.fn() },
      () => quitting
    )

    for (const kind of ['approval', 'complete', 'error'] as const) {
      expect(router.notify({ ...event, kind })).toBe(false)
    }
    expect(deliver).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith(expect.stringContaining('app is quitting'))

    // 退出被取消（未保存确认里点「取消」）后必须恢复正常投递
    quitting = false
    expect(router.notify(event)).toBe(true)
    expect(deliver).toHaveBeenCalledTimes(1)
  })

  it('未注入退出探测时行为不变', () => {
    const deliver = vi.fn()
    const router = new NotificationRouter(deliver, () => undefined, () => false)
    expect(router.notify(event)).toBe(true)
  })
})

describe('extractCloudFrameNotification (Desktop Cloud OS notifications)', () => {
  function makeTrackers(): CloudNotificationTrackers {
    return {
      taskStatuses: new Map<string, string>(),
      subagentStatuses: new Map<string, string>(),
    }
  }

  it('seeds baseline from snapshot without emitting notifications', () => {
    const trackers = makeTrackers()
    const snapFrame = {
      type: 'snapshot',
      snapshot: {
        tasks: [{ id: 't-1', status: 'done', spec: { title: 'Old task' } }],
        subagentRuns: [{ id: 'sub-1', status: 'completed', title: 'Old research' }],
      },
    }
    expect(extractCloudFrameNotification(snapFrame, trackers, 'zh')).toBeNull()
    expect(trackers.taskStatuses.get('t-1')).toBe('done')
    expect(trackers.subagentStatuses.get('sub-1')).toBe('completed')

    // Re-receiving the same terminal status does not re-notify
    expect(
      extractCloudFrameNotification(
        { type: 'event', event: { type: 'subagent_run', run: { id: 'sub-1', status: 'completed', title: 'Old research' } } },
        trackers,
        'zh'
      )
    ).toBeNull()
  })

  it('extracts approval_request, subagent terminal, task transitions, and suppresses immediate duplicate message_end', () => {
    const trackers = makeTrackers()
    const now = 1_700_000_000_000

    const appr = extractCloudFrameNotification(
      {
        type: 'event',
        event: {
          type: 'approval_request',
          approval: {
            requestId: 'cappr-1',
            toolName: 'mcp__gcal__delete_event',
            serverName: 'Google Calendar',
            rawToolName: 'delete_event',
            summary: 'Delete standup',
          },
        },
      },
      trackers,
      'zh',
      now
    )
    expect(appr).toMatchObject({
      kind: 'approval',
      target: 'cloud',
      workspaceDir: null,
      sessionId: 'cloud',
    })
    expect(appr?.body).toContain('Google Calendar')
    expect(appr?.body).toContain('delete_event')

    // Running subagent does not notify
    expect(
      extractCloudFrameNotification(
        {
          type: 'event',
          event: { type: 'subagent_run', run: { id: 'sub-2', status: 'running', title: 'AI News' } },
        },
        trackers,
        'en',
        now + 100
      )
    ).toBeNull()

    // Subagent transitions to completed -> emits notification and records cooldown timestamp
    const subDone = extractCloudFrameNotification(
      {
        type: 'event',
        event: {
          type: 'subagent_run',
          run: { id: 'sub-2', status: 'completed', title: 'AI News', summary: '3 highlights ready' },
        },
      },
      trackers,
      'en',
      now + 200
    )
    expect(subDone).toMatchObject({
      kind: 'complete',
      target: 'cloud',
      title: 'Pi Cloud · Background research finished',
    })

    // Immediate follow-up assistant summary within 10s is suppressed to avoid double OS buzz
    expect(
      extractCloudFrameNotification(
        { type: 'event', event: { type: 'message_end', messageId: 'a-1', text: 'Here is the summary' } },
        trackers,
        'en',
        now + 3_000
      )
    ).toBeNull()

    // Later assistant reply (e.g., scheduled reminder) after cooldown notifies cleanly
    const reply = extractCloudFrameNotification(
      { type: 'event', event: { type: 'message_end', messageId: 'a-2', text: 'Morning briefing ready' } },
      trackers,
      'zh',
      now + 20_000
    )
    expect(reply).toMatchObject({
      kind: 'complete',
      target: 'cloud',
      title: 'Pi Cloud · 收到新回复',
      body: 'Morning briefing ready',
    })

    // User message echo never notifies
    expect(
      extractCloudFrameNotification(
        { type: 'event', event: { type: 'message_end', messageId: 'u-1', text: 'hello' } },
        trackers,
        'zh',
        now + 25_000
      )
    ).toBeNull()

    // NotificationRouter forwards target: 'cloud' to deliver
    const deliver = vi.fn()
    const router = new NotificationRouter(deliver, () => undefined, () => false)
    expect(router.notify(appr!)).toBe(true)
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'cloud', workspaceDir: null, sessionId: 'cloud' })
    )
  })
})
