// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { CLOUD_PROTOCOL_VERSION, type CloudTaskEventPayload, type CloudTaskSnapshot } from 'pi-bridge'
import { CloudStore } from '../../apps/cloud/src/store/store'
import { checkDispatch, normalizeWorkspacePath } from '../../apps/cloud/src/tasks/authorization'
import { transition } from '../../apps/cloud/src/tasks/state-machine'
import { TaskDispatcher } from '../../apps/cloud/src/tasks/dispatcher'
import { Hub } from '../../apps/cloud/src/ws/hub'

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const cleanupDirs: string[] = []
const openStores: CloudStore[] = []

afterEach(async () => {
  while (openStores.length > 0) {
    openStores.pop()!.close()
  }
  while (cleanupDirs.length > 0) {
    await fs.rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createStore(): Promise<CloudStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-p3-'))
  cleanupDirs.push(dir)
  const store = await CloudStore.open(path.join(dir, 'cloud.db'))
  openStores.push(store)
  return store
}

async function seedDeviceAndAuth(
  store: CloudStore,
  deviceId: string,
  workspacePath: string,
  quota = 10
) {
  const now = 1_000
  await store.addDevice({
    id: deviceId,
    name: deviceId,
    platform: workspacePath.startsWith('/') ? 'linux' : 'win32',
    token: { hash: `h-${deviceId}`, salt: 's', kid: `k-${deviceId}` },
    clientToken: { hash: `ch-${deviceId}`, salt: 's', kid: `ck-${deviceId}` },
    createdAt: now,
    lastSeenAt: now,
    workspaces: [{ path: workspacePath, name: 'repo', isGit: true }],
    revokedAt: null,
  })
  await store.saveAuthorization({
    id: `auth-${deviceId}`,
    items: [{ deviceId, workspacePath }],
    quota,
    used: 0,
    confirmedAt: now,
    confirmedSummary: 'plan',
    expiresAt: now + 86_400_000,
    revokedAt: null,
  })
}

describe('Phase 3: State machine & POSIX/Windows path normalization', () => {
  it('clears question field whenever transitioning away from waiting_human', () => {
    const waiting: CloudTaskSnapshot = {
      id: 'T-001',
      spec: {
        workUnitId: 'u1',
        deviceId: 'd1',
        repo: { workspacePath: '/srv/App' },
        title: 't',
        background: '',
        goal: '',
        acceptance: '',
        output: { summary: true, changeList: true, testResult: true },
        commit: false,
        authorizationId: 'a1',
      },
      status: 'waiting_human',
      idempotencyKey: 'k1',
      createdAt: 100,
      dispatchedAt: 100,
      updatedAt: 200,
      progress: { step: 1, lastEventAt: 200 },
      question: { id: 'q-1', text: 'Proceed?', at: 200 },
    }

    const resumed = transition(waiting, 'running', { now: 300 })
    expect(resumed.changed).toBe(true)
    expect(resumed.task.question).toBeUndefined()

    const failed = transition(waiting, 'failed', { now: 400, reason: 'waiting-human-timeout' })
    expect(failed.changed).toBe(true)
    expect(failed.task.question).toBeUndefined()
  })

  it('preserves case on Linux/POSIX paths while keeping Windows drive paths case-insensitive', () => {
    expect(normalizeWorkspacePath('/srv/App/')).toBe('/srv/App')
    expect(normalizeWorkspacePath('/srv/app/')).toBe('/srv/app')
    expect(normalizeWorkspacePath('E:\\Projects\\Repo\\')).toBe('e:/projects/repo')

    const linuxAuth = {
      id: 'auth-linux',
      items: [{ deviceId: 'dev-1', workspacePath: '/srv/App' }],
      quota: 5,
      used: 0,
      confirmedAt: 1000,
      confirmedSummary: 'plan',
      expiresAt: 1_000_000,
      revokedAt: null,
    }
    expect(checkDispatch(linuxAuth, { deviceId: 'dev-1', workspacePath: '/srv/App' }, 2000)).toEqual({
      ok: true,
    })
    expect(checkDispatch(linuxAuth, { deviceId: 'dev-1', workspacePath: '/srv/app' }, 2000)).toEqual({
      ok: false,
      code: 'out-of-scope',
    })
  })
})

describe('Phase 3: TaskDispatcher timeouts, FIFO, reclaim & device frames', () => {
  it('sends task_cancel on waiting-human-timeout and ack-timeout, cancels offline queued after grace, and handles rejected status', async () => {
    const store = await createStore()
    await seedDeviceAndAuth(store, 'dev-1', 'E:\\Projects\\Repo')

    let now = 1_000
    let online = true
    const sentToDevice: Array<{ deviceId: string; frame: Record<string, unknown> }> = []
    const wakes: CloudTaskEventPayload[] = []
    const authChanged = vi.fn()

    const fakeHub = {
      isDeviceOnline: () => online,
      sendToDevice: (deviceId: string, frame: Record<string, unknown>) => {
        sentToDevice.push({ deviceId, frame })
        return true
      },
      dropDeviceTask: vi.fn(),
      publish: vi.fn(() => 1),
    } as unknown as Hub

    const dispatcher = new TaskDispatcher({
      store,
      hub: fakeHub,
      wake: (p) => {
        wakes.push(p)
      },
      onAuthorizationsChanged: authChanged,
      offlineRecoveryGraceMs: 5_000,
      reclaimDelayMs: 30,
      logger: silentLogger,
      now: () => now,
    })

    // 1. Dispatch with lowercase Windows path -> canonicalized to device workspacePath
    const d1 = await dispatcher.dispatch({
      authorizationId: 'auth-dev-1',
      workUnitId: 'u-1',
      deviceId: 'dev-1',
      workspacePath: 'e:/projects/repo/',
      title: 'Task 1',
      background: 'bg',
      goal: 'goal',
      acceptance: 'acc',
      commit: false,
      idempotencyKey: 'idem-retryable',
    })
    expect(d1.ok).toBe(true)
    if (!d1.ok) throw new Error('expected ok')
    expect(d1.task.spec.repo.workspacePath).toBe('E:\\Projects\\Repo')
    expect(authChanged).toHaveBeenCalledTimes(1)

    // 2. Ack timeout sends task_cancel to online device
    now += 65_000
    await dispatcher.sweepTimeouts()
    expect(store.findTask(d1.task.id)?.status).toBe('expired')
    expect(
      sentToDevice.some((s) => s.frame.type === 'task_cancel' && s.frame.taskId === d1.task.id && s.frame.reason === 'ack-timeout')
    ).toBe(true)

    // 3. Re-dispatch with SAME idempotencyKey succeeds once previous task is terminal
    const d2 = await dispatcher.dispatch({
      authorizationId: 'auth-dev-1',
      workUnitId: 'u-2',
      deviceId: 'dev-1',
      workspacePath: 'E:\\Projects\\Repo',
      title: 'Task 2',
      background: 'bg',
      goal: 'goal',
      acceptance: 'acc',
      commit: false,
      idempotencyKey: 'idem-retryable',
    })
    expect(d2.ok).toBe(true)
    if (!d2.ok) throw new Error('expected ok')
    expect(d2.task.id).not.toBe(d1.task.id)

    // 4. Skewed device clock in task_status is ignored; server clock used; waiting_human timeout sends task_cancel
    await dispatcher.handleDeviceFrame('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_status',
      taskId: d2.task.id,
      status: 'assigned',
      at: 999_999_999_999,
    })
    expect(store.findTask(d2.task.id)?.updatedAt).toBe(now)
    await dispatcher.handleDeviceFrame('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_status',
      taskId: d2.task.id,
      status: 'running',
      at: 1,
    })
    await dispatcher.handleDeviceFrame('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_question',
      taskId: d2.task.id,
      questionId: 'q-1',
      text: 'Confirm?',
      at: 1,
    })
    expect(store.findTask(d2.task.id)?.status).toBe('waiting_human')

    now += 2 * 60 * 60 * 1000 + 1_000
    await dispatcher.sweepTimeouts()
    expect(store.findTask(d2.task.id)?.status).toBe('failed')
    expect(store.findTask(d2.task.id)?.question).toBeUndefined()
    expect(
      sentToDevice.some(
        (s) =>
          s.frame.type === 'task_cancel' &&
          s.frame.taskId === d2.task.id &&
          s.frame.reason === 'waiting-human-timeout'
      )
    ).toBe(true)

    // 5. Late task_result or task_question on terminal task cannot overwrite task_diffs or wake
    const wakesBefore = wakes.length
    await dispatcher.handleDeviceFrame('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_result',
      taskId: d2.task.id,
      result: {
        summary: 'late',
        changedFiles: [],
        diff: { bytes: 10, excerpt: 'diff --git' },
      },
      at: now,
    })
    await dispatcher.handleDeviceFrame('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_question',
      taskId: d2.task.id,
      questionId: 'q-late',
      text: 'Late question',
      at: now,
    })
    expect(await store.loadTaskDiff(d2.task.id)).toBeUndefined()
    expect(wakes.length).toBe(wakesBefore)

    // 6. Terminal task_status 'rejected' finishes task, wakes, and dispatches next queued task
    const d3 = await dispatcher.dispatch({
      authorizationId: 'auth-dev-1',
      workUnitId: 'u-3',
      deviceId: 'dev-1',
      workspacePath: 'E:\\Projects\\Repo',
      title: 'Task 3',
      background: 'bg',
      goal: 'goal',
      acceptance: 'acc',
      commit: false,
    })
    const d4 = await dispatcher.dispatch({
      authorizationId: 'auth-dev-1',
      workUnitId: 'u-4',
      deviceId: 'dev-1',
      workspacePath: 'E:\\Projects\\Repo',
      title: 'Task 4',
      background: 'bg',
      goal: 'goal',
      acceptance: 'acc',
      commit: false,
    })
    expect(d3.ok && d4.ok).toBe(true)
    if (!d3.ok || !d4.ok) throw new Error('expected ok')
    expect(store.findTask(d4.task.id)?.dispatchedAt).toBeNull()

    await dispatcher.handleDeviceFrame('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_status',
      taskId: d3.task.id,
      status: 'rejected',
      at: now,
    })
    expect(store.findTask(d3.task.id)?.status).toBe('rejected')
    expect(store.findTask(d4.task.id)?.dispatchedAt).not.toBeNull()

    // 7. Offline queued task is cancelled during restart grace sweep
    online = false
    now += 10_000
    await dispatcher.sweepTimeouts()
    expect(store.findTask(d4.task.id)?.status).toBe('cancelled')
    dispatcher.dispose()
  })

  it('reclaims clean worktree on ignored task_interrupted and unlocks stuck closeRequestedAt on dirty unit_state', async () => {
    const store = await createStore()
    await seedDeviceAndAuth(store, 'dev-1', '/srv/Repo')

    let now = 1_000
    const sentToDevice: Array<Record<string, unknown>> = []
    const fakeHub = {
      isDeviceOnline: () => true,
      sendToDevice: (_deviceId: string, frame: Record<string, unknown>) => {
        sentToDevice.push(frame)
        return true
      },
      dropDeviceTask: vi.fn(),
      publish: vi.fn(() => 1),
    } as unknown as Hub

    const dispatcher = new TaskDispatcher({
      store,
      hub: fakeHub,
      wake: () => undefined,
      reclaimDelayMs: 25,
      logger: silentLogger,
      now: () => now,
    })

    const d1 = await dispatcher.dispatch({
      authorizationId: 'auth-dev-1',
      workUnitId: 'u-clean',
      deviceId: 'dev-1',
      workspacePath: '/srv/Repo',
      title: 'Clean Interrupt',
      background: 'bg',
      goal: 'goal',
      acceptance: 'acc',
      commit: false,
    })
    expect(d1.ok).toBe(true)
    if (!d1.ok) throw new Error('expected ok')

    // Server cancels first, then device sends task_interrupted with worktreeClean=true
    await dispatcher.cancelTask(d1.task.id, 'user-cancel')
    await dispatcher.handleDeviceFrame('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_interrupted',
      taskId: d1.task.id,
      reason: 'aborted',
      worktreeClean: true,
      at: now,
    })
    const closeDeadline = Date.now() + 2_000
    while (
      Date.now() < closeDeadline &&
      !sentToDevice.some((f) => f.type === 'close_unit' && f.unitId === 'u-clean')
    ) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(sentToDevice.some((f) => f.type === 'close_unit' && f.unitId === 'u-clean')).toBe(true)

    // Stuck closeRequestedAt unlocked to dirtyAt when device reports unit_state(clean: false)
    await store.saveUnit({
      unitId: 'u-stuck',
      deviceId: 'dev-1',
      workspacePath: '/srv/Repo',
      createdAt: now,
      closedAt: null,
      closeRequestedAt: now,
    })
    now += 1_000
    await dispatcher.handleDeviceFrame('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'unit_state',
      unitId: 'u-stuck',
      clean: false,
      at: now,
    })
    const unlocked = store.findUnit('u-stuck')
    expect(unlocked?.closeRequestedAt).toBeUndefined()
    expect(unlocked?.dirtyAt).toBe(now)

    dispatcher.dispose()
  })

  it('counts dispatched queued tasks in global concurrency limit and enforces strict global FIFO', async () => {
    const store = await createStore()
    await seedDeviceAndAuth(store, 'dev-a', '/srv/A')
    await seedDeviceAndAuth(store, 'dev-b', '/srv/B')

    let now = 1_000
    const fakeHub = {
      isDeviceOnline: () => true,
      sendToDevice: () => true,
      dropDeviceTask: vi.fn(),
      publish: vi.fn(() => 1),
    } as unknown as Hub

    const dispatcher = new TaskDispatcher({
      store,
      hub: fakeHub,
      wake: () => undefined,
      maxConcurrentTasks: 1,
      logger: silentLogger,
      now: () => now,
    })

    const t1 = await dispatcher.dispatch({
      authorizationId: 'auth-dev-a',
      workUnitId: 'ua-1',
      deviceId: 'dev-a',
      workspacePath: '/srv/A',
      title: 'A1',
      background: '',
      goal: '',
      acceptance: '',
      commit: false,
    })
    now += 10
    // t1 is still queued (dispatchedAt !== null), so maxConcurrentTasks=1 must hold t2
    const t2 = await dispatcher.dispatch({
      authorizationId: 'auth-dev-b',
      workUnitId: 'ub-1',
      deviceId: 'dev-b',
      workspacePath: '/srv/B',
      title: 'B1',
      background: '',
      goal: '',
      acceptance: '',
      commit: false,
    })
    now += 10
    const t3 = await dispatcher.dispatch({
      authorizationId: 'auth-dev-a',
      workUnitId: 'ua-2',
      deviceId: 'dev-a',
      workspacePath: '/srv/A',
      title: 'A2',
      background: '',
      goal: '',
      acceptance: '',
      commit: false,
    })
    expect(t1.ok && t2.ok && t3.ok).toBe(true)
    if (!t1.ok || !t2.ok || !t3.ok) throw new Error('expected ok')

    expect(store.findTask(t1.task.id)?.dispatchedAt).not.toBeNull()
    expect(store.findTask(t2.task.id)?.dispatchedAt).toBeNull()
    expect(store.findTask(t3.task.id)?.dispatchedAt).toBeNull()

    // Completing t1 must dispatch t2 (older globally on dev-b), NOT t3 (newer on dev-a)
    await dispatcher.handleDeviceFrame('dev-a', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_status',
      taskId: t1.task.id,
      status: 'assigned',
      at: now,
    })
    await dispatcher.handleDeviceFrame('dev-a', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_status',
      taskId: t1.task.id,
      status: 'running',
      at: now,
    })
    await dispatcher.handleDeviceFrame('dev-a', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'task_result',
      taskId: t1.task.id,
      result: { summary: 'done', changedFiles: [] },
      at: now,
    })

    expect(store.findTask(t2.task.id)?.dispatchedAt).not.toBeNull()
    expect(store.findTask(t3.task.id)?.dispatchedAt).toBeNull()
    expect(store.countActiveTasks()).toBe(1)
    expect(store.countTasksInUnit('ua-1')).toBe(1)
    expect(store.hasOpenTaskInUnit('ua-1')).toBe(false)
    expect(store.hasOpenTaskInUnit('ub-1')).toBe(true)

    dispatcher.dispose()
  })
})

