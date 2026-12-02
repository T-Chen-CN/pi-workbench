import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { CloudStore } from '../../apps/cloud/src/store/store.js'
import {
  CloudScheduler,
  MAX_ENABLED_SCHEDULES,
  validateCronSpec,
} from '../../apps/cloud/src/scheduler/scheduler.js'
import { createCloudScheduleToolsExtension } from '../../apps/cloud/src/agent/tools.js'
import { createCloudServer } from '../../apps/cloud/src/main.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

describe('Cloud Scheduler & Reminders (M2a)', () => {
  it('validates 5-part cron expressions and rejects intervals under 5 minutes', () => {
    const daily = validateCronSpec('0 9 * * *', 'Asia/Shanghai')
    expect(daily.ok).toBe(true)

    const every5m = validateCronSpec('*/5 * * * *', 'Asia/Shanghai')
    expect(every5m.ok).toBe(true)

    const everyMin = validateCronSpec('* * * * *', 'Asia/Shanghai')
    expect(everyMin.ok).toBe(false)

    const sixPart = validateCronSpec('0 0 9 * * *', 'Asia/Shanghai')
    expect(sixPart.ok).toBe(false)

    const bad = validateCronSpec('not a cron', 'Asia/Shanghai')
    expect(bad.ok).toBe(false)
  })

  it('persists schedules across restarts, runs manual trigger, and applies missed-once grace vs skip policy', async () => {
    const dir = await makeTempDir('pi-cloud-sched-')
    let fakeNow = Date.parse('2026-12-01T08:00:00Z')
    const fired: Array<{ id: string; trigger: string }> = []

    const store1 = await CloudStore.open(dir)
    const sched1 = new CloudScheduler({
      store: store1,
      logger: silentLogger,
      now: () => fakeNow,
      onFire: async (schedule, ctx) => {
        fired.push({ id: schedule.id, trigger: ctx.trigger })
        return { ok: true, summary: `ok:${schedule.title}` }
      },
    })
    sched1.start()

    try {
      const cronRes = sched1.create({
        title: 'Daily Briefing',
        kind: 'cron',
        cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        prompt: 'Summarize AI news',
      })
      expect(cronRes.ok).toBe(true)
      if (!cronRes.ok) return

      // One-shot due in 10 minutes (will fall inside 15m grace window after restart at +20m)
      const graceOnce = sched1.create({
        title: 'Grace Reminder',
        kind: 'once',
        runAt: fakeNow + 10 * 60 * 1000,
        timezone: 'Asia/Shanghai',
        prompt: 'Remind meeting',
      })
      expect(graceOnce.ok).toBe(true)
      if (!graceOnce.ok) return

      // One-shot due in 1 minute (will be 19m overdue at +20m -> skipped!)
      const staleOnce = sched1.create({
        title: 'Stale Reminder',
        kind: 'once',
        runAt: fakeNow + 60 * 1000,
        timezone: 'Asia/Shanghai',
        prompt: 'Too old',
      })
      expect(staleOnce.ok).toBe(true)
      if (!staleOnce.ok) return

      // Manual run records a completed schedule_run
      const manual = await sched1.runNow(cronRes.schedule.id)
      expect(manual.ok).toBe(true)
      expect(fired).toEqual([{ id: cronRes.schedule.id, trigger: 'manual' }])
      expect(sched1.listRuns(cronRes.schedule.id)).toHaveLength(1)
      expect(sched1.listRuns(cronRes.schedule.id)[0].status).toBe('completed')

      sched1.stop()
      store1.close()

      // Simulate restart 20 minutes later
      fakeNow += 20 * 60 * 1000
      const store2 = await CloudStore.open(dir)
      const sched2 = new CloudScheduler({
        store: store2,
        logger: silentLogger,
        now: () => fakeNow,
        onFire: async (schedule, ctx) => {
          fired.push({ id: schedule.id, trigger: ctx.trigger })
          return { ok: true, summary: `restarted:${schedule.title}` }
        },
      })
      sched2.start()
      // Let microtask for grace execution settle
      await new Promise((resolve) => setTimeout(resolve, 25))

      try {
        expect(fired).toContainEqual({ id: graceOnce.schedule.id, trigger: 'grace' })
        expect(fired.some((f) => f.id === staleOnce.schedule.id)).toBe(false)

        const reloadedGrace = sched2.get(graceOnce.schedule.id)!
        expect(reloadedGrace.enabled).toBe(false)
        expect(reloadedGrace.lastStatus).toBe('completed')

        const reloadedStale = sched2.get(staleOnce.schedule.id)!
        expect(reloadedStale.enabled).toBe(false)
        expect(reloadedStale.lastStatus).toBe('skipped')

        const staleRuns = sched2.listRuns(staleOnce.schedule.id)
        expect(staleRuns).toHaveLength(1)
        expect(staleRuns[0].status).toBe('skipped')
      } finally {
        sched2.stop()
        store2.close()
      }
    } finally {
      sched1.stop()
      store1.close()
    }
  })

  it('enforces max enabled schedule cap and works via Agent tools', async () => {
    const dir = await makeTempDir('pi-cloud-sched-tools-')
    const store = await CloudStore.open(dir)
    const scheduler = new CloudScheduler({
      store,
      logger: silentLogger,
      onFire: async () => ({ ok: true }),
    })
    scheduler.start()

    try {
      const tools = new Map<string, { execute: (id: string, params: any) => Promise<any> }>()
      createCloudScheduleToolsExtension(scheduler)({
        registerTool(def: any) {
          tools.set(def.name, def)
        },
      } as any)

      const created = await tools.get('manage_schedule')!.execute('t1', {
        action: 'create',
        title: 'Morning check',
        kind: 'cron',
        cronExpr: '0 8 * * *',
        timezone: 'Asia/Shanghai',
        prompt: 'Check status',
      })
      expect(created.isError).toBe(false)
      const listRes = await tools.get('manage_schedule')!.execute('t2', { action: 'list' })
      expect(listRes.content[0].text).toContain('Morning check')

      const item = scheduler.list()[0]
      expect(item.createdBy).toBe('agent')

      const paused = await tools.get('manage_schedule')!.execute('t3', {
        action: 'update',
        id: item.id,
        enabled: false,
      })
      expect(paused.isError).toBe(false)
      expect(scheduler.get(item.id)?.enabled).toBe(false)

      const deleted = await tools.get('manage_schedule')!.execute('t4', {
        action: 'delete',
        id: item.id,
      })
      expect(deleted.isError).toBe(false)
      expect(scheduler.list()).toHaveLength(0)

      // Fill up to MAX_ENABLED_SCHEDULES
      for (let i = 0; i < MAX_ENABLED_SCHEDULES; i += 1) {
        const res = scheduler.create({
          title: `Job ${i}`,
          kind: 'cron',
          cronExpr: '0 9 * * *',
          prompt: `Run ${i}`,
        })
        expect(res.ok).toBe(true)
      }
      const overflow = scheduler.create({
        title: 'Overflow',
        kind: 'cron',
        cronExpr: '0 9 * * *',
        prompt: 'Too many',
      })
      expect(overflow.ok).toBe(false)
    } finally {
      scheduler.stop()
      store.close()
    }
  })

  it('serves /v1/schedules CRUD and /v1/reminders over HTTP', async () => {
    const dir = await makeTempDir('pi-cloud-sched-http-')
    const server = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        cookieSecret: 'test-cookie-secret-32-chars-minimum!!',
        encryptionKey: randomBytes(32),
      },
      { webAccessExtensionPaths: () => [] }
    )
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`

    try {
      await fetch(`${base}/v1/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ password: 'Password123!' }),
      })
      const login = await fetch(`${base}/v1/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ password: 'Password123!' }),
      })
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

      const created = await fetch(`${base}/v1/schedules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, origin: base },
        body: JSON.stringify({
          title: 'HTTP Daily',
          kind: 'cron',
          cronExpr: '30 9 * * *',
          timezone: 'Asia/Shanghai',
          prompt: 'Send daily digest',
        }),
      })
      expect(created.status).toBe(200)
      const { schedule } = (await created.json()) as { schedule: { id: string; enabled: boolean } }
      expect(schedule.id).toMatch(/^sch-/)
      expect(schedule.enabled).toBe(true)

      const list = await fetch(`${base}/v1/schedules`, { headers: { cookie } })
      expect(list.status).toBe(200)
      const listJson = (await list.json()) as { schedules: Array<{ id: string }> }
      expect(listJson.schedules).toHaveLength(1)

      const patched = await fetch(`${base}/v1/schedules/${schedule.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie, origin: base },
        body: JSON.stringify({ enabled: false }),
      })
      expect(patched.status).toBe(200)
      expect(((await patched.json()) as { schedule: { enabled: boolean } }).schedule.enabled).toBe(false)

      const deleted = await fetch(`${base}/v1/schedules/${schedule.id}`, {
        method: 'DELETE',
        headers: { cookie, origin: base },
      })
      expect(deleted.status).toBe(200)

      const reminders = await fetch(`${base}/v1/reminders`, { headers: { cookie } })
      expect(reminders.status).toBe(200)
      expect(((await reminders.json()) as { runs: unknown[] }).runs).toEqual([])
    } finally {
      await server.close()
    }
  })
})
