import React, { useEffect, useState } from 'react'
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  Cpu,
  RefreshCw,
  Square,
} from 'lucide-react'
import { translate, type Language, type TranslationKey, type TranslationParams } from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  Card,
  CardHeader,
  DataText,
  EmptyState,
  StatusText,
  StreamdownView,
  type StatusTone,
} from '@pi-workbench/ui'
import { formatCloudTime } from './format'
import type { CloudSubagentRunRow, CloudSubagentStatusName } from './types'

function subtaskStatusTone(status: CloudSubagentStatusName): StatusTone {
  switch (status) {
    case 'running':
      return 'accent'
    case 'completed':
      return 'success'
    case 'failed':
      return 'danger'
    case 'cancelled':
    case 'interrupted':
      return 'warning'
  }
}

function subtaskStatusLabel(
  status: CloudSubagentStatusName,
  t: (key: TranslationKey, params?: TranslationParams) => string
): string {
  switch (status) {
    case 'running':
      return t('cloudSubtasksStatusRunning')
    case 'completed':
      return t('cloudSubtasksStatusCompleted')
    case 'failed':
      return t('cloudSubtasksStatusFailed')
    case 'cancelled':
      return t('cloudSubtasksStatusCancelled')
    case 'interrupted':
      return t('cloudSubtasksStatusInterrupted')
  }
}