describe('Phase 3: Hub deferred device replay & stale socket rejection', () => {
  it('defers outbox replay until replayDevicePending without duplicating reconciliation frames and ignores superseded device sockets', () => {
    const receivedFrames: Array<{ deviceId: string; type: string }> = []
    const hub = new Hub(
      {
        buildSnapshot: async () => ({} as never),
        onClientHello: () => undefined,
        onClientFrame: () => undefined,
        onDeviceFrame: (peer, frame) => {
          receivedFrames.push({ deviceId: peer.deviceId, type: frame.type })
        },
        onDeviceOnline: () => undefined,
        onDeviceOffline: () => undefined,
        logger: silentLogger,
      },
      Date.now
    )

    // Enqueue one frame while device is offline
    hub.sendToDevice('dev-1', {
      v: CLOUD_PROTOCOL_VERSION,
      type: 'close_unit',
      seq: 0,
      unitId: 'u-old',
      reason: 'sweep',
    })

    const sent1: string[] = []
    const listeners1 = new Map<string, (...args: unknown[]) => void>()
    const sock1 = {
      readyState: 1,
      bufferedAmount: 0,
      send: (s: string) => sent1.push(s),
      ping: () => undefined,
      close: () => undefined,
      terminate: () => undefined,
      on: (e: string, fn: (...args: unknown[]) => void) => listeners1.set(e, fn),
    }

    hub.addDevice(sock1 as never, 'dev-1', 0)
    // Must NOT replay immediately before hello/reconciliation
    expect(sent1.length).toBe(0)

    // Reconcile sends a fresh task_cancel during hello handling
    hub.sendToDevice(
      'dev-1',
      { v: CLOUD_PROTOCOL_VERSION, type: 'task_cancel', seq: 0, taskId: 'T-9', reason: 'cancelled' },
      'T-9'
    )
    expect(sent1.length).toBe(1)

    // Calling replayDevicePending replays ONLY pre-connect close_unit (not duplicate task_cancel)
    hub.replayDevicePending('dev-1')
    const decoded = sent1.map((s) => JSON.parse(s) as { type: string })
    expect(decoded.map((d) => d.type)).toEqual(['task_cancel', 'close_unit'])

    // Supersede sock1 with sock2 -> messages arriving on sock1 must be ignored
    const sock2 = {
      readyState: 1,
      bufferedAmount: 0,
      send: () => undefined,
      ping: () => undefined,
      close: () => undefined,
      terminate: () => undefined,
      on: () => undefined,
    }
    hub.addDevice(sock2 as never, 'dev-1', 0)
    listeners1.get('message')?.(
      JSON.stringify({ v: CLOUD_PROTOCOL_VERSION, type: 'heartbeat', at: Date.now() })
    )
    expect(receivedFrames.length).toBe(0)
    hub.stop()
  })
})
