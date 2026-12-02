/**
 * 云端定时任务与提醒调度引擎（Personal Agent M2a）。
 *
 * 特性：
 * - 基于零依赖 `croner`（原生支持 IANA 时区、DST、5 段标准 Cron 与单次远期 Date）；
 * - 全部计划持久化在 `cloud.db`（`schedules` / `schedule_runs`），进程重启自动恢复；
 * - 停机期间错过的单次提醒在 15 分钟宽限窗内补触发，超窗标 `skipped` 防止积压轰炸；
 * - 安全护栏：最多 50 条启用任务、周期任务最小间隔 ≥ 5 分钟（静态分析 + 64 次采样 + 运行时 interval 护栏）、同任务防重入。
 */

import { randomBytes } from 'node:crypto'
import { Cron, CronPattern } from 'croner'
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
/** 周期任务连续失败达到阈值后自动暂停并通知归属 Agent 主动说明 */
export const DEFAULT_SCHEDULE_CIRCUIT_BREAKER_FAILURES = 5
/** JS Date 合法时间戳边界与单次提醒最大合理跨度（100 年） */
const MAX_SAFE_DATE_MS = 8.64e15
const MAX_ONCE_HORIZON_MS = 100 * 365 * 24 * 60 * 60 * 1000
const NAIVE_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/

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
  /** 连续失败触发熔断自动暂停时回调：由服务端唤醒归属 Agent 主动向用户解释原因与排查建议 */
  onCircuitBreak?: (
    schedule: CloudScheduleRecord,
    lastError: string,
    consecutiveFailures: number
  ) => Promise<void> | void
  /** 检查是否已有同一 scheduleId 的后台 Sub-Agent 正在运行，防止上一轮未完又叠加触发 */
  hasActiveSubagentForSchedule?: (scheduleId: string) => boolean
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
  /** 连续失败熔断阈值（默认 5） */
  circuitBreakerThreshold?: number
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** 计算指定 UTC 毫秒在目标 IANA 时区的本地年月日时分秒对应的 UTC 毫秒（用于精确反算本地墙钟 -> UTC） */
export function getZonedWallClockAsUtcMs(utcMs: number, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(new Date(utcMs))
  const read = (type: string): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? '0', 10)
  const hour = read('hour') % 24
  return Date.UTC(read('year'), read('month') - 1, read('day'), hour, read('minute'), read('second'))
}

/** 计算指定 IANA 时区当日 00:00:00 的精确 UTC 毫秒时间戳（两轮不动点迭代收敛 DST 切换日） */
export function startOfLocalDayUtcMs(nowMs: number, timeZone = DEFAULT_SCHEDULE_TIMEZONE): number {
  const tz = isValidTimezone(timeZone) ? timeZone : DEFAULT_SCHEDULE_TIMEZONE
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs))
    const read = (type: string): number =>
      Number.parseInt(parts.find((p) => p.type === type)?.value ?? '0', 10)
    const year = read('year')
    const month = read('month')
    const day = read('day')
    if (year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const desiredWallUtc = Date.UTC(year, month - 1, day, 0, 0, 0)
      let guess = desiredWallUtc
      for (let i = 0; i < 3; i += 1) {
        const observedWall = getZonedWallClockAsUtcMs(guess, tz)
        const diff = observedWall - desiredWallUtc
        guess -= diff
        if (diff === 0) break
      }
      if (Number.isFinite(guess) && guess >= 0) return guess
    }
  } catch {
    // fallback to UTC midnight
  }
  const d = new Date(nowMs)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