function formatElapsed(startedAt: number | undefined, now: number): string {
  if (!startedAt) return ''
  const secs = Math.max(0, Math.floor((now - startedAt) / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  return `${mins}m ${secs % 60}s`
}

export interface CloudSubtaskStripProps {
  runs: CloudSubagentRunRow[]
  language?: Language
  onCancel: (runId: string) => Promise<void> | void
  onOpenPanel?: () => void
}

/**
 * 聊天输入框上方的紧凑后台研究状态条（仅在存在运行中子任务时展示）。
 */
export const CloudSubtaskStrip: React.FC<CloudSubtaskStripProps> = ({
  runs,
  language = 'zh',
  onCancel,
  onOpenPanel,
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const active = runs.filter((item) => item.status === 'running')
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (active.length === 0) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active.length])

  if (active.length === 0) return null

  return (
    <div className="rounded-sm border border-rule-hairline bg-panel px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Cpu size={14} className="flex-shrink-0 text-accent" aria-hidden="true" />
          <span className="type-caption text-ink">
            {t('cloudSubtasksRunningBanner', { count: active.length })}
          </span>
        </div>
        {onOpenPanel && (
          <Button size="sm" variant="ghost" onClick={onOpenPanel}>
            {t('cloudSubtasksViewAll')}
          </Button>
        )}
      </div>
      <div className="mt-1.5 flex flex-col gap-1">
        {active.map((run) => (
          <div
            key={run.id}
            className="flex items-center justify-between gap-2 rounded-sm bg-sunken px-2 py-1"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="truncate type-caption text-ink">{run.title}</span>
              {run.currentTool && (
                <DataText className="flex-shrink-0 text-accent">{run.currentTool}</DataText>
              )}
              <DataText className="flex-shrink-0 text-ink-muted">
                {formatElapsed(run.startedAt ?? run.createdAt, now)}
              </DataText>
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon={Square}
              onClick={() => void onCancel(run.id)}
            >
              {t('cloudSubtasksStop')}
            </Button>
          </div>
        ))}
      </div>
    </div>
  )
}

export interface CloudSubtaskManagerProps {
  runs: CloudSubagentRunRow[]
  loading?: boolean
  language?: Language
  onRefresh: () => Promise<void> | void
  onCancel: (runId: string) => Promise<void> | void
  onLoadFullReport?: (runId: string) => Promise<CloudSubagentRunRow | null>
  className?: string
}

/**
 * 后台 Sub-Agent 完整任务列表与研究报告查阅面板（桌面端与云端 Web 共用）。
 */
export const CloudSubtaskManager: React.FC<CloudSubtaskManagerProps> = ({
  runs,
  loading = false,
  language = 'zh',
  onRefresh,
  onCancel,
  onLoadFullReport,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [loadedReports, setLoadedReports] = useState<Record<string, string>>({})
  const [stoppingId, setStoppingId] = useState<string | null>(null)

  const toggleExpand = async (run: CloudSubagentRunRow) => {
    if (expandedId === run.id) {
      setExpandedId(null)
      return
    }
    setExpandedId(run.id)
    if (!run.report && !loadedReports[run.id] && onLoadFullReport) {
      const full = await onLoadFullReport(run.id)
      if (full?.report) {
        setLoadedReports((prev) => ({ ...prev, [run.id]: full.report ?? '' }))
      }
    }
  }

  const handleStop = async (runId: string) => {
    setStoppingId(runId)
    try {
      await onCancel(runId)
    } finally {
      setStoppingId(null)
    }
  }

  return (
    <div className={`flex flex-col gap-3 ${className}`}>
      <Card>
        <CardHeader
          title={`${t('cloudSubtasksSection')}${runs.length > 0 ? ` (${runs.length})` : ''}`}
          action={
            <Button
              size="sm"
              variant="secondary"
              icon={RefreshCw}
              loading={loading}
              onClick={() => void onRefresh()}
            >
              {t('mcpRefresh')}
            </Button>
          }
        />
        <Caption className="mb-3 block text-ink-muted">{t('cloudSubtasksDesc')}</Caption>

        {runs.length === 0 ? (
          <EmptyState
            icon={Cpu}
            title={t('cloudSubtasksEmpty')}
            description={t('cloudSubtasksEmptyDesc')}
          />
        ) : (
          <div className="flex flex-col divide-y divide-rule-divide border-t border-rule-divide">
            {runs.map((run) => {
              const isExpanded = expandedId === run.id
              const fullReport = run.report || loadedReports[run.id] || run.summary || ''
              return (
                <div key={run.id} className="py-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="type-label text-ink">{run.title}</span>
                        {run.targetRoleName && (
                          <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-accent">
                            {t('cloudRolesSubagentVia', { name: run.targetRoleName })}
                          </Caption>
                        )}
                        <StatusText tone={subtaskStatusTone(run.status)} dot>
                          {subtaskStatusLabel(run.status, t)}
                        </StatusText>
                        {run.currentTool && run.status === 'running' && (
                          <DataText className="text-accent">{run.currentTool}</DataText>
                        )}
                        {run.knowledgeDocId && (
                          <span className="inline-flex items-center gap-1 rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 type-caption text-accent">
                            <BookOpen size={11} aria-hidden="true" />
                            {t('cloudSubtasksArchivedKb')}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-3 type-caption text-ink-muted">
                        <DataText>{run.id}</DataText>
                        {typeof run.turnsCount === 'number' && run.turnsCount > 0 && (
                          <span>{t('cloudSubtasksTurns', { count: run.turnsCount })}</span>
                        )}
                        <span>{t('cloudSubtasksToolCalls', { count: run.toolCallsCount })}</span>
                        <span>{formatCloudTime(run.createdAt, true)}</span>
                      </div>
                      {run.error && (
                        <Caption className="mt-1 block text-danger">{run.error}</Caption>
                      )}
                    </div>
                    <div className="flex flex-shrink-0 items-center gap-1.5">
                      {run.status === 'running' && (
                        <Button
                          size="sm"
                          variant="danger"
                          icon={Square}
                          loading={stoppingId === run.id}
                          onClick={() => void handleStop(run.id)}
                        >
                          {t('cloudSubtasksStop')}
                        </Button>
                      )}
                      {(run.report || run.summary || (run.steps && run.steps.length > 0)) && (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={isExpanded ? ChevronUp : ChevronDown}
                          onClick={() => void toggleExpand(run)}
                        >
                          {isExpanded ? t('cloudSubtasksHideReport') : t('cloudSubtasksViewReport')}
                        </Button>
                      )}
                    </div>
                  </div>
                  {isExpanded && ((run.steps && run.steps.length > 0) || fullReport) && (
                    <div className="mt-2.5 flex flex-col gap-2">
                      {run.steps && run.steps.length > 0 && (
                        <div className="rounded-sm border border-rule-hairline bg-sunken px-3 py-2">
                          <Caption className="mb-1.5 block text-ink-muted">
                            {t('cloudSubtasksTraceHeading', { count: run.steps.length })}
                          </Caption>
                          <ol className="m-0 flex list-none flex-col gap-1 p-0">
                            {run.steps.map((step, idx) => {
                              const stepTone: StatusTone =
                                step.status === 'done'
                                  ? 'success'
                                  : step.status === 'running'
                                    ? 'accent'
                                    : step.status === 'blocked'
                                      ? 'warning'
                                      : 'danger'
                              return (
                                <li
                                  key={`${run.id}-step-${idx}-${step.startedAt}`}
                                  className="flex items-baseline justify-between gap-2 type-caption"
                                >
                                  <div className="flex min-w-0 flex-1 items-baseline gap-2">
                                    <StatusText tone={stepTone} dot>
                                      <DataText>{step.toolName}</DataText>
                                    </StatusText>
                                    {step.argsPreview && (
                                      <span className="truncate text-ink-muted">
                                        {step.argsPreview}
                                      </span>
                                    )}
                                  </div>
                                  {typeof step.durationMs === 'number' && (
                                    <DataText className="flex-shrink-0 text-ink-muted">
                                      {(step.durationMs / 1000).toFixed(1)}s
                                    </DataText>
                                  )}
                                </li>
                              )
                            })}
                          </ol>
                        </div>
                      )}
                      {fullReport && (
                        <div className="max-h-96 overflow-y-auto rounded-sm border border-rule-hairline bg-sunken px-3 py-2.5">
                          <StreamdownView content={fullReport} />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Card>
    </div>
  )
}
