import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Cloud,
  FileText,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  RotateCcw,
  X,
} from 'lucide-react'
import { translate, type Language, type TranslationKey, type TranslationParams } from '@pi-workbench/i18n'
import {
  BrandSeal,
  IconButton,
  Spinner,
  StreamdownView,
  StreamingTranscript,
  Textarea,
  type StreamingTranscriptHandle,
} from '@pi-workbench/ui'
import {
  Button,
  CLOUD_DEFAULT_ROLE_ID,
  Caption,
  CloudApprovalCard,
  CloudAudioBubble,
  CloudChatComposer,
  CloudEmbeddingSettings,
  CloudKnowledgeManager,
  CloudMcpManager,
  CloudMessageActionBar,
  CloudNotificationSettings,
  CloudRoleEditorModal,
  CloudRoleMobileBar,
  CloudRoleSidebar,
  CloudScheduleManager,
  CloudSessionControls,
  CloudSkillsManager,
  CloudSubtaskManager,
  CloudSubtaskStrip,
  CloudVoiceSettings,
  CloudWebSearchForm,
  CloudTraceSection,
  DataText,
  EmptyState,
  Field,
  Input,
  StatusText,
  Tab,
  cloudMcpStatusToInput,
  extractEarliestHistoryIndex,
  hydrateCloudMessage,
  hydrateCloudRoleHistory,
  isCompanionRoleRow,
  mergeCloudSubagentRuns,
  prependCloudRoleHistory,
  splitCompanionBubbles,
  stripCompanionSplitMarkers,
  switchCloudActiveRole,
  type CloudAttachmentRow,
  type CloudEmbeddingStatusView,
  type CloudKnowledgeDocItem,
  type CloudKnowledgeSearchHitItem,
  type CloudMessageReactionRow,
  type CloudNotificationConfigView,
  type CloudNotificationPrefs,
  type CloudNotificationTestResult,
  type CloudReplyQuote,
  type CloudRoleDetailRow,
  type CloudRoleDiaryRow,
  type CloudRoleLivingStateRow,
  type CloudRoleSaveInput,
  type CloudRoleSummaryRow,
  type CloudRoleTemplateRow,
  type CloudScheduleItem,
  type CloudScheduleRunItem,
  type CloudSessionHistoryPage,
  type CloudSessionStatusView,
  type CloudSkillDetail,
  type CloudSkillRuntimeStatus,
  type CloudSkillSummary,
  type CloudSubagentRunRow,
  type CloudToolApprovalPolicyRow,
  type CloudVoiceConfigView,
} from '@pi-workbench/cloud-ui'
import type { McpServerInput, McpServerStatus, McpTestResult } from 'pi-bridge/mcp'
import type { WebSearchConfigView } from 'pi-bridge/web-search'
import {
  ACTIVE_TASK_STATUSES,
  INITIAL_WEB_SESSION_STATE,
  apiRequest,
  apiUploadBinary,
  applyLanguage,
  applyTheme,
  applyWebFrame,
  buildWebClientCursorQuery,
  formatTime,
  getAgentStatusLabel,
  resolveInitialLanguage,
  resolveInitialTheme,
  type CloudChatRow,
  type CloudDocItem,
  type CloudDreamItem,
  type CloudMemoryItem,
  type WebCatalogModel,
  type WebCloudConfig,
  type WebConfigDraft,
  type WebMe,
  type WebPairCode,
  type WebSessionState,
  type WebTab,
  type WebTheme,
  type WebWsStatus,
} from './cloudWebClient'
import {
  AccountPasswordCard,
  AuthCard,
  ConfigCard,
  ConfirmPlanModal,
  DeviceCard,
  MemoryTab,
  NoticeCard,
  TaskCard,
  UnitCard,
} from './CloudWebCards'

declare const __PI_CLOUD_WEB_VERSION__: string | undefined

const FALLBACK_WEB_VERSION =
  typeof __PI_CLOUD_WEB_VERSION__ === 'string' && __PI_CLOUD_WEB_VERSION__
    ? __PI_CLOUD_WEB_VERSION__
    : '0.12.4'

const PUSH_SUB_ID_STORAGE_KEY = 'pi-cloud-push-sub-id'

function makeClientMessageId(): string {
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = window.atob(base64)
  const buffer = new ArrayBuffer(raw.length)
  const output = new Uint8Array(buffer)
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i)
  }
  return output
}

function inferBrowserPushLabel(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  const os = /iPhone|iPad|iPod/i.test(ua)
    ? 'iOS'
    : /Android/i.test(ua)
      ? 'Android'
      : /Mac OS X/i.test(ua)
        ? 'macOS'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Web'
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua)
          ? 'Safari'
          : 'Browser'
  return `${os} · ${browser}`
}

