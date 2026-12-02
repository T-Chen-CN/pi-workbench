import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import { translate, type Language, type TranslationKey, type TranslationParams } from '@pi-workbench/i18n'
import { Button, Caption, DataText, Input, StatusText } from '@pi-workbench/ui'
import type { CloudPendingApprovalRow, CloudRoleSummaryRow, CloudToolApprovalAction } from './types'

export interface CloudApprovalCardProps {
  approval: CloudPendingApprovalRow
  roles?: CloudRoleSummaryRow[]
  language?: Language
  onRespond: (
    requestId: string,
    action: CloudToolApprovalAction,
    reason?: string
  ) => Promise<void> | void
}

function formatCountdown(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * 云端外部写操作确认卡（桌面端 CloudView 与云端 Web 共用，Personal Agent P0-1）。
 * Paper & Ink 视觉规范：高危 destructive 工具用 danger 边框强调，普通外部写工具用 warning 强调。
 */
export const CloudApprovalCard: React.FC<CloudApprovalCardProps> = ({
  approval,
  roles = [],
  language = 'zh',
  onRespond,
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const [denyReason, setDenyReason] = useState('')
  const [busy, setBusy] = useState(false)
  const submittingRef = useRef(false)
  const [remainingMs, setRemainingMs] = useState(() => Math.max(0, approval.expiresAt - Date.now()))

  useEffect(() => {
    const tick = () => setRemainingMs(Math.max(0, approval.expiresAt - Date.now()))
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [approval.expiresAt])

  const submit = async (action: CloudToolApprovalAction) => {
    // 同步 ref 锁防极速双击在同一 React 渲染帧内重复发出审批响应
    if (submittingRef.current || busy) return
    submittingRef.current = true
    setBusy(true)
    try {
      await onRespond(
        approval.requestId,
        action,
        action === 'deny' && denyReason.trim() ? denyReason.trim() : undefined
      )
    } finally {
      submittingRef.current = false
      setBusy(false)
    }
  }

  const displayName = approval.rawToolName || approval.toolName
  const isDocEdit =
    approval.toolName === 'edit' ||
    approval.toolName === 'write' ||
    approval.toolName === 'update_cloud_doc'
  const isOnceOnly = approval.onceOnly === true
  const cardTitle = isDocEdit ? t('cloudApprovalDocEditTitle') : t('cloudApprovalTitle')
  const borderClass = approval.destructive ? 'border-danger' : 'border-warning'
  const effectiveRoleId = approval.roleId || 'default'
  const showRoleBadge = roles.length > 1 || effectiveRoleId !== 'default'
  const roleDisplayName =
    roles.find((r) => r.id === effectiveRoleId)?.name ??
    (effectiveRoleId === 'default' ? t('cloudRolesDefaultBadge') : effectiveRoleId)
  const previewIsDiff =
    Boolean(approval.argsPreview) &&
    (isDocEdit ||
      approval.argsPreview!.startsWith('@@ ') ||
      approval.argsPreview!.includes('\n@@ '))

  return (
    <div
      role="region"
      aria-label={cardTitle}
      className={`rounded-sm border ${borderClass} bg-panel px-3.5 py-3 shadow-panel`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {approval.destructive ? (
            <AlertTriangle size={15} className="flex-shrink-0 text-danger" aria-hidden="true" />
          ) : (
            <ShieldAlert size={15} className="flex-shrink-0 text-warning" aria-hidden="true" />
          )}
          <span className="type-label text-ink">{cardTitle}</span>
          {showRoleBadge && (
            <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-accent">
              {t('cloudRolesApprovalFrom', { name: roleDisplayName })}
            </Caption>
          )}
          {approval.serverName && (
            <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-ink-muted">
              {approval.serverName}
            </Caption>
          )}
          {approval.destructive && (
            <StatusText tone="danger" dot>
              {t('cloudApprovalDestructiveBadge')}
            </StatusText>
          )}
        </div>
        <DataText className="text-ink-muted">
          {t('cloudApprovalTimeoutLeft', { time: formatCountdown(remainingMs) })}
        </DataText>
      </div>

      <div className="mt-2 flex flex-col gap-1">
        <DataText className="break-all text-ink">{displayName}</DataText>
        {approval.summary && approval.summary !== approval.toolName && (
          <Caption className="block break-words text-ink-muted">{approval.summary}</Caption>
        )}
        {approval.argsPreview &&
          (previewIsDiff ? (
            <div className="mt-1 max-h-60 overflow-auto rounded-sm border border-rule-hairline bg-sunken py-1.5 type-data">
              {approval.argsPreview.split('\n').map((line, index) => {
                const lineClass = line.startsWith('+ ')
                  ? 'bg-success/10 text-success'
                  : line.startsWith('- ')
                    ? 'bg-danger/10 text-danger'
                    : line.startsWith('@@ ')
                      ? 'text-ink-muted'
                      : 'text-ink'
                return (
                  <div
                    key={index}
                    className={`whitespace-pre-wrap break-words px-2.5 py-0.5 ${lineClass}`}
                  >
                    {line || ' '}
                  </div>
                )
              })}
            </div>
          ) : (
            <pre className="m-0 mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-sm border border-rule-hairline bg-sunken px-2.5 py-1.5 type-data text-ink">
              {approval.argsPreview}
            </pre>
          ))}
      </div>

      <div className="mt-2.5 flex flex-col gap-2">
        <Input
          value={denyReason}
          disabled={busy}
          placeholder={t('cloudApprovalDenyReasonPlaceholder')}
          onChange={(event) => setDenyReason(event.target.value)}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          {isOnceOnly ? (
            <Caption className="text-ink-muted">{t('cloudApprovalOnceOnlyHint')}</Caption>
          ) : (
            <span />
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              size="sm"
              variant="danger"
              icon={X}
              disabled={busy}
              onClick={() => void submit('deny')}
            >
              {t('cloudApprovalDeny')}
            </Button>
            {!isOnceOnly && (
              <Button
                size="sm"
                variant="secondary"
                icon={ShieldCheck}
                disabled={busy}
                onClick={() => void submit('allow-tool')}
              >
                {t('cloudApprovalAllowTool')}
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={Check}
              disabled={busy}
              onClick={() => void submit('allow-once')}
            >
              {t('cloudApprovalAllowOnce')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
