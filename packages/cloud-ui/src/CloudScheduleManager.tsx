import React, { useRef, useState } from 'react'
import { Clock, History, Pause, Pencil, Play, Plus, RefreshCw, Trash2, Zap } from 'lucide-react'
import { translate, type Language, type TranslationKey, type TranslationParams } from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  Card,
  CardHeader,
  DataText,
  EmptyState,
  Field,
  IconButton,
  Input,
  Modal,
  Select,
  Spinner,
  StatusText,
  Textarea,
} from '@pi-workbench/ui'
import { formatCloudDateTime } from './format'
import { CloudConfirmDangerModal } from './ConfirmDangerModal'
import type {
  CloudRoleSummaryRow,
  CloudScheduleCreateInput,
  CloudScheduleExecutionMode,
  CloudScheduleItem,
  CloudScheduleKind,
  CloudScheduleRunItem,
  CloudScheduleRunStatus,
  CloudScheduleUpdateInput,
} from './types'

export interface CloudScheduleManagerProps {
  schedules: CloudScheduleItem[]
  recentRuns?: CloudScheduleRunItem[]
  roles?: CloudRoleSummaryRow[]
  defaultRoleId?: string
  loading?: boolean
  language?: Language
  onRefresh: () => Promise<void> | void
  onCreate: (input: CloudScheduleCreateInput) => Promise<{ ok: boolean; error?: string }>
  onUpdate: (
    id: string,
    patch: CloudScheduleUpdateInput
  ) => Promise<{ ok: boolean; error?: string }>
  onDelete: (id: string) => Promise<{ ok: boolean; error?: string }>
  onRunNow: (id: string) => Promise<{ ok: boolean; error?: string }>
  onLoadRuns?: (scheduleId: string) => Promise<CloudScheduleRunItem[]>
  className?: string
}

function scheduleRunStatusLabel(
  status: CloudScheduleRunStatus | null | undefined,
  t: (key: TranslationKey, params?: TranslationParams) => string
): string {
  switch (status) {
    case 'completed':
      return t('cloudScheduleRunStatusCompleted')
    case 'failed':
      return t('cloudScheduleRunStatusFailed')
    case 'skipped':
      return t('cloudScheduleRunStatusSkipped')
    case 'triggered':
      return t('cloudScheduleRunStatusTriggered')
    default:
      return ''
  }
}

function toDatetimeLocalValue(epochMs: number | null): string {
  const date = new Date(epochMs ?? Date.now() + 60 * 60 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

/**
 * 将 `<input type="datetime-local">` 字符串（`YYYY-MM-DDTHH:mm`）按用户指定 IANA 时区换算为 UTC 时间戳。
 * 若浏览器不支持指定时区或格式不合法，则退回浏览器本地解析。
 */
function parseDateTimeInTimezone(localIso: string, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localIso.trim())
  if (!m) return Number.NaN
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = m[6] ? Number(m[6]) : 0
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second)
  const cleanTz = tz.trim()
  if (!cleanTz) return new Date(localIso).getTime()
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: cleanTz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    const readOffsetMs = (utcMs: number): number => {
      const parts = fmt.formatToParts(new Date(utcMs))
      const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0')
      const h = get('hour') === 24 ? 0 : get('hour')
      const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), h, get('minute'), get('second'))
      return asUtc - utcMs
    }
    const offset1 = readOffsetMs(utcGuess)
    const candidate = utcGuess - offset1
    const offset2 = readOffsetMs(candidate)
    return utcGuess - offset2
  } catch {
    return new Date(localIso).getTime()
  }
}

/**
 * 桌面端与云端 Web 共用的定时任务 / 提醒管理面板（Personal Agent M2a）。
 */