function triggerWebMarkdownDownload(filename: string, content: string): void {
  const safeName = filename.endsWith('.md') ? filename : `${filename}.md`
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = safeName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const TAB_KEYS: ReadonlyArray<{ id: WebTab; labelKey: TranslationKey }> = [
  { id: 'chat', labelKey: 'cloudWebTabChat' },
  { id: 'tasks', labelKey: 'cloudWebTabTasks' },
  { id: 'subtasks', labelKey: 'cloudSubtasksSection' },
  { id: 'schedules', labelKey: 'cloudSchedulesSection' },
  { id: 'knowledge', labelKey: 'cloudKnowledgeSection' },
  { id: 'devices', labelKey: 'cloudWebTabDevices' },
  { id: 'memory', labelKey: 'cloudWebTabMemory' },
  { id: 'settings', labelKey: 'cloudWebTabSettings' },
]

const WebChatMessageRow = React.memo(function WebChatMessageRow({
  message,
  language,
  assistantLabel = 'CLOUD',
  companionMode = false,
  splitReplies = false,
  hideTraces = false,
  canRetry,
  canEdit,
  onRetry,
  onEditResend,
  reactions,
  voiceEnabled = false,
  onPlayTts,
  onReplyTo,
  onToggleReaction,
}: {
  message: CloudChatRow
  language: Language
  assistantLabel?: string
  companionMode?: boolean
  splitReplies?: boolean
  hideTraces?: boolean
  canRetry?: boolean
  canEdit?: boolean
  onRetry?: () => void
  onEditResend?: (nextText: string) => void
  reactions?: readonly string[]
  voiceEnabled?: boolean
  onPlayTts?: (text: string) => Promise<string | null>
  onReplyTo?: () => void
  onToggleReaction?: (reactionKey: string) => void | Promise<void>
}) {
  const isUser = message.role === 'user'
  const [editing, setEditing] = useState(false)
  const [editDraft, setEditDraft] = useState('')

  const startEdit = () => {
    setEditDraft(message.text)
    setEditing(true)
  }

  const submitEdit = () => {
    const clean = editDraft.trim()
    if (!clean) return
    setEditing(false)
    onEditResend?.(clean)
  }

  const bubbles =
    companionMode && splitReplies && !isUser && message.text
      ? splitCompanionBubbles(message.text, Boolean(message.streaming))
      : null

  return (
    <article
      className={
        companionMode
          ? isUser
            ? 'group flex flex-col items-end gap-1'
            : 'group flex flex-col items-start gap-1'
          : isUser
            ? 'group flex flex-col gap-1 border-l-2 border-accent pl-3'
            : 'group flex flex-col gap-1 border-l-2 border-rule-divide pl-3'
      }
    >
      <div
        className={`flex w-full items-center gap-2 type-caption text-ink-muted ${
          companionMode && isUser ? 'justify-end' : ''
        }`}
      >
        <span className="type-eyebrow">{isUser ? 'YOU' : assistantLabel}</span>
        <span className="type-data">{formatTime(message.at)}</span>
        {message.streaming && (
          <span
            aria-label={translate(language, 'cloudWebStreamingAria')}
            className="msg-streaming h-1.5 w-1.5 animate-pulse rounded-full bg-accent"
          />
        )}
        {!editing && (canEdit || canRetry) && (
          <div
            className={`${companionMode && isUser ? '' : 'ml-auto'} flex items-center gap-1 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100`}
          >
            {canEdit && (
              <IconButton
                size="sm"
                icon={Pencil}
                label={translate(language, 'cloudEditResend')}
                onClick={startEdit}
              />
            )}
            {canRetry && (
              <IconButton
                size="sm"
                icon={RotateCcw}
                label={translate(language, 'cloudRetryLast')}
                onClick={() => onRetry?.()}
              />
            )}
          </div>
        )}
      </div>
      {!isUser && !hideTraces && (
        <CloudTraceSection
          messageId={message.id}
          thinking={message.thinking}
          thinkingRedacted={message.thinkingRedacted}
          thinkingDurationMs={message.thinkingDurationMs}
          traces={message.traces}
          isStreaming={Boolean(message.streaming)}
          hasBodyText={Boolean(message.text.trim())}
          language={language}
        />
      )}
      {editing ? (
        <div className="mt-1 flex w-full flex-col gap-2">
          <Textarea
            rows={3}
            value={editDraft}
            aria-label={translate(language, 'cloudEditResend')}
            onChange={(event) => setEditDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setEditing(false)
              } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                submitEdit()
              }
            }}
          />
          <div className="flex items-center gap-2">
            <Button variant="primary" size="sm" onClick={submitEdit} disabled={!editDraft.trim()}>
              {translate(language, 'cloudEditResendSubmit')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              {translate(language, 'cancel')}
            </Button>
          </div>
        </div>
      ) : (
        message.text &&
        (isUser ? (
          <p
            className={
              companionMode
                ? 'm-0 max-w-[85%] whitespace-pre-wrap break-words rounded border border-accent bg-panel px-3 py-2 type-body text-ink'
                : 'm-0 whitespace-pre-wrap break-words type-body text-ink'
            }
          >
            {message.text}
          </p>
        ) : bubbles && bubbles.length > 0 ? (
          <div className="flex max-w-[88%] flex-col gap-1.5">
            {bubbles.map((segment, segIdx) => {
              const isTailStreaming = Boolean(message.streaming) && segIdx === bubbles.length - 1
              return (
                <div
                  key={`${message.id}:b:${segIdx}`}
                  className="chat-markdown rounded border border-rule-hairline bg-panel px-3 py-2 text-ink"
                >
                  <StreamdownView
                    content={segment}
                    isStreaming={isTailStreaming}
                    showCursor={isTailStreaming}
                    highlight={segment.length <= 20_000}
                    language={language}
                  />
                </div>
              )
            })}
          </div>
        ) : (
          <div
            className={
              companionMode
                ? 'chat-markdown max-w-[88%] rounded border border-rule-hairline bg-panel px-3 py-2 text-ink'
                : 'chat-markdown text-ink'
            }
          >
            <StreamdownView
              content={stripCompanionSplitMarkers(message.text, Boolean(message.streaming), '\n\n')}
              isStreaming={Boolean(message.streaming)}
              showCursor={Boolean(message.streaming)}
              highlight={message.text.length <= 20_000}
              language={language}
            />
          </div>
        ))
      )}
      {message.attachments && message.attachments.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {message.attachments.map((att) =>
            att.kind === 'audio' ? (
              <CloudAudioBubble
                key={att.id}
                attachment={att}
                language={language}
                resolveAudioSrc={(item) => `/v1/attachments/${encodeURIComponent(item.id)}`}
              />
            ) : (
              <a
                key={att.id}
                href={`/v1/attachments/${encodeURIComponent(att.id)}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex max-w-[240px] items-center gap-1.5 rounded border border-rule-divide bg-panel px-2 py-0.5 type-caption text-ink-muted hover:text-ink"
              >
                {att.kind === 'image' ? (
                  <img
                    src={`/v1/attachments/${encodeURIComponent(att.id)}`}
                    alt={att.filename}
                    loading="lazy"
                    className="h-5 w-5 flex-shrink-0 rounded-sm object-cover"
                  />
                ) : (
                  <FileText size={11} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
                )}
                <span className="truncate" title={att.filename}>
                  {att.filename}
                </span>
              </a>
            )
          )}
        </div>
      )}
      {!message.streaming && !editing && (!isUser || companionMode) && (
        <CloudMessageActionBar
          messageId={message.id}
          text={message.text}
          language={language}
          reactions={reactions}
          voiceEnabled={voiceEnabled && !isUser}
          onPlayTts={!isUser ? onPlayTts : undefined}
          onReplyTo={onReplyTo}
          onToggleReaction={onToggleReaction}
        />
      )}
      {message.error && <DataText className="text-danger">{message.error}</DataText>}
    </article>
  )
})

const SetupView: React.FC<{
  language: Language
  requiresSetupToken?: boolean
  onToggleLanguage: () => void
  onDone: () => void
  request: <T = unknown>(
    method: string,
    path: string,
    body?: unknown
  ) => Promise<{ ok: boolean; status: number; payload: T | null }>
}> = ({ language, requiresSetupToken = false, onToggleLanguage, onDone, request }) => {
  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(language, key, params),
    [language]
  )
  const [setupToken, setSetupToken] = useState('')
  const [tokenPrompted, setTokenPrompted] = useState(false)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const showSetupToken = requiresSetupToken || tokenPrompted

  const submit = async () => {
    if (busy) return
    const trimmedToken = setupToken.trim()
    if (showSetupToken && !trimmedToken) {
      setError(t('cloudWebSetupTokenRequired'))
      return
    }
    if (password.length < 8) {
      setError(t('cloudWebPasswordTooShort'))
      return
    }
    if (password !== confirm) {
      setError(t('cloudWebPasswordMismatch'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await request<{ error?: string; code?: string }>('POST', '/v1/setup', {
        password,
        ...(trimmedToken ? { setupToken: trimmedToken } : {}),
      })
      if (!result.ok) {
        if (result.status === 403 || result.payload?.code === 'invalid-setup-token') {
          setTokenPrompted(true)
          setError(t('cloudWebSetupTokenInvalid'))
          return
        }
        setError(result.payload?.error || t('cloudWebSetupFailed'))
        return
      }
      onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cloud-web-root safe-top safe-bottom safe-x flex min-h-dvh items-center justify-center overflow-y-auto bg-surface">
      <div className="w-full max-w-sm p-6">
        <div className="flex w-full flex-col gap-4 border border-line bg-raised p-6 shadow-print">
          <div className="flex items-center gap-2.5">
            <BrandSeal size={24} className="brand-seal" />
            <h1 className="m-0 type-subtitle text-ink">{t('cloudWebTitle')}</h1>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto"
              onClick={onToggleLanguage}
              aria-label={t('cloudWebLanguageToggle')}
            >
              {language === 'zh' ? t('cloudWebLanguageZh') : t('cloudWebLanguageEn')}
            </Button>
          </div>
          <Caption className="text-ink-muted">{t('cloudWebSetupHint')}</Caption>
          {showSetupToken && (
            <Field
              label={t('cloudWebSetupToken')}
              htmlFor="setup-token"
              hint={t('cloudWebSetupTokenHint')}
            >
              <Input
                id="setup-token"
                type="password"
                autoComplete="one-time-code"
                placeholder={t('cloudWebSetupTokenPlaceholder')}
                value={setupToken}
                onChange={(event) => setSetupToken(event.target.value)}
              />
            </Field>
          )}
          <Field label={t('cloudWebPassword')} htmlFor="setup-password">
            <Input
              id="setup-password"
              type="password"
              autoComplete="new-password"
              placeholder={t('cloudWebPasswordPlaceholder')}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
          <Field label={t('cloudWebConfirmPassword')} htmlFor="setup-confirm">
            <Input
              id="setup-confirm"
              type="password"
              autoComplete="new-password"
              placeholder={t('cloudWebConfirmPasswordPlaceholder')}
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  void submit()
                }
              }}
            />
          </Field>
          {error && <Caption className="text-danger">{error}</Caption>}
          <Button variant="primary" size="md" disabled={busy} onClick={() => void submit()}>
            {t('cloudWebSetupSubmit')}
          </Button>
        </div>
      </div>
    </div>
  )
}

const LoginView: React.FC<{
  language: Language
  onToggleLanguage: () => void
  notice: string
  onLoggedIn: (me: WebMe) => void
  request: <T = unknown>(
    method: string,
    path: string,
    body?: unknown
  ) => Promise<{ ok: boolean; status: number; payload: T | null; networkError?: boolean }>
}> = ({ language, onToggleLanguage, notice, onLoggedIn, request }) => {
  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(language, key, params),
    [language]
  )
  const [password, setPassword] = useState('')
  const [error, setError] = useState(notice)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setError(notice)
  }, [notice])

  const submit = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await request<{ error?: string }>('POST', '/v1/login', { password })
      if (!result.ok) {
        if (result.networkError || result.status === 0) {
          setError(t('cloudWebCannotConnect'))
        } else if (result.status === 429) {
          setError(t('cloudWebLoginRateLimited'))
        } else if (result.status === 401 || result.status === 403) {
          setError(t('cloudWebLoginInvalid'))
        } else {
          setError(result.payload?.error || t('cloudWebCannotConnect'))
        }
        return
      }
      const me = await request<WebMe>('GET', '/v1/me')
      if (me.ok && me.payload) {
        onLoggedIn(me.payload)
      } else {
        setError(t('cloudWebCannotConnect'))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cloud-web-root safe-top safe-bottom safe-x flex min-h-dvh items-center justify-center overflow-y-auto bg-surface">
      <div className="w-full max-w-sm p-6">
        <div className="flex w-full flex-col gap-4 border border-line bg-raised p-6 shadow-print">
          <div className="flex items-center gap-2.5">
            <BrandSeal size={24} className="brand-seal" />
            <h1 className="m-0 type-subtitle text-ink">{t('cloudWebTitle')}</h1>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto"
              onClick={onToggleLanguage}
              aria-label={t('cloudWebLanguageToggle')}
            >
              {language === 'zh' ? t('cloudWebLanguageZh') : t('cloudWebLanguageEn')}
            </Button>
          </div>
          <Caption className="text-ink-muted">{t('cloudWebLoginHint')}</Caption>
          <Field label={t('cloudWebPassword')} htmlFor="login-password">
            <Input
              id="login-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  void submit()
                }
              }}
              autoFocus
            />
          </Field>
          {error && <Caption className="text-danger">{error}</Caption>}
          <Button variant="primary" size="md" disabled={busy} onClick={() => void submit()}>
            {t('cloudWebLoginSubmit')}
          </Button>
        </div>
      </div>
    </div>
  )
}

export const CloudWebApp: React.FC = () => {
  const [view, setView] = useState<'loading' | 'setup' | 'login' | 'app'>('loading')
  const [me, setMe] = useState<WebMe | null>(null)
  const [loginNoticeKey, setLoginNoticeKey] = useState<TranslationKey | null>(null)
  const [theme, setTheme] = useState<WebTheme>(() => resolveInitialTheme())
  const [language, setLanguage] = useState<Language>(() => resolveInitialLanguage())

  const [tab, setTab] = useState<WebTab>('chat')
  const [asideCollapsed, setAsideCollapsed] = useState(false)
  const [wsStatus, setWsStatus] = useState<WebWsStatus>('closed')
  const [session, setSession] = useState<WebSessionState>(INITIAL_WEB_SESSION_STATE)

  const [draftsByRole, setDraftsByRole] = useState<Record<string, string>>({})
  const [confirmPlanOpen, setConfirmPlanOpen] = useState(false)
  const [pairCode, setPairCode] = useState<WebPairCode | null>(null)
  const [answerDrafts, setAnswerDrafts] = useState<Record<string, string>>({})
  const [instructionDrafts, setInstructionDrafts] = useState<Record<string, string>>({})
  const [bannerError, setBannerError] = useState<string | null>(null)

  const [config, setConfig] = useState<WebCloudConfig | null>(null)
  const [configDraft, setConfigDraft] = useState<WebConfigDraft | null>(null)
  const [configModels, setConfigModels] = useState<WebCatalogModel[]>([])
  const [configFeedback, setConfigFeedback] = useState<{ text: string; tone: 'info' | 'error' }>({
    text: '',
    tone: 'info',
  })

  const [memories, setMemories] = useState<CloudMemoryItem[]>([])
  const [docs, setDocs] = useState<CloudDocItem[]>([])
  const [dreams, setDreams] = useState<CloudDreamItem[]>([])
  const [livingState, setLivingState] = useState<CloudRoleLivingStateRow | null>(null)
  const [diaries, setDiaries] = useState<CloudRoleDiaryRow[]>([])
  const [docDrafts, setDocDrafts] = useState<Record<string, string>>({})
  const [memoryBusy, setMemoryBusy] = useState(false)
  const [memoryLoaded, setMemoryLoaded] = useState(false)

  const [schedules, setSchedules] = useState<CloudScheduleItem[]>([])
  const [scheduleRuns, setScheduleRuns] = useState<CloudScheduleRunItem[]>([])
  const [schedulesBusy, setSchedulesBusy] = useState(false)
  const [schedulesLoaded, setSchedulesLoaded] = useState(false)

  const [knowledgeDocs, setKnowledgeDocs] = useState<CloudKnowledgeDocItem[]>([])
  const [knowledgeBusy, setKnowledgeBusy] = useState(false)
  const [knowledgeLoaded, setKnowledgeLoaded] = useState(false)
  const [pendingKnowledgeDocId, setPendingKnowledgeDocId] = useState<string | null>(null)

  const [attachmentsByRole, setAttachmentsByRole] = useState<Record<string, CloudAttachmentRow[]>>(
    {}
  )
  const [uploadingByRole, setUploadingByRole] = useState<Record<string, boolean>>({})

  const [webSearchConfig, setWebSearchConfig] = useState<WebSearchConfigView | null>(null)
  const [webSearchBusy, setWebSearchBusy] = useState(false)
  const [webSearchLoaded, setWebSearchLoaded] = useState(false)

  const [embeddingConfig, setEmbeddingConfig] = useState<CloudEmbeddingStatusView | null>(null)
  const [embeddingBusy, setEmbeddingBusy] = useState(false)
  const [embeddingLoaded, setEmbeddingLoaded] = useState(false)

  const [voiceConfig, setVoiceConfig] = useState<CloudVoiceConfigView | null>(null)
  const [voiceBusy, setVoiceBusy] = useState(false)
  const [voiceLoaded, setVoiceLoaded] = useState(false)
  const [replyToByRole, setReplyToByRole] = useState<Record<string, CloudReplyQuote>>({})
  const [fetchedReactionsByRole, setFetchedReactionsByRole] = useState<
    Record<string, Record<string, string[]>>
  >({})
  const ttsUrlCacheRef = useRef<Map<string, string>>(new Map())

  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([])
  const [mcpBusy, setMcpBusy] = useState(false)
  const [mcpLoaded, setMcpLoaded] = useState(false)
  const [mcpMutatingId, setMcpMutatingId] = useState<string | null>(null)
  const [approvalPolicies, setApprovalPolicies] = useState<CloudToolApprovalPolicyRow[]>([])
  const [skills, setSkills] = useState<CloudSkillSummary[]>([])
  const [skillsRuntime, setSkillsRuntime] = useState<CloudSkillRuntimeStatus | null>(null)
  const [skillsBusy, setSkillsBusy] = useState(false)
  const [skillsLoaded, setSkillsLoaded] = useState(false)
  const [subtasksBusy, setSubtasksBusy] = useState(false)

  const [sessionStatus, setSessionStatus] = useState<CloudSessionStatusView | null>(null)
  const [sessionStatusBusy, setSessionStatusBusy] = useState(false)
  const [loadingHistoryRole, setLoadingHistoryRole] = useState<string | null>(null)
  const [loadingEarlierByRole, setLoadingEarlierByRole] = useState<Record<string, boolean>>({})

  const [roleDetails, setRoleDetails] = useState<CloudRoleDetailRow[]>([])
  const [roleTemplates, setRoleTemplates] = useState<CloudRoleTemplateRow[]>([])
  const [roleEditorOpen, setRoleEditorOpen] = useState(false)
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null)
  const [roleEditorModels, setRoleEditorModels] = useState<WebCatalogModel[]>([])

  const [notifyConfig, setNotifyConfig] = useState<CloudNotificationConfigView | null>(null)
  const [notifyBusy, setNotifyBusy] = useState(false)
  const [notifyLoaded, setNotifyLoaded] = useState(false)
  const [browserPushSubscribed, setBrowserPushSubscribed] = useState(false)
  const [browserPushBusy, setBrowserPushBusy] = useState(false)
  const [browserPushError, setBrowserPushError] = useState('')
  const [browserPushPermission, setBrowserPushPermission] = useState<
    'default' | 'granted' | 'denied' | 'unsupported'
  >(() => {
    if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported'
    return Notification.permission
  })
  const browserPushSupported =
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window

  const wsRef = useRef<WebSocket | null>(null)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const heartbeatTimerRef = useRef<number | null>(null)
  const reconnectDelayRef = useRef(1000)
  const fatalStoppedRef = useRef(false)
  const mountedRef = useRef(true)
  const sessionStatusSeqRef = useRef(0)
  const rehydratingRoleRef = useRef<string | null>(null)
  const memoryDocsRoleRef = useRef<string | null>(null)
  const currentPushSubIdRef = useRef<string | null>(
    (() => {
      try {
        return typeof window !== 'undefined'
          ? window.localStorage.getItem(PUSH_SUB_ID_STORAGE_KEY)
          : null
      } catch {
        return null
      }
    })()
  )
  const lastSeqRef = useRef(0)
  const lastBootIdRef = useRef<string | null>(null)
  const sessionRef = useRef<WebSessionState>(session)
  const tabRef = useRef<WebTab>(tab)
  const authenticatedRef = useRef(false)
  const languageRef = useRef<Language>(language)
  const transcriptRef = useRef<StreamingTranscriptHandle | null>(null)
  const collapseAsideRef = useRef<HTMLButtonElement | null>(null)
  const expandAsideRef = useRef<HTMLButtonElement | null>(null)

  tabRef.current = tab
  lastSeqRef.current = session.lastSeq
  lastBootIdRef.current = session.bootId ?? null
  sessionRef.current = session
  authenticatedRef.current = view === 'app'
  languageRef.current = language

  const currentRoleId = session.activeRoleId || CLOUD_DEFAULT_ROLE_ID
  const draft = draftsByRole[currentRoleId] ?? ''
  const pendingAttachments = useMemo(
    () => attachmentsByRole[currentRoleId] ?? [],
    [attachmentsByRole, currentRoleId]
  )
  const uploadingAttachments = Boolean(uploadingByRole[currentRoleId])
  const loadingEarlierHistory = Boolean(loadingEarlierByRole[currentRoleId])

  const setDraftForCurrentRole = useCallback(
    (value: string) => {
      setDraftsByRole((prev) => ({ ...prev, [currentRoleId]: value }))
    },
    [currentRoleId]
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(language, key, params),
    [language]
  )

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
  }, [])

  const clearHeartbeatTimer = useCallback(() => {
    if (heartbeatTimerRef.current !== null) {
      window.clearInterval(heartbeatTimerRef.current)
      heartbeatTimerRef.current = null
    }
  }, [])

  const closeSocket = useCallback(() => {
    clearReconnectTimer()
    clearHeartbeatTimer()
    const current = wsRef.current
    wsRef.current = null
    if (current) {
      try {
        current.close()
      } catch {
        // 忽略关闭异常
      }
    }
    setWsStatus('closed')
  }, [clearReconnectTimer, clearHeartbeatTimer])

  const showExpired = useCallback(
    (nextMe?: WebMe) => {
      closeSocket()
      fatalStoppedRef.current = false
      lastSeqRef.current = 0
      lastBootIdRef.current = null
      lastMarkReadRef.current = null
      sessionStatusSeqRef.current += 1
      rehydratingRoleRef.current = null
      memoryDocsRoleRef.current = null
      setSession(INITIAL_WEB_SESSION_STATE)
      setBannerError(null)
      setDraftsByRole({})
      setAttachmentsByRole({})
      setUploadingByRole({})
      setAnswerDrafts({})
      setInstructionDrafts({})
      setPairCode(null)
      setConfig(null)
      setConfigDraft(null)
      setConfigModels([])
      setConfigFeedback({ text: '', tone: 'info' })
      setMemories([])
      setDocs([])
      setDreams([])
      setDocDrafts({})
      setMemoryLoaded(false)
      setSchedules([])
      setScheduleRuns([])
      setSchedulesLoaded(false)
      setKnowledgeDocs([])
      setKnowledgeLoaded(false)
      setPendingKnowledgeDocId(null)
      setWebSearchConfig(null)
      setWebSearchLoaded(false)
      setMcpServers([])
      setApprovalPolicies([])
      setMcpLoaded(false)
      setNotifyConfig(null)
      setNotifyLoaded(false)
      setSessionStatus(null)
      setLoadingHistoryRole(null)
      setLoadingEarlierByRole({})
      setRoleDetails([])
      setRoleTemplates([])
      setRoleEditorOpen(false)
      setEditingRoleId(null)
      setConfirmPlanOpen(false)
      setMe(nextMe ?? { hasAccount: true, authenticated: false })
      setLoginNoticeKey('cloudWebSessionExpired')
      setView('login')
    },
    [closeSocket]
  )

  const handleUnauthorized = useCallback(async () => {
    const check = await apiRequest<WebMe>('GET', '/v1/me')
    if (check.ok && check.payload && !check.payload.authenticated) {
      showExpired(check.payload)
    }
  }, [showExpired])

  const request = useCallback(
    <T = unknown,>(method: string, path: string, body?: unknown) =>
      apiRequest<T>(method, path, body, () => {
        void handleUnauthorized()
      }),
    [handleUnauthorized]
  )

  const pushLocalNotice = useCallback((level: 'info' | 'warn' | 'error', text: string) => {
    if (level === 'error') setBannerError(text)
    setSession((prev) => ({
      ...prev,
      notices: [{ level, text, at: Date.now() }, ...prev.notices].slice(0, 20),
    }))
  }, [])

  const sendFrame = useCallback(
    (frame: Record<string, unknown>): boolean => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        pushLocalNotice('error', translate(languageRef.current, 'cloudWebDisconnectedNotice'))
        return false
      }
      ws.send(JSON.stringify({ v: 1, ...frame }))
      return true
    },
    [pushLocalNotice]
  )

  const lastMarkReadRef = useRef<{
    roleId: string
    unreadCount: number
    activeUnread: number
    at: number
  } | null>(null)

  const computeClearableUnread = useCallback((state: WebSessionState, targetRoleId?: string) => {
    const roleId = targetRoleId?.trim() || state.activeRoleId || CLOUD_DEFAULT_ROLE_ID
    const otherUnread = state.roles.reduce(
      (sum, role) => (role.id === roleId ? sum : sum + role.unreadCount),
      0
    )
    const activeUnread = state.roles.find((role) => role.id === roleId)?.unreadCount ?? 0
    return {
      roleId,
      otherUnread,
      activeUnread,
      clearable: Math.max(activeUnread, state.unreadCount - otherUnread),
    }
  }, [])

  const markRead = useCallback(
    (targetRoleId?: string) => {
      const current = sessionRef.current
      const seq = current.lastSeq
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return
      const { roleId, otherUnread, activeUnread, clearable } = computeClearableUnread(
        current,
        targetRoleId
      )
      if (clearable <= 0) return
      const now = Date.now()
      const last = lastMarkReadRef.current
      // 防止服务端未清零全局基线时对同一 (roleId, unreadCount, activeUnread) 形成无限 mark_read 风暴
      if (
        last &&
        last.roleId === roleId &&
        last.unreadCount === current.unreadCount &&
        last.activeUnread === activeUnread &&
        now - last.at < 3_000
      ) {
        return
      }
      lastMarkReadRef.current = {
        roleId,
        unreadCount: current.unreadCount,
        activeUnread,
        at: now,
      }
      setSession((prev) => ({
        ...prev,
        roles: prev.roles.map((role) =>
          role.id === roleId ? { ...role, unreadCount: 0 } : role
        ),
        unreadCount: otherUnread,
        lastReadSeq: Math.max(prev.lastReadSeq, seq),
      }))
      wsRef.current.send(
        JSON.stringify({ v: 1, type: 'mark_read', seq, roleId, at: now })
      )
    },
    [computeClearableUnread]
  )

  const loadRoles = useCallback(async () => {
    const res = await request<{
      roles?: CloudRoleDetailRow[]
      templates?: CloudRoleTemplateRow[]
    }>('GET', '/v1/roles?includeArchived=1')
    if (res.ok && res.payload) {
      if (Array.isArray(res.payload.roles)) setRoleDetails(res.payload.roles)
      if (Array.isArray(res.payload.templates)) setRoleTemplates(res.payload.templates)
    }
  }, [request])

  const loadAuxiliary = useCallback(async () => {
    const [devicesRes, authRes, configRes] = await Promise.all([
      request<{ devices?: WebSessionState['devices'] }>('GET', '/v1/devices'),
      request<{ authorizations?: WebSessionState['authorizations'] }>('GET', '/v1/authorizations'),
      request<WebCloudConfig>('GET', '/v1/cloud-config'),
    ])
    setSession((prev) => ({
      ...prev,
      ...(devicesRes.ok && Array.isArray(devicesRes.payload?.devices)
        ? { devices: devicesRes.payload.devices }
        : {}),
      ...(authRes.ok && Array.isArray(authRes.payload?.authorizations)
        ? { authorizations: authRes.payload.authorizations }
        : {}),
    }))
    if (configRes.ok && configRes.payload) {
      setConfig(configRes.payload)
    }
  }, [request])

  const loadMemoryData = useCallback(
    async (targetRoleId?: string) => {
      const roleId = targetRoleId?.trim() || sessionRef.current.activeRoleId || CLOUD_DEFAULT_ROLE_ID
      setMemoryBusy(true)
      try {
        const [memRes, docRes, dreamRes, livingRes, diaryRes] = await Promise.all([
          request<{ memories?: CloudMemoryItem[] }>('GET', '/v1/memories'),
          request<{ docs?: CloudDocItem[] }>(
            'GET',
            `/v1/cloud-docs?roleId=${encodeURIComponent(roleId)}`
          ),
          request<{ dreams?: CloudDreamItem[] }>('GET', '/v1/dreams'),
          request<{ livingState?: CloudRoleLivingStateRow | null }>(
            'GET',
            `/v1/roles/${encodeURIComponent(roleId)}/living-state`
          ),
          request<{ entries?: CloudRoleDiaryRow[] }>(
            'GET',
            `/v1/roles/${encodeURIComponent(roleId)}/diary?limit=30`
          ),
        ])
        if (memRes.ok && Array.isArray(memRes.payload?.memories)) setMemories(memRes.payload.memories)
        if (docRes.ok && Array.isArray(docRes.payload?.docs)) {
          setDocs(docRes.payload.docs)
          memoryDocsRoleRef.current = roleId
        }
        if (dreamRes.ok && Array.isArray(dreamRes.payload?.dreams)) setDreams(dreamRes.payload.dreams)
        if (livingRes.ok) setLivingState(livingRes.payload?.livingState ?? null)
        if (diaryRes.ok && Array.isArray(diaryRes.payload?.entries)) setDiaries(diaryRes.payload.entries)
        setMemoryLoaded(true)
      } finally {
        setMemoryBusy(false)
      }
    },
    [request]
  )

  const loadSchedules = useCallback(async () => {
    setSchedulesBusy(true)
    try {
      const [listRes, runsRes] = await Promise.all([
        request<{ schedules?: CloudScheduleItem[] }>('GET', '/v1/schedules'),
        request<{ runs?: CloudScheduleRunItem[] }>('GET', '/v1/reminders?limit=30'),
      ])
      if (listRes.ok && Array.isArray(listRes.payload?.schedules)) {
        setSchedules(listRes.payload.schedules)
      }
      if (runsRes.ok && Array.isArray(runsRes.payload?.runs)) {
        setScheduleRuns(runsRes.payload.runs)
      }
      setSchedulesLoaded(true)
    } finally {
      setSchedulesBusy(false)
    }
  }, [request])

  const loadKnowledgeDocs = useCallback(async () => {
    setKnowledgeBusy(true)
    try {
      const res = await request<{ docs?: CloudKnowledgeDocItem[] }>('GET', '/v1/knowledge')
      if (res.ok && Array.isArray(res.payload?.docs)) {
        setKnowledgeDocs(res.payload.docs)
      }
      setKnowledgeLoaded(true)
    } finally {
      setKnowledgeBusy(false)
    }
  }, [request])

  const loadWebSearchConfig = useCallback(async () => {
    setWebSearchBusy(true)
    try {
      const res = await request<{ config?: WebSearchConfigView }>('GET', '/v1/web-search')
      if (res.ok && res.payload?.config) {
        setWebSearchConfig(res.payload.config)
      }
      setWebSearchLoaded(true)
    } finally {
      setWebSearchBusy(false)
    }
  }, [request])

  const loadEmbeddingConfig = useCallback(async () => {
    setEmbeddingBusy(true)
    try {
      const res = await request<{ config?: CloudEmbeddingStatusView }>('GET', '/v1/embedding-config')
      if (res.ok && res.payload?.config) {
        setEmbeddingConfig(res.payload.config)
      }
      setEmbeddingLoaded(true)
    } finally {
      setEmbeddingBusy(false)
    }
  }, [request])

  const loadVoiceConfig = useCallback(async () => {
    setVoiceBusy(true)
    try {
      const res = await request<{ config?: CloudVoiceConfigView }>('GET', '/v1/voice-config')
      if (res.ok && res.payload?.config) {
        setVoiceConfig(res.payload.config)
      }
      setVoiceLoaded(true)
    } finally {
      setVoiceBusy(false)
    }
  }, [request])

  const loadMcpServers = useCallback(async () => {
    setMcpBusy(true)
    try {
      const [mcpRes, apprRes] = await Promise.all([
        request<{ servers?: McpServerStatus[] }>('GET', '/v1/mcp'),
        request<{ policies?: CloudToolApprovalPolicyRow[] }>('GET', '/v1/approvals'),
      ])
      if (mcpRes.ok && Array.isArray(mcpRes.payload?.servers)) {
        setMcpServers(mcpRes.payload.servers)
      }
      if (apprRes.ok && Array.isArray(apprRes.payload?.policies)) {
        setApprovalPolicies(apprRes.payload.policies)
      }
      setMcpLoaded(true)
    } finally {
      setMcpBusy(false)
    }
  }, [request])

  const loadSkills = useCallback(async () => {
    setSkillsBusy(true)
    try {
      const res = await request<{
        skills?: CloudSkillSummary[]
        runtime?: CloudSkillRuntimeStatus
      }>('GET', '/v1/skills')
      if (res.ok && res.payload) {
        if (Array.isArray(res.payload.skills)) {
          setSkills(res.payload.skills)
        }
        if (res.payload.runtime) {
          setSkillsRuntime(res.payload.runtime)
        }
      }
      setSkillsLoaded(true)
    } finally {
      setSkillsBusy(false)
    }
  }, [request])

  const loadSubtasks = useCallback(async () => {
    setSubtasksBusy(true)
    try {
      const res = await request<{ runs?: CloudSubagentRunRow[] }>('GET', '/v1/subtasks?limit=30')
      if (res.ok && Array.isArray(res.payload?.runs)) {
        const runs = res.payload.runs
        setSession((prev) => ({
          ...prev,
          subagentRuns: mergeCloudSubagentRuns(runs, prev.subagentRuns),
        }))
      }
    } finally {
      setSubtasksBusy(false)
    }
  }, [request])

  const loadSessionStatus = useCallback(
    async (targetRoleId?: string) => {
      const reqSeq = ++sessionStatusSeqRef.current
      const roleId = targetRoleId?.trim() || sessionRef.current.activeRoleId || CLOUD_DEFAULT_ROLE_ID
      setSessionStatusBusy(true)
      try {
        const res = await request<CloudSessionStatusView>(
          'GET',
          `/v1/session/status?roleId=${encodeURIComponent(roleId)}`
        )
        if (sessionStatusSeqRef.current !== reqSeq) return
        if (res.ok && res.payload) {
          setSessionStatus(res.payload)
        }
      } finally {
        if (sessionStatusSeqRef.current === reqSeq) {
          setSessionStatusBusy(false)
        }
      }
    },
    [request]
  )

  const syncRoleUrl = useCallback((targetId: string) => {
    if (typeof window === 'undefined') return
    try {
      const url = new URL(window.location.href)
      const current = url.searchParams.get('role') || ''
      if (targetId === CLOUD_DEFAULT_ROLE_ID) {
        if (!current) return
        url.searchParams.delete('role')
      } else {
        if (current === targetId) return
        url.searchParams.set('role', targetId)
      }
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    } catch {
      // 忽略 URL 更新异常
    }
  }, [])

  const selectRole = useCallback(
    (roleId: string, options?: { syncUrl?: boolean }) => {
      const targetId = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
      if (targetId !== sessionRef.current.activeRoleId) {
        setSessionStatus(null)
      }
      setSession((prev) => switchCloudActiveRole(prev, targetId))
      if (options?.syncUrl !== false) {
        syncRoleUrl(targetId)
      }
      markRead(targetId)
    },
    [syncRoleUrl, markRead]
  )

  const openRoleEditor = useCallback(
    async (roleId: string | null) => {
      setEditingRoleId(roleId)
      setRoleEditorOpen(true)
      await loadRoles()
      if (!mcpLoaded && !mcpBusy) {
        void loadMcpServers()
      }
      if (!skillsBusy) {
        void loadSkills()
      }
      const providerId = config?.providerId
      if (providerId) {
        const catRes = await request<{ models?: WebCatalogModel[] }>(
          'GET',
          `/v1/cloud-config/catalog?providerId=${encodeURIComponent(providerId)}`
        )
        if (catRes.ok && Array.isArray(catRes.payload?.models)) {
          setRoleEditorModels(catRes.payload.models)
        }
      }
    },
    [loadRoles, mcpLoaded, mcpBusy, loadMcpServers, skillsBusy, loadSkills, config?.providerId, request]
  )

  const earliestHistoryIndex = useMemo(
    () => extractEarliestHistoryIndex(session.messages),
    [session.messages]
  )

  const loadEarlierHistory = useCallback(async () => {
    const targetRoleId = session.activeRoleId || CLOUD_DEFAULT_ROLE_ID
    if (earliestHistoryIndex === null || earliestHistoryIndex <= 0 || loadingEarlierByRole[targetRoleId]) {
      return
    }
    setLoadingEarlierByRole((prev) => ({ ...prev, [targetRoleId]: true }))
    try {
      const res = await request<{
        total?: number
        messages?: unknown[]
        hasMore?: boolean
        nextBefore?: number | null
      }>(
        'GET',
        `/v1/session/history?roleId=${encodeURIComponent(targetRoleId)}&before=${earliestHistoryIndex}&limit=50`
      )
      if (res.ok && Array.isArray(res.payload?.messages)) {
        const hydrated = res.payload.messages.map((item) => hydrateCloudMessage(item))
        setSession((prev) => prependCloudRoleHistory(prev, targetRoleId, hydrated))
      }
    } finally {
      setLoadingEarlierByRole((prev) => ({ ...prev, [targetRoleId]: false }))
    }
  }, [earliestHistoryIndex, loadingEarlierByRole, request, session.activeRoleId])

  const searchHistory = useCallback(
    async (query: string): Promise<CloudSessionHistoryPage | null> => {
      const targetRoleId = session.activeRoleId || CLOUD_DEFAULT_ROLE_ID
      const res = await request<{
        total?: number
        messages?: unknown[]
        hasMore?: boolean
        nextBefore?: number | null
        query?: string
      }>(
        'GET',
        `/v1/session/history?roleId=${encodeURIComponent(targetRoleId)}&q=${encodeURIComponent(query)}&limit=30`
      )
      if (!res.ok || !res.payload) return null
      return {
        total: typeof res.payload.total === 'number' ? res.payload.total : 0,
        messages: Array.isArray(res.payload.messages)
          ? res.payload.messages.map((item) => hydrateCloudMessage(item))
          : [],
        hasMore: Boolean(res.payload.hasMore),
        nextBefore: typeof res.payload.nextBefore === 'number' ? res.payload.nextBefore : null,
        query: res.payload.query ?? query,
      }
    },
    [request, session.activeRoleId]
  )

  const refreshBrowserPushState = useCallback(async () => {
    if (!browserPushSupported) return
    try {
      setBrowserPushPermission(Notification.permission)
      const reg = await navigator.serviceWorker.getRegistration('/')
      if (!reg) {
        setBrowserPushSubscribed(false)
        return
      }
      const sub = await reg.pushManager.getSubscription()
      setBrowserPushSubscribed(Boolean(sub))
    } catch {
      setBrowserPushSubscribed(false)
    }
  }, [browserPushSupported])

  const loadNotifyConfig = useCallback(async () => {
    setNotifyBusy(true)
    try {
      const res = await request<CloudNotificationConfigView>('GET', '/v1/notifications/config')
      if (res.ok && res.payload) {
        setNotifyConfig(res.payload)
      }
      await refreshBrowserPushState()
      setNotifyLoaded(true)
    } finally {
      setNotifyBusy(false)
    }
  }, [request, refreshBrowserPushState])

  const subscribeBrowserPush = useCallback(async () => {
    if (!browserPushSupported) return
    setBrowserPushBusy(true)
    setBrowserPushError('')
    try {
      let vapidKey = notifyConfig?.vapidPublicKey ?? ''
      if (!vapidKey) {
        const cfgRes = await request<CloudNotificationConfigView>('GET', '/v1/notifications/config')
        if (cfgRes.ok && cfgRes.payload) {
          setNotifyConfig(cfgRes.payload)
          vapidKey = cfgRes.payload.vapidPublicKey
        }
      }
      if (!vapidKey) {
        setBrowserPushError('Missing server VAPID public key')
        return
      }
      const perm = await Notification.requestPermission()
      setBrowserPushPermission(perm)
      if (perm !== 'granted') {
        return
      }
      const reg =
        (await navigator.serviceWorker.getRegistration('/')) ??
        (await navigator.serviceWorker.register('/sw.js', { scope: '/' }))
      await navigator.serviceWorker.ready
      const expectedKey = urlBase64ToUint8Array(vapidKey)
      let sub = await reg.pushManager.getSubscription()
      if (sub) {
        const existingKeyBuf = sub.options?.applicationServerKey
        const existingKey = existingKeyBuf ? new Uint8Array(existingKeyBuf) : null
        // VAPID 公钥轮换或缺失时必须先退订旧订阅再重订，否则服务端推送永远 401/403
        if (!existingKey || !uint8ArraysEqual(existingKey, expectedKey)) {
          await sub.unsubscribe().catch(() => undefined)
          sub = null
        }
      }
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey,
        })
      }
      const json = sub.toJSON()
      const res = await request<{
        ok?: boolean
        subscription?: { id?: string }
        error?: string
      }>(
        'POST',
        '/v1/notifications/subscriptions',
        {
          kind: 'web_push',
          endpoint: sub.endpoint,
          keys: {
            p256dh: json.keys?.p256dh ?? '',
            auth: json.keys?.auth ?? '',
          },
          deviceLabel: inferBrowserPushLabel(),
        }
      )
      if (!res.ok) {
        setBrowserPushError(res.payload?.error || `HTTP ${res.status}`)
        return
      }
      const savedSubId = res.payload?.subscription?.id ?? null
      currentPushSubIdRef.current = savedSubId
      try {
        if (savedSubId) window.localStorage.setItem(PUSH_SUB_ID_STORAGE_KEY, savedSubId)
      } catch {
        // 忽略存储限制
      }
      setBrowserPushSubscribed(true)
      await loadNotifyConfig()
    } catch (error) {
      setBrowserPushError(error instanceof Error ? error.message : String(error))
    } finally {
      setBrowserPushBusy(false)
    }
  }, [browserPushSupported, notifyConfig?.vapidPublicKey, request, loadNotifyConfig])

  const unsubscribeBrowserPush = useCallback(async () => {
    if (!browserPushSupported) return
    setBrowserPushBusy(true)
    setBrowserPushError('')
    try {
      const reg = await navigator.serviceWorker.getRegistration('/')
      const sub = reg ? await reg.pushManager.getSubscription() : null
      if (sub) {
        const endpoint = sub.endpoint
        await sub.unsubscribe().catch(() => undefined)
        await request('POST', '/v1/notifications/unsubscribe', { endpoint })
      }
      currentPushSubIdRef.current = null
      try {
        window.localStorage.removeItem(PUSH_SUB_ID_STORAGE_KEY)
      } catch {
        // 忽略存储限制
      }
      setBrowserPushSubscribed(false)
      await loadNotifyConfig()
    } catch (error) {
      setBrowserPushError(error instanceof Error ? error.message : String(error))
    } finally {
      setBrowserPushBusy(false)
    }
  }, [browserPushSupported, request, loadNotifyConfig])

  const connectSocket = useCallback(() => {
    clearReconnectTimer()
    clearHeartbeatTimer()
    const prev = wsRef.current
    wsRef.current = null
    if (prev) {
      try {
        prev.close()
      } catch {
        // 忽略旧连接异常
      }
    }
    if (fatalStoppedRef.current) return

    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    // 首连绝不带 lastAckSeq=0，重连同时附带 bootId 以识别云端重启（避免旧 seq 被误判有效）
    const cursor = buildWebClientCursorQuery(lastSeqRef.current, lastBootIdRef.current)
    const url = `${scheme}//${window.location.host}/client/ws${cursor}`

    const scheduleReconnect = (handshakeFailed: boolean) => {
      if (!mountedRef.current || !authenticatedRef.current || fatalStoppedRef.current) return
      clearReconnectTimer()
      const delay = reconnectDelayRef.current
      reconnectDelayRef.current = Math.min(30_000, Math.round(delay * 1.8))
      reconnectTimerRef.current = setTimeout(async () => {
        reconnectTimerRef.current = null
        if (!mountedRef.current || !authenticatedRef.current || fatalStoppedRef.current) return
        if (handshakeFailed) {
          const check = await apiRequest<WebMe>('GET', '/v1/me')
          if (!mountedRef.current || !authenticatedRef.current || fatalStoppedRef.current) return
          if (check.ok && check.payload && check.payload.authenticated === false) {
            showExpired(check.payload)
            return
          }
          if (!check.ok) {
            scheduleReconnect(true)
            return
          }
        }
        if (!mountedRef.current || !authenticatedRef.current || fatalStoppedRef.current) return
        connectSocket()
      }, delay)
    }

    let socket: WebSocket
    try {
      socket = new WebSocket(url)
    } catch {
      scheduleReconnect(true)
      return
    }
    wsRef.current = socket
    setWsStatus('connecting')
    let opened = false

    socket.addEventListener('open', () => {
      if (wsRef.current !== socket) return
      opened = true
      reconnectDelayRef.current = 1000
      setWsStatus('open')
      clearHeartbeatTimer()
      // 25s 应用层心跳保活，防止反代/NAT 静默断开后前端迟迟无感知
      heartbeatTimerRef.current = window.setInterval(() => {
        if (wsRef.current === socket && socket.readyState === WebSocket.OPEN) {
          try {
            socket.send(JSON.stringify({ v: 1, type: 'ping', at: Date.now() }))
          } catch {
            // 忽略发送异常，交由 close 事件重连
          }
        }
      }, 25_000)
    })

    socket.addEventListener('message', (event) => {
      if (wsRef.current !== socket) return
      let frame: unknown
      try {
        frame = JSON.parse(String(event.data)) as unknown
      } catch {
        return
      }
      if (frame && typeof frame === 'object') {
        const obj = frame as Record<string, unknown>
        if (obj.type === 'error') {
          if (obj.message) setBannerError(String(obj.message))
          if (obj.fatal === true) {
            fatalStoppedRef.current = true
            clearReconnectTimer()
            clearHeartbeatTimer()
            try {
              socket.close()
            } catch {
              // 忽略关闭异常
            }
          }
        }
      }
      // 状态更新器保持纯函数（不在 updater 内发 WS 帧，避免 React 19 StrictMode 双调导致重复 mark_read）；
      // 前台可见会话页的已读回执统一交给下方的 visibility/unread effect 在提交后上报。
      setSession((current) => applyWebFrame(current, frame).state)
    })

    socket.addEventListener('close', () => {
      if (wsRef.current !== socket) return
      wsRef.current = null
      clearHeartbeatTimer()
      setWsStatus('closed')
      if (mountedRef.current && authenticatedRef.current && !fatalStoppedRef.current) {
        scheduleReconnect(!opened)
      }
    })

    socket.addEventListener('error', () => {
      if (wsRef.current !== socket) return
      clearHeartbeatTimer()
      setWsStatus('closed')
    })
  }, [clearReconnectTimer, clearHeartbeatTimer, showExpired])

  // 同步文档主题、语言与云端 Web 标记（保证 Portal 弹窗也受移动端 16px 防缩放规则覆盖）
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.setAttribute('data-cloud-web', 'true')
    document.documentElement.classList.toggle('dark', theme === 'dark')
  }, [theme])

  useEffect(() => {
    applyLanguage(language)
  }, [language])

  // 启动拉取 /v1/me
  useEffect(() => {
    let active = true
    void (async () => {
      const res = await apiRequest<WebMe>('GET', '/v1/me')
      if (!active) return
      if (!res.ok || !res.payload) {
        setView('login')
        setLoginNoticeKey('cloudWebCannotConnect')
        return
      }
      setMe(res.payload)
      if (!res.payload.hasAccount) {
        setView('setup')
      } else if (!res.payload.authenticated) {
        setView('login')
      } else {
        setView('app')
      }
    })()
    return () => {
      active = false
    }
  }, [])

  // 进入主界面后建连、拉辅助数据与角色清单，并统一响应初始深链（`/?role=...#subtasks`）
  useEffect(() => {
    if (view !== 'app') return
    fatalStoppedRef.current = false
    connectSocket()
    void loadAuxiliary()
    void loadRoles()
    return () => closeSocket()
  }, [view, connectSocket, loadAuxiliary, loadRoles, closeSocket])

  // 响应首屏与后续推送点击哈希/角色查询参数定位（同时带 #subtasks 与 ?role= 时保留 subtasks 标签页，且不重复加载角色）
  useEffect(() => {
    if (view !== 'app') return
    const syncLocationTarget = () => {
      const hasSubtasksHash = window.location.hash === '#subtasks'
      if (hasSubtasksHash) {
        setTab('subtasks')
        void loadSubtasks()
      }
      const roleParam = new URLSearchParams(window.location.search).get('role')?.trim() || ''
      if (roleParam && roleParam !== sessionRef.current.activeRoleId) {
        if (!hasSubtasksHash) setTab('chat')
        selectRole(roleParam, { syncUrl: false })
      }
    }
    syncLocationTarget()
    const onLocationChange = () => syncLocationTarget()
    window.addEventListener('hashchange', onLocationChange)
    window.addEventListener('popstate', onLocationChange)
    return () => {
      window.removeEventListener('hashchange', onLocationChange)
      window.removeEventListener('popstate', onLocationChange)
    }
  }, [view, loadSubtasks, selectRole])

  // 当 roles_updated 帧因角色归档/删除将 activeRoleId 回退至 default 时，同步修正 URL 与会话状态
  const prevActiveRoleRef = useRef(session.activeRoleId)
  useEffect(() => {
    if (view !== 'app') {
      prevActiveRoleRef.current = session.activeRoleId
      return
    }
    if (prevActiveRoleRef.current !== session.activeRoleId) {
      prevActiveRoleRef.current = session.activeRoleId
      syncRoleUrl(session.activeRoleId)
      setSessionStatus(null)
    }
    void loadSessionStatus(session.activeRoleId || CLOUD_DEFAULT_ROLE_ID)
  }, [view, session.activeRoleId, syncRoleUrl, loadSessionStatus])

  const activeRoleHistoryLoaded =
    session.activeRoleId === CLOUD_DEFAULT_ROLE_ID
      ? true
      : Boolean(session.roleChats[session.activeRoleId]?.loadedHistory)

  // 单一非默认角色历史补拉入口（首切角色与 WS 重连 snapshot 重置 loadedHistory=false 共用，统一 limit=100）
  useEffect(() => {
    if (view !== 'app') return
    const roleId = session.activeRoleId
    if (roleId === CLOUD_DEFAULT_ROLE_ID || activeRoleHistoryLoaded) return
    if (rehydratingRoleRef.current === roleId) return
    rehydratingRoleRef.current = roleId
    setLoadingHistoryRole(roleId)
    let cancelled = false
    void request<{ messages?: unknown[] }>(
      'GET',
      `/v1/session/history?roleId=${encodeURIComponent(roleId)}&limit=100`
    )
      .then((res) => {
        if (cancelled) return
        if (res.ok && Array.isArray(res.payload?.messages)) {
          const hydrated = res.payload.messages.map((item) => hydrateCloudMessage(item))
          setSession((prev) => hydrateCloudRoleHistory(prev, roleId, hydrated))
        }
      })
      .finally(() => {
        if (rehydratingRoleRef.current === roleId) {
          rehydratingRoleRef.current = null
        }
        setLoadingHistoryRole((current) => (current === roleId ? null : current))
      })
    return () => {
      cancelled = true
    }
  }, [view, session.activeRoleId, activeRoleHistoryLoaded, request])

  // 助手回复结束时刷新上下文占用与思考档位状态
  const prevCanStopReplyRef = useRef(false)
  useEffect(() => {
    if (view === 'app' && prevCanStopReplyRef.current && !session.canStopReply) {
      void loadSessionStatus()
    }
    prevCanStopReplyRef.current = session.canStopReply
  }, [view, session.canStopReply, loadSessionStatus])

  // 切到定时任务页按需加载
  useEffect(() => {
    if (view === 'app' && tab === 'schedules' && !schedulesLoaded && !schedulesBusy) {
      void loadSchedules()
    }
  }, [view, tab, schedulesLoaded, schedulesBusy, loadSchedules])

  // 切到知识库页按需加载
  useEffect(() => {
    if (view === 'app' && tab === 'knowledge' && !knowledgeLoaded && !knowledgeBusy) {
      void loadKnowledgeDocs()
    }
  }, [view, tab, knowledgeLoaded, knowledgeBusy, loadKnowledgeDocs])

  // 切到记忆页按需加载，并在活跃角色切换时刷新对应角色的 SOUL.md
  useEffect(() => {
    if (view !== 'app' || tab !== 'memory' || memoryBusy) return
    const targetRoleId = session.activeRoleId || CLOUD_DEFAULT_ROLE_ID
    if (!memoryLoaded || memoryDocsRoleRef.current !== targetRoleId) {
      setDocDrafts({})
      void loadMemoryData(targetRoleId)
    }
  }, [view, tab, memoryLoaded, memoryBusy, session.activeRoleId, loadMemoryData])

  // 切到设置页按需加载云端联网搜索与 MCP 服务器
  useEffect(() => {
    if (view === 'app' && tab === 'settings' && !webSearchLoaded && !webSearchBusy) {
      void loadWebSearchConfig()
    }
  }, [view, tab, webSearchLoaded, webSearchBusy, loadWebSearchConfig])

  useEffect(() => {
    if (view === 'app' && tab === 'settings' && !embeddingLoaded && !embeddingBusy) {
      void loadEmbeddingConfig()
    }
  }, [view, tab, embeddingLoaded, embeddingBusy, loadEmbeddingConfig])

  useEffect(() => {
    if (view === 'app' && !voiceLoaded && !voiceBusy) {
      void loadVoiceConfig()
    }
  }, [view, voiceLoaded, voiceBusy, loadVoiceConfig])

  useEffect(() => {
    if (view !== 'app') return
    const target = session.activeRoleId || CLOUD_DEFAULT_ROLE_ID
    void request<{ reactions?: CloudMessageReactionRow[] }>(
      'GET',
      `/v1/roles/${encodeURIComponent(target)}/reactions`
    ).then((res) => {
      if (!res.ok || !Array.isArray(res.payload?.reactions)) return
      const grouped: Record<string, string[]> = {}
      for (const row of res.payload.reactions) {
        const list = grouped[row.messageId] ?? []
        if (!list.includes(row.reactionKey)) list.push(row.reactionKey)
        grouped[row.messageId] = list
      }
      setFetchedReactionsByRole((prev) => ({ ...prev, [target]: grouped }))
    })
  }, [view, session.activeRoleId, request])

  useEffect(() => {
    if (view === 'app' && tab === 'settings' && !mcpLoaded && !mcpBusy) {
      void loadMcpServers()
    }
  }, [view, tab, mcpLoaded, mcpBusy, loadMcpServers])

  useEffect(() => {
    if (view === 'app' && tab === 'settings' && !skillsLoaded && !skillsBusy) {
      void loadSkills()
    }
  }, [view, tab, skillsLoaded, skillsBusy, loadSkills])

  useEffect(() => {
    if (view === 'app' && tab === 'settings' && !notifyLoaded && !notifyBusy) {
      void loadNotifyConfig()
    }
  }, [view, tab, notifyLoaded, notifyBusy, loadNotifyConfig])

  // 浏览器标题未读角标与可见性已读上报
  useEffect(() => {
    document.title = session.unreadCount > 0 ? `(${session.unreadCount}) Pi Cloud` : 'Pi Cloud'
  }, [session.unreadCount])

  useEffect(() => {
    if (view !== 'app') return
    if (tab === 'chat' && !document.hidden && computeClearableUnread(sessionRef.current).clearable > 0) {
      markRead(sessionRef.current.activeRoleId)
    }
    const onVisible = () => {
      if (
        !document.hidden &&
        tabRef.current === 'chat' &&
        computeClearableUnread(sessionRef.current).clearable > 0
      ) {
        markRead(sessionRef.current.activeRoleId)
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [
    view,
    tab,
    wsStatus,
    session.unreadCount,
    session.activeRoleId,
    session.roles,
    session.lastSeq,
    computeClearableUnread,
    markRead,
  ])

  const toggleTheme = () => {
    const next: WebTheme = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    applyTheme(next)
  }

  const toggleLanguage = () => {
    const next: Language = language === 'zh' ? 'en' : 'zh'
    setLanguage(next)
    applyLanguage(next)
  }

  const handleAttachFiles = async (files: File[]) => {
    if (files.length === 0) return
    const targetRoleId = sessionRef.current.activeRoleId || CLOUD_DEFAULT_ROLE_ID
    const existingCount = (attachmentsByRole[targetRoleId] ?? []).length
    setUploadingByRole((prev) => ({ ...prev, [targetRoleId]: true }))
    try {
      for (const file of files.slice(0, Math.max(0, 6 - existingCount))) {
        const res = await apiUploadBinary<{ attachment?: CloudAttachmentRow; error?: string }>(
          '/v1/attachments',
          file,
          {},
          () => void handleUnauthorized()
        )
        if (!res.ok || !res.payload?.attachment) {
          pushLocalNotice('error', res.payload?.error || `HTTP ${res.status}`)
          continue
        }
        const uploaded = res.payload.attachment
        setAttachmentsByRole((prev) => {
          const list = prev[targetRoleId] ?? []
          if (list.length >= 6) return prev
          return { ...prev, [targetRoleId]: [...list, uploaded] }
        })
      }
    } finally {
      setUploadingByRole((prev) => ({ ...prev, [targetRoleId]: false }))
    }
  }

  const sendChat = () => {
    const roleId = session.activeRoleId || CLOUD_DEFAULT_ROLE_ID
    const rawBody = (draftsByRole[roleId] ?? '').trim()
    const quote = replyToByRole[roleId]
    const body = quote
      ? `> ${quote.senderLabel}: ${quote.preview.replace(/\s+/g, ' ').slice(0, 120)}\n\n${rawBody}`.trim()
      : rawBody
    const currentAtts = attachmentsByRole[roleId] ?? []
    const attachmentIds = currentAtts.map((item) => item.id)
    if (!body && attachmentIds.length === 0) return
    const ok = sendFrame({
      type: 'say',
      text: body,
      clientMessageId: makeClientMessageId(),
      roleId,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    })
    if (!ok) return
    setDraftsByRole((prev) => ({ ...prev, [roleId]: '' }))
    setAttachmentsByRole((prev) => ({ ...prev, [roleId]: [] }))
    setReplyToByRole((prev) => {
      if (!prev[roleId]) return prev
      const next = { ...prev }
      delete next[roleId]
      return next
    })
    setSession((prev) => ({ ...prev, awaySummary: null }))
    transcriptRef.current?.scrollToBottom()
  }

  const handleRetryLast = useCallback(() => {
    if (
      sendFrame({
        type: 'retry',
        clientMessageId: makeClientMessageId(),
        roleId: sessionRef.current.activeRoleId,
      })
    ) {
      transcriptRef.current?.scrollToBottom()
    }
  }, [sendFrame])

  const handleEditResendLast = useCallback(
    (nextText: string) => {
      if (
        sendFrame({
          type: 'edit_resend',
          text: nextText,
          clientMessageId: makeClientMessageId(),
          roleId: sessionRef.current.activeRoleId,
        })
      ) {
        transcriptRef.current?.scrollToBottom()
      }
    },
    [sendFrame]
  )

  const handleRemoveAttachment = useCallback(
    (id: string) => {
      const targetRoleId = sessionRef.current.activeRoleId || CLOUD_DEFAULT_ROLE_ID
      setAttachmentsByRole((prev) => {
        const list = prev[targetRoleId] ?? []
        return { ...prev, [targetRoleId]: list.filter((item) => item.id !== id) }
      })
      void request('DELETE', `/v1/attachments/${encodeURIComponent(id)}`)
    },
    [request]
  )

  const resolveAttachmentThumbUrl = useCallback(
    (att: CloudAttachmentRow): string | undefined =>
      att.kind === 'image' ? `/v1/attachments/${encodeURIComponent(att.id)}` : undefined,
    []
  )

  const activeRolesList = useMemo<CloudRoleSummaryRow[]>(() => {
    if (session.roles.length > 0) return session.roles.filter((r) => !r.archived)
    return roleDetails.filter((r) => !r.archived)
  }, [session.roles, roleDetails])

  const archivedRolesList = useMemo<CloudRoleSummaryRow[]>(
    () => roleDetails.filter((r) => r.archived),
    [roleDetails]
  )

  const activeRoleSummary = useMemo(
    () =>
      activeRolesList.find((r) => r.id === session.activeRoleId) ??
      roleDetails.find((r) => r.id === session.activeRoleId) ??
      null,
    [activeRolesList, roleDetails, session.activeRoleId]
  )

  const editingRoleDetail = useMemo(
    () => (editingRoleId ? (roleDetails.find((r) => r.id === editingRoleId) ?? null) : null),
    [editingRoleId, roleDetails]
  )

  const stopTask = (taskId: string) => {
    if (!sendFrame({ type: 'stop_task', taskId })) return
    setSession((prev) => ({
      ...prev,
      stoppingTaskIds: { ...prev.stoppingTaskIds, [taskId]: true },
    }))
  }

  const onlineDevices = useMemo(
    () => session.devices.filter((device) => device.online).length,
    [session.devices]
  )
  const runningTasks = useMemo(
    () =>
      session.tasks.filter((task) =>
        (ACTIVE_TASK_STATUSES as readonly string[]).includes(task.status)
      ),
    [session.tasks]
  )
  const runningSubtasksCount = useMemo(
    () => session.subagentRuns.filter((r) => r.status === 'running').length,
    [session.subagentRuns]
  )

  const [showCompanionTech, setShowCompanionTech] = useState(false)
  const isCompanionMode = isCompanionRoleRow(activeRoleSummary)
  const companionSplitReplies = Boolean(
    isCompanionMode && activeRoleSummary?.companionConfig?.splitReplies !== false
  )

  useEffect(() => {
    setShowCompanionTech(Boolean(activeRoleSummary?.companionConfig?.showTechnicalDetails))
  }, [session.activeRoleId, activeRoleSummary?.companionConfig?.showTechnicalDetails])

  const handlePlayTts = useCallback(
    async (text: string): Promise<string | null> => {
      const roleId = session.activeRoleId || CLOUD_DEFAULT_ROLE_ID
      const cacheKey = `${roleId}:${text}`
      const cached = ttsUrlCacheRef.current.get(cacheKey)
      if (cached) return cached
      const res = await request<{
        ok?: boolean
        audioBase64?: string
        mimeType?: string
        error?: string
      }>('POST', '/v1/voice/tts', { text, roleId })
      if (!res.ok || !res.payload?.audioBase64) {
        if (res.payload?.error) pushLocalNotice('error', res.payload.error)
        return null
      }
      const dataUrl = `data:${res.payload.mimeType || 'audio/mpeg'};base64,${res.payload.audioBase64}`
      ttsUrlCacheRef.current.set(cacheKey, dataUrl)
      return dataUrl
    },
    [session.activeRoleId, request, pushLocalNotice]
  )

  const handleToggleReaction = useCallback(
    async (messageId: string, reactionKey: string) => {
      const target = session.activeRoleId || CLOUD_DEFAULT_ROLE_ID
      const res = await request<{ ok?: boolean; reactions?: string[] }>(
        'POST',
        `/v1/roles/${encodeURIComponent(target)}/reactions`,
        { messageId, reactionKey, action: 'toggle' }
      )
      if (res.ok && Array.isArray(res.payload?.reactions)) {
        setFetchedReactionsByRole((prev) => ({
          ...prev,
          [target]: {
            ...(prev[target] ?? {}),
            [messageId]: res.payload!.reactions!,
          },
        }))
      }
    },
    [session.activeRoleId, request]
  )

  const activeReactionsMap = useMemo(
    () => ({
      ...(fetchedReactionsByRole[session.activeRoleId] ?? {}),
      ...(session.reactionsByRole?.[session.activeRoleId] ?? {}),
    }),
    [fetchedReactionsByRole, session.reactionsByRole, session.activeRoleId]
  )

  const renderedMessages = useMemo(() => {
    if (session.messages.length === 0) return null
    let lastUserIndex = -1
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      if (session.messages[i].role === 'user') {
        lastUserIndex = i
        break
      }
    }
    const canRewindNow = !session.canStopReply && wsStatus === 'open' && lastUserIndex >= 0
    const roleLabel = activeRoleSummary?.name || 'CLOUD'
    return session.messages.map((message, index) => {
      const isLastUser = index === lastUserIndex
      const isLastMessage = index === session.messages.length - 1
      return (
        <WebChatMessageRow
          key={`${session.activeRoleId}:${message.id}`}
          message={message}
          language={language}
          assistantLabel={roleLabel}
          companionMode={isCompanionMode}
          splitReplies={companionSplitReplies}
          hideTraces={isCompanionMode && !showCompanionTech}
          canEdit={canRewindNow && isLastUser}
          canRetry={canRewindNow && isLastMessage}
          onRetry={canRewindNow && isLastMessage ? handleRetryLast : undefined}
          onEditResend={canRewindNow && isLastUser ? handleEditResendLast : undefined}
          reactions={activeReactionsMap[message.id]}
          voiceEnabled={Boolean(voiceConfig?.enabled)}
          onPlayTts={handlePlayTts}
          onReplyTo={() =>
            setReplyToByRole((prev) => ({
              ...prev,
              [session.activeRoleId]: {
                id: message.id,
                senderLabel: message.role === 'user' ? 'YOU' : roleLabel,
                preview: stripCompanionSplitMarkers(message.text)
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 100),
              },
            }))
          }
          onToggleReaction={(key) => handleToggleReaction(message.id, key)}
        />
      )
    })
  }, [
    session.messages,
    session.activeRoleId,
    session.canStopReply,
    wsStatus,
    activeRoleSummary?.name,
    isCompanionMode,
    companionSplitReplies,
    showCompanionTech,
    language,
    handleRetryLast,
    handleEditResendLast,
    activeReactionsMap,
    voiceConfig?.enabled,
    handlePlayTts,
    handleToggleReaction,
  ])

  if (view === 'loading') {
    return (
      <div className="cloud-web-root safe-top safe-bottom safe-x flex min-h-dvh items-center justify-center bg-surface">
        <div className="border border-rule-hairline bg-raised px-5 py-3 type-caption text-ink-muted">
          {t('cloudWebLoading')}
        </div>
      </div>
    )
  }

  if (view === 'setup') {
    return (
      <SetupView
        language={language}
        requiresSetupToken={Boolean(me?.requiresSetupToken)}
        onToggleLanguage={toggleLanguage}
        request={request}
        onDone={() => {
          setLoginNoticeKey(null)
          setView('login')
        }}
      />
    )
  }

  if (view === 'login') {
    return (
      <LoginView
        language={language}
        onToggleLanguage={toggleLanguage}
        notice={loginNoticeKey ? t(loginNoticeKey) : ''}
        request={request}
        onLoggedIn={(nextMe) => {
          setMe(nextMe)
          setLoginNoticeKey(null)
          setView('app')
        }}
      />
    )
  }

  const wsLabel =
    wsStatus === 'open'
      ? t('cloudWebWsOpen')
      : wsStatus === 'connecting'
        ? t('cloudWebWsConnecting')
        : t('cloudWebWsClosed')
  const agentLabel = getAgentStatusLabel(session.agentStatus, language)
  const versionText = `v${me?.version || FALLBACK_WEB_VERSION}`

  return (
    <div className="cloud-web-root flex h-dvh flex-col overflow-hidden bg-surface text-ink">
      {/* 顶栏 45px：品牌印面 + 标签切换 + 在线状态 + 语言/主题切换；外层承接刘海屏安全区 */}
      <header className="top safe-top safe-x flex-shrink-0 border-b border-rule-divide bg-panel">
        <div className="flex h-[45px] items-center gap-3 px-3">
          <div className="flex flex-shrink-0 items-center gap-2">
            <BrandSeal size={20} className="brand-seal" />
            <span className="type-eyebrow text-ink">CLOUD</span>
          </div>

          <div
            role="tablist"
            aria-label={t('cloudWebNavLabel')}
            className="tab-strip-scroll flex h-full min-w-0 items-stretch overflow-x-auto"
          >
            {TAB_KEYS.map((item) => {
              const tabLabel = t(item.labelKey)
              const labelWithBadge =
                item.id === 'chat' && session.unreadCount > 0
                  ? `${tabLabel} (${session.unreadCount})`
                  : item.id === 'subtasks' && runningSubtasksCount > 0
                    ? `${tabLabel} (${runningSubtasksCount})`
                    : tabLabel
              return (
                <Tab
                  key={item.id}
                  active={tab === item.id}
                  label={labelWithBadge}
                  onSelect={() => {
                    setTab(item.id)
                    if (item.id === 'chat') markRead(session.activeRoleId)
                    if (item.id === 'subtasks') void loadSubtasks()
                  }}
                />
              )
            })}
          </div>

          <div className="ml-auto flex flex-shrink-0 items-center gap-2">
            <div className="hidden items-center gap-3 md:flex">
              <StatusText tone={onlineDevices > 0 ? 'success' : 'muted'} dot>
                {t('cloudWebDevicesOnlineCount', {
                  online: onlineDevices,
                  total: session.devices.length,
                })}
              </StatusText>
              {(session.agentStatus === 'thinking' || session.agentStatus === 'replying') && (
                <Caption className="text-accent">{agentLabel}</Caption>
              )}
              {runningTasks.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <Caption className="text-ink-muted">
                    {runningTasks.length === 1
                      ? `${runningTasks[0].title || runningTasks[0].id}`
                      : t('cloudWebTasksRunningCount', { count: runningTasks.length })}
                  </Caption>
                  {runningTasks.length === 1 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={Boolean(session.stoppingTaskIds[runningTasks[0].id])}
                      onClick={() => stopTask(runningTasks[0].id)}
                    >
                      {session.stoppingTaskIds[runningTasks[0].id]
                        ? t('cloudStoppingTask')
                        : t('cloudWebStopShort')}
                    </Button>
                  )}
                </div>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={toggleLanguage}
              aria-label={t('cloudWebLanguageToggle')}
            >
              {language === 'zh' ? t('cloudWebLanguageZh') : t('cloudWebLanguageEn')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={toggleTheme}
              aria-label={t('cloudWebThemeToggle')}
            >
              {theme === 'dark' ? 'Ink' : 'Paper'}
            </Button>
          </div>
        </div>
      </header>

      {bannerError && (
        <div
          role="alert"
          className="safe-x flex-shrink-0 border-b border-danger/30 bg-danger/10 type-caption text-danger"
        >
          <div className="flex items-start justify-between gap-2 px-4 py-1.5">
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words" title={bannerError}>
              {bannerError}
            </span>
            <button
              type="button"
              aria-label={t('cloudWebDismissNotice')}
              onClick={() => setBannerError(null)}
              className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-sm text-danger hover:bg-danger/10"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {tab !== 'chat' && session.pendingApprovals.length > 0 && (
        <div
          role="alert"
          className="safe-x flex-shrink-0 border-b border-warning/30 bg-warning/10 type-caption text-ink"
        >
          <div className="flex items-center justify-between gap-3 px-4 py-1.5">
            <span className="min-w-0 flex-1 truncate text-warning">
              {t('cloudPendingApprovalsBanner', { count: session.pendingApprovals.length })}
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setTab('chat')
                markRead(session.activeRoleId)
              }}
            >
              {t('cloudPendingApprovalsGo')}
            </Button>
          </div>
        </div>
      )}

      {/* 主区域 */}
      <main className="flex min-h-0 flex-1 overflow-hidden">
        {tab === 'chat' ? (
          <>
            <CloudRoleSidebar
              className="hidden md:flex"
              roles={activeRolesList}
              archivedRoles={archivedRolesList}
              activeRoleId={session.activeRoleId}
              language={language}
              onSelectRole={(roleId) => selectRole(roleId)}
              onCreateRole={() => void openRoleEditor(null)}
              onEditRole={(roleId) => void openRoleEditor(roleId)}
            />
            <section className="chat flex min-h-0 min-w-0 flex-1 flex-col">
              <CloudRoleMobileBar
                roles={activeRolesList}
                archivedRoles={archivedRolesList}
                activeRoleId={session.activeRoleId}
                language={language}
                onSelectRole={(roleId) => selectRole(roleId)}
                onCreateRole={() => void openRoleEditor(null)}
                onEditRole={(roleId) => void openRoleEditor(roleId)}
              />
              {isCompanionMode && !showCompanionTech ? (
                <div className="flex items-center justify-between gap-2 border-b border-rule-hairline bg-panel px-3 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="type-label truncate text-ink">
                        {activeRoleSummary?.name || 'CLOUD'}
                      </span>
                      <span className="type-caption rounded-sm border border-accent bg-sunken px-1 text-accent">
                        {t('cloudRolesCompanionBadge')}
                      </span>
                      {session.canStopReply && (
                        <span className="type-caption text-ink-muted">
                          {t('cloudRolesCompanionTyping')}
                        </span>
                      )}
                    </div>
                    {activeRoleSummary?.companionConfig?.relationship && (
                      <p className="m-0 truncate type-caption text-ink-subtle">
                        {activeRoleSummary.companionConfig.relationship}
                      </p>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setShowCompanionTech(true)}
                  >
                    {t('cloudRolesShowTechDetails')}
                  </Button>
                </div>
              ) : (
                <>
                  {isCompanionMode && (
                    <div className="flex items-center justify-end border-b border-rule-hairline bg-panel px-3 py-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setShowCompanionTech(false)}
                      >
                        {t('cloudRolesHideTechDetails')}
                      </Button>
                    </div>
                  )}
                  <CloudSessionControls
                    key={`controls:${session.activeRoleId}`}
                    status={sessionStatus}
                    loading={sessionStatusBusy}
                    busy={session.canStopReply}
                    language={language}
                    assistantLabel={activeRoleSummary?.name || 'CLOUD'}
                    onRefresh={() => loadSessionStatus(session.activeRoleId)}
                    onCompact={async () => {
                      const reqRoleId = session.activeRoleId
                      const res = await request<{ ok?: boolean; error?: string }>(
                        'POST',
                        '/v1/session/compact',
                        { roleId: reqRoleId }
                      )
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      pushLocalNotice('info', t('cloudSessionCompacted'))
                      if (sessionRef.current.activeRoleId === reqRoleId) {
                        await loadSessionStatus(reqRoleId)
                      }
                      return { ok: true }
                    }}
                    onChangeThinking={async (level) => {
                      const reqRoleId = session.activeRoleId
                      const res = await request<{
                        ok?: boolean
                        thinkingLevel?: string
                        error?: string
                      }>('PUT', '/v1/session/thinking', { level, roleId: reqRoleId })
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (sessionRef.current.activeRoleId === reqRoleId) {
                        setSessionStatus((prev) =>
                          prev ? { ...prev, thinkingLevel: res.payload?.thinkingLevel ?? level } : prev
                        )
                      }
                      pushLocalNotice('info', t('cloudSessionThinkingUpdated'))
                      return { ok: true }
                    }}
                    onExportMarkdown={async () => {
                      const res = await request<{
                        ok?: boolean
                        filename?: string
                        content?: string
                        error?: string
                      }>(
                        'GET',
                        `/v1/session/export?lang=${language}&roleId=${encodeURIComponent(session.activeRoleId)}`
                      )
                      if (!res.ok || typeof res.payload?.content !== 'string') {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      triggerWebMarkdownDownload(
                        res.payload.filename || 'pi-cloud-session.md',
                        res.payload.content
                      )
                      pushLocalNotice('info', t('cloudSessionExported'))
                      return { ok: true }
                    }}
                    onSearchHistory={searchHistory}
                  />
                </>
              )}
              <StreamingTranscript
                key={`transcript:${session.activeRoleId}`}
                ref={transcriptRef}
                messageCount={session.messages.length}
                tailKey={session.messages[session.messages.length - 1]?.id ?? null}
                scrollToBottomLabel={t('scrollToBottom')}
                newMessagesLabel={(count) => t('newMessages', { count })}
              >
                {earliestHistoryIndex !== null && earliestHistoryIndex > 0 && (
                  <div className="flex justify-center py-1">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={loadingEarlierHistory}
                      onClick={() => void loadEarlierHistory()}
                    >
                      {loadingEarlierHistory
                        ? t('cloudHistoryLoading')
                        : t('cloudHistoryLoadEarlier', { count: earliestHistoryIndex })}
                    </Button>
                  </div>
                )}
                {session.awaySummary?.text && session.activeRoleId === CLOUD_DEFAULT_ROLE_ID && (
                  <div role="status" className="border border-rule-divide bg-panel px-3 py-2">
                    <p className="m-0 type-label text-ink">{t('cloudAwaySummaryTitle')}</p>
                    <p className="m-0 mt-0.5 whitespace-pre-wrap type-caption text-ink-muted">
                      {session.awaySummary.text}
                    </p>
                  </div>
                )}
                {loadingHistoryRole === session.activeRoleId ? (
                  <div className="flex flex-1 items-center justify-center gap-2 py-12 type-caption text-ink-muted">
                    <Spinner size={15} />
                    <span>{t('cloudRolesLoadingHistory')}</span>
                  </div>
                ) : session.messages.length === 0 ? (
                  <EmptyState
                    icon={Cloud}
                    title={activeRoleSummary?.name || t('cloudWebTitle')}
                    description={activeRoleSummary?.description || t('cloudSessionEmpty')}
                  />
                ) : (
                  renderedMessages
                )}
              </StreamingTranscript>

              {(session.pendingApprovals.length > 0 || runningSubtasksCount > 0) && (
                <div className="safe-x flex flex-shrink-0 flex-col gap-2 border-t border-rule-divide bg-surface px-3 py-2">
                  {session.pendingApprovals.map((approval) => (
                    <CloudApprovalCard
                      key={approval.requestId}
                      approval={approval}
                      roles={activeRolesList}
                      language={language}
                      onRespond={(requestId, action, reason) => {
                        sendFrame({
                          type: 'approval_response',
                          requestId,
                          action,
                          ...(reason ? { reason } : {}),
                        })
                      }}
                    />
                  ))}
                  <CloudSubtaskStrip
                    runs={session.subagentRuns}
                    language={language}
                    onCancel={(runId) => {
                      sendFrame({ type: 'cancel_subtask', runId })
                    }}
                    onOpenPanel={() => {
                      setTab('subtasks')
                      void loadSubtasks()
                    }}
                  />
                </div>
              )}

              <CloudChatComposer
                className="composer safe-x flex-shrink-0 border-t border-rule-divide bg-panel"
                value={draft}
                onChange={setDraftForCurrentRole}
                onSend={sendChat}
                canStopReply={session.canStopReply}
                onStopReply={() =>
                  sendFrame({ type: 'stop_reply', roleId: session.activeRoleId })
                }
                agentStatus={session.agentStatus}
                agentStatusText={
                  session.agentStatus === 'thinking' || session.agentStatus === 'replying'
                    ? agentLabel
                    : ''
                }
                attachments={pendingAttachments}
                resolveAttachmentThumbUrl={resolveAttachmentThumbUrl}
                uploadingAttachments={uploadingAttachments}
                onSelectFiles={(files) => handleAttachFiles(files)}
                onRemoveAttachment={handleRemoveAttachment}
                replyTo={replyToByRole[currentRoleId] ?? null}
                onClearReplyTo={() =>
                  setReplyToByRole((prev) => {
                    const next = { ...prev }
                    delete next[currentRoleId]
                    return next
                  })
                }
                onRecordVoice={(file) => handleAttachFiles([file])}
                language={language}
                stopButtonVariant="secondary"
                shortcutClassName="hidden text-ink-muted sm:inline"
                statusClassName="ml-auto text-accent"
                extraActions={
                  activeRoleSummary?.capabilities.desktopDispatch !== false ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setConfirmPlanOpen(true)}
                    >
                      {t('cloudWebConfirmPlanAction')}
                    </Button>
                  ) : undefined
                }
              />
            </section>

            {/* 宽屏右侧运行态栏（可折叠成 28px 窄条，绝不卸载左侧聊天区） */}
            {asideCollapsed ? (
              <button
                ref={expandAsideRef}
                type="button"
                aria-label={t('cloudExpandAside')}
                aria-expanded={false}
                title={t('cloudExpandAside')}
                onClick={() => {
                  setAsideCollapsed(false)
                  window.requestAnimationFrame(() => collapseAsideRef.current?.focus())
                }}
                className="hidden w-[28px] flex-shrink-0 items-center justify-center border-l border-rule-divide bg-panel text-ink-muted transition-colors hover:bg-hover hover:text-ink lg:flex"
              >
                <PanelRightOpen size={14} aria-hidden="true" />
              </button>
            ) : (
              <aside className="hidden w-[340px] flex-shrink-0 flex-col border-l border-rule-divide bg-panel lg:flex">
                <div className="flex h-9 flex-shrink-0 items-center gap-2 border-b border-rule-divide px-2.5">
                  <button
                    ref={collapseAsideRef}
                    type="button"
                    aria-label={t('cloudCollapseAside')}
                    aria-expanded={true}
                    title={t('cloudCollapseAside')}
                    onClick={() => {
                      setAsideCollapsed(true)
                      window.requestAnimationFrame(() => expandAsideRef.current?.focus())
                    }}
                    className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <PanelRightClose size={14} aria-hidden="true" />
                  </button>
                  <span className="type-label text-ink-muted">{t('cloudAsideTitle')}</span>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
                  <TaskCard
                    compact
                    language={language}
                    tasks={session.tasks}
                    devices={session.devices}
                    stoppingTaskIds={session.stoppingTaskIds}
                    answerDrafts={answerDrafts}
                    instructionDrafts={instructionDrafts}
                    onAnswerDraft={(id, val) =>
                      setAnswerDrafts((prev) => ({ ...prev, [id]: val }))
                    }
                    onInstructionDraft={(id, val) =>
                      setInstructionDrafts((prev) => ({ ...prev, [id]: val }))
                    }
                    onSendAnswer={(id, text) => {
                      if (!sendFrame({ type: 'task_message', taskId: id, text })) return
                      setAnswerDrafts((prev) => ({ ...prev, [id]: '' }))
                    }}
                    onSendInstruction={(id, text) => {
                      if (!sendFrame({ type: 'task_message', taskId: id, text })) return
                      setInstructionDrafts((prev) => ({ ...prev, [id]: '' }))
                    }}
                    onStopTask={stopTask}
                  />
                  <UnitCard
                    units={session.units}
                    language={language}
                    onCloseUnit={(unitId) => sendFrame({ type: 'close_unit', unitId })}
                  />
                  <DeviceCard
                    devices={session.devices}
                    pairCode={pairCode}
                    language={language}
                    onGeneratePairCode={async () => {
                      const res = await request<WebPairCode>('POST', '/v1/pair/code')
                      if (res.ok && res.payload) setPairCode(res.payload)
                    }}
                    onRemoveDevice={async (deviceId) => {
                      const res = await request(
                        'DELETE',
                        `/v1/devices/${encodeURIComponent(deviceId)}`
                      )
                      if (res.ok) void loadAuxiliary()
                    }}
                  />
                  <AuthCard
                    authorizations={session.authorizations}
                    language={language}
                    onRevoke={async (id) => {
                      const res = await request(
                        'DELETE',
                        `/v1/authorizations/${encodeURIComponent(id)}`
                      )
                      if (res.ok) void loadAuxiliary()
                    }}
                  />
                  <NoticeCard notices={session.notices} language={language} />
                </div>
              </aside>
            )}
          </>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
              {tab === 'tasks' && (
                <>
                  <TaskCard
                    language={language}
                    tasks={session.tasks}
                    devices={session.devices}
                    stoppingTaskIds={session.stoppingTaskIds}
                    answerDrafts={answerDrafts}
                    instructionDrafts={instructionDrafts}
                    onAnswerDraft={(id, val) =>
                      setAnswerDrafts((prev) => ({ ...prev, [id]: val }))
                    }
                    onInstructionDraft={(id, val) =>
                      setInstructionDrafts((prev) => ({ ...prev, [id]: val }))
                    }
                    onSendAnswer={(id, text) => {
                      if (!sendFrame({ type: 'task_message', taskId: id, text })) return
                      setAnswerDrafts((prev) => ({ ...prev, [id]: '' }))
                    }}
                    onSendInstruction={(id, text) => {
                      if (!sendFrame({ type: 'task_message', taskId: id, text })) return
                      setInstructionDrafts((prev) => ({ ...prev, [id]: '' }))
                    }}
                    onStopTask={stopTask}
                  />
                  {/* 窄屏隐藏了右栏，在工单页底部兜底呈现工作单元、授权与最近提示 */}
                  <div className="flex flex-col gap-4 lg:hidden">
                    <UnitCard
                      units={session.units}
                      language={language}
                      onCloseUnit={(unitId) => sendFrame({ type: 'close_unit', unitId })}
                    />
                    <AuthCard
                      authorizations={session.authorizations}
                      language={language}
                      onRevoke={async (id) => {
                        const res = await request(
                          'DELETE',
                          `/v1/authorizations/${encodeURIComponent(id)}`
                        )
                        if (res.ok) void loadAuxiliary()
                      }}
                    />
                    <NoticeCard notices={session.notices} language={language} />
                  </div>
                </>
              )}
              {tab === 'subtasks' && (
                <CloudSubtaskManager
                  runs={session.subagentRuns}
                  roles={roleDetails.length > 0 ? roleDetails : activeRolesList}
                  loading={subtasksBusy}
                  language={language}
                  onRefresh={loadSubtasks}
                  onCancel={(runId) => {
                    sendFrame({ type: 'cancel_subtask', runId })
                  }}
                  onLoadFullReport={async (runId) => {
                    const res = await request<{ run?: CloudSubagentRunRow }>(
                      'GET',
                      `/v1/subtasks/${encodeURIComponent(runId)}`
                    )
                    return res.ok && res.payload?.run ? res.payload.run : null
                  }}
                  onOpenKnowledgeDoc={(docId) => {
                    setPendingKnowledgeDocId(docId)
                    setTab('knowledge')
                  }}
                />
              )}
              {tab === 'schedules' && (
                <CloudScheduleManager
                  schedules={schedules}
                  recentRuns={scheduleRuns}
                  roles={roleDetails.length > 0 ? roleDetails : activeRolesList}
                  defaultRoleId={session.activeRoleId}
                  loading={schedulesBusy}
                  language={language}
                  onRefresh={loadSchedules}
                  onCreate={async (input) => {
                    const res = await request<{ schedule?: CloudScheduleItem; error?: string }>(
                      'POST',
                      '/v1/schedules',
                      input
                    )
                    if (!res.ok) {
                      return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                    }
                    await loadSchedules()
                    return { ok: true }
                  }}
                  onUpdate={async (id, patch) => {
                    const res = await request<{ schedule?: CloudScheduleItem; error?: string }>(
                      'PATCH',
                      `/v1/schedules/${encodeURIComponent(id)}`,
                      patch
                    )
                    if (!res.ok) {
                      return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                    }
                    await loadSchedules()
                    return { ok: true }
                  }}
                  onDelete={async (id) => {
                    const res = await request<{ ok?: boolean; error?: string }>(
                      'DELETE',
                      `/v1/schedules/${encodeURIComponent(id)}`
                    )
                    if (!res.ok) {
                      return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                    }
                    await loadSchedules()
                    return { ok: true }
                  }}
                  onRunNow={async (id) => {
                    const res = await request<{ ok?: boolean; error?: string }>(
                      'POST',
                      `/v1/schedules/${encodeURIComponent(id)}/run`,
                      {}
                    )
                    if (!res.ok) {
                      pushLocalNotice('error', res.payload?.error || `HTTP ${res.status}`)
                      return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                    }
                    pushLocalNotice('info', t('cloudScheduleRunTriggered'))
                    await loadSchedules()
                    return { ok: true }
                  }}
                  onLoadRuns={async (scheduleId) => {
                    const res = await request<{ runs?: CloudScheduleRunItem[] }>(
                      'GET',
                      `/v1/schedules/${encodeURIComponent(scheduleId)}/runs?limit=20`
                    )
                    return res.ok && Array.isArray(res.payload?.runs) ? res.payload.runs : []
                  }}
                />
              )}
              {tab === 'knowledge' && (
                <CloudKnowledgeManager
                  docs={knowledgeDocs}
                  loading={knowledgeBusy}
                  language={language}
                  initialReadDocId={pendingKnowledgeDocId}
                  onInitialReadHandled={() => setPendingKnowledgeDocId(null)}
                  onRefresh={loadKnowledgeDocs}
                  onUploadFile={async (file) => {
                    const res = await apiUploadBinary<{ doc?: CloudKnowledgeDocItem; error?: string }>(
                      '/v1/knowledge',
                      file,
                      {},
                      () => void handleUnauthorized()
                    )
                    if (!res.ok) {
                      return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                    }
                    await loadKnowledgeDocs()
                    return { ok: true }
                  }}
                  onAddNote={async (input) => {
                    const res = await request<{ doc?: CloudKnowledgeDocItem; error?: string }>(
                      'POST',
                      '/v1/knowledge',
                      { mode: 'note', ...input }
                    )
                    if (!res.ok) {
                      return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                    }
                    await loadKnowledgeDocs()
                    return { ok: true }
                  }}
                  onReadDoc={async (docId) => {
                    const res = await request<{
                      doc?: CloudKnowledgeDocItem
                      content?: string
                    }>('GET', `/v1/knowledge/${encodeURIComponent(docId)}`)
                    if (!res.ok || !res.payload?.doc) return null
                    return {
                      doc: res.payload.doc,
                      content: typeof res.payload.content === 'string' ? res.payload.content : '',
                    }
                  }}
                  onUpdateDoc={async (docId, input) => {
                    const res = await request<{ doc?: CloudKnowledgeDocItem; error?: string }>(
                      'PUT',
                      `/v1/knowledge/${encodeURIComponent(docId)}`,
                      input
                    )
                    if (!res.ok) {
                      return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                    }
                    pushLocalNotice('info', t('cloudKnowledgeUpdated'))
                    await loadKnowledgeDocs()
                    return { ok: true, doc: res.payload?.doc }
                  }}
                  onDelete={async (docId) => {
                    const res = await request<{ ok?: boolean; error?: string }>(
                      'DELETE',
                      `/v1/knowledge/${encodeURIComponent(docId)}`
                    )
                    if (!res.ok) {
                      return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                    }
                    await loadKnowledgeDocs()
                    return { ok: true }
                  }}
                  onSearch={async (query, tag) => {
                    const qs = new URLSearchParams({ q: query, limit: '10' })
                    if (tag) qs.set('tag', tag)
                    const res = await request<{ hits?: CloudKnowledgeSearchHitItem[] }>(
                      'GET',
                      `/v1/knowledge/search?${qs.toString()}`
                    )
                    return res.ok && Array.isArray(res.payload?.hits) ? res.payload.hits : []
                  }}
                />
              )}
              {tab === 'devices' && (
                <DeviceCard
                  devices={session.devices}
                  pairCode={pairCode}
                  language={language}
                  onGeneratePairCode={async () => {
                    const res = await request<WebPairCode>('POST', '/v1/pair/code')
                    if (res.ok && res.payload) setPairCode(res.payload)
                  }}
                  onRemoveDevice={async (deviceId) => {
                    const res = await request(
                      'DELETE',
                      `/v1/devices/${encodeURIComponent(deviceId)}`
                    )
                    if (res.ok) void loadAuxiliary()
                  }}
                />
              )}
              {tab === 'memory' && (
                <MemoryTab
                  memories={memories}
                  docs={docs}
                  dreams={dreams}
                  livingState={livingState}
                  diaries={diaries}
                  busy={memoryBusy}
                  docDrafts={docDrafts}
                  roles={roleDetails.length > 0 ? roleDetails : activeRolesList}
                  activeRoleId={session.activeRoleId}
                  language={language}
                  onDocDraftChange={(name, val) =>
                    setDocDrafts((prev) => ({ ...prev, [name]: val }))
                  }
                  onClearDocDraft={(name) =>
                    setDocDrafts((prev) => {
                      const next = { ...prev }
                      delete next[name]
                      return next
                    })
                  }
                  onMemoriesChange={setMemories}
                  onDocsChange={setDocs}
                  onLivingStateChange={setLivingState}
                  onDiariesChange={setDiaries}
                  onRefresh={() => loadMemoryData(session.activeRoleId)}
                  request={request}
                />
              )}
              {tab === 'settings' && (
                <>
                  <ConfigCard
                    config={config}
                    draft={configDraft}
                    models={configModels}
                    feedback={configFeedback.text}
                    feedbackTone={configFeedback.tone}
                    language={language}
                    onDraftChange={setConfigDraft}
                    onModelsChange={setConfigModels}
                    onFeedbackChange={(text, tone = 'info') => setConfigFeedback({ text, tone })}
                    onReloadAuxiliary={loadAuxiliary}
                    request={request}
                  />
                  <AccountPasswordCard language={language} request={request} />
                  <CloudNotificationSettings
                    mode="web"
                    language={language}
                    config={notifyConfig}
                    loading={notifyBusy}
                    browserPush={{
                      supported: browserPushSupported,
                      permission: browserPushPermission,
                      subscribed: browserPushSubscribed,
                      busy: browserPushBusy,
                      error: browserPushError || undefined,
                      onSubscribe: subscribeBrowserPush,
                      onUnsubscribe: unsubscribeBrowserPush,
                    }}
                    onRefresh={loadNotifyConfig}
                    onSavePrefs={async (prefs) => {
                      const res = await request<{
                        ok?: boolean
                        prefs?: CloudNotificationPrefs
                        error?: string
                      }>('PUT', '/v1/notifications/config', prefs)
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.prefs) {
                        setNotifyConfig((prev) =>
                          prev ? { ...prev, prefs: res.payload!.prefs! } : prev
                        )
                      }
                      return { ok: true, prefs: res.payload?.prefs }
                    }}
                    onDeleteSubscription={async (id) => {
                      const deletedItem = notifyConfig?.subscriptions.find((sub) => sub.id === id)
                      const res = await request<{ ok?: boolean; error?: string }>(
                        'DELETE',
                        `/v1/notifications/subscriptions/${encodeURIComponent(id)}`
                      )
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (browserPushSupported) {
                        try {
                          const reg = await navigator.serviceWorker.getRegistration('/')
                          const localSub = reg ? await reg.pushManager.getSubscription() : null
                          if (localSub) {
                            const localHost = new URL(localSub.endpoint).host
                            const isCurrentById = currentPushSubIdRef.current === id
                            const isCurrentByHeuristic =
                              !currentPushSubIdRef.current &&
                              deletedItem?.kind === 'web_push' &&
                              deletedItem.endpointHost === localHost &&
                              deletedItem.deviceLabel === inferBrowserPushLabel()
                            if (isCurrentById || isCurrentByHeuristic) {
                              await localSub.unsubscribe().catch(() => undefined)
                              currentPushSubIdRef.current = null
                              try {
                                window.localStorage.removeItem(PUSH_SUB_ID_STORAGE_KEY)
                              } catch {
                                // 忽略存储限制
                              }
                              setBrowserPushSubscribed(false)
                            }
                          }
                        } catch {
                          // 忽略本地退订异常，仍继续刷新服务端列表
                        }
                      }
                      await loadNotifyConfig()
                      return { ok: true }
                    }}
                    onSendTest={async (subscriptionId) => {
                      const res = await request<{
                        ok?: boolean
                        result?: CloudNotificationTestResult
                        error?: string
                      }>(
                        'POST',
                        '/v1/notifications/test',
                        subscriptionId ? { subscriptionId } : {}
                      )
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      await loadNotifyConfig()
                      return { ok: true, result: res.payload?.result }
                    }}
                  />
                  <CloudWebSearchForm
                    idPrefix="cloud-web-search"
                    language={language}
                    config={webSearchConfig}
                    loading={webSearchBusy}
                    onRefresh={loadWebSearchConfig}
                    onSave={async (payload) => {
                      const res = await request<{
                        ok?: boolean
                        config?: WebSearchConfigView
                        error?: string
                      }>('PUT', '/v1/web-search', payload)
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.config) {
                        setWebSearchConfig(res.payload.config)
                      }
                      return { ok: true, config: res.payload?.config }
                    }}
                  />
                  <CloudEmbeddingSettings
                    config={embeddingConfig}
                    loading={embeddingBusy}
                    language={language}
                    onRefresh={loadEmbeddingConfig}
                    onSave={async (payload) => {
                      const res = await request<{
                        ok?: boolean
                        config?: CloudEmbeddingStatusView
                        error?: string
                      }>('PUT', '/v1/embedding-config', payload)
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.config) setEmbeddingConfig(res.payload.config)
                      return { ok: true, config: res.payload?.config }
                    }}
                    onWarmup={async () => {
                      const res = await request<{
                        ok?: boolean
                        status?: CloudEmbeddingStatusView
                        indexed?: number
                        error?: string
                      }>('POST', '/v1/embedding/warmup', {})
                      if (!res.ok || res.payload?.ok === false) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.status) setEmbeddingConfig(res.payload.status)
                      return {
                        ok: true,
                        status: res.payload?.status,
                        indexed: res.payload?.indexed ?? 0,
                      }
                    }}
                    onUnload={async () => {
                      const res = await request<{
                        ok?: boolean
                        config?: CloudEmbeddingStatusView
                        error?: string
                      }>('POST', '/v1/embedding/unload', {})
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.config) setEmbeddingConfig(res.payload.config)
                      return { ok: true, config: res.payload?.config }
                    }}
                  />
                  <CloudVoiceSettings
                    config={voiceConfig}
                    loading={voiceBusy}
                    language={language}
                    onRefresh={loadVoiceConfig}
                    onSave={async (payload) => {
                      const res = await request<{
                        ok?: boolean
                        config?: CloudVoiceConfigView
                        error?: string
                      }>('PUT', '/v1/voice-config', payload)
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.config) setVoiceConfig(res.payload.config)
                      return { ok: true, config: res.payload?.config }
                    }}
                  />
                  <CloudMcpManager
                    language={language}
                    servers={mcpServers}
                    loading={mcpBusy}
                    busyId={mcpMutatingId}
                    toolPolicies={approvalPolicies}
                    onSetToolPolicy={async (toolName, policy) => {
                      const res = await request<{
                        policy?: CloudToolApprovalPolicyRow
                        error?: string
                      }>('PUT', '/v1/approvals/policies', { toolName, policy })
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      await loadMcpServers()
                      return { ok: true }
                    }}
                    onDeleteToolPolicy={async (toolName) => {
                      const res = await request<{ ok?: boolean; error?: string }>(
                        'DELETE',
                        `/v1/approvals/policies/${encodeURIComponent(toolName)}`
                      )
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      await loadMcpServers()
                      return { ok: true }
                    }}
                    onRefresh={loadMcpServers}
                    onSave={async (input: McpServerInput) => {
                      const targetId = input.id?.trim()
                      if (!targetId) return { ok: false, error: 'Server id is required' }
                      const res = await request<{ server?: McpServerStatus; error?: string }>(
                        'PUT',
                        `/v1/mcp/${encodeURIComponent(targetId)}`,
                        input
                      )
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      await loadMcpServers()
                      return { ok: true }
                    }}
                    onToggle={async (server, enabled) => {
                      setMcpMutatingId(server.id)
                      try {
                        const res = await request<{ server?: McpServerStatus; error?: string }>(
                          'PUT',
                          `/v1/mcp/${encodeURIComponent(server.id)}`,
                          cloudMcpStatusToInput(server, enabled)
                        )
                        if (!res.ok) {
                          return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                        }
                        await loadMcpServers()
                        return { ok: true }
                      } finally {
                        setMcpMutatingId(null)
                      }
                    }}
                    onDelete={async (id) => {
                      setMcpMutatingId(id)
                      try {
                        const res = await request<{ ok?: boolean; error?: string }>(
                          'DELETE',
                          `/v1/mcp/${encodeURIComponent(id)}`
                        )
                        if (!res.ok) {
                          return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                        }
                        await loadMcpServers()
                        return { ok: true }
                      } finally {
                        setMcpMutatingId(null)
                      }
                    }}
                    onTest={async (payload) => {
                      const res = await request<McpTestResult & { error?: string }>(
                        'POST',
                        '/v1/mcp/test',
                        payload
                      )
                      if (!res.ok || !res.payload) {
                        return {
                          ok: false,
                          tools: [],
                          latencyMs: 0,
                          error: res.payload?.error || `HTTP ${res.status}`,
                        }
                      }
                      return {
                        ok: Boolean(res.payload.ok),
                        tools: Array.isArray(res.payload.tools) ? res.payload.tools : [],
                        latencyMs: typeof res.payload.latencyMs === 'number' ? res.payload.latencyMs : 0,
                        ...(res.payload.error ? { error: res.payload.error } : {}),
                      }
                    }}
                  />
                  <CloudSkillsManager
                    language={language}
                    skills={skills}
                    runtime={skillsRuntime}
                    loading={skillsBusy}
                    onRefresh={loadSkills}
                    onGetSkill={async (id) => {
                      const res = await request<{
                        skill?: CloudSkillDetail
                        runtime?: CloudSkillRuntimeStatus
                        error?: string
                      }>('GET', `/v1/skills/${encodeURIComponent(id)}`)
                      if (!res.ok || !res.payload?.skill) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload.runtime) setSkillsRuntime(res.payload.runtime)
                      return { ok: true, skill: res.payload.skill }
                    }}
                    onSaveSkill={async (id, content) => {
                      const res = await request<{
                        ok?: boolean
                        skill?: CloudSkillDetail
                        runtime?: CloudSkillRuntimeStatus
                        error?: string
                      }>('PUT', `/v1/skills/${encodeURIComponent(id)}`, { content })
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.runtime) setSkillsRuntime(res.payload.runtime)
                      return { ok: true, skill: res.payload?.skill, runtime: res.payload?.runtime }
                    }}
                    onDeleteSkill={async (id) => {
                      const res = await request<{
                        ok?: boolean
                        runtime?: CloudSkillRuntimeStatus
                        error?: string
                      }>('DELETE', `/v1/skills/${encodeURIComponent(id)}`)
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.runtime) setSkillsRuntime(res.payload.runtime)
                      return { ok: true, runtime: res.payload?.runtime }
                    }}
                    onReadFile={async (id, filePath) => {
                      const res = await request<{
                        path?: string
                        content?: string
                        editable?: boolean
                        error?: string
                      }>(
                        'GET',
                        `/v1/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`
                      )
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      return {
                        ok: true,
                        path: res.payload?.path ?? filePath,
                        content: res.payload?.content ?? '',
                        editable: Boolean(res.payload?.editable),
                      }
                    }}
                    onSaveFile={async (id, filePath, content) => {
                      const res = await request<{
                        ok?: boolean
                        skill?: CloudSkillDetail
                        runtime?: CloudSkillRuntimeStatus
                        error?: string
                      }>('PUT', `/v1/skills/${encodeURIComponent(id)}/file`, {
                        path: filePath,
                        content,
                      })
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.runtime) setSkillsRuntime(res.payload.runtime)
                      return { ok: true, skill: res.payload?.skill, runtime: res.payload?.runtime }
                    }}
                    onDeleteFile={async (id, filePath) => {
                      const res = await request<{
                        ok?: boolean
                        skill?: CloudSkillDetail
                        runtime?: CloudSkillRuntimeStatus
                        error?: string
                      }>(
                        'DELETE',
                        `/v1/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`
                      )
                      if (!res.ok) {
                        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
                      }
                      if (res.payload?.runtime) setSkillsRuntime(res.payload.runtime)
                      return { ok: true, skill: res.payload?.skill, runtime: res.payload?.runtime }
                    }}
                    onImportZip={async (input) => {
                      const res = await request<{
                        ok?: boolean
                        skill?: CloudSkillDetail
                        importedFiles?: string[]
                        skippedFiles?: string[]
                        overwritten?: boolean
                        runtime?: CloudSkillRuntimeStatus
                        error?: string
                      }>('POST', '/v1/skills/import', input)
                      if (!res.ok) {
                        return {
                          ok: false,
                          conflict: res.status === 409,
                          error: res.payload?.error || `HTTP ${res.status}`,
                        }
                      }
                      if (res.payload?.runtime) setSkillsRuntime(res.payload.runtime)
                      return {
                        ok: true,
                        skill: res.payload?.skill,
                        importedFiles: res.payload?.importedFiles ?? [],
                        skippedFiles: res.payload?.skippedFiles ?? [],
                        overwritten: Boolean(res.payload?.overwritten),
                        runtime: res.payload?.runtime,
                      }
                    }}
                    onRestartRuntime={async () => {
                      const res = await request<{
                        ok?: boolean
                        reloaded?: boolean
                        message?: string
                        runtime?: CloudSkillRuntimeStatus
                        error?: string
                      }>('POST', '/v1/runtime/restart', {})
                      if (!res.ok) {
                        return {
                          ok: false,
                          busy: res.status === 409,
                          error: res.payload?.error || `HTTP ${res.status}`,
                        }
                      }
                      if (res.payload?.runtime) setSkillsRuntime(res.payload.runtime)
                      return {
                        ok: true,
                        reloaded: Boolean(res.payload?.reloaded),
                        message: res.payload?.message,
                        runtime: res.payload?.runtime,
                      }
                    }}
                  />
                </>
              )}
            </div>
          </div>
        )}
      </main>

      {/* 底栏 28px：真实版本号 + WS/Agent 状态 + 在线设备数；外层承接 Home Indicator 安全区 */}
      <footer className="bottom safe-bottom safe-x flex-shrink-0 border-t border-rule-divide bg-panel type-caption text-ink-muted">
        <div className="flex h-7 items-center gap-2.5 px-3">
          <DataText className="flex-shrink-0 text-ink-muted">{versionText}</DataText>
          <StatusText
            tone={wsStatus === 'open' ? 'success' : wsStatus === 'connecting' ? 'warning' : 'danger'}
            dot
            className="flex-shrink-0"
          >
            {wsLabel}
          </StatusText>
          <span className="min-w-0 truncate">{agentLabel}</span>
          <DataText className="ml-auto flex-shrink-0 truncate text-ink-muted">
            seq {session.lastSeq} ·{' '}
            {t('cloudWebFooterDevicesOnline', {
              online: onlineDevices,
              total: session.devices.length,
            })}
          </DataText>
        </div>
      </footer>

      <ConfirmPlanModal
        open={confirmPlanOpen}
        devices={session.devices}
        language={language}
        onClose={() => setConfirmPlanOpen(false)}
        onSubmit={(payload) =>
          sendFrame({ type: 'confirm_plan', ...payload, roleId: session.activeRoleId })
        }
      />

      <CloudRoleEditorModal
        open={roleEditorOpen}
        role={editingRoleDetail}
        templates={roleTemplates}
        catalogModels={roleEditorModels}
        mcpServers={mcpServers.map((s) => ({ id: s.id, name: s.name, enabled: s.enabled }))}
        skills={skills}
        language={language}
        onClose={() => setRoleEditorOpen(false)}
        onSave={async (input: CloudRoleSaveInput, existingId?: string) => {
          const res = existingId
            ? await request<{ role?: CloudRoleDetailRow; error?: string }>(
                'PUT',
                `/v1/roles/${encodeURIComponent(existingId)}`,
                input
              )
            : await request<{ role?: CloudRoleDetailRow; error?: string }>(
                'POST',
                '/v1/roles',
                input
              )
          if (!res.ok || !res.payload?.role) {
            return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
          }
          pushLocalNotice('info', t('cloudRolesSaved'))
          await loadRoles()
          // 角色提示词保存后重置文档缓存游标，下次进入记忆页即时同步最新 SOUL.md
          memoryDocsRoleRef.current = null
          if (tab === 'memory') {
            void loadMemoryData(session.activeRoleId)
          }
          if (!existingId && !res.payload.role.archived) {
            selectRole(res.payload.role.id)
          } else if (
            existingId &&
            res.payload.role.archived &&
            existingId === session.activeRoleId
          ) {
            selectRole(CLOUD_DEFAULT_ROLE_ID)
          }
          return { ok: true }
        }}
        onDelete={async (roleId, options) => {
          const qs = options?.deleteMemories ? '?deleteMemories=1' : ''
          const res = await request<{ ok?: boolean; error?: string }>(
            'DELETE',
            `/v1/roles/${encodeURIComponent(roleId)}${qs}`
          )
          if (!res.ok) {
            return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
          }
          pushLocalNotice('info', t('cloudRolesDeleted'))
          await loadRoles()
          if (roleId === session.activeRoleId) {
            selectRole(CLOUD_DEFAULT_ROLE_ID)
          }
          return { ok: true }
        }}
        onWizardTurn={async (input) => {
          const res = await request<{
            wizardId?: string
            reply?: string
            draft?: Record<string, unknown>
            draftUpdated?: boolean
            turnCount?: number
            hasGlobalUserProfile?: boolean
            error?: string
          }>('POST', '/v1/roles/wizard/turn', input)
          if (!res.ok) {
            return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
          }
          return {
            ok: true,
            wizardId: res.payload?.wizardId,
            reply: res.payload?.reply ?? '',
            draft: res.payload?.draft,
            draftUpdated: Boolean(res.payload?.draftUpdated),
            turnCount: res.payload?.turnCount ?? 0,
            hasGlobalUserProfile: Boolean(res.payload?.hasGlobalUserProfile),
          }
        }}
        onWizardReset={async (wizardId) => {
          await request('DELETE', `/v1/roles/wizard/${encodeURIComponent(wizardId)}`).catch(
            () => undefined
          )
        }}
      />
    </div>
  )
}
