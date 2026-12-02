import React, { useState } from 'react'
import { Download, Minimize2, RefreshCw, Search } from 'lucide-react'
import { translate, type Language, type TranslationKey, type TranslationParams } from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  DataText,
  IconButton,
  Input,
  Modal,
  Select,
  Spinner,
  StreamdownView,
} from '@pi-workbench/ui'
import { formatCloudTime } from './format'
import {
  stripCompanionSplitMarkers,
  type CloudSessionHistoryPage,
  type CloudSessionStatusView,
} from './types'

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
  /** 当前角色展示名（历史搜索结果助手标签，缺省回退 'CLOUD'） */
  assistantLabel?: string
  onRefresh: () => Promise<void> | void
  onCompact: () => Promise<{ ok: boolean; error?: string }>
  onChangeThinking: (level: string) => Promise<{ ok: boolean; error?: string }>
  onExportMarkdown: () => Promise<{ ok: boolean; error?: string }>
  onSearchHistory?: (query: string) => Promise<CloudSessionHistoryPage | null>
  className?: string
}

function formatTokenCount(tokens: number | null | undefined): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return '--'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k`
  return String(Math.round(tokens))
}

function formatCostUsd(cost: number | undefined): string {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return ''
  if (cost < 0.01) return `<$0.01`
  return `$${cost.toFixed(2)}`
}

/**
 * 云端单会话快捷控制栏（桌面端 CloudView 与云端 Web 共用）：
 * 展示上下文占用百分比、当前生效模型、累计 Token/费用统计、切换思考档位、空闲时手动压缩上下文、历史全文搜索与一键导出 Markdown。
 */
export const CloudSessionControls: React.FC<CloudSessionControlsProps> = ({
  status,
  loading = false,
  busy = false,
  language = 'zh',
  assistantLabel,
  onRefresh,
  onCompact,
  onChangeThinking,
  onExportMarkdown,
  onSearchHistory,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const [compacting, setCompacting] = useState(false)
  const [updatingThinking, setUpdatingThinking] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState('')

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchResult, setSearchResult] = useState<CloudSessionHistoryPage | null>(null)

  const ready = Boolean(status?.ready)
  const effectiveBusy = busy || Boolean(status?.busy)
  const usage = status?.contextUsage
  const stats = status?.stats
  const percent =
    typeof usage?.percent === 'number' && Number.isFinite(usage.percent)
      ? Math.max(0, Math.min(100, Math.round(usage.percent)))
      : null
  const thinkingValue = status?.thinkingLevel ?? 'medium'
  const costText = formatCostUsd(stats?.cost)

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

  const runHistorySearch = async () => {
    if (!onSearchHistory) return
    const q = searchQuery.trim()
    if (!q) {
      setSearchResult(null)
      return
    }
    setSearching(true)
    try {
      const page = await onSearchHistory(q)
      setSearchResult(page)
    } finally {
      setSearching(false)
    }
  }

  return (
    <>
      <div
        role="region"
        aria-label={t('cloudSessionControlsAria')}
        className={`flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-rule-divide bg-panel px-3 py-1.5 ${className}`}
      >
        <div className="flex flex-wrap items-center gap-2">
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

          {status?.model && (
            <DataText
              className="border-l border-rule-divide pl-2 text-ink-muted"
              title={`${t('cloudSessionModelLabel')}: ${status.model}`}
            >
              {status.model}
            </DataText>
          )}

          {ready && stats && stats.tokens > 0 && (
            <DataText
              className="border-l border-rule-divide pl-2 text-ink-muted"
              title={t('cloudSessionStatsTooltip', {
                input: formatTokenCount(stats.input),
                output: formatTokenCount(stats.output),
                tools: stats.toolCalls,
                messages: stats.messages,
              })}
            >
              {t('cloudSessionStatsSummary', { tokens: formatTokenCount(stats.tokens) })}
              {costText ? ` · ${costText}` : ''}
            </DataText>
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

          {onSearchHistory && (
            <IconButton
              size="sm"
              icon={Search}
              label={t('cloudHistorySearch')}
              disabled={!ready}
              onClick={() => setSearchOpen(true)}
            />
          )}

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

      {onSearchHistory && (
        <Modal
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          title={t('cloudHistorySearchTitle')}
          size="lg"
          closeLabel={t('close')}
          footer={
            <Button variant="ghost" size="sm" onClick={() => setSearchOpen(false)}>
              {t('close')}
            </Button>
          }
        >
          <div className="flex max-h-[70vh] flex-col gap-3 px-5 py-4">
            <Caption className="text-ink-muted">{t('cloudHistorySearchHint')}</Caption>
            <div className="flex items-center gap-2">
              <Input
                aria-label={t('cloudHistorySearchPlaceholder')}
                className="flex-1"
                value={searchQuery}
                placeholder={t('cloudHistorySearchPlaceholder')}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void runHistorySearch()
                  }
                }}
                autoFocus
              />
              <Button
                variant="primary"
                size="sm"
                disabled={searching || !searchQuery.trim()}
                onClick={() => void runHistorySearch()}
              >
                {searching ? <Spinner size={13} /> : <Search size={13} aria-hidden="true" />}
                {t('cloudKnowledgeSearchAction')}
              </Button>
            </div>

            {searchResult && (
              <>
                <Caption className="text-ink-muted">
                  {t('cloudHistorySearchCount', {
                    count: searchResult.messages.length,
                    total: searchResult.total,
                  })}
                </Caption>
                <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto border-t border-rule-divide pt-3">
                  {searchResult.messages.length === 0 ? (
                    <Caption className="text-ink-muted">{t('cloudHistorySearchEmpty')}</Caption>
                  ) : (
                    searchResult.messages.map((msg) => (
                      <article
                        key={msg.id}
                        className={
                          msg.role === 'user'
                            ? 'flex flex-col gap-1 border-l-2 border-accent pl-3'
                            : 'flex flex-col gap-1 border-l-2 border-rule-divide pl-3'
                        }
                      >
                        <div className="flex items-center gap-2 type-caption text-ink-muted">
                          <span className="type-eyebrow">
                            {msg.role === 'user' ? 'YOU' : assistantLabel || 'CLOUD'}
                          </span>
                          <DataText>{formatCloudTime(msg.at, true)}</DataText>
                        </div>
                        {msg.role === 'user' ? (
                          <p className="m-0 whitespace-pre-wrap break-words type-body text-ink">
                            {msg.text}
                          </p>
                        ) : (
                          <div className="chat-markdown text-ink">
                            <StreamdownView
                              content={stripCompanionSplitMarkers(msg.text, false, '\n\n')}
                              highlight={msg.text.length <= 20_000}
                              language={language}
                            />
                          </div>
                        )}
                      </article>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  )
}
