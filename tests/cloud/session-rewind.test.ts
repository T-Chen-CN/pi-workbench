import { describe, expect, it, vi } from 'vitest'
import {
  CLIENT_TO_SERVER_TYPES,
  CLOUD_PROTOCOL_CAPABILITIES,
  CLOUD_PROTOCOL_VERSION,
  decodeFrame,
} from 'pi-bridge'
import { CloudSession } from '../../apps/cloud/src/agent/cloud-session.js'
import { BoundedLog } from '../../apps/cloud/src/ws/hub.js'

describe('Cloud Session Retry & Edit-Resend (M2b)', () => {
  it('validates retry and edit_resend frames in cloud-protocol v1', () => {
    expect(CLOUD_PROTOCOL_CAPABILITIES).toContain('session-rewind')

    const retryOk = decodeFrame(
      JSON.stringify({ v: CLOUD_PROTOCOL_VERSION, type: 'retry', clientMessageId: 'r-1' }),
      CLIENT_TO_SERVER_TYPES
    )
    expect(retryOk.ok).toBe(true)

    const editOk = decodeFrame(
      JSON.stringify({
        v: CLOUD_PROTOCOL_VERSION,
        type: 'edit_resend',
        text: 'Revised question',
        clientMessageId: 'e-1',
      }),
      CLIENT_TO_SERVER_TYPES
    )
    expect(editOk.ok).toBe(true)

    const editEmpty = decodeFrame(
      JSON.stringify({ v: CLOUD_PROTOCOL_VERSION, type: 'edit_resend', text: '' }),
      CLIENT_TO_SERVER_TYPES
    )
    expect(editEmpty.ok).toBe(false)
  })

  it('rejects retry/editResend while busy and broadcasts snapshot + runs new turn when idle', async () => {
    let busy = true
    const published: unknown[] = []
    const broadcastSnapshot = vi.fn(async () => undefined)
    const chatCalls: Array<{ sessionId: string; text: string }> = []
    const rewindToLastUser = vi.fn(async (_sid: string, newText?: string) => ({
      success: true,
      text: newText ?? 'Original user prompt',
    }))

    const agent = {
      openSession: vi.fn(async () => ({ success: true, session: { id: 'sess-1' }, history: [] })),
      subscribeTrace: vi.fn(async () => () => undefined),
      isSessionBusy: vi.fn(() => busy),
      rewindToLastUser,
      chat: vi.fn(async (sessionId: string, text: string) => {
        chatCalls.push({ sessionId, text })
        return { success: true, response: 'Regenerated answer' }
      }),
    }

    const session = new CloudSession({
      agent: agent as any,
      store: { getCloudConfig: () => null } as any,
      hub: {
        publish: (event: unknown) => {
          published.push(event)
          return published.length
        },
        broadcastSnapshot,
      } as any,
      dispatcher: {} as any,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    })

    await session.open()

    // While busy -> conflict
    const busyRes = await session.retry('r-busy')
    expect(busyRes.success).toBe(false)
    expect(busyRes.code).toBe('conflict')
    expect(rewindToLastUser).not.toHaveBeenCalled()

    // Idle -> retry
    busy = false
    const retryRes = await session.retry('r-1')
    expect(retryRes.success).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rewindToLastUser).toHaveBeenCalledWith('sess-1', undefined)
    // 回退统一广播 role_rewound 精准刷新目标角色切片，不再调用全量 broadcastSnapshot 打断其他角色
    expect(broadcastSnapshot).not.toHaveBeenCalled()
    expect(
      published.filter(
        (evt) =>
          typeof evt === 'object' &&
          evt !== null &&
          (evt as { type?: string; roleId?: string }).type === 'role_rewound' &&
          (evt as { roleId?: string }).roleId === 'default'
      )
    ).toHaveLength(1)
    expect(chatCalls[0]).toEqual({ sessionId: 'sess-1', text: 'Original user prompt' })

    // Idle -> editResend
    const editRes = await session.editResend('Updated prompt', 'e-1')
    expect(editRes.success).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rewindToLastUser).toHaveBeenCalledWith('sess-1', 'Updated prompt')
    expect(broadcastSnapshot).not.toHaveBeenCalled()
    expect(
      published.filter(
        (evt) =>
          typeof evt === 'object' &&
          evt !== null &&
          (evt as { type?: string; roleId?: string }).type === 'role_rewound' &&
          (evt as { roleId?: string }).roleId === 'default'
      )
    ).toHaveLength(2)
    expect(chatCalls[1]).toEqual({ sessionId: 'sess-1', text: 'Updated prompt' })
  })

  it('invalidates BoundedLog history on rewind so offline clients resync via snapshot', () => {
    const log = new BoundedLog(100, 60_000)
    const seq1 = log.append({ type: 'message_end', text: 'old-1' })
    const seq2 = log.append({ type: 'message_end', text: 'old-2' })
    expect(seq2).toBe(2)

    log.invalidateHistory()
    // Reconnecting client holding seq1 must overflow and receive a fresh snapshot
    expect(log.since(seq1).overflow).toBe(true)
    expect(log.since(seq2).overflow).toBe(true)

    // Subsequent new event after rewind gets seq3 and resumes cleanly from seq3
    const seq3 = log.append({ type: 'message_end', text: 'new-1' })
    expect(seq3).toBe(3)
    expect(log.since(seq3).overflow).toBe(false)
  })
})