/** 将不含时区偏移的 ISO 墙钟时间按指定 IANA 时区换算为 UTC 毫秒 */
function parseNaiveIsoInTimezone(
  match: RegExpExecArray,
  timeZone: string
): number | null {
  const year = Number.parseInt(match[1], 10)
  const month = Number.parseInt(match[2], 10)
  const day = Number.parseInt(match[3], 10)
  const hour = Number.parseInt(match[4], 10)
  const minute = Number.parseInt(match[5], 10)
  const second = match[6] ? Number.parseInt(match[6], 10) : 0
  const ms = match[7] ? Number.parseInt(match[7].padEnd(3, '0'), 10) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const desiredWallUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  // 校验非法日历日（如 2 月 30 日）
  const check = new Date(desiredWallUtc)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null
  }
  // 两轮不动点迭代收敛 DST 偏移
  let guess = desiredWallUtc
  for (let i = 0; i < 2; i += 1) {
    const observedWall = getZonedWallClockAsUtcMs(guess, timeZone)
    const diff = observedWall - desiredWallUtc
    guess -= diff
    if (diff === 0) break
  }
  const result = guess + ms
  return Number.isFinite(result) && Math.abs(result) <= MAX_SAFE_DATE_MS ? result : null
}

function isValidEpochMs(ms: number): boolean {
  return Number.isFinite(ms) && ms > 0 && Math.abs(ms) <= MAX_SAFE_DATE_MS && !Number.isNaN(new Date(ms).getTime())
}

export function parseRunAt(
  raw: number | string | null | undefined,
  timezone = DEFAULT_SCHEDULE_TIMEZONE
): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'number') {
    const floor = Math.floor(raw)
    return isValidEpochMs(floor) ? floor : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed)
      const floor = Math.floor(num)
      return isValidEpochMs(floor) ? floor : null
    }
    const naive = NAIVE_ISO_RE.exec(trimmed)
    if (naive) {
      const tz = isValidTimezone(timezone) ? timezone : DEFAULT_SCHEDULE_TIMEZONE
      const zoned = parseNaiveIsoInTimezone(naive, tz)
      return zoned !== null && isValidEpochMs(zoned) ? Math.floor(zoned) : null
    }
    const parsed = Date.parse(trimmed)
    const floor = Math.floor(parsed)
    return isValidEpochMs(floor) ? floor : null
  }
  return null
}

/** 静态分析 5 段 Cron 的分钟与小时激活位，封堵如 `0,5,10-59 * * * *` 的前几次采样绕过 */
function hasSubIntervalStaticPattern(pattern: CronPattern, minIntervalMs: number): boolean {
  if (minIntervalMs <= 60_000) return false
  const minMinutes = Math.ceil(minIntervalMs / 60_000)
  const activeMinutes: number[] = []
  for (let m = 0; m < 60; m += 1) {
    if (pattern.minute[m]) activeMinutes.push(m)
  }
  if (activeMinutes.length >= 2) {
    for (let i = 1; i < activeMinutes.length; i += 1) {
      if (activeMinutes[i] - activeMinutes[i - 1] < minMinutes) {
        return true
      }
    }
  }
  // 检查跨小时边界：若存在相邻两个激活小时（含 23 -> 0），首尾分钟差也必须 >= minMinutes
  if (activeMinutes.length >= 1) {
    const activeHours: number[] = []
    for (let h = 0; h < 24; h += 1) {
      if (pattern.hour[h]) activeHours.push(h)
    }
    let hasAdjacentHours = false
    for (let i = 1; i < activeHours.length; i += 1) {
      if (activeHours[i] - activeHours[i - 1] === 1) {
        hasAdjacentHours = true
        break
      }
    }
    if (!hasAdjacentHours && activeHours.includes(23) && activeHours.includes(0)) {
      hasAdjacentHours = true
    }
    if (hasAdjacentHours) {
      const wrapGap = 60 - activeMinutes[activeMinutes.length - 1] + activeMinutes[0]
      if (wrapGap < minMinutes) return true
    }
  }
  return false
}