export const CloudScheduleManager: React.FC<CloudScheduleManagerProps> = ({
  schedules,
  recentRuns = [],
  roles = [],
  defaultRoleId = 'default',
  loading = false,
  language = 'zh',
  onRefresh,
  onCreate,
  onUpdate,
  onDelete,
  onRunNow,
  onLoadRuns,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const activeRoles = roles.filter((r) => !r.archived)
  const resolveRoleName = (roleId?: string): string | null => {
    if (!roleId) return null
    const found = roles.find((r) => r.id === roleId)
    return found ? found.name : roleId === 'default' ? null : roleId
  }

  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null)
  const [runsBySchedule, setRunsBySchedule] = useState<Record<string, CloudScheduleRunItem[]>>({})
  const [loadingRunsId, setLoadingRunsId] = useState<string | null>(null)
  const runsReqSeqRef = useRef(0)

  const toggleScheduleRuns = async (scheduleId: string) => {
    if (expandedRunsId === scheduleId) {
      runsReqSeqRef.current += 1
      setExpandedRunsId(null)
      setLoadingRunsId(null)
      return
    }
    setExpandedRunsId(scheduleId)
    if (!onLoadRuns) return
    const seq = ++runsReqSeqRef.current
    setLoadingRunsId(scheduleId)
    try {
      const items = await onLoadRuns(scheduleId)
      if (runsReqSeqRef.current !== seq) return
      setRunsBySchedule((prev) => ({ ...prev, [scheduleId]: items }))
    } finally {
      if (runsReqSeqRef.current === seq) {
        setLoadingRunsId((prev) => (prev === scheduleId ? null : prev))
      }
    }
  }

  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<CloudScheduleItem | null>(null)
  const [roleId, setRoleId] = useState(defaultRoleId)
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<CloudScheduleKind>('cron')
  const [cronExpr, setCronExpr] = useState('0 9 * * *')
  const [runAtLocal, setRunAtLocal] = useState(() => toDatetimeLocalValue(null))
  const [timezone, setTimezone] = useState(() => defaultTimezone())
  const [prompt, setPrompt] = useState('')
  const [executionMode, setExecutionMode] = useState<CloudScheduleExecutionMode>('main')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')

  const [busyId, setBusyId] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<CloudScheduleItem | null>(null)

  const openCreate = () => {
    setEditing(null)
    setRoleId(defaultRoleId || 'default')
    setTitle('')
    setKind('cron')
    setCronExpr('0 9 * * *')
    setRunAtLocal(toDatetimeLocalValue(null))
    setTimezone(defaultTimezone())
    setPrompt('')
    setExecutionMode('main')
    setFormError('')
    setEditorOpen(true)
  }

  const openEdit = (item: CloudScheduleItem) => {
    setEditing(item)
    setRoleId(item.roleId || 'default')
    setTitle(item.title)
    setKind(item.kind)
    setCronExpr(item.cronExpr ?? '0 9 * * *')
    setRunAtLocal(toDatetimeLocalValue(item.runAt))
    setTimezone(item.timezone || defaultTimezone())
    setPrompt(item.prompt)
    setExecutionMode(item.executionMode === 'subagent' ? 'subagent' : 'main')
    setFormError('')
    setEditorOpen(true)
  }

  const submitForm = async () => {
    const cleanTitle = title.trim()
    const cleanPrompt = prompt.trim()
    if (!cleanTitle || !cleanPrompt) {
      setFormError(language === 'zh' ? '请填写任务名称与执行指令' : 'Title and instruction are required.')
      return
    }
    const cleanTz = timezone.trim() || 'Asia/Shanghai'
    let parsedRunAt: number | undefined
    if (kind === 'cron') {
      if (!cronExpr.trim()) {
        setFormError(t('cloudScheduleCronRequired'))
        return
      }
    } else {
      parsedRunAt = parseDateTimeInTimezone(runAtLocal, cleanTz)
      if (!Number.isFinite(parsedRunAt)) {
        setFormError(t('cloudScheduleOnceInvalidTime'))
        return
      }
    }
    const payload: CloudScheduleCreateInput = {
      ...(roleId ? { roleId } : {}),
      title: cleanTitle,
      kind,
      timezone: cleanTz,
      prompt: cleanPrompt,
      executionMode,
      ...(kind === 'cron' ? { cronExpr: cronExpr.trim() } : { runAt: parsedRunAt }),
    }
    setSaving(true)
    setFormError('')
    try {
      const res = editing ? await onUpdate(editing.id, payload) : await onCreate(payload)
      if (!res.ok) {
        setFormError(res.error || t('unknownError'))
        return
      }
      setEditorOpen(false)
    } finally {
      setSaving(false)
    }
  }

  const handleToggle = async (item: CloudScheduleItem) => {
    setBusyId(item.id)
    try {
      await onUpdate(item.id, { enabled: !item.enabled })
    } finally {
      setBusyId(null)
    }
  }

  const handleRunNow = async (item: CloudScheduleItem) => {
    setBusyId(item.id)
    try {
      await onRunNow(item.id)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className={`flex flex-col gap-3 ${className}`}>
      <Card>
        <CardHeader
          title={t('cloudSchedulesSection')}
          action={
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={loading}
                onClick={() => void onRefresh()}
              >
                <RefreshCw size={13} aria-hidden="true" />
                {t('mcpRefresh')}
              </Button>
              <Button variant="primary" size="sm" onClick={openCreate}>
                <Plus size={13} aria-hidden="true" />
                {t('cloudScheduleAdd')}
              </Button>
            </div>
          }
        />
        <Caption className="mb-3 block text-ink-muted">{t('cloudSchedulesDesc')}</Caption>

        {schedules.length === 0 ? (
          <EmptyState
            icon={Clock}
            title={t('cloudSchedulesEmpty')}
            description={t('cloudSchedulesEmptyDesc')}
          />
        ) : (
          <div className="flex flex-col divide-y divide-rule-divide border-t border-rule-divide">
            {schedules.map((item) => {
              const busy = busyId === item.id
              return (
                <div key={item.id} className="flex items-start justify-between gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="type-label text-ink">{item.title}</span>
                      <StatusText tone={item.enabled ? 'success' : 'muted'} dot>
                        {item.enabled ? t('cloudScheduleEnabled') : t('cloudSchedulePaused')}
                      </StatusText>
                      {item.executionMode === 'subagent' && (
                        <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-accent">
                          {t('cloudScheduleModeSubagentBadge')}
                        </Caption>
                      )}
                      {(() => {
                        const roleName = resolveRoleName(item.roleId)
                        return roleName && roles.length > 1 ? (
                          <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-ink-muted">
                            {roleName}
                          </Caption>
                        ) : null
                      })()}
                      <DataText className="text-ink-muted">
                        {item.kind === 'cron'
                          ? `${item.cronExpr ?? ''} · ${item.timezone}`
                          : `${formatCloudDateTime(item.runAt ?? undefined)} · ${item.timezone}`}
                      </DataText>
                    </div>
                    <p className="m-0 mt-1 line-clamp-2 whitespace-pre-wrap type-caption text-ink-muted">
                      {item.prompt}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-3 type-caption text-ink-muted">
                      <span>
                        {t('cloudScheduleNextRun')}:{' '}
                        {item.nextRunAt ? formatCloudDateTime(item.nextRunAt) : '—'}
                      </span>
                      <span>
                        {t('cloudScheduleLastRun')}:{' '}
                        {item.lastRunAt
                          ? `${formatCloudDateTime(item.lastRunAt)}${
                              item.lastStatus
                                ? ` (${scheduleRunStatusLabel(item.lastStatus, t)})`
                                : ''
                            }`
                          : t('cloudScheduleNeverRun')}
                      </span>
                    </div>
                    {item.lastError && (
                      <Caption className="mt-1 block text-danger">{item.lastError}</Caption>
                    )}
                    {expandedRunsId === item.id && (
                      <div className="mt-2 rounded-sm border border-rule-hairline bg-sunken px-2.5 py-2">
                        {loadingRunsId === item.id ? (
                          <div className="flex items-center gap-1.5">
                            <Spinner size={12} />
                            <Caption className="text-ink-muted">{t('loading')}</Caption>
                          </div>
                        ) : (runsBySchedule[item.id] ?? []).length === 0 ? (
                          <Caption className="text-ink-muted">{t('cloudScheduleRunsEmpty')}</Caption>
                        ) : (
                          <div className="flex flex-col divide-y divide-rule-divide">
                            {(runsBySchedule[item.id] ?? []).slice(0, 10).map((run) => (
                              <div
                                key={run.id}
                                className="flex items-center justify-between gap-2 py-1"
                              >
                                <div className="min-w-0 flex-1">
                                  <StatusText
                                    tone={
                                      run.status === 'completed'
                                        ? 'success'
                                        : run.status === 'failed'
                                          ? 'danger'
                                          : 'muted'
                                    }
                                    dot
                                  >
                                    {scheduleRunStatusLabel(run.status, t)}
                                  </StatusText>
                                  {run.error && (
                                    <Caption className="ml-2 text-danger">{run.error}</Caption>
                                  )}
                                  {!run.error && run.summary && (
                                    <Caption className="ml-2 text-ink-muted">{run.summary}</Caption>
                                  )}
                                </div>
                                <DataText className="flex-shrink-0 text-ink-muted">
                                  {formatCloudDateTime(run.firedAt)}
                                </DataText>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-shrink-0 items-center gap-1">
                    {onLoadRuns && (
                      <IconButton
                        size="sm"
                        disabled={busy}
                        icon={History}
                        label={
                          expandedRunsId === item.id
                            ? t('cloudScheduleHideRuns')
                            : t('cloudScheduleViewRuns')
                        }
                        onClick={() => void toggleScheduleRuns(item.id)}
                      />
                    )}
                    <IconButton
                      size="sm"
                      disabled={busy}
                      icon={Zap}
                      label={t('cloudScheduleRunNow')}
                      onClick={() => void handleRunNow(item)}
                    />
                    <IconButton
                      size="sm"
                      disabled={busy}
                      icon={item.enabled ? Pause : Play}
                      label={item.enabled ? t('mcpDisable') : t('mcpEnable')}
                      onClick={() => void handleToggle(item)}
                    />
                    <IconButton
                      size="sm"
                      disabled={busy}
                      icon={Pencil}
                      label={t('cloudScheduleEdit')}
                      onClick={() => openEdit(item)}
                    />
                    <IconButton
                      size="sm"
                      disabled={busy}
                      icon={Trash2}
                      label={t('cloudScheduleDelete')}
                      onClick={() => setPendingDelete(item)}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Card>

      {recentRuns.length > 0 && (
        <Card>
          <CardHeader title={t('cloudScheduleRecentRuns')} />
          <div className="flex flex-col divide-y divide-rule-divide">
            {recentRuns.slice(0, 15).map((run) => (
              <div key={run.id} className="flex items-center justify-between gap-2 py-1.5">
                <div className="min-w-0 flex-1">
                  <span className="type-caption text-ink">{run.scheduleTitle}</span>
                  {run.error && (
                    <Caption className="ml-2 text-danger">{run.error}</Caption>
                  )}
                </div>
                <div className="flex flex-shrink-0 items-center gap-2">
                  <StatusText
                    tone={
                      run.status === 'completed'
                        ? 'success'
                        : run.status === 'failed'
                          ? 'danger'
                          : 'muted'
                    }
                    dot
                  >
                    {scheduleRunStatusLabel(run.status, t)}
                  </StatusText>
                  <DataText className="text-ink-muted">
                    {formatCloudDateTime(run.firedAt)}
                  </DataText>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Modal
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
        title={editing ? t('cloudScheduleEdit') : t('cloudScheduleAdd')}
        size="md"
        closeLabel={t('close')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setEditorOpen(false)}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving}
              onClick={() => void submitForm()}
            >
              {t('cloudSave')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 px-5 py-4">
          <Field label={t('cloudScheduleTitleLabel')} htmlFor="cloud-schedule-title">
            <Input
              id="cloud-schedule-title"
              value={title}
              placeholder={t('cloudScheduleTitlePlaceholder')}
              onChange={(event) => setTitle(event.target.value)}
            />
          </Field>

          {(() => {
            const assignedRoleMissing = Boolean(
              roleId && !activeRoles.some((r) => r.id === roleId)
            )
            if (activeRoles.length <= 1 && !assignedRoleMissing) return null
            const missingRole = assignedRoleMissing
              ? roles.find((r) => r.id === roleId)
              : undefined
            return (
              <Field label={t('cloudRolesScheduleRoleLabel')} htmlFor="cloud-schedule-role">
                <Select
                  id="cloud-schedule-role"
                  value={roleId}
                  onChange={(event) => setRoleId(event.target.value)}
                >
                  {assignedRoleMissing && (
                    <option value={roleId}>
                      {missingRole
                        ? `${missingRole.name} (${t('cloudRolesArchivedBadge')})`
                        : `${roleId} (${t('cloudRolesArchivedBadge')})`}
                    </option>
                  )}
                  {activeRoles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )
          })()}

          <Field label={t('cloudScheduleKindLabel')} htmlFor="cloud-schedule-kind">
            <Select
              id="cloud-schedule-kind"
              value={kind}
              onChange={(event) => setKind(event.target.value === 'once' ? 'once' : 'cron')}
            >
              <option value="cron">{t('cloudScheduleKindCron')}</option>
              <option value="once">{t('cloudScheduleKindOnce')}</option>
            </Select>
          </Field>

          <Field label={t('cloudScheduleModeLabel')} htmlFor="cloud-schedule-mode">
            <Select
              id="cloud-schedule-mode"
              value={executionMode}
              onChange={(event) =>
                setExecutionMode(event.target.value === 'subagent' ? 'subagent' : 'main')
              }
            >
              <option value="main">{t('cloudScheduleModeMain')}</option>
              <option value="subagent">{t('cloudScheduleModeSubagent')}</option>
            </Select>
          </Field>

          {kind === 'cron' ? (
            <Field
              label={t('cloudScheduleCronLabel')}
              htmlFor="cloud-schedule-cron"
              hint={t('cloudScheduleCronHint')}
            >
              <Input
                id="cloud-schedule-cron"
                value={cronExpr}
                placeholder="0 9 * * *"
                onChange={(event) => setCronExpr(event.target.value)}
              />
            </Field>
          ) : (
            <Field label={t('cloudScheduleRunAtLabel')} htmlFor="cloud-schedule-run-at">
              <Input
                id="cloud-schedule-run-at"
                type="datetime-local"
                value={runAtLocal}
                onChange={(event) => setRunAtLocal(event.target.value)}
              />
            </Field>
          )}

          <Field label={t('cloudScheduleTimezoneLabel')} htmlFor="cloud-schedule-tz">
            <Input
              id="cloud-schedule-tz"
              value={timezone}
              placeholder="Asia/Shanghai"
              onChange={(event) => setTimezone(event.target.value)}
            />
          </Field>

          <Field label={t('cloudSchedulePromptLabel')} htmlFor="cloud-schedule-prompt">
            <Textarea
              id="cloud-schedule-prompt"
              rows={4}
              value={prompt}
              placeholder={t('cloudSchedulePromptPlaceholder')}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </Field>

          {formError && (
            <Caption role="alert" className="text-danger">
              {formError}
            </Caption>
          )}
        </div>
      </Modal>

      <CloudConfirmDangerModal
        open={Boolean(pendingDelete)}
        title={t('cloudScheduleDelete')}
        description={
          pendingDelete
            ? t('cloudScheduleDeleteConfirm', { title: pendingDelete.title })
            : ''
        }
        confirmLabel={t('cloudScheduleDelete')}
        language={language}
        onCancel={() => setPendingDelete(null)}
        onConfirm={async () => {
          if (!pendingDelete) return
          const target = pendingDelete
          setPendingDelete(null)
          setBusyId(target.id)
          try {
            await onDelete(target.id)
          } finally {
            setBusyId(null)
          }
        }}
      />
    </div>
  )
}
