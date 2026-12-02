import React, { useEffect, useState } from 'react'
import { Bell, BellOff, RefreshCw, Send, Smartphone, Trash2 } from 'lucide-react'
import { translate, type Language, type TranslationKey, type TranslationParams } from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  Card,
  CardHeader,
  DataText,
  Field,
  IconButton,
  Input,
  Select,
  Spinner,
  StatusText,
} from '@pi-workbench/ui'
import { formatCloudTime } from './format'
import type {
  CloudNotificationConfigView,
  CloudNotificationPrefs,
  CloudNotificationPrefsInput,
  CloudNotificationTestResult,
} from './types'

export interface BrowserPushController {
  supported: boolean
  permission: 'default' | 'granted' | 'denied' | 'unsupported'
  subscribed: boolean
  busy: boolean
  error?: string
  onSubscribe: () => Promise<void>
  onUnsubscribe: () => Promise<void>
}

export interface CloudNotificationSettingsProps {
  config: CloudNotificationConfigView | null
  loading?: boolean
  framed?: boolean
  mode: 'web' | 'desktop'
  language?: Language
  browserPush?: BrowserPushController
  onRefresh: () => Promise<void> | void
  onSavePrefs: (
    prefs: CloudNotificationPrefsInput
  ) => Promise<{ ok: boolean; prefs?: CloudNotificationPrefs; error?: string }>
  onDeleteSubscription: (id: string) => Promise<{ ok: boolean; error?: string }>
  onSendTest: (
    subscriptionId?: string
  ) => Promise<{ ok: boolean; result?: CloudNotificationTestResult; error?: string }>
  className?: string
}

const HOURS = Array.from({ length: 24 }, (_, i) => i)

