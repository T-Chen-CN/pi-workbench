import React, { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, RotateCcw, Send, Sparkles } from 'lucide-react'
import {
  translate,
  type Language,
  type TranslationKey,
  type TranslationParams,
} from '@pi-workbench/i18n'
import { Button, Caption, Spinner, Textarea } from '@pi-workbench/ui'
import { CloudRoleAvatarIcon } from './CloudRoleAvatarIcon'
import type {
  CloudRoleWizardDraft,
  CloudRoleWizardMessage,
} from './types'

export interface CloudRoleWizardPanelProps {
  messages: CloudRoleWizardMessage[]
  draft: CloudRoleWizardDraft
  turnCount: number
  sending: boolean
  savingRole?: boolean
  error?: string
  language?: Language
  onSendMessage: (text: string) => Promise<void>
  onReset: () => Promise<void> | void
  onApplyToForm: () => void
  onCreateDirect: () => Promise<void> | void
}

/**
 * 对话式新建角色临时向导面板（方案 B，桌面端与云端 Web 共用）。
 *
 * 纯内存临时会话：不污染任何现有角色，支持 10–30+ 轮长对话反复打磨、现场试聊与实时草稿双向同步。
 */
export const CloudRoleWizardPanel: React.FC<CloudRoleWizardPanelProps> = ({
  messages,
  draft,
  turnCount,
  sending,
  savingRole = false,
  error,
  language = 'zh',
  onSendMessage,
  onReset,
  onApplyToForm,
  onCreateDirect,
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const [input, setInput] = useState('')
  const [previewExpanded, setPreviewExpanded] = useState(false)
  const composingRef = useRef(false)
  const listEndRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages.length, sending])

  const submitText = async (raw: string) => {
    const clean = raw.trim()
    if (!clean || sending) return
    setInput('')
    await onSendMessage(clean)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !composingRef.current && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void submitText(input)
    }
  }

  const isCompanion = draft.companionConfig?.mode === 'companion'
  const hasAnyDraft = Boolean(
    draft.name ||
      draft.description ||
      draft.systemPrompt ||
      draft.userProfile ||
      draft.examples
  )
  const canCreateNow = Boolean(draft.name?.trim()) && !sending && !savingRole

  const draftChecks: Array<{ key: string; label: string; ready: boolean; text?: string }> = [
    { key: 'soul', label: 'SOUL.md', ready: Boolean(draft.systemPrompt?.trim()), text: draft.systemPrompt },
    {
      key: 'user',
      label: t('cloudDocLabelRoleUser'),
      ready: Boolean(draft.userProfile?.trim()),
      text: draft.userProfile,
    },
    ...(isCompanion
      ? [
          {
            key: 'examples',
            label: 'EXAMPLES.md',
            ready: Boolean(draft.examples?.trim()),
            text: draft.examples,
          },
        ]
      : []),
  ]

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-rule-hairline bg-sunken px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles size={13} className="flex-shrink-0 text-accent" aria-hidden="true" />
          <Caption className="text-ink-muted">{t('cloudRoleWizardEphemeralNotice')}</Caption>
        </div>
        <div className="flex flex-shrink-0 items-center gap-2">
          {turnCount > 0 && (
            <Caption className="type-data text-ink-subtle">
              {t('cloudRoleWizardTurnCount', { count: turnCount })}
            </Caption>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={sending || (messages.length === 0 && !hasAnyDraft)}
            onClick={() => void onReset()}
          >
            <RotateCcw size={12} aria-hidden="true" />
            {t('cloudRoleWizardReset')}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        {/* 左侧：独立临时多轮对话区 */}
        <div className="flex flex-col rounded-sm border border-rule-hairline bg-surface lg:col-span-7">
          <div className="flex max-h-[360px] min-h-[260px] flex-1 flex-col gap-2.5 overflow-y-auto p-3">
            {messages.length === 0 ? (
              <div className="flex flex-col gap-3">
                <div className="rounded-sm border border-rule-hairline bg-panel px-3 py-2.5 type-body text-ink">
                  {t('cloudRoleWizardIntro')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={sending}
                    onClick={() => void submitText(t('cloudRoleWizardStarterCompanion'))}
                  >
                    {t('cloudRoleWizardStarterCompanion')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={sending}
                    onClick={() => void submitText(t('cloudRoleWizardStarterAssistant'))}
                  >
                    {t('cloudRoleWizardStarterAssistant')}
                  </Button>
                </div>
              </div>
            ) : (
              messages.map((msg) => {
                const isUser = msg.role === 'user'
                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col gap-1 ${isUser ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[92%] whitespace-pre-wrap break-words rounded-sm border px-3 py-2 type-body text-ink ${
                        isUser
                          ? 'border-accent bg-panel'
                          : 'border-rule-hairline bg-sunken'
                      }`}
                    >
                      {msg.text}
                    </div>
                    {!isUser && msg.draftUpdated && (
                      <Caption className="flex items-center gap-1 text-accent">
                        <Check size={11} aria-hidden="true" />
                        {t('cloudRoleWizardDraftUpdated')}
                      </Caption>
                    )}
                  </div>
                )
              })
            )}
            {sending && (
              <div className="flex items-center gap-2 px-1 py-1 type-caption text-ink-muted">
                <Spinner size={12} />
                <span>{t('cloudRoleWizardSending')}</span>
              </div>
            )}
            <div ref={listEndRef} />
          </div>

          <div className="border-t border-rule-hairline p-2.5">
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <Textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onCompositionStart={() => {
                    composingRef.current = true
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false
                  }}
                  placeholder={t('cloudRoleWizardPlaceholder')}
                  rows={2}
                  disabled={sending}
                />
              </div>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={sending || !input.trim()}
                onClick={() => void submitText(input)}
              >
                {sending ? <Spinner size={13} /> : <Send size={13} aria-hidden="true" />}
                {t('cloudRoleWizardSend')}
              </Button>
            </div>
            {error && <Caption className="mt-1.5 text-danger">{error}</Caption>}
          </div>
        </div>

        {/* 右侧：实时同步草稿卡片 */}
        <div className="flex flex-col justify-between gap-3 rounded-sm border border-rule-hairline bg-sunken p-3 lg:col-span-5">
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="type-label text-ink">{t('cloudRoleWizardDraftTitle')}</span>
              {hasAnyDraft && (
                <button
                  type="button"
                  onClick={() => setPreviewExpanded((v) => !v)}
                  className="inline-flex items-center gap-1 type-caption text-ink-muted hover:text-ink"
                >
                  {previewExpanded ? (
                    <ChevronDown size={12} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={12} aria-hidden="true" />
                  )}
                  {previewExpanded
                    ? t('cloudRoleWizardPreviewHide')
                    : t('cloudRoleWizardPreviewShow')}
                </button>
              )}
            </div>

            {!hasAnyDraft ? (
              <Caption className="text-ink-muted">{t('cloudRoleWizardDraftEmpty')}</Caption>
            ) : (
              <>
                <div className="flex items-start gap-2 rounded-sm border border-rule-hairline bg-surface p-2.5">
                  <span className="mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-sm border border-rule-control bg-sunken text-ink">
                    <CloudRoleAvatarIcon avatar={draft.avatar ?? 'sparkles'} size={13} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="type-label truncate text-ink">
                        {draft.name || t('cloudRoleWizardUnnamed')}
                      </span>
                      <span
                        className={`type-caption rounded-sm border px-1 ${
                          isCompanion
                            ? 'border-accent bg-sunken text-accent'
                            : 'border-rule-hairline bg-sunken text-ink-muted'
                        }`}
                      >
                        {isCompanion
                          ? t('cloudRolesModeCompanion')
                          : t('cloudRolesModeAssistant')}
                      </span>
                    </div>
                    {draft.description && (
                      <Caption className="mt-0.5 block text-ink-muted">{draft.description}</Caption>
                    )}
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-ink-subtle">
                        {draft.useGlobalUserProfile === false
                          ? t('cloudRoleWizardGlobalUserOff')
                          : t('cloudRoleWizardGlobalUserOn')}
                      </Caption>
                      {draft.companionConfig?.relationship && (
                        <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-ink-subtle">
                          {draft.companionConfig.relationship}
                        </Caption>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  {draftChecks.map((item) => (
                    <div
                      key={item.key}
                      className="flex items-center justify-between gap-2 rounded-sm border border-rule-hairline bg-surface px-2 py-1"
                    >
                      <span className="type-caption text-ink">{item.label}</span>
                      <Caption className={item.ready ? 'text-accent' : 'text-ink-subtle'}>
                        {item.ready
                          ? t('cloudRoleWizardFieldReady')
                          : t('cloudRoleWizardFieldPending')}
                      </Caption>
                    </div>
                  ))}
                </div>

                {previewExpanded && (
                  <div className="max-h-40 space-y-2 overflow-y-auto rounded-sm border border-rule-hairline bg-surface p-2">
                    {draftChecks
                      .filter((c) => Boolean(c.text?.trim()))
                      .map((c) => (
                        <div key={c.key} className="space-y-0.5">
                          <Caption className="font-medium text-ink">{c.label}</Caption>
                          <p className="m-0 whitespace-pre-wrap break-words type-caption text-ink-muted">
                            {c.text}
                          </p>
                        </div>
                      ))}
                  </div>
                )}

                {draft.missingHints && draft.missingHints.length > 0 && (
                  <div className="space-y-0.5">
                    {draft.missingHints.slice(0, 3).map((hint, idx) => (
                      <Caption key={idx} className="block text-ink-subtle">
                        · {hint}
                      </Caption>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="flex flex-col gap-1.5 border-t border-rule-hairline pt-2.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!hasAnyDraft || sending}
              onClick={onApplyToForm}
            >
              {t('cloudRoleWizardApplyToForm')}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={!canCreateNow}
              onClick={() => void onCreateDirect()}
            >
              {savingRole ? <Spinner size={13} /> : null}
              {t('cloudRoleWizardCreateNow')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