/** 校验 5 段 Cron 表达式并计算下次触发时间，同时强制静态 + 64 次扩展采样的最小间隔护栏 */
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
    const parsedPattern = new CronPattern(expr, timezone, { mode: '5-part' })
    if (minIntervalMs > 0 && hasSubIntervalStaticPattern(parsedPattern, minIntervalMs)) {
      const mins = Math.ceil(minIntervalMs / 60_000)
      return {
        ok: false,
        error: `Cron interval is too frequent (minimum allowed interval is ${mins} minutes).`,
      }
    }
    probe = new Cron(expr, { timezone, paused: true, mode: '5-part' })
    const runs = probe.nextRuns(64, new Date(referenceMs))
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
  private readonly inFlightPromises = new Set<Promise<unknown>>()
  private started = false
  private acceptingNewRuns = true
  private storeClosed = false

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

  private circuitBreakerThreshold(): number {
    const raw = this.deps.circuitBreakerThreshold
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
      ? Math.floor(raw)
      : DEFAULT_SCHEDULE_CIRCUIT_BREAKER_FAILURES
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

  /** 启动调度器：从 SQLite 恢复全部已启用计划，并异步延迟补跑停机期间错过的单次提醒 */
  start(): void {
    if (this.started || !this.acceptingNewRuns) return
    this.started = true
    const schedules = this.deps.store.listSchedules()
    const now = this.now()
    const graceMainIds: string[] = []
    const graceSubagentIds: string[] = []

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
            if (schedule.executionMode === 'subagent') {
              graceSubagentIds.push(schedule.id)
            } else {
              graceMainIds.push(schedule.id)
            }
          } else {
            this.recordSkippedOnce(schedule, now, 'Missed run window while server was offline')
          }
          continue
        }
      }
      this.armJob(schedule)
    }

    // 必须通过 queueMicrotask 延后补跑，避免在 createCloudServer 同步装配阶段就触发 onFire 撞上 TDZ
    if (graceMainIds.length > 0 || graceSubagentIds.length > 0) {
      const graceChain = new Promise<void>((resolve) => {
        queueMicrotask(() => {
          void (async () => {
            try {
              for (const scheduleId of graceMainIds) {
                if (!this.acceptingNewRuns) break
                await this.executeSchedule(scheduleId, 'grace')
              }
              // 串行错峰补跑错过的后台调研单次任务，避免同时启动撞爆 3 并发上限
              for (let i = 0; i < graceSubagentIds.length; i += 1) {
                if (!this.acceptingNewRuns) break
                const scheduleId = graceSubagentIds[i]!
                await this.executeSchedule(scheduleId, 'grace')
                if (i + 1 < graceSubagentIds.length && this.acceptingNewRuns) {
                  await new Promise<void>((r) => {
                    const t = setTimeout(r, 250)
                    t.unref?.()
                  })
                }
              }
            } finally {
              resolve()
            }
          })()
        })
      })
      this.trackInFlight(graceChain)
    }

    this.deps.logger.info(`[cloud] scheduler started (${this.jobs.size} active schedule(s))`)
  }

  stop(): void {
    this.acceptingNewRuns = false
    for (const job of this.jobs.values()) {
      try {
        job.stop()
      } catch {
        // ignore
      }
    }
    this.jobs.clear()
  }

  /** 停机等待在途定时回调执行完毕（带超时防阻塞退出；期间允许在途任务完成终态持久化） */
  async awaitIdle(timeoutMs = 3_000): Promise<void> {
    if (this.inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightPromises]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        }),
      ])
    }
    this.storeClosed = true
  }

  private trackInFlight<T>(promise: Promise<T>): Promise<T> {
    this.inFlightPromises.add(promise)
    const cleanup = () => {
      this.inFlightPromises.delete(promise)
    }
    void promise.then(cleanup, cleanup)
    return promise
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
      const parsedAt = parseRunAt(input.runAt, timezone)
      if (!parsedAt) {
        return { ok: false, error: 'Valid runAt (ISO-8601 timestamp or epoch ms) is required for once schedules.' }
      }
      if (parsedAt <= now) {
        return { ok: false, error: 'runAt must be in the future.' }
      }
      if (parsedAt - now > MAX_ONCE_HORIZON_MS) {
        return { ok: false, error: 'runAt is too far in the future.' }
      }
      runAt = parsedAt
      nextRunAt = enabled ? parsedAt : null
    }

    const executionMode: CloudScheduleExecutionMode =
      input.executionMode === 'subagent' ? 'subagent' : 'main'

    const roleId =
      typeof input.roleId === 'string' && input.roleId.trim() ? input.roleId.trim() : 'default'
    const boundRole = this.deps.store.getRole(roleId)
    if (roleId !== 'default' && !boundRole) {
      return { ok: false, error: `Unknown role: ${roleId}` }
    }
    if (boundRole?.archived) {
      return { ok: false, error: `Role "${boundRole.name}" is archived.` }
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
      consecutiveFailures: 0,
      createdBy: input.createdBy === 'agent' ? 'agent' : 'user',
      createdAt: now,
      updatedAt: now,
    }
    this.deps.store.upsertSchedule(record)
    if (this.started && this.acceptingNewRuns && record.enabled) {
      const armed = this.armJob(record, { disableOnFailure: false })
      if (!armed.ok) {
        this.deps.store.deleteSchedule(record.id)
        return { ok: false, error: armed.error }
      }
    }
    return { ok: true, schedule: this.deps.store.getSchedule(record.id) ?? record }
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
    let runAt = patch.runAt !== undefined ? parseRunAt(patch.runAt, timezone) : existing.runAt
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
      if (enabled && runAt - now > MAX_ONCE_HORIZON_MS) {
        return { ok: false, error: 'runAt is too far in the future.' }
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
    const boundRole = this.deps.store.getRole(roleId)
    if (roleId !== 'default' && !boundRole) {
      return { ok: false, error: `Unknown role: ${roleId}` }
    }
    if (enabled && boundRole?.archived) {
      return { ok: false, error: `Role "${boundRole.name}" is archived.` }
    }

    const resetFailures =
      (enabled && !existing.enabled) ||
      patch.cronExpr !== undefined ||
      patch.runAt !== undefined ||
      patch.prompt !== undefined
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
      consecutiveFailures: resetFailures ? 0 : (existing.consecutiveFailures ?? 0),
      updatedAt: now,
    }
    this.deps.store.upsertSchedule(updated)
    this.disarmJob(id)
    if (this.started && this.acceptingNewRuns && updated.enabled) {
      const armed = this.armJob(updated, { disableOnFailure: false })
      if (!armed.ok) {
        this.deps.store.upsertSchedule(existing)
        if (existing.enabled) this.armJob(existing)
        return { ok: false, error: armed.error }
      }
    }
    return { ok: true, schedule: this.deps.store.getSchedule(id) ?? updated }
  }

  remove(id: string): boolean {
    this.disarmJob(id)
    return this.deps.store.deleteSchedule(id)
  }

  /** 角色被删除时同步解除内存定时器并持久化停用关联定时任务 */
  pauseByRole(roleId: string): number {
    for (const schedule of this.deps.store.listSchedules()) {
      if (schedule.roleId === roleId) {
        this.disarmJob(schedule.id)
      }
    }
    return this.deps.store.pauseSchedulesByRole(roleId, this.now())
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

  private armJob(
    schedule: CloudScheduleRecord,
    options: { disableOnFailure?: boolean } = {}
  ): { ok: true } | { ok: false; error: string } {
    this.disarmJob(schedule.id)
    if (!schedule.enabled || !this.acceptingNewRuns) return { ok: true }
    try {
      // 不在 croner 传 interval：validateCronSpec 已在创建/更新时强制 5 分钟下限，
      // croner 的 interval 在事件循环抖动 >1s 时会误跳过整拍（例如 */5 变每 10 分钟）。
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
              () => this.executeSchedule(schedule.id, 'scheduled').then(() => undefined)
            )
          : schedule.kind === 'once' && schedule.runAt
            ? new Cron(
                new Date(schedule.runAt),
                {
                  maxRuns: 1,
                  protect: true,
                  unref: true,
                },
                () => this.executeSchedule(schedule.id, 'scheduled').then(() => undefined)
              )
            : null
      if (!job) return { ok: false, error: 'Schedule has neither cronExpr nor runAt.' }
      const now = this.now()
      const computedNext =
        job.nextRun(new Date(now))?.getTime() ??
        (schedule.kind === 'once' && schedule.runAt && schedule.runAt > now
          ? schedule.runAt
          : null)
      if (computedNext === null) {
        job.stop()
        const msg = 'Schedule has no upcoming execution time.'
        if (options.disableOnFailure !== false) {
          this.disableSchedule(schedule, 'skipped', msg)
          return { ok: true }
        }
        return { ok: false, error: msg }
      }
      this.jobs.set(schedule.id, job)
      if (computedNext !== schedule.nextRunAt) {
        this.deps.store.upsertSchedule({
          ...schedule,
          nextRunAt: computedNext,
        })
      }
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.logger.warn(`[cloud] failed to arm schedule ${schedule.id}: ${message}`)
      if (options.disableOnFailure !== false) {
        this.disableSchedule(schedule, 'failed', message)
      }
      return { ok: false, error: message }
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

  private executeSchedule(
    scheduleId: string,
    trigger: 'scheduled' | 'manual' | 'grace'
  ): Promise<CloudScheduleRunRecord | null> {
    if (!this.acceptingNewRuns || this.inFlight.has(scheduleId)) return Promise.resolve(null)
    const schedule = this.deps.store.getSchedule(scheduleId)
    if (!schedule) return Promise.resolve(null)
    if (
      schedule.executionMode === 'subagent' &&
      this.deps.hasActiveSubagentForSchedule?.(scheduleId)
    ) {
      this.deps.logger.info(
        `[cloud] skipping overlapping subagent schedule "${schedule.title}" (${scheduleId}): previous run still active`
      )
      return Promise.resolve(null)
    }

    const task = (async (): Promise<CloudScheduleRunRecord | null> => {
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

      // 崩溃幂等保护：单次提醒在触发前先持久化标记已停用，避免执行期间崩溃重启后宽限窗重复触发
      const shouldDisableOnce = schedule.kind === 'once' && trigger !== 'manual'
      if (shouldDisableOnce) {
        this.disarmJob(scheduleId)
        this.deps.store.upsertSchedule({
          ...schedule,
          enabled: false,
          lastRunAt: firedAt,
          nextRunAt: null,
          lastStatus: 'triggered',
          lastError: null,
          updatedAt: firedAt,
        })
      }

      const persistTerminalOutcome = (
        status: CloudScheduleRunStatus,
        summary: string | null,
        error: string | null,
        completedAt: number
      ): { circuitBrokenSchedule: CloudScheduleRecord | null; failureCount: number } => {
        if (this.storeClosed) return { circuitBrokenSchedule: null, failureCount: 0 }
        try {
          this.deps.store.updateScheduleRun(runId, { completedAt, status, summary, error })
          const latest = this.deps.store.getSchedule(scheduleId)
          if (!latest) return { circuitBrokenSchedule: null, failureCount: 0 }
          const disableOnce = latest.kind === 'once' && trigger !== 'manual'
          if (disableOnce) this.disarmJob(scheduleId)
          let nextEnabled = disableOnce ? false : latest.enabled
          const prevFailures = latest.consecutiveFailures ?? 0
          const nextFailures = status === 'completed' ? 0 : prevFailures + 1
          let circuitBrokenSchedule: CloudScheduleRecord | null = null
          const threshold = this.circuitBreakerThreshold()
          if (status === 'failed' && latest.kind === 'cron' && nextEnabled && nextFailures >= threshold) {
            nextEnabled = false
            this.disarmJob(scheduleId)
          }
          const nextRunAt = !nextEnabled
            ? null
            : latest.kind === 'cron'
              ? (this.jobs.get(scheduleId)?.nextRun()?.getTime() ?? null)
              : latest.runAt
          const updatedRecord: CloudScheduleRecord = {
            ...latest,
            enabled: nextEnabled,
            lastRunAt: firedAt,
            nextRunAt,
            lastStatus: status,
            lastError: error,
            consecutiveFailures: nextFailures,
            updatedAt: completedAt,
          }
          this.deps.store.upsertSchedule(updatedRecord)
          if (status === 'failed' && latest.kind === 'cron' && latest.enabled && !nextEnabled) {
            circuitBrokenSchedule = updatedRecord
          }
          return { circuitBrokenSchedule, failureCount: nextFailures }
        } catch (persistErr) {
          this.deps.logger.warn(`[cloud] schedule ${scheduleId} outcome persist failed:`, persistErr)
          return { circuitBrokenSchedule: null, failureCount: 0 }
        }
      }

      try {
        const outcome = await this.deps.onFire(schedule, { runId, trigger, firedAt })
        const completedAt = this.now()
        const status: CloudScheduleRunStatus = outcome.ok ? 'completed' : 'failed'
        const summary = outcome.summary ?? null
        const error = outcome.ok ? null : (outcome.error ?? 'Failed to wake cloud session')

        const { circuitBrokenSchedule, failureCount } = persistTerminalOutcome(
          status,
          summary,
          error,
          completedAt
        )
        if (!this.storeClosed) {
          if (circuitBrokenSchedule) {
            this.deps.onNotice?.(
              'warn',
              `定时任务「${schedule.title}」已连续失败 ${failureCount} 次，已自动暂停，将由对应角色向你说明原因`,
              `schedule-circuit-${schedule.id}-${completedAt}`
            )
            if (this.deps.onCircuitBreak) {
              void Promise.resolve(
                this.deps.onCircuitBreak(
                  circuitBrokenSchedule,
                  error ?? 'Unknown schedule failure',
                  failureCount
                )
              ).catch((cbErr) => {
                this.deps.logger.warn(`[cloud] schedule circuit-breaker callback failed (${schedule.id}):`, cbErr)
              })
            }
          } else {
            this.deps.onNotice?.(
              outcome.ok ? 'info' : 'warn',
              outcome.ok
                ? `定时任务已触发：${schedule.title}`
                : `定时任务触发失败（${schedule.title}）：${error}`,
              `schedule-${runId}`
            )
          }
        }

        return { ...run, completedAt, status, summary, error }
      } catch (error) {
        const completedAt = this.now()
        const message = error instanceof Error ? error.message : String(error)
        const { circuitBrokenSchedule, failureCount } = persistTerminalOutcome(
          'failed',
          null,
          message,
          completedAt
        )
        if (!this.storeClosed && circuitBrokenSchedule) {
          this.deps.onNotice?.(
            'warn',
            `定时任务「${schedule.title}」已连续失败 ${failureCount} 次，已自动暂停，将由对应角色向你说明原因`,
            `schedule-circuit-${schedule.id}-${completedAt}`
          )
          if (this.deps.onCircuitBreak) {
            void Promise.resolve(
              this.deps.onCircuitBreak(circuitBrokenSchedule, message, failureCount)
            ).catch((cbErr) => {
              this.deps.logger.warn(`[cloud] schedule circuit-breaker callback failed (${schedule.id}):`, cbErr)
            })
          }
        }
        this.deps.logger.warn(`[cloud] schedule ${scheduleId} execution failed: ${message}`)
        return { ...run, completedAt, status: 'failed', error: message }
      } finally {
        this.inFlight.delete(scheduleId)
      }
    })()

    return this.trackInFlight(task)
  }
}
