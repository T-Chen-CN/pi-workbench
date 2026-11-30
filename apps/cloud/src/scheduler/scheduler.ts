/**
 * 云端定时任务与提醒调度引擎（Personal Agent M2a）。
 *
 * 特性：
 * - 基于零依赖 `croner`（原生支持 IANA 时区、DST、5 段标准 Cron 与单次远期 Date）；
 * - 全部计划持久化在 `cloud.db`（`schedules` / `schedule_runs`），进程重启自动恢复；
 * - 停机期间错过的单次提醒在 15 分钟宽限窗内补触发，超窗标 `skipped` 防止积压轰炸；
 * - 安全护栏：最多 50 条启用任务、周期任务最小间隔 ≥ 5 分钟、同任务防重入。
 */

import { randomBytes } from 'node:crypto'
import { Cron } from 'croner'
import type {
  CloudScheduleCreator,
  CloudScheduleExecutionMode,
  CloudScheduleKind,
  CloudScheduleRecord,
  CloudScheduleRunRecord,
  CloudScheduleRunStatus,
  CloudStore,
} from '../store/store.js'

export const MAX_ENABLED_SCHEDULES = 50
export const MIN_CRON_INTERVAL_MS = 5 * 60 * 1000
export const MISSED_ONCE_GRACE_MS = 15 * 60 * 1000
export const DEFAULT_SCHEDULE_TIMEZONE = 'Asia/Shanghai'

export interface CreateScheduleInput {
  roleId?: string
  title: string
  kind: CloudScheduleKind
  cronExpr?: string | null
  /** 支持 epoch ms 或 ISO-8601 字符串 */
  runAt?: number | string | null
  timezone?: string
  prompt: string
  executionMode?: CloudScheduleExecutionMode
  enabled?: boolean
  createdBy?: CloudScheduleCreator
}

export interface UpdateScheduleInput {
  roleId?: string
  title?: string
  kind?: CloudScheduleKind
  cronExpr?: string | null
  runAt?: number | string | null
  timezone?: string
  prompt?: string
  executionMode?: CloudScheduleExecutionMode
  enabled?: boolean
}

export interface CloudSchedulerDeps {
  store: CloudStore
  onFire: (
    schedule: CloudScheduleRecord,
    context: { runId: string; trigger: 'scheduled' | 'manual' | 'grace'; firedAt: number }
  ) => Promise<{ ok: boolean; summary?: string; error?: string }>
  onNotice?: (level: 'info' | 'warn' | 'error', text: string, key?: string) => void
  logger: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
  now?: () => number
  /** 仅单测可覆盖最小间隔护栏，生产默认 5 分钟 */
  minCronIntervalMs?: number
  /** 仅单测可覆盖启动宽限窗，生产默认 15 分钟 */
  missedOnceGraceMs?: number
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz })
    return true
  } catch {
    return false
  }
}

export function parseRunAt(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed)
      return Number.isFinite(num) && num > 0 ? Math.floor(num) : null
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null
  }
  return null
}

