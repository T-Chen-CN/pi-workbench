import React, { useState } from 'react'
import { Download, Minimize2, RefreshCw } from 'lucide-react'
import { translate, type Language, type TranslationKey, type TranslationParams } from '@pi-workbench/i18n'
import { Button, Caption, DataText, IconButton, Select, Spinner } from '@pi-workbench/ui'
import type { CloudSessionStatusView } from './types'

const THINKING_LEVELS: ReadonlyArray<{ value: string; labelKey: TranslationKey }> = [
  { value: 'off', labelKey: 'cloudSessionThinkingOff' },
  { value: 'minimal', labelKey: 'cloudSessionThinkingMinimal' },
  { value: 'low', labelKey: 'cloudSessionThinkingLow' },
  { value: 'medium', labelKey: 'cloudSessionThinkingMedium' },
  { value: 'high', labelKey: 'cloudSessionThinkingHigh' },
  { value: 'xhigh', labelKey: 'cloudSessionThinkingXhigh' },
  { value: 'max', labelKey: 'cloudSessionThinkingMax' },
]

export interface CloudSessionControlsProps {
  status: CloudSessionStatusView | null
  loading?: boolean
  busy?: boolean
  language?: Language
  onRefresh: () => Promise<void> | void
  onCompact: () => Promise<{ ok: boolean; error?: string }>
  onChangeThinking: (level: string) => Promise<{ ok: boolean; error?: string }>
  onExportMarkdown: () => Promise<{ ok: boolean; error?: string }>
  className?: string
}

function formatTokenCount(tokens: number | null | undefined): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return '--'
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k`
  return String(Math.round(tokens))
}

/**
 * 云端单会话快捷控制栏（桌面端 CloudView 与云端 Web 共用）：
 * 展示上下文占用百分比、切换思考档位、空闲时手动压缩上下文、一键导出 Markdown。
 */
export const CloudSessionControls: React.FC<CloudSessionControlsProps> = ({
  status,
  loading = false,
  busy = false,
  language = 'zh',
  onRefresh,
  onCompact,
  onChangeThinking,
  onExportMarkdown,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const [compacting, setCompacting] = useState(false)
  const [updatingThinking, setUpdatingThinking] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState('')

  const ready = Boolean(status?.ready)
  const effectiveBusy = busy || Boolean(status?.busy)
  const usage = status?.contextUsage
  const percent =
    typeof usage?.percent === 'number' && Number.isFinite(usage.percent)
      ? Math.max(0, Math.min(100, Math.round(usage.percent)))
      : null
  const thinkingValue = status?.thinkingLevel ?? 'medium'

  const handleCompact = async () => {
    setCompacting(true)
    setError('')
    try {
      const res = await onCompact()
      if (!res.ok && res.error) setError(res.error)
    } finally {
      setCompacting(false)
    }
  }

  const handleThinking = async (next: string) => {
    setUpdatingThinking(true)
    setError('')
    try {
      const res = await onChangeThinking(next)
      if (!res.ok && res.error) setError(res.error)
    } finally {
      setUpdatingThinking(false)
    }
  }

  const handleExport = async () => {
    setExporting(true)
    setError('')
    try {
      const res = await onExportMarkdown()
      if (!res.ok && res.error) setError(res.error)
    } finally {
      setExporting(false)
    }
  }

  return (
    <div
      role="region"
      aria-label={t('cloudSessionControlsAria')}
      className={`flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-rule-divide bg-panel px-3 py-1.5 ${className}`}
    >
      <div className="flex items-center gap-2">
        <Caption className="text-ink-muted">{t('cloudSessionContextLabel')}</Caption>
        {ready && usage ? (
          <>
            <div
              className="h-1.5 w-16 overflow-hidden rounded-sm bg-sunken"
              aria-hidden="true"
            >
              <div
                className={percent !== null && percent >= 85 ? 'h-full bg-danger' : 'h-full bg-accent'}
                style={{ width: `${percent ?? 0}%` }}
              />
            </div>
            <DataText
              className={
                percent !== null && percent >= 85 ? 'text-danger' : 'text-ink-muted'
              }
            >
              {percent !== null ? `${percent}%` : '--'}
              {usage.contextWindow > 0
                ? ` · ${formatTokenCount(usage.tokens)} / ${formatTokenCount(usage.contextWindow)}`
                : ''}
            </DataText>
          </>
        ) : (
          <DataText className="text-ink-muted">{t('cloudSessionContextUnknown')}</DataText>
        )}
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1.5">
          <label htmlFor="cloud-session-thinking" className="type-caption text-ink-muted">
            {t('cloudSessionThinkingLabel')}
          </label>
          <Select
            id="cloud-session-thinking"
            aria-label={t('cloudSessionThinkingLabel')}
            className="w-28 type-caption"
            value={thinkingValue}
            disabled={!ready || updatingThinking}
            onChange={(event) => void handleThinking(event.target.value)}
          >
            {THINKING_LEVELS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.labelKey)}
              </option>
            ))}
          </Select>
        </div>

        <Button
          variant="secondary"
          size="sm"
          disabled={!ready || effectiveBusy || compacting}
          onClick={() => void handleCompact()}
        >
          {compacting ? <Spinner size={12} /> : <Minimize2 size={12} aria-hidden="true" />}
          {compacting ? t('cloudSessionCompacting') : t('cloudSessionCompact')}
        </Button>

        <Button
          variant="secondary"
          size="sm"
          disabled={!ready || exporting}
          onClick={() => void handleExport()}
        >
          {exporting ? <Spinner size={12} /> : <Download size={12} aria-hidden="true" />}
          {t('cloudSessionExport')}
        </Button>

        <IconButton
          size="sm"
          icon={RefreshCw}
          label={t('cloudRefresh')}
          disabled={loading}
          onClick={() => void onRefresh()}
        />
      </div>

      {error && (
        <Caption role="alert" className="w-full text-danger">
          {error}
        </Caption>
      )}
    </div>
  )
}
