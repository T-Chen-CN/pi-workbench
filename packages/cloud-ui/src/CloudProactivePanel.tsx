import React, { useCallback, useEffect, useState } from 'react'
import { Activity, RefreshCw, Sparkles } from 'lucide-react'
import { translate, type Language } from '@pi-workbench/i18n'
import { Button, Caption, Spinner, StatusText } from '@pi-workbench/ui'
import { formatCloudTime } from './format'
import type { CloudProactiveLogRow } from './types'

export interface CloudProactivePanelProps {
  roleId: string
  language?: Language
  onLoadLogs: (roleId: string, limit?: number) => Promise<CloudProactiveLogRow[]>
  onCheckNow?: (roleId: string) => Promise<{ ok?: boolean; error?: string } | void>
}

function proactiveStatusMeta(
  status: string,
  language: Language
): { label: string; tone: 'success' | 'danger' | 'muted' } {
  switch (status) {
    case 'sent':
      return { label: translate(language, 'cloudProactiveStatusSent'), tone: 'success' }
    case 'quiet_hours':
      return { label: translate(language, 'cloudProactiveStatusQuiet'), tone: 'muted' }
    case 'daily_cap':
      return { label: translate(language, 'cloudProactiveStatusDailyCap'), tone: 'muted' }
    case 'min_gap':
      return { label: translate(language, 'cloudProactiveStatusGap'), tone: 'muted' }
    case 'backoff':
      return { label: translate(language, 'cloudProactiveStatusBackoff'), tone: 'muted' }
    case 'error':
      return { label: translate(language, 'cloudProactiveStatusError'), tone: 'danger' }
    default:
      return { label: translate(language, 'cloudProactiveStatusSkipped'), tone: 'muted' }
  }
}

/** 陪伴角色主动关怀审计日志与立即检查面板（决策 #10，桌面端与 Web 端共享） */
export const CloudProactivePanel: React.FC<CloudProactivePanelProps> = ({
  roleId,
  language = 'zh',
  onLoadLogs,
  onCheckNow,
}) => {
  const [logs, setLogs] = useState<CloudProactiveLogRow[]>([])
  const [loading, setLoading] = useState(false)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const items = await onLoadLogs(roleId, 30)
      setLogs(Array.isArray(items) ? items : [])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [onLoadLogs, roleId])

  useEffect(() => {
    void load()
  }, [load])

  const handleCheckNow = async () => {
    if (!onCheckNow || checking) return
    setChecking(true)
    setError(null)
    try {
      const res = await onCheckNow(roleId)
      if (res && res.ok === false && res.error) {
        setError(res.error)
      }
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Activity size={13} className="text-accent" aria-hidden="true" />
          <span className="type-ui font-medium text-ink">
            {translate(language, 'cloudProactivePanelTitle')}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{translate(language, 'cloudRefresh')}</span>
          </Button>
          {onCheckNow && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={checking}
              onClick={() => void handleCheckNow()}
            >
              {checking ? (
                <Spinner size={12} />
              ) : (
                <Sparkles size={12} aria-hidden="true" />
              )}
              <span>
                {checking
                  ? translate(language, 'cloudProactiveChecking')
                  : translate(language, 'cloudProactiveCheckNow')}
              </span>
            </Button>
          )}
        </div>
      </div>

      {error && <Caption className="text-danger">{error}</Caption>}

      {loading && logs.length === 0 ? (
        <div className="flex items-center gap-2 py-6 text-ink-muted">
          <Spinner size={14} />
          <Caption>{translate(language, 'loading')}</Caption>
        </div>
      ) : logs.length === 0 ? (
        <Caption className="py-4 text-ink-muted">
          {translate(language, 'cloudProactiveLogsEmpty')}
        </Caption>
      ) : (
        <div className="flex flex-col divide-y divide-rule-hairline rounded border border-rule-divide bg-surface">
          {logs.map((item) => {
            const badge = proactiveStatusMeta(item.status, language)
            return (
              <div key={item.id} className="flex flex-col gap-1 px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <StatusText tone={badge.tone} dot>
                      {badge.label}
                    </StatusText>
                    {item.trigger && (
                      <Caption className="text-ink-muted">{item.trigger}</Caption>
                    )}
                  </div>
                  <Caption className="text-ink-muted">{formatCloudTime(item.at)}</Caption>
                </div>
                {item.reason && (
                  <p className="type-caption text-ink-muted">{item.reason}</p>
                )}
                {item.preview && (
                  <p className="border-l-2 border-accent pl-2 type-caption text-ink">
                    {item.preview}
                  </p>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