/** 校验 5 段 Cron 表达式并计算下次触发时间，同时强制最小间隔护栏 */
export function validateCronSpec(
  cronExpr: string,
  timezone: string,
  minIntervalMs = MIN_CRON_INTERVAL_MS,
  referenceMs = Date.now()
): { ok: true; nextRunAt: number } | { ok: false; error: string } {
  const expr = cronExpr.trim()
  const parts = expr.split(/\s+/).filter(Boolean)
  if (parts.length !== 5) {
    return {
      ok: false,
      error: 'Cron expression must be standard 5-part format: "min hour day month weekday" (e.g. "0 9 * * *").',
    }
  }
  let probe: Cron | null = null
  try {
    probe = new Cron(expr, { timezone, paused: true, mode: '5-part' })
    const runs = probe.nextRuns(3, new Date(referenceMs))
    if (runs.length === 0) {
      return { ok: false, error: 'Cron expression has no upcoming execution time.' }
    }
    if (minIntervalMs > 0 && runs.length >= 2) {
      for (let i = 1; i < runs.length; i += 1) {
        const delta = runs[i].getTime() - runs[i - 1].getTime()
        if (delta < minIntervalMs) {
          const mins = Math.ceil(minIntervalMs / 60_000)
          return {
            ok: false,
            error: `Cron interval is too frequent (minimum allowed interval is ${mins} minutes).`,
          }
        }
      }
    }
    return { ok: true, nextRunAt: runs[0].getTime() }
  } catch (error) {
    return {
      ok: false,
      error: `Invalid cron expression: ${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    probe?.stop()
  }
}

export class CloudScheduler {
  private readonly jobs = new Map<string, Cron>()
  private readonly inFlight = new Set<string>()
  private started = false
  private stopped = false

  constructor(private readonly deps: CloudSchedulerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private minIntervalMs(): number {
    return this.deps.minCronIntervalMs ?? MIN_CRON_INTERVAL_MS
  }

  private graceMs(): number {
    return this.deps.missedOnceGraceMs ?? MISSED_ONCE_GRACE_MS
  }

  list(): CloudScheduleRecord[] {
    return this.deps.store.listSchedules()
  }

  get(id: string): CloudScheduleRecord | null {
    return this.deps.store.getSchedule(id)
  }

  listRuns(scheduleId?: string, limit = 30): CloudScheduleRunRecord[] {
    return this.deps.store.listScheduleRuns(scheduleId, limit)
  }

  /** 启动调度器：从 SQLite 恢复全部已启用计划，并处理停机期间错过的单次提醒 */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    const schedules = this.deps.store.listSchedules()
    const now = this.now()
    for (const schedule of schedules) {
      if (!schedule.enabled) continue
      if (schedule.kind === 'once') {
        const targetAt = schedule.runAt
        if (!targetAt) {
          this.disableSchedule(schedule, 'skipped', 'Missing runAt timestamp')
          continue
        }
        if (targetAt <= now) {
          if (now - targetAt <= this.graceMs()) {
            void this.executeSchedule(schedule.id, 'grace')
          } else {
            this.recordSkippedOnce(schedule, now, 'Missed run window while server was offline')
          }
          continue
        }
      }
      this.armJob(schedule)
    }
    this.deps.logger.info(`[cloud] scheduler started (${this.jobs.size} active schedule(s))`)
  }

  stop(): void {
    this.stopped = true
    for (const job of this.jobs.values()) {
      try {
        job.stop()
      } catch {
        // ignore
      }
    }
    this.jobs.clear()
  }

  create(
    input: CreateScheduleInput
  ): { ok: true; schedule: CloudScheduleRecord } | { ok: false; error: string } {
    const title = String(input.title ?? '').trim().slice(0, 120)
    if (!title) return { ok: false, error: 'title is required.' }
    const prompt = String(input.prompt ?? '').trim().slice(0, 4000)
    if (!prompt) return { ok: false, error: 'prompt is required.' }
    const kind: CloudScheduleKind = input.kind === 'once' ? 'once' : input.kind === 'cron' ? 'cron' : (null as never)
    if (!kind) return { ok: false, error: 'kind must be "cron" or "once".' }
    const timezone = String(input.timezone ?? DEFAULT_SCHEDULE_TIMEZONE).trim() || DEFAULT_SCHEDULE_TIMEZONE
    if (!isValidTimezone(timezone)) {
      return { ok: false, error: `Unknown IANA timezone: ${timezone}` }
    }
    const enabled = input.enabled !== false
    if (enabled && this.deps.store.countEnabledSchedules() >= MAX_ENABLED_SCHEDULES) {
      return {
        ok: false,
        error: `Maximum of ${MAX_ENABLED_SCHEDULES} enabled schedules reached.`,
      }
    }

    const now = this.now()
    let cronExpr: string | null = null
    let runAt: number | null = null
    let nextRunAt: number | null = null

    if (kind === 'cron') {
      const rawExpr = typeof input.cronExpr === 'string' ? input.cronExpr.trim() : ''
      if (!rawExpr) return { ok: false, error: 'cronExpr is required for cron schedules.' }
      const checked = validateCronSpec(rawExpr, timezone, this.minIntervalMs(), now)
      if (!checked.ok) return checked
      cronExpr = rawExpr
      nextRunAt = enabled ? checked.nextRunAt : null
    } else {
      const parsedAt = parseRunAt(input.runAt)
      if (!parsedAt) {
        return { ok: false, error: 'Valid runAt (ISO-8601 timestamp or epoch ms) is required for once schedules.' }
      }
      if (parsedAt <= now) {
        return { ok: false, error: 'runAt must be in the future.' }
      }
      runAt = parsedAt
      nextRunAt = enabled ? parsedAt : null
    }

    const executionMode: CloudScheduleExecutionMode =
      input.executionMode === 'subagent' ? 'subagent' : 'main'

    const roleId =
      typeof input.roleId === 'string' && input.roleId.trim() ? input.roleId.trim() : 'default'
    if (roleId !== 'default' && !this.deps.store.getRole(roleId)) {
      return { ok: false, error: `Unknown role: ${roleId}` }
    }

    const record: CloudScheduleRecord = {
      id: `sch-${randomBytes(4).toString('hex')}`,
      roleId,
      title,
      kind,
      cronExpr,
      runAt,
      timezone,
      prompt,
      executionMode,
      enabled,
      lastRunAt: null,
      nextRunAt,
      lastStatus: null,
      lastError: null,
      createdBy: input.createdBy === 'agent' ? 'agent' : 'user',
      createdAt: now,
      updatedAt: now,
    }
    this.deps.store.upsertSchedule(record)
    if (this.started && !this.stopped && record.enabled) {
      this.armJob(record)
    }
    return { ok: true, schedule: record }
  }

  update(
    id: string,
    patch: UpdateScheduleInput
  ): { ok: true; schedule: CloudScheduleRecord } | { ok: false; error: string } {
    const existing = this.deps.store.getSchedule(id)
    if (!existing) return { ok: false, error: `Schedule not found: ${id}` }

    const title =
      patch.title !== undefined ? String(patch.title).trim().slice(0, 120) : existing.title
    if (!title) return { ok: false, error: 'title cannot be empty.' }
    const prompt =
      patch.prompt !== undefined ? String(patch.prompt).trim().slice(0, 4000) : existing.prompt
    if (!prompt) return { ok: false, error: 'prompt cannot be empty.' }
    const kind: CloudScheduleKind =
      patch.kind !== undefined
        ? patch.kind === 'once' || patch.kind === 'cron'
          ? patch.kind
          : (null as never)
        : existing.kind
    if (!kind) return { ok: false, error: 'kind must be "cron" or "once".' }
    const timezone =
      patch.timezone !== undefined
        ? String(patch.timezone).trim() || DEFAULT_SCHEDULE_TIMEZONE
        : existing.timezone
    if (!isValidTimezone(timezone)) {
      return { ok: false, error: `Unknown IANA timezone: ${timezone}` }
    }
    const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : existing.enabled
    if (enabled && !existing.enabled && this.deps.store.countEnabledSchedules() >= MAX_ENABLED_SCHEDULES) {
      return {
        ok: false,
        error: `Maximum of ${MAX_ENABLED_SCHEDULES} enabled schedules reached.`,
      }
    }

    const now = this.now()
    let cronExpr = patch.cronExpr !== undefined ? (patch.cronExpr ? patch.cronExpr.trim() : null) : existing.cronExpr
    let runAt = patch.runAt !== undefined ? parseRunAt(patch.runAt) : existing.runAt
    let nextRunAt: number | null = null

    if (kind === 'cron') {
      runAt = null
      if (!cronExpr) return { ok: false, error: 'cronExpr is required for cron schedules.' }
      const checked = validateCronSpec(cronExpr, timezone, this.minIntervalMs(), now)
      if (!checked.ok) return checked
      nextRunAt = enabled ? checked.nextRunAt : null
    } else {
      cronExpr = null
      if (!runAt) return { ok: false, error: 'Valid runAt is required for once schedules.' }
      if (enabled && runAt <= now) {
        return { ok: false, error: 'runAt must be in the future to enable a one-shot schedule.' }
      }
      nextRunAt = enabled ? runAt : null
    }

    const executionMode: CloudScheduleExecutionMode =
      patch.executionMode !== undefined
        ? patch.executionMode === 'subagent'
          ? 'subagent'
          : 'main'
        : existing.executionMode

    const roleId =
      patch.roleId !== undefined
        ? String(patch.roleId).trim() || 'default'
        : existing.roleId || 'default'
    if (roleId !== 'default' && !this.deps.store.getRole(roleId)) {
      return { ok: false, error: `Unknown role: ${roleId}` }
    }

    const updated: CloudScheduleRecord = {
      ...existing,
      roleId,
      title,
      kind,
      cronExpr,
      runAt,
      timezone,
      prompt,
      executionMode,
      enabled,
      nextRunAt,
      updatedAt: now,
    }
    this.deps.store.upsertSchedule(updated)
    this.disarmJob(id)
    if (this.started && !this.stopped && updated.enabled) {
      this.armJob(updated)
    }
    return { ok: true, schedule: updated }
  }

  remove(id: string): boolean {
    this.disarmJob(id)
    return this.deps.store.deleteSchedule(id)
  }

  async runNow(
    id: string
  ): Promise<{ ok: true; run: CloudScheduleRunRecord } | { ok: false; error: string }> {
    const existing = this.deps.store.getSchedule(id)
    if (!existing) return { ok: false, error: `Schedule not found: ${id}` }
    const run = await this.executeSchedule(id, 'manual')
    if (!run) return { ok: false, error: 'Schedule is already running.' }
    return { ok: true, run }
  }

  private disarmJob(id: string): void {
    const existing = this.jobs.get(id)
    if (!existing) return
    try {
      existing.stop()
    } catch {
      // ignore
    }
    this.jobs.delete(id)
  }

  private armJob(schedule: CloudScheduleRecord): void {
    this.disarmJob(schedule.id)
    if (!schedule.enabled || this.stopped) return
    try {
      const job =
        schedule.kind === 'cron' && schedule.cronExpr
          ? new Cron(
              schedule.cronExpr,
              {
                timezone: schedule.timezone,
                mode: '5-part',
                protect: true,
                unref: true,
              },
              () => {
                void this.executeSchedule(schedule.id, 'scheduled')
              }
            )
          : schedule.kind === 'once' && schedule.runAt
            ? new Cron(
                new Date(schedule.runAt),
                {
                  maxRuns: 1,
                  protect: true,
                  unref: true,
                },
                () => {
                  void this.executeSchedule(schedule.id, 'scheduled')
                }
              )
            : null
      if (!job) return
      this.jobs.set(schedule.id, job)
      const computedNext = job.nextRun()?.getTime() ?? null
      if (computedNext !== schedule.nextRunAt) {
        this.deps.store.upsertSchedule({
          ...schedule,
          nextRunAt: computedNext,
        })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.logger.warn(`[cloud] failed to arm schedule ${schedule.id}: ${message}`)
      this.disableSchedule(schedule, 'failed', message)
    }
  }

  private disableSchedule(
    schedule: CloudScheduleRecord,
    status: CloudScheduleRunStatus,
    error: string | null
  ): void {
    this.disarmJob(schedule.id)
    this.deps.store.upsertSchedule({
      ...schedule,
      enabled: false,
      nextRunAt: null,
      lastStatus: status,
      lastError: error,
      updatedAt: this.now(),
    })
  }

  private recordSkippedOnce(schedule: CloudScheduleRecord, now: number, reason: string): void {
    const runId = `run-${randomBytes(4).toString('hex')}`
    this.deps.store.insertScheduleRun({
      id: runId,
      scheduleId: schedule.id,
      scheduleTitle: schedule.title,
      firedAt: now,
      completedAt: now,
      status: 'skipped',
      summary: null,
      error: reason,
    })
    this.disableSchedule(schedule, 'skipped', reason)
  }

  private async executeSchedule(
    scheduleId: string,
    trigger: 'scheduled' | 'manual' | 'grace'
  ): Promise<CloudScheduleRunRecord | null> {
    if (this.stopped || this.inFlight.has(scheduleId)) return null
    const schedule = this.deps.store.getSchedule(scheduleId)
    if (!schedule) return null

    this.inFlight.add(scheduleId)
    const firedAt = this.now()
    const runId = `run-${randomBytes(4).toString('hex')}`
    const run: CloudScheduleRunRecord = {
      id: runId,
      scheduleId: schedule.id,
      scheduleTitle: schedule.title,
      firedAt,
      completedAt: null,
      status: 'triggered',
      summary: null,
      error: null,
    }
    this.deps.store.insertScheduleRun(run)

    try {
      const outcome = await this.deps.onFire(schedule, { runId, trigger, firedAt })
      const completedAt = this.now()
      const status: CloudScheduleRunStatus = outcome.ok ? 'completed' : 'failed'
      const summary = outcome.summary ?? null
      const error = outcome.ok ? null : (outcome.error ?? 'Failed to wake cloud session')

      this.deps.store.updateScheduleRun(runId, { completedAt, status, summary, error })

      const latest = this.deps.store.getSchedule(scheduleId)
      if (latest) {
        const shouldDisableOnce = latest.kind === 'once' && trigger !== 'manual'
        if (shouldDisableOnce) this.disarmJob(scheduleId)
        const nextEnabled = shouldDisableOnce ? false : latest.enabled
        const nextRunAt = !nextEnabled
          ? null
          : latest.kind === 'cron'
            ? (this.jobs.get(scheduleId)?.nextRun()?.getTime() ?? null)
            : latest.runAt
        this.deps.store.upsertSchedule({
          ...latest,
          enabled: nextEnabled,
          lastRunAt: firedAt,
          nextRunAt,
          lastStatus: status,
          lastError: error,
          updatedAt: completedAt,
        })
      }

      this.deps.onNotice?.(
        outcome.ok ? 'info' : 'warn',
        outcome.ok
          ? `定时任务已触发：${schedule.title}`
          : `定时任务触发失败（${schedule.title}）：${error}`,
        `schedule-${runId}`
      )

      return { ...run, completedAt, status, summary, error }
    } catch (error) {
      const completedAt = this.now()
      const message = error instanceof Error ? error.message : String(error)
      this.deps.store.updateScheduleRun(runId, {
        completedAt,
        status: 'failed',
        summary: null,
        error: message,
      })
      const latest = this.deps.store.getSchedule(scheduleId)
      if (latest) {
        this.deps.store.upsertSchedule({
          ...latest,
          lastRunAt: firedAt,
          lastStatus: 'failed',
          lastError: message,
          updatedAt: completedAt,
        })
      }
      this.deps.logger.warn(`[cloud] schedule ${scheduleId} execution failed: ${message}`)
      return { ...run, completedAt, status: 'failed', error: message }
    } finally {
      this.inFlight.delete(scheduleId)
    }
  }
}