function formatHour(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

/**
 * 云端自有客户端主动通知配置面板（桌面端 CloudView 设置与云端 Web 设置页共用）：
 * 零第三方推送渠道，仅管理自有 Web PWA / 原生桌面 / 未来自有 Mobile App 推送偏好、免打扰时段与订阅设备。
 */
export const CloudNotificationSettings: React.FC<CloudNotificationSettingsProps> = ({
  config,
  loading = false,
  framed = true,
  mode,
  language = 'zh',
  browserPush,
  onRefresh,
  onSavePrefs,
  onDeleteSubscription,
  onSendTest,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)

  const [enabled, setEnabled] = useState(true)
  const [approvalRequired, setApprovalRequired] = useState(true)
  const [subagentFinished, setSubagentFinished] = useState(true)
  const [scheduleFired, setScheduleFired] = useState(true)
  const [taskAttention, setTaskAttention] = useState(true)
  const [companionCheckin, setCompanionCheckin] = useState(true)
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(false)
  const [quietStartHour, setQuietStartHour] = useState(23)
  const [quietEndHour, setQuietEndHour] = useState(8)
  const [quietTimezone, setQuietTimezone] = useState('Asia/Shanghai')
  const [approvalBypassQuiet, setApprovalBypassQuiet] = useState(true)

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ text: string; tone: 'info' | 'error' } | null>(null)

  useEffect(() => {
    const prefs = config?.prefs
    if (!prefs) return
    setEnabled(prefs.enabled)
    setApprovalRequired(prefs.approvalRequired)
    setSubagentFinished(prefs.subagentFinished)
    setScheduleFired(prefs.scheduleFired)
    setTaskAttention(prefs.taskAttention)
    setCompanionCheckin(prefs.companionCheckin !== false)
    setQuietHoursEnabled(prefs.quietHoursEnabled)
    setQuietStartHour(prefs.quietStartHour)
    setQuietEndHour(prefs.quietEndHour)
    setQuietTimezone(prefs.quietTimezone)
    setApprovalBypassQuiet(prefs.approvalBypassQuiet)
  }, [config?.prefs])

  const save = async () => {
    setSaving(true)
    setFeedback(null)
    try {
      const res = await onSavePrefs({
        enabled,
        approvalRequired,
        subagentFinished,
        scheduleFired,
        taskAttention,
        companionCheckin,
        quietHoursEnabled,
        quietStartHour,
        quietEndHour,
        quietTimezone: quietTimezone.trim() || 'Asia/Shanghai',
        approvalBypassQuiet,
      })
      if (!res.ok) {
        setFeedback({ text: res.error || t('unknownError'), tone: 'error' })
        return
      }
      setFeedback({ text: t('cloudNotificationsSaved'), tone: 'info' })
    } finally {
      setSaving(false)
    }
  }

  const runTest = async (subscriptionId?: string) => {
    setTesting(true)
    setFeedback(null)
    try {
      const res = await onSendTest(subscriptionId)
      if (!res.ok || !res.result) {
        setFeedback({ text: res.error || t('unknownError'), tone: 'error' })
        return
      }
      if (res.result.attempted === 0) {
        setFeedback({ text: t('cloudNotificationsTestNoSubs'), tone: 'error' })
        return
      }
      const hasErrors = res.result.errors.length > 0 && res.result.delivered === 0
      setFeedback({
        text: hasErrors
          ? res.result.errors.map((e) => e.message).join('; ')
          : t('cloudNotificationsTestSent', {
              delivered: res.result.delivered,
              attempted: res.result.attempted,
            }),
        tone: hasErrors ? 'error' : 'info',
      })
    } finally {
      setTesting(false)
    }
  }

  const subscriptions = config?.subscriptions ?? []

  const content = (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <Caption className="block text-ink-muted">{t('cloudNotificationsDesc')}</Caption>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            {loading ? <Spinner size={13} /> : <RefreshCw size={13} aria-hidden="true" />}
            {t('mcpRefresh')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={testing || subscriptions.length === 0}
            onClick={() => void runTest()}
          >
            {testing ? <Spinner size={13} /> : <Send size={13} aria-hidden="true" />}
            {t('cloudNotificationsTest')}
          </Button>
        </div>
      </div>

      {/* 浏览器 / PWA 推送区（Web 控制台）或桌面端内置通知提示 */}
      {mode === 'web' && browserPush ? (
        <div className="flex flex-col gap-2 rounded-sm border border-rule-divide bg-surface p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {browserPush.subscribed ? (
                <Bell size={14} className="text-accent" aria-hidden="true" />
              ) : (
                <BellOff size={14} className="text-ink-muted" aria-hidden="true" />
              )}
              <span className="type-label text-ink">{t('cloudNotificationsBrowserHeading')}</span>
              {browserPush.subscribed && (
                <StatusText tone="success" dot>
                  {t('cloudNotificationsBrowserEnabled')}
                </StatusText>
              )}
            </div>
            {browserPush.supported && (
              <Button
                variant={browserPush.subscribed ? 'secondary' : 'primary'}
                size="sm"
                disabled={browserPush.busy || browserPush.permission === 'denied'}
                onClick={() =>
                  void (browserPush.subscribed
                    ? browserPush.onUnsubscribe()
                    : browserPush.onSubscribe())
                }
              >
                {browserPush.busy ? <Spinner size={13} /> : null}
                {browserPush.subscribed
                  ? t('cloudNotificationsBrowserDisable')
                  : t('cloudNotificationsBrowserEnable')}
              </Button>
            )}
          </div>
          {!browserPush.supported && (
            <Caption className="text-ink-muted">{t('cloudNotificationsBrowserUnsupported')}</Caption>
          )}
          {browserPush.permission === 'denied' && (
            <Caption role="alert" className="text-danger">
              {t('cloudNotificationsBrowserDenied')}
            </Caption>
          )}
          {browserPush.error && (
            <Caption role="alert" className="text-danger">
              {browserPush.error}
            </Caption>
          )}
          <Caption className="text-ink-muted">{t('cloudNotificationsIosHint')}</Caption>
        </div>
      ) : (
        <div className="rounded-sm border border-rule-divide bg-surface px-3 py-2">
          <Caption className="text-ink-muted">{t('cloudNotificationsDesktopHint')}</Caption>
        </div>
      )}

      {/* 全局开关与四类事件订阅开关 */}
      <div className="flex flex-col gap-2 border-t border-rule-divide pt-3">
        <label className="flex cursor-pointer items-center gap-2 type-label text-ink">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span>{t('cloudNotificationsEnabled')}</span>
        </label>

        <div className="mt-1 flex flex-col gap-1.5 pl-5">
          <Caption className="text-ink-muted">{t('cloudNotificationsEventsHeading')}</Caption>
          <label className="flex cursor-pointer items-center gap-2 type-body text-ink">
            <input
              type="checkbox"
              disabled={!enabled}
              checked={approvalRequired}
              onChange={(event) => setApprovalRequired(event.target.checked)}
            />
            <span>{t('cloudNotificationsEventApproval')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 type-body text-ink">
            <input
              type="checkbox"
              disabled={!enabled}
              checked={subagentFinished}
              onChange={(event) => setSubagentFinished(event.target.checked)}
            />
            <span>{t('cloudNotificationsEventSubagent')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 type-body text-ink">
            <input
              type="checkbox"
              disabled={!enabled}
              checked={scheduleFired}
              onChange={(event) => setScheduleFired(event.target.checked)}
            />
            <span>{t('cloudNotificationsEventSchedule')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 type-body text-ink">
            <input
              type="checkbox"
              disabled={!enabled}
              checked={taskAttention}
              onChange={(event) => setTaskAttention(event.target.checked)}
            />
            <span>{t('cloudNotificationsEventTask')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 type-body text-ink">
            <input
              type="checkbox"
              disabled={!enabled}
              checked={companionCheckin}
              onChange={(event) => setCompanionCheckin(event.target.checked)}
            />
            <span>{t('cloudNotifyEventCompanionCheckin')}</span>
          </label>
        </div>
      </div>

      {/* 免打扰时段 */}
      <div className="flex flex-col gap-2.5 border-t border-rule-divide pt-3">
        <label className="flex cursor-pointer items-center gap-2 type-label text-ink">
          <input
            type="checkbox"
            disabled={!enabled}
            checked={quietHoursEnabled}
            onChange={(event) => setQuietHoursEnabled(event.target.checked)}
          />
          <span>{t('cloudNotificationsQuietEnabled')}</span>
        </label>

        {quietHoursEnabled && (
          <div className="grid grid-cols-1 gap-3 pl-5 sm:grid-cols-3">
            <Field label={t('cloudNotificationsQuietStart')} htmlFor="cloud-notify-quiet-start">
              <Select
                id="cloud-notify-quiet-start"
                disabled={!enabled}
                value={String(quietStartHour)}
                onChange={(event) => setQuietStartHour(Number(event.target.value))}
              >
                {HOURS.map((hour) => (
                  <option key={hour} value={String(hour)}>
                    {formatHour(hour)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t('cloudNotificationsQuietEnd')} htmlFor="cloud-notify-quiet-end">
              <Select
                id="cloud-notify-quiet-end"
                disabled={!enabled}
                value={String(quietEndHour)}
                onChange={(event) => setQuietEndHour(Number(event.target.value))}
              >
                {HOURS.map((hour) => (
                  <option key={hour} value={String(hour)}>
                    {formatHour(hour)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t('cloudNotificationsQuietTimezone')} htmlFor="cloud-notify-quiet-tz">
              <Input
                id="cloud-notify-quiet-tz"
                disabled={!enabled}
                value={quietTimezone}
                placeholder="Asia/Shanghai"
                onChange={(event) => setQuietTimezone(event.target.value)}
              />
            </Field>
            <label className="flex cursor-pointer items-center gap-2 type-caption text-ink sm:col-span-3">
              <input
                type="checkbox"
                disabled={!enabled}
                checked={approvalBypassQuiet}
                onChange={(event) => setApprovalBypassQuiet(event.target.checked)}
              />
              <span>{t('cloudNotificationsApprovalBypass')}</span>
            </label>
          </div>
        )}

        <div className="flex items-center gap-3 pt-1">
          <Button
            variant="primary"
            size="sm"
            disabled={saving || loading || !config}
            onClick={() => void save()}
          >
            {saving ? <Spinner size={13} /> : null}
            {t('cloudNotificationsSave')}
          </Button>
          {feedback && (
            <Caption
              role={feedback.tone === 'error' ? 'alert' : 'status'}
              className={feedback.tone === 'error' ? 'text-danger' : 'text-accent'}
            >
              {feedback.text}
            </Caption>
          )}
        </div>
      </div>

      {/* 已订阅推送设备列表 */}
      <div className="flex flex-col gap-2 border-t border-rule-divide pt-3">
        <span className="type-label text-ink">
          {t('cloudNotificationsDevicesHeading', { count: subscriptions.length })}
        </span>
        {subscriptions.length === 0 ? (
          <Caption className="text-ink-muted">{t('cloudNotificationsDevicesEmpty')}</Caption>
        ) : (
          <div className="flex flex-col divide-y divide-rule-divide rounded-sm border border-rule-divide bg-surface">
            {subscriptions.map((sub) => (
              <div key={sub.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Smartphone size={13} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
                    <span className="truncate type-label text-ink">{sub.deviceLabel}</span>
                    <DataText className="rounded-sm border border-rule-divide px-1.5 py-0.5 text-ink-muted">
                      {sub.kind}
                    </DataText>
                    <DataText className="truncate text-ink-muted">{sub.endpointHost}</DataText>
                  </div>
                  <Caption className="mt-0.5 block text-ink-muted">
                    {sub.lastOkAt
                      ? t('cloudNotificationsLastDelivered', {
                          time: formatCloudTime(sub.lastOkAt, true),
                        })
                      : t('cloudNotificationsNeverDelivered')}
                  </Caption>
                </div>
                <div className="flex flex-shrink-0 items-center gap-1">
                  <IconButton
                    size="sm"
                    icon={Send}
                    label={t('cloudNotificationsTest')}
                    disabled={testing}
                    onClick={() => void runTest(sub.id)}
                  />
                  <IconButton
                    size="sm"
                    icon={Trash2}
                    label={t('cloudNotificationsDeviceRemove')}
                    disabled={deletingId === sub.id}
                    onClick={async () => {
                      setDeletingId(sub.id)
                      try {
                        await onDeleteSubscription(sub.id)
                      } finally {
                        setDeletingId(null)
                      }
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )

  if (!framed) {
    return <div className={className}>{content}</div>
  }

  return (
    <Card className={className}>
      <CardHeader title={t('cloudNotificationsSection')} />
      {content}
    </Card>
  )
}
