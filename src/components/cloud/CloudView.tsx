import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  BookOpen,
  Clock,
  Cloud,
  Cpu,
  FileText,
  Image as ImageIcon,
  Library,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PenLine,
  Plug,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Unplug,
  X,
} from 'lucide-react'
import {
  CLOUD_ACTIVE_TASK_STATUSES,
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_PROVIDER_PRESETS,
  CloudApprovalCard,
  CloudAudioBubble,
  CloudAuthorizationCard,
  CloudChatComposer,
  CloudConfigForm,
  CloudWebSearchForm,
  CloudConfirmPlanModal,
  CloudDeviceList,
  CloudEmbeddingSettings,
  CloudKnowledgeManager,
  CloudMcpManager,
  CloudMemoryManager,
  CloudMessageActionBar,
  CloudNoticeCard,
  CloudNotificationSettings,
  CloudRoleEditorModal,
  CloudRoleMobileBar,
  CloudRoleSidebar,
  CloudScheduleManager,
  CloudSessionControls,
  CloudSkillsManager,
  CloudSubtaskManager,
  CloudSubtaskStrip,
  CloudTaskCard,
  CloudTraceSection,
  CloudUnitCard,
  CloudVoiceSettings,
  Tab,
  TaskResultSection,
  cloudMcpStatusToInput,
  extractEarliestHistoryIndex,
  formatCloudTime,
  hydrateCloudMessage,
  isCompanionRoleRow,
  mergeCloudSubagentRuns,
  splitCompanionBubbles,
  stripCompanionSplitMarkers,
  type CloudAttachmentRow,
  type CloudEmbeddingStatusView,
  type CloudKnowledgeDocItem,
  type CloudNotificationConfigView,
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
  type CloudSkillRuntimeStatus,
  type CloudSkillSummary,
  type CloudSubagentRunRow,
  type CloudToolApprovalPolicyRow,
  type CloudVoiceConfigView,
} from '@pi-workbench/cloud-ui'
import type { McpServerInput, McpServerStatus } from 'pi-bridge/mcp'
import type { WebSearchConfigView, WebSearchProviderId } from 'pi-bridge/web-search'
import { useCloudStore } from '../../store/cloudStore'
import { useI18nStore } from '../../store/i18nStore'
import { toast } from '../../store/toastStore'
import { confirmDialog } from '../../store/dialogStore'
import type {
  CloudChatRow,
  CloudDocItem,
  CloudDreamItem,
  CloudMemoryItem,
} from '../../types/cloud'
import type { CloudCatalogModel } from '../../types/electron'
import { StreamdownLinkProvider } from '@pi-workbench/ui'
import { api } from '../../api'
import { StreamingMarkdown } from '../chat/AgentMarkdown'
import { StreamingTranscript, type StreamingTranscriptHandle } from '../ui/StreamingTranscript'
import { Button, EmptyState, Field, IconButton, Input, Modal, Spinner, Textarea } from '../ui/ui'
import { SectionHeader, StatusText } from '../ui/patterns'

/**
 * 云端页（F-27 / D-19）：独立视图，与工作区无关，保留顶栏与底部状态栏。
 *
 * 工单 / 工作单元 / 设备 / 授权 / 提示 / 确认授权弹窗 / 记忆与留存文档 / 模型配置 / 消息输入区
 * 统一复用 `@pi-workbench/cloud-ui`，桌面端仅负责接入 store / Electron IPC 与 toast。
 */

const ACTIVE_STATUSES = CLOUD_ACTIVE_TASK_STATUSES
const formatTime = (value?: number) => formatCloudTime(value, false)

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function downloadMarkdownText(filename: string, content: string): void {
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

const CloudMessageItem = React.memo(function CloudMessageItem({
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
  onOpenAttachment,
  resolveAttachmentThumbUrl,
  resolveAudioSrc,
  reactions,
  voiceEnabled = false,
  onPlayTts,
  onReplyTo,
  onToggleReaction,
}: {
  message: CloudChatRow
  language: 'zh' | 'en'
  assistantLabel?: string
  companionMode?: boolean
  splitReplies?: boolean
  hideTraces?: boolean
  canRetry?: boolean
  canEdit?: boolean
  onRetry?: () => void
  onEditResend?: (nextText: string) => void
  onOpenAttachment?: (attachment: CloudAttachmentRow) => void
  resolveAttachmentThumbUrl?: (attachment: CloudAttachmentRow) => string | undefined
  resolveAudioSrc?: (attachment: CloudAttachmentRow) => Promise<string | null>
  reactions?: readonly string[]
  voiceEnabled?: boolean
  onPlayTts?: (text: string) => Promise<string | null>
  onReplyTo?: () => void
  onToggleReaction?: (reactionKey: string) => void | Promise<void>
}) {
  const t = useI18nStore((state) => state.t)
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
    companionMode && splitReplies && message.role === 'assistant' && message.text
      ? splitCompanionBubbles(message.text, Boolean(message.streaming))
      : null

  return (
    <article
      className={
        companionMode
          ? message.role === 'user'
            ? 'group flex flex-col items-end gap-1'
            : 'group flex flex-col items-start gap-1'
          : message.role === 'user'
            ? 'group flex flex-col gap-1 border-l-2 border-accent pl-3'
            : 'group flex flex-col gap-1 border-l-2 border-rule-divide pl-3'
      }
    >
      <div
        className={`flex w-full items-center gap-2 type-caption text-ink-muted ${
          companionMode && message.role === 'user' ? 'justify-end' : ''
        }`}
      >
        <span className="type-eyebrow">{message.role === 'user' ? 'YOU' : assistantLabel}</span>
        <span className="type-data">{formatTime(message.at)}</span>
        {message.streaming && (
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent"
          />
        )}
        {!editing && (canEdit || canRetry) && (
          <div
            className={`${companionMode && message.role === 'user' ? '' : 'ml-auto'} flex items-center gap-1 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100`}
          >
            {canEdit && (
              <IconButton
                size="sm"
                icon={PenLine}
                label={t('cloudEditResend')}
                onClick={startEdit}
              />
            )}
            {canRetry && (
              <IconButton
                size="sm"
                icon={RotateCcw}
                label={t('cloudRetryLast')}
                onClick={() => onRetry?.()}
              />
            )}
          </div>
        )}
      </div>
      {message.role === 'assistant' && !hideTraces && (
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
            aria-label={t('cloudEditResend')}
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
              {t('cloudEditResendSubmit')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              {t('cancel')}
            </Button>
          </div>
        </div>
      ) : (
        message.text &&
        (message.role === 'user' ? (
          <p
            className={
              companionMode
                ? 'max-w-[85%] whitespace-pre-wrap break-words rounded border border-accent bg-panel px-3 py-2 type-body text-ink'
                : 'whitespace-pre-wrap break-words type-body text-ink'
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
                  <StreamingMarkdown
                    content={segment}
                    isStreaming={isTailStreaming}
                    showCursor={isTailStreaming}
                    highlight={segment.length <= 20_000}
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
            <StreamingMarkdown
              content={stripCompanionSplitMarkers(message.text, Boolean(message.streaming), '\n\n')}
              isStreaming={Boolean(message.streaming)}
              showCursor={Boolean(message.streaming)}
              highlight={message.text.length <= 20_000}
            />
          </div>
        ))
      )}
      {message.attachments && message.attachments.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {message.attachments.map((att) => {
            if (att.kind === 'audio' && resolveAudioSrc) {
              return (
                <CloudAudioBubble
                  key={att.id}
                  attachment={att}
                  language={language}
                  resolveAudioSrc={resolveAudioSrc}
                />
              )
            }
            const thumbUrl = att.kind === 'image' ? resolveAttachmentThumbUrl?.(att) : undefined
            const iconNode = thumbUrl ? (
              <img
                src={thumbUrl}
                alt={att.filename}
                className="h-5 w-5 flex-shrink-0 rounded-sm object-cover"
              />
            ) : att.kind === 'image' ? (
              <ImageIcon size={11} className="flex-shrink-0 text-accent" aria-hidden="true" />
            ) : (
              <FileText size={11} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
            )
            return onOpenAttachment ? (
              <button
                key={att.id}
                type="button"
                onClick={() => onOpenAttachment(att)}
                title={att.filename}
                className="inline-flex max-w-[240px] items-center gap-1.5 rounded border border-rule-divide bg-panel px-2 py-0.5 type-caption text-ink-muted transition-colors hover:bg-hover hover:text-ink"
              >
                {iconNode}
                <span className="truncate">{att.filename}</span>
              </button>
            ) : (
              <span
                key={att.id}
                className="inline-flex max-w-[240px] items-center gap-1.5 rounded border border-rule-divide bg-panel px-2 py-0.5 type-caption text-ink-muted"
              >
                {iconNode}
                <span className="truncate" title={att.filename}>
                  {att.filename}
                </span>
              </span>
            )
          })}
        </div>
      )}
      {!message.streaming && !editing && (message.role === 'assistant' || companionMode) && (
        <CloudMessageActionBar
          messageId={message.id}
          text={message.text}
          language={language}
          reactions={reactions}
          voiceEnabled={voiceEnabled && message.role === 'assistant'}
          onPlayTts={message.role === 'assistant' ? onPlayTts : undefined}
          onReplyTo={onReplyTo}
          onToggleReaction={onToggleReaction}
        />
      )}
      {message.error && <p className="type-data text-danger">{message.error}</p>}
    </article>
  )
})

export const CloudView: React.FC<{ onBackHome: () => void }> = ({ onBackHome }) => {
  const t = useI18nStore((state) => state.t)
  const language = useI18nStore((state) => state.language)
  const linked = useCloudStore((state) => state.link.linked)
  const linkBaseUrl = useCloudStore((state) => state.link.baseUrl)
  const deviceState = useCloudStore((state) => state.deviceState)
  const clientState = useCloudStore((state) => state.clientState)
  const initialized = useCloudStore((state) => state.initialized)
  const error = useCloudStore((state) => state.error)
  const pendingModal = useCloudStore((state) => state.pendingModal)
  const roles = useCloudStore((state) => state.roles)
  const activeRoleId = useCloudStore((state) => state.activeRoleId)
  const roleChats = useCloudStore((state) => state.roleChats)
  const messages = useCloudStore((state) => state.messages)
  const awaySummary = useCloudStore((state) => state.awaySummary)
  const tasks = useCloudStore((state) => state.tasks)
  const units = useCloudStore((state) => state.units)
  const devices = useCloudStore((state) => state.devices)
  const authorizations = useCloudStore((state) => state.authorizations)
  const pendingApprovals = useCloudStore((state) => state.pendingApprovals)
  const subagentRuns = useCloudStore((state) => state.subagentRuns)
  const notices = useCloudStore((state) => state.notices)
  const stoppingTaskIds = useCloudStore((state) => state.stoppingTaskIds)
  const agentStatus = useCloudStore((state) => state.agentStatus)
  const canStopReply = useCloudStore((state) => state.canStopReply)
  const unreadCount = useCloudStore((state) => state.unreadCount)
  const storeReactionsByRole = useCloudStore((state) => state.reactionsByRole)

  const init = useCloudStore((state) => state.init)
  const markRead = useCloudStore((state) => state.markRead)
  const clearPendingModal = useCloudStore((state) => state.clearPendingModal)
  const clearError = useCloudStore((state) => state.clearError)
  const selectRole = useCloudStore((state) => state.selectRole)
  const hydrateRoleHistory = useCloudStore((state) => state.hydrateRoleHistory)
  const refreshStatus = useCloudStore((state) => state.refreshStatus)
  const refreshWorkspaces = useCloudStore((state) => state.refreshWorkspaces)
  const reconnect = useCloudStore((state) => state.reconnect)
  const openClient = useCloudStore((state) => state.openClient)
  const unlink = useCloudStore((state) => state.unlink)
  const say = useCloudStore((state) => state.say)
  const retryLast = useCloudStore((state) => state.retryLast)
  const editResendLast = useCloudStore((state) => state.editResendLast)
  const stopReply = useCloudStore((state) => state.stopReply)
  const stopTask = useCloudStore((state) => state.stopTask)
  const respondApproval = useCloudStore((state) => state.respondApproval)
  const cancelSubtask = useCloudStore((state) => state.cancelSubtask)
  const answerQuestion = useCloudStore((state) => state.answerQuestion)
  const sendTaskMessage = useCloudStore((state) => state.sendTaskMessage)
  const closeUnit = useCloudStore((state) => state.closeUnit)
  const prependHistory = useCloudStore((state) => state.prependHistory)

  const [draftsByRole, setDraftsByRole] = useState<Record<string, string>>({})
  const [attachmentsByRole, setAttachmentsByRole] = useState<
    Record<string, CloudAttachmentRow[]>
  >({})
  const [uploadingByRole, setUploadingByRole] = useState<Record<string, boolean>>({})
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({})
  const [authorizeOpen, setAuthorizeOpen] = useState(false)
  const [subtasksOpen, setSubtasksOpen] = useState(false)
  const [schedulesOpen, setSchedulesOpen] = useState(false)
  const [knowledgeOpen, setKnowledgeOpen] = useState(false)
  const [pendingKnowledgeDocId, setPendingKnowledgeDocId] = useState<string | null>(null)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [asideCollapsed, setAsideCollapsed] = useState(false)
  const [rolesSidebarCollapsed, setRolesSidebarCollapsed] = useState(false)
  const [sessionStatus, setSessionStatus] = useState<CloudSessionStatusView | null>(null)
  const [sessionStatusLoading, setSessionStatusLoading] = useState(false)
  const [loadingHistoryRole, setLoadingHistoryRole] = useState<string | null>(null)
  const [loadingEarlierByRole, setLoadingEarlierByRole] = useState<Record<string, boolean>>({})
  const [roleDetails, setRoleDetails] = useState<CloudRoleDetailRow[]>([])
  const [roleTemplates, setRoleTemplates] = useState<CloudRoleTemplateRow[]>([])
  const [roleEditorOpen, setRoleEditorOpen] = useState(false)
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null)
  const [roleEditorModels, setRoleEditorModels] = useState<CloudCatalogModel[]>([])
  const [roleEditorMcpServers, setRoleEditorMcpServers] = useState<
    Array<{ id: string; name: string; enabled: boolean }>
  >([])
  const [roleEditorSkills, setRoleEditorSkills] = useState<CloudSkillSummary[]>([])
  const [answerDraft, setAnswerDraft] = useState<Record<string, string>>({})
  const [instructionDraft, setInstructionDraft] = useState<Record<string, string>>({})
  const transcriptHandleRef = useRef<StreamingTranscriptHandle | null>(null)
  const collapseRailRef = useRef<HTMLButtonElement | null>(null)
  const expandRailRef = useRef<HTMLButtonElement | null>(null)
  const prevCanStopReplyRef = useRef(false)
  const prevLinkedRef = useRef(linked)
  const sessionStatusSeqRef = useRef(0)
  const sendingRef = useRef(false)
  const rehydratingRoleRef = useRef<string | null>(null)
  const thumbRequestedRef = useRef<Set<string>>(new Set())

  const draft = draftsByRole[activeRoleId] ?? ''
  const pendingAttachments = useMemo(
    () => attachmentsByRole[activeRoleId] ?? [],
    [attachmentsByRole, activeRoleId]
  )
  const uploadingAttachments = Boolean(uploadingByRole[activeRoleId])
  const loadingEarlierHistory = Boolean(loadingEarlierByRole[activeRoleId])

  const setDraftForActive = useCallback(
    (value: string) => {
      setDraftsByRole((prev) => ({ ...prev, [activeRoleId]: value }))
    },
    [activeRoleId]
  )

  const resolveAttachmentThumbUrl = useCallback(
    (attachment: CloudAttachmentRow): string | undefined =>
      attachment.kind === 'image' ? thumbUrls[attachment.id] : undefined,
    [thumbUrls]
  )

  const handleOpenExternalLink = useCallback((href: string) => {
    if (typeof api.openExternalUrl === 'function') {
      void api.openExternalUrl(href)
    }
  }, [])

  const handleOpenAttachment = useCallback(
    (attachment: CloudAttachmentRow) => {
      if (typeof api.cloudAttachmentsOpen === 'function') {
        void api
          .cloudAttachmentsOpen({ id: attachment.id, filename: attachment.filename })
          .then((res) => {
            if (!res.success) {
              toast.error(res.error ?? t('unknownError'))
            }
          })
        return
      }
      const base = linkBaseUrl?.trim().replace(/\/+$/, '')
      if (!base) {
        toast.error(t('unknownError'))
        return
      }
      const targetUrl = `${base}/v1/attachments/${encodeURIComponent(attachment.id)}`
      if (typeof api.openExternalUrl === 'function') {
        void api.openExternalUrl(targetUrl)
      }
    },
    [linkBaseUrl, t]
  )

  useEffect(() => {
    void init()
  }, [init])

  // 系统通知点击直达对应云端弹窗（例如后台子任务完成通知 → 打开后台子任务弹窗）
  useEffect(() => {
    if (pendingModal === 'subtasks') {
      setSubtasksOpen(true)
      clearPendingModal()
    }
  }, [pendingModal, clearPendingModal])

  // 解绑后清空组件级局部状态，避免重新配对另一台云端实例时残留旧草稿/旧缩略图/旧角色列表
  useEffect(() => {
    if (prevLinkedRef.current && !linked) {
      setDraftsByRole({})
      setAttachmentsByRole({})
      setUploadingByRole({})
      setThumbUrls({})
      thumbRequestedRef.current.clear()
      setSessionStatus(null)
      setRoleDetails([])
      setRoleTemplates([])
      setAnswerDraft({})
      setInstructionDraft({})
      setLoadingHistoryRole(null)
      setLoadingEarlierByRole({})
      setAuthorizeOpen(false)
      setSubtasksOpen(false)
      setSchedulesOpen(false)
      setKnowledgeOpen(false)
      setPendingKnowledgeDocId(null)
      setMemoryOpen(false)
      setConfigOpen(false)
      setRoleEditorOpen(false)
    }
    prevLinkedRef.current = linked
  }, [linked])

  // 桌面端图片附件通过主进程鉴权代理异步拉取缩略图 DataURL，避免渲染层直连云端
  useEffect(() => {
    if (!linked || typeof api.cloudAttachmentsThumbnail !== 'function') return
    const imageIds: string[] = []
    for (const att of pendingAttachments) {
      if (att.kind === 'image' && !thumbRequestedRef.current.has(att.id)) {
        imageIds.push(att.id)
      }
    }
    for (const msg of messages) {
      if (!msg.attachments) continue
      for (const att of msg.attachments) {
        if (att.kind === 'image' && !thumbRequestedRef.current.has(att.id)) {
          imageIds.push(att.id)
        }
      }
    }
    if (imageIds.length === 0) return
    let cancelled = false
    for (const id of imageIds) {
      thumbRequestedRef.current.add(id)
      void api.cloudAttachmentsThumbnail(id).then((res) => {
        if (cancelled) return
        if (res.success && res.dataUrl) {
          setThumbUrls((prev) => {
            const keys = Object.keys(prev)
            const next = { ...prev }
            if (keys.length >= 60) {
              delete next[keys[0]]
            }
            next[id] = res.dataUrl!
            return next
          })
        } else {
          // 临时网络失败允许下次消息变更或重试时再次拉取
          thumbRequestedRef.current.delete(id)
        }
      })
    }
    return () => {
      cancelled = true
    }
  }, [linked, pendingAttachments, messages])

  const loadRoles = useCallback(async () => {
    if (typeof api.cloudRolesList !== 'function') return
    const res = await api.cloudRolesList({ includeArchived: true })
    if (res.success) {
      setRoleDetails(res.roles)
      setRoleTemplates(res.templates)
    }
  }, [])

  const loadSessionStatus = useCallback(async (targetRoleId: string) => {
    if (typeof api.cloudSessionStatus !== 'function') return
    const reqSeq = ++sessionStatusSeqRef.current
    setSessionStatusLoading(true)
    try {
      const res = await api.cloudSessionStatus(targetRoleId)
      if (sessionStatusSeqRef.current !== reqSeq) return
      if (res.success && res.status) {
        setSessionStatus(res.status)
      }
    } finally {
      if (sessionStatusSeqRef.current === reqSeq) {
        setSessionStatusLoading(false)
      }
    }
  }, [])

  const activeRoleLoaded =
    activeRoleId === CLOUD_DEFAULT_ROLE_ID
      ? true
      : Boolean(roleChats[activeRoleId]?.loadedHistory)

  // 单一历史补拉入口：切换非默认角色或 WS 重连后 loadedHistory=false 时按 100 条分页拉取，避免双重并发请求
  useEffect(() => {
    if (!linked || clientState.status !== 'open') return
    if (activeRoleId === CLOUD_DEFAULT_ROLE_ID || activeRoleLoaded) return
    if (typeof api.cloudSessionHistory !== 'function') return
    if (rehydratingRoleRef.current === activeRoleId) return
    const targetRoleId = activeRoleId
    rehydratingRoleRef.current = targetRoleId
    setLoadingHistoryRole(targetRoleId)
    let cancelled = false
    void api
      .cloudSessionHistory({ roleId: targetRoleId, limit: 100 })
      .then((res) => {
        if (cancelled) return
        if (res.success && res.page) {
          const hydrated = res.page.messages.map((item) => hydrateCloudMessage(item))
          hydrateRoleHistory(targetRoleId, hydrated)
        } else if (res.error) {
          toast.error(res.error)
        }
      })
      .finally(() => {
        if (rehydratingRoleRef.current === targetRoleId) {
          rehydratingRoleRef.current = null
        }
        setLoadingHistoryRole((current) => (current === targetRoleId ? null : current))
      })
    return () => {
      cancelled = true
    }
  }, [linked, clientState.status, activeRoleId, activeRoleLoaded, hydrateRoleHistory])

  const handleSelectRole = useCallback(
    (roleId: string) => {
      const targetId = roleId.trim() || CLOUD_DEFAULT_ROLE_ID
      if (targetId !== activeRoleId) {
        setSessionStatus(null)
      }
      selectRole(targetId)
      void markRead(targetId)
    },
    [activeRoleId, selectRole, markRead]
  )

  const openRoleEditor = useCallback(
    async (roleId: string | null) => {
      setEditingRoleId(roleId)
      setRoleEditorOpen(true)
      await loadRoles()
      // 按需拉取当前供应商的模型目录、已配置 MCP 与技能清单供角色能力/模型覆写使用
      const [cfgRes, mcpRes, skillsRes] = await Promise.all([
        typeof api.cloudGetConfig === 'function' ? api.cloudGetConfig() : Promise.resolve(null),
        typeof api.cloudMcpList === 'function' ? api.cloudMcpList() : Promise.resolve(null),
        typeof api.cloudSkillsList === 'function' ? api.cloudSkillsList() : Promise.resolve(null),
      ])
      if (mcpRes?.success) {
        setRoleEditorMcpServers(
          mcpRes.servers.map((s) => ({ id: s.id, name: s.name, enabled: s.enabled }))
        )
      }
      if (skillsRes?.success && Array.isArray(skillsRes.skills)) {
        setRoleEditorSkills(skillsRes.skills)
      }
      const providerId = cfgRes?.success ? cfgRes.config?.providerId : undefined
      if (providerId && typeof api.cloudFetchModels === 'function') {
        const catRes = await api.cloudFetchModels({ providerId })
        if (catRes.success) {
          const entries: CloudCatalogModel[] =
            catRes.catalog && catRes.catalog.length > 0
              ? catRes.catalog
              : catRes.models.map((id) => ({ id }))
          setRoleEditorModels(entries)
        }
      }
    },
    [loadRoles]
  )

  const activeRolesList = useMemo<CloudRoleSummaryRow[]>(() => {
    if (roles.length > 0) return roles.filter((r) => !r.archived)
    return roleDetails.filter((r) => !r.archived)
  }, [roles, roleDetails])

  const archivedRolesList = useMemo<CloudRoleSummaryRow[]>(
    () => roleDetails.filter((r) => r.archived),
    [roleDetails]
  )

  const activeRoleSummary = useMemo(
    () =>
      activeRolesList.find((r) => r.id === activeRoleId) ??
      roleDetails.find((r) => r.id === activeRoleId) ??
      null,
    [activeRolesList, roleDetails, activeRoleId]
  )

  const editingRoleDetail = useMemo(
    () => (editingRoleId ? (roleDetails.find((r) => r.id === editingRoleId) ?? null) : null),
    [editingRoleId, roleDetails]
  )

  const earliestHistoryIndex = useMemo(
    () => extractEarliestHistoryIndex(messages),
    [messages]
  )

  const loadEarlierHistory = useCallback(async () => {
    const targetRoleId = activeRoleId
    if (
      earliestHistoryIndex === null ||
      earliestHistoryIndex <= 0 ||
      loadingEarlierByRole[targetRoleId] ||
      typeof api.cloudSessionHistory !== 'function'
    ) {
      return
    }
    setLoadingEarlierByRole((prev) => ({ ...prev, [targetRoleId]: true }))
    try {
      const res = await api.cloudSessionHistory({
        roleId: targetRoleId,
        before: earliestHistoryIndex,
        limit: 50,
      })
      if (!res.success || !res.page) {
        if (res.error) toast.error(res.error)
        return
      }
      const hydrated = res.page.messages.map((item) => hydrateCloudMessage(item))
      prependHistory(hydrated, targetRoleId)
    } finally {
      setLoadingEarlierByRole((prev) => ({ ...prev, [targetRoleId]: false }))
    }
  }, [activeRoleId, earliestHistoryIndex, loadingEarlierByRole, prependHistory])

  const searchHistory = useCallback(
    async (query: string): Promise<CloudSessionHistoryPage | null> => {
      if (typeof api.cloudSessionHistory !== 'function') return null
      const res = await api.cloudSessionHistory({ roleId: activeRoleId, query, limit: 30 })
      if (!res.success || !res.page) {
        if (res.error) toast.error(res.error)
        return null
      }
      return {
        total: res.page.total,
        messages: res.page.messages.map((item) => hydrateCloudMessage(item)),
        hasMore: res.page.hasMore,
        nextBefore: res.page.nextBefore,
        query: res.page.query ?? query,
      }
    },
    [activeRoleId]
  )

  // 角色清单仅在连接就绪时拉取一次（切换角色不重复请求 /v1/roles）
  useEffect(() => {
    if (linked && clientState.status === 'open') {
      void loadRoles()
    }
  }, [linked, clientState.status, loadRoles])

  // 会话上下文状态随 activeRoleId 变化单独拉取
  useEffect(() => {
    if (linked && clientState.status === 'open') {
      void loadSessionStatus(activeRoleId)
    }
  }, [linked, clientState.status, activeRoleId, loadSessionStatus])

  useEffect(() => {
    if (linked && prevCanStopReplyRef.current && !canStopReply) {
      void loadSessionStatus(activeRoleId)
    }
    prevCanStopReplyRef.current = canStopReply
  }, [linked, canStopReply, activeRoleId, loadSessionStatus])

  // 云端页处于可见态且当前角色（或全局事件）存在未读时上报已读：绝不误清其他角色的未读计数，也不因 read_state 广播自身引发风暴
  useEffect(() => {
    if (clientState.status !== 'open') return
    const computeClearable = (state: ReturnType<typeof useCloudStore.getState>): number => {
      const targetId = state.activeRoleId || CLOUD_DEFAULT_ROLE_ID
      const otherUnread = state.roles.reduce(
        (sum, r) => (r.id === targetId ? sum : sum + r.unreadCount),
        0
      )
      const activeUnread = state.roles.find((r) => r.id === targetId)?.unreadCount ?? 0
      return Math.max(activeUnread, state.unreadCount - otherUnread)
    }
    if (
      computeClearable(useCloudStore.getState()) > 0 &&
      (typeof document === 'undefined' || !document.hidden)
    ) {
      void markRead(activeRoleId)
    }
    const onVisible = () => {
      const current = useCloudStore.getState()
      if (!document.hidden && computeClearable(current) > 0) {
        void current.markRead(current.activeRoleId)
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [clientState.status, unreadCount, activeRoleId, roles, markRead])

  const statusLabel = useMemo(() => {
    switch (deviceState.status) {
      case 'online':
        return t('cloudStatusOnline')
      case 'connecting':
        return t('cloudStatusConnecting')
      case 'offline':
        return t('cloudStatusOffline')
      case 'error':
        return t('cloudStatusError')
      default:
        return t('cloudStatusUnlinked')
    }
  }, [deviceState.status, t])

  const running = useMemo(
    () => tasks.filter((task) => ACTIVE_STATUSES.includes(task.status)),
    [tasks]
  )
  const finished = useMemo(
    () => tasks.filter((task) => !ACTIVE_STATUSES.includes(task.status)),
    [tasks]
  )
  const runningSubagentCount = useMemo(
    () => subagentRuns.filter((r) => r.status === 'running').length,
    [subagentRuns]
  )
  // 已被云端解绑（F-08 / A-15）：两个通道都已停手，这里必须明说，否则只会看到“连接中”
  const revoked =
    Boolean(deviceState.revoked) ||
    (clientState.status === 'error' && Boolean(clientState.revoked))
  // 服务端以 fatal 帧拒绝（协议版本不匹配等，F-47 / A-27）：重连不会成功，必须常驻提示
  const rejected =
    clientState.status === 'error' && !clientState.revoked && clientState.fatal
      ? clientState.error
      : null

  const handleAttachFiles = async (files: File[]) => {
    if (files.length === 0) return
    const targetRoleId = activeRoleId
    const existingCount = (attachmentsByRole[targetRoleId] ?? []).length
    setUploadingByRole((prev) => ({ ...prev, [targetRoleId]: true }))
    try {
      for (const file of files.slice(0, Math.max(0, 6 - existingCount))) {
        const contentBase64 = await fileToBase64(file)
        const res = await api.cloudAttachmentsUpload({
          filename: file.name,
          mimeType: file.type || undefined,
          contentBase64,
        })
        if (!res.success || !res.attachment) {
          toast.error(res.error ?? t('unknownError'))
          continue
        }
        const uploaded = res.attachment
        setAttachmentsByRole((prev) => {
          const list = prev[targetRoleId] ?? []
          if (list.length >= 6) return prev
          return {
            ...prev,
            [targetRoleId]: [
              ...list,
              {
                id: uploaded.id,
                filename: uploaded.filename,
                mimeType: uploaded.mimeType,
                kind: uploaded.kind,
                sizeBytes: uploaded.sizeBytes,
              },
            ],
          }
        })
      }
    } finally {
      setUploadingByRole((prev) => ({ ...prev, [targetRoleId]: false }))
    }
  }

  const handleRemoveAttachment = useCallback(
    (attachmentId: string) => {
      setAttachmentsByRole((prev) => {
        const list = prev[activeRoleId] ?? []
        return { ...prev, [activeRoleId]: list.filter((item) => item.id !== attachmentId) }
      })
      if (typeof api.cloudAttachmentsDelete === 'function') {
        void api.cloudAttachmentsDelete(attachmentId)
      }
    },
    [activeRoleId]
  )

  const [replyToByRole, setReplyToByRole] = useState<Record<string, CloudReplyQuote>>({})

  const send = useCallback(() => {
    const targetRoleId = activeRoleId
    const rawBody = (draftsByRole[targetRoleId] ?? '').trim()
    const quote = replyToByRole[targetRoleId]
    const body = quote
      ? `> ${quote.senderLabel}: ${quote.preview.replace(/\s+/g, ' ').slice(0, 120)}\n\n${rawBody}`.trim()
      : rawBody
    const toSend = attachmentsByRole[targetRoleId] ?? []
    if ((!body && toSend.length === 0) || sendingRef.current) return
    sendingRef.current = true
    void say(body, toSend)
      .then((ok) => {
        if (ok) {
          setDraftsByRole((prev) => ({ ...prev, [targetRoleId]: '' }))
          setAttachmentsByRole((prev) => ({ ...prev, [targetRoleId]: [] }))
          setReplyToByRole((prev) => {
            if (!prev[targetRoleId]) return prev
            const next = { ...prev }
            delete next[targetRoleId]
            return next
          })
          transcriptHandleRef.current?.scrollToBottom()
        } else {
          toast.error(useCloudStore.getState().error ?? t('unknownError'))
        }
      })
      .finally(() => {
        sendingRef.current = false
      })
  }, [activeRoleId, draftsByRole, attachmentsByRole, replyToByRole, say, t])

  const handleRetryLast = useCallback(() => {
    transcriptHandleRef.current?.scrollToBottom()
    void retryLast().then((ok) => {
      if (!ok) {
        toast.error(useCloudStore.getState().error ?? t('unknownError'))
      }
    })
  }, [retryLast, t])

  const handleEditResendLast = useCallback(
    (nextText: string) => {
      transcriptHandleRef.current?.scrollToBottom()
      void editResendLast(nextText).then((ok) => {
        if (!ok) {
          toast.error(useCloudStore.getState().error ?? t('unknownError'))
        }
      })
    },
    [editResendLast, t]
  )

  const handleRevokeAuthorization = useCallback(
    async (authId: string) => {
      const target = authorizations.find((item) => item.id === authId)
      const message = target
        ? t('cloudWebRevokeAuthConfirm', { used: target.used, quota: target.quota })
        : t('cloudWebRevokeAuthTitle')
      if (!(await confirmDialog({ message, danger: true }))) return
      const res = await api.cloudAuthorizationsRevoke(authId)
      if (!res.success) {
        toast.error(res.error ?? t('unknownError'))
      }
    },
    [authorizations, t]
  )

  const [showCompanionTech, setShowCompanionTech] = useState(false)
  const [fetchedReactionsByRole, setFetchedReactionsByRole] = useState<
    Record<string, Record<string, string[]>>
  >({})
  const [voiceEnabledGlobal, setVoiceEnabledGlobal] = useState(false)
  const audioUrlCacheRef = useRef<Map<string, string>>(new Map())
  const ttsUrlCacheRef = useRef<Map<string, string>>(new Map())
  const isCompanionMode = isCompanionRoleRow(activeRoleSummary)
  const companionSplitReplies = Boolean(
    isCompanionMode && activeRoleSummary?.companionConfig?.splitReplies !== false
  )

  useEffect(() => {
    if (!linked || typeof api.cloudVoiceGet !== 'function') return
    void api.cloudVoiceGet().then((res) => {
      if (res.success && res.config) {
        setVoiceEnabledGlobal(Boolean(res.config.enabled))
      }
    })
  }, [linked])

  useEffect(() => {
    if (!linked || typeof api.cloudRolesReactionsList !== 'function') return
    const target = activeRoleId
    void api.cloudRolesReactionsList(target).then((res) => {
      if (!res.success) return
      const grouped: Record<string, string[]> = {}
      for (const row of res.reactions) {
        const list = grouped[row.messageId] ?? []
        if (!list.includes(row.reactionKey)) list.push(row.reactionKey)
        grouped[row.messageId] = list
      }
      setFetchedReactionsByRole((prev) => ({ ...prev, [target]: grouped }))
    })
  }, [linked, activeRoleId])

  const resolveAudioSrc = useCallback(async (att: CloudAttachmentRow): Promise<string | null> => {
    const cached = audioUrlCacheRef.current.get(att.id)
    if (cached) return cached
    if (typeof api.cloudAttachmentsAudioUrl !== 'function') return null
    const res = await api.cloudAttachmentsAudioUrl(att.id)
    if (res.success && res.dataUrl) {
      audioUrlCacheRef.current.set(att.id, res.dataUrl)
      return res.dataUrl
    }
    return null
  }, [])

  const handlePlayTts = useCallback(
    async (text: string): Promise<string | null> => {
      const cacheKey = `${activeRoleId}:${text}`
      const cached = ttsUrlCacheRef.current.get(cacheKey)
      if (cached) return cached
      if (typeof api.cloudVoiceTts !== 'function') return null
      const res = await api.cloudVoiceTts({ text, roleId: activeRoleId })
      if (!res.success || !res.audioBase64) {
        if (res.error) toast.error(res.error)
        return null
      }
      const dataUrl = `data:${res.mimeType || 'audio/mpeg'};base64,${res.audioBase64}`
      ttsUrlCacheRef.current.set(cacheKey, dataUrl)
      return dataUrl
    },
    [activeRoleId]
  )

  const handleToggleReaction = useCallback(
    async (messageId: string, reactionKey: string) => {
      if (typeof api.cloudRolesReactionsToggle !== 'function') return
      const target = activeRoleId
      const res = await api.cloudRolesReactionsToggle({ roleId: target, messageId, reactionKey })
      if (res.success && Array.isArray(res.reactions)) {
        setFetchedReactionsByRole((prev) => ({
          ...prev,
          [target]: {
            ...(prev[target] ?? {}),
            [messageId]: res.reactions!,
          },
        }))
      }
    },
    [activeRoleId]
  )

  const activeReactionsMap = useMemo(
    () => ({
      ...(fetchedReactionsByRole[activeRoleId] ?? {}),
      ...(storeReactionsByRole?.[activeRoleId] ?? {}),
    }),
    [fetchedReactionsByRole, storeReactionsByRole, activeRoleId]
  )

  useEffect(() => {
    setShowCompanionTech(Boolean(activeRoleSummary?.companionConfig?.showTechnicalDetails))
  }, [activeRoleId, activeRoleSummary?.companionConfig?.showTechnicalDetails])

  const renderedMessages = useMemo(() => {
    if (!initialized || messages.length === 0) return null
    let lastUserIndex = -1
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') {
        lastUserIndex = i
        break
      }
    }
    const canRewindNow = !canStopReply && clientState.status === 'open' && lastUserIndex >= 0
    const roleLabel = activeRoleSummary?.name || 'CLOUD'
    return messages.map((message, index) => {
      const isLastUser = index === lastUserIndex
      const isLastMessage = index === messages.length - 1
      return (
        <CloudMessageItem
          key={`${activeRoleId}:${message.id}`}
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
          onOpenAttachment={linked ? handleOpenAttachment : undefined}
          resolveAttachmentThumbUrl={resolveAttachmentThumbUrl}
          resolveAudioSrc={resolveAudioSrc}
          reactions={activeReactionsMap[message.id]}
          voiceEnabled={voiceEnabledGlobal}
          onPlayTts={handlePlayTts}
          onReplyTo={() =>
            setReplyToByRole((prev) => ({
              ...prev,
              [activeRoleId]: {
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
    initialized,
    messages,
    activeRoleId,
    canStopReply,
    clientState.status,
    activeRoleSummary?.name,
    isCompanionMode,
    companionSplitReplies,
    showCompanionTech,
    language,
    handleRetryLast,
    handleEditResendLast,
    linked,
    handleOpenAttachment,
    resolveAttachmentThumbUrl,
    resolveAudioSrc,
    activeReactionsMap,
    voiceEnabledGlobal,
    handlePlayTts,
    handleToggleReaction,
  ])

  const unpair = async () => {
    if (!(await confirmDialog({ message: t('cloudUnpairConfirm'), danger: true }))) return
    await unlink()
    toast.success(t('cloudUnpaired'))
  }

  const collapseAside = () => {
    setAsideCollapsed(true)
    window.requestAnimationFrame(() => expandRailRef.current?.focus())
  }

  const expandAside = () => {
    setAsideCollapsed(false)
    window.requestAnimationFrame(() => collapseRailRef.current?.focus())
  }

  const canCurrentRoleDispatch = activeRoleSummary?.capabilities.desktopDispatch !== false

  return (
    <StreamdownLinkProvider onOpenExternalLink={handleOpenExternalLink}>
    <div className="flex min-h-0 flex-1 flex-col bg-surface">
      <header className="flex h-11 flex-shrink-0 items-center gap-2 border-b border-rule-divide bg-panel px-4">
        <Button variant="ghost" size="sm" onClick={onBackHome} className="flex-shrink-0">
          <ArrowLeft size={14} />
          {t('backToHome')}
        </Button>
        {linked && (
          <IconButton
            size="sm"
            icon={rolesSidebarCollapsed ? PanelLeftOpen : PanelLeftClose}
            label={t('cloudRolesSidebarToggle')}
            onClick={() => setRolesSidebarCollapsed((prev) => !prev)}
            className="flex-shrink-0"
          />
        )}
        <span className="flex flex-shrink-0 items-center gap-2 type-label text-ink">
          <Cloud size={14} className="text-accent" />
          {t('cloudTitle')}
        </span>
        <StatusText
          tone={
            deviceState.status === 'online'
              ? 'accent'
              : deviceState.status === 'error'
                ? 'danger'
                : 'muted'
          }
          dot
          className="flex-shrink-0"
        >
          {statusLabel}
          {deviceState.pending > 0
            ? ` · ${t('cloudPendingFrames', { count: deviceState.pending })}`
            : ''}
        </StatusText>
        {linked && !revoked && !rejected && clientState.status !== 'open' && (
          <StatusText
            tone={clientState.status === 'error' ? 'danger' : 'warning'}
            dot
            className="flex-shrink-0"
          >
            {clientState.status === 'error'
              ? t('cloudClientChannelError')
              : t('cloudClientChannelDisconnected')}
          </StatusText>
        )}
        <div className="ml-auto flex min-w-0 items-center gap-1.5 overflow-x-auto">
          <Button
            variant="ghost"
            size="sm"
            className="flex-shrink-0"
            onClick={() => {
              void refreshStatus()
              // 重报仓库清单：新开的 git 仓库不重报，云端就一直以为这台机器只有一个不可派活的目录
              void refreshWorkspaces()
            }}
          >
            <RefreshCw size={13} />
            {t('cloudRefresh')}
          </Button>
          {linked && (
            <Button
              variant="ghost"
              size="sm"
              className="flex-shrink-0"
              onClick={() => setConfigOpen(true)}
            >
              <SlidersHorizontal size={13} />
              {t('cloudConfigTitle')}
            </Button>
          )}
          {linked && (
            <Button
              variant="ghost"
              size="sm"
              className="flex-shrink-0"
              onClick={() => setSubtasksOpen(true)}
            >
              <Cpu size={13} />
              {t('cloudSubtasksSection')}
              {runningSubagentCount > 0 ? ` (${runningSubagentCount})` : ''}
            </Button>
          )}
          {linked && (
            <Button
              variant="ghost"
              size="sm"
              className="flex-shrink-0"
              onClick={() => setSchedulesOpen(true)}
            >
              <Clock size={13} />
              {t('cloudSchedulesSection')}
            </Button>
          )}
          {linked && (
            <Button
              variant="ghost"
              size="sm"
              className="flex-shrink-0"
              onClick={() => setKnowledgeOpen(true)}
            >
              <Library size={13} />
              {t('cloudKnowledgeSection')}
            </Button>
          )}
          {linked && (
            <Button
              variant="ghost"
              size="sm"
              className="flex-shrink-0"
              onClick={() => setMemoryOpen(true)}
            >
              <BookOpen size={13} />
              {t('cloudMemorySection')}
            </Button>
          )}
          {linked && (
            <Button
              variant="ghost"
              size="sm"
              className="flex-shrink-0"
              onClick={() => void reconnect()}
            >
              {t('cloudReconnect')}
            </Button>
          )}
          {/* 解绑后（或被云端移除后）必须能从桌面端解除，否则只能重装：
              解绑才能回到配对页，重新配对才能恢复两个通道 */}
          {linked && (
            <Button
              variant="ghost"
              size="sm"
              className="flex-shrink-0"
              onClick={() => void unpair()}
            >
              <Unplug size={13} />
              {t('cloudUnpair')}
            </Button>
          )}
        </div>
      </header>

      {revoked && (
        <p className="flex-shrink-0 border-b border-rule-divide bg-panel px-4 py-2 type-caption text-danger">
          {t('cloudRevoked')}
        </p>
      )}
      {rejected && (
        <div className="flex flex-shrink-0 items-center gap-3 border-b border-rule-divide bg-panel px-4 py-2">
          <p className="flex-1 type-caption text-danger">
            {t('cloudRejected', { error: rejected })}
          </p>
          <Button variant="ghost" size="sm" onClick={() => void openClient()}>
            {t('cloudReconnectAction')}
          </Button>
        </div>
      )}
      {linked && !revoked && !rejected && error && (
        <div
          role="alert"
          className="flex flex-shrink-0 items-center gap-3 border-b border-rule-divide bg-panel px-4 py-2"
        >
          <p className="flex-1 type-caption text-danger">{error}</p>
          <IconButton size="sm" icon={X} label={t('close')} onClick={clearError} />
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {linked && !rolesSidebarCollapsed && (
          <CloudRoleSidebar
            roles={activeRolesList}
            archivedRoles={archivedRolesList}
            activeRoleId={activeRoleId}
            language={language}
            onSelectRole={(roleId) => handleSelectRole(roleId)}
            onCreateRole={() => void openRoleEditor(null)}
            onEditRole={(roleId) => void openRoleEditor(roleId)}
            className="hidden md:flex"
          />
        )}
        <section className="flex min-h-0 min-w-0 flex-1 flex-col">
          {linked ? (
            <>
              <CloudRoleMobileBar
                roles={activeRolesList}
                archivedRoles={archivedRolesList}
                activeRoleId={activeRoleId}
                language={language}
                alwaysVisible={rolesSidebarCollapsed}
                onSelectRole={(roleId) => handleSelectRole(roleId)}
                onCreateRole={() => void openRoleEditor(null)}
                onEditRole={(roleId) => void openRoleEditor(roleId)}
              />
              {isCompanionMode && !showCompanionTech ? (
                <div className="flex items-center justify-between gap-2 border-b border-rule-hairline bg-panel px-4 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="type-label truncate text-ink">
                        {activeRoleSummary?.name || 'CLOUD'}
                      </span>
                      <span className="type-caption rounded-sm border border-accent bg-sunken px-1 text-accent">
                        {t('cloudRolesCompanionBadge')}
                      </span>
                      {canStopReply && (
                        <span className="type-caption text-ink-muted">
                          {t('cloudRolesCompanionTyping')}
                        </span>
                      )}
                    </div>
                    {activeRoleSummary?.companionConfig?.relationship && (
                      <p className="truncate type-caption text-ink-subtle">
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
                    <div className="flex items-center justify-end border-b border-rule-hairline bg-panel px-4 py-1">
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
                    key={`controls:${activeRoleId}`}
                    status={sessionStatus}
                    loading={sessionStatusLoading}
                    busy={canStopReply}
                    language={language}
                    assistantLabel={activeRoleSummary?.name || 'CLOUD'}
                    onRefresh={() => loadSessionStatus(activeRoleId)}
                    onCompact={async () => {
                      const reqRoleId = activeRoleId
                      const res = await api.cloudSessionCompact(reqRoleId)
                      if (!res.success) {
                        toast.error(res.error ?? t('unknownError'))
                        return { ok: false, error: res.error }
                      }
                      toast.success(t('cloudSessionCompacted'))
                      if (useCloudStore.getState().activeRoleId === reqRoleId) {
                        await loadSessionStatus(reqRoleId)
                      }
                      return { ok: true }
                    }}
                    onChangeThinking={async (level) => {
                      const reqRoleId = activeRoleId
                      const res = await api.cloudSessionSetThinking(level, reqRoleId)
                      if (!res.success) {
                        toast.error(res.error ?? t('unknownError'))
                        return { ok: false, error: res.error }
                      }
                      if (useCloudStore.getState().activeRoleId === reqRoleId) {
                        setSessionStatus((prev) =>
                          prev ? { ...prev, thinkingLevel: res.thinkingLevel ?? level } : prev
                        )
                      }
                      toast.success(t('cloudSessionThinkingUpdated'))
                      return { ok: true }
                    }}
                    onExportMarkdown={async () => {
                      const res = await api.cloudSessionExport(language, activeRoleId)
                      if (!res.success || typeof res.content !== 'string') {
                        toast.error(res.error ?? t('unknownError'))
                        return { ok: false, error: res.error }
                      }
                      downloadMarkdownText(res.filename || 'pi-cloud-session.md', res.content)
                      toast.success(t('cloudSessionExported'))
                      return { ok: true }
                    }}
                    onSearchHistory={searchHistory}
                  />
                </>
              )}
              <StreamingTranscript
                key={`transcript:${activeRoleId}`}
                ref={transcriptHandleRef}
                messageCount={messages.length}
                tailKey={messages[messages.length - 1]?.id ?? null}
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
                {awaySummary && activeRoleId === CLOUD_DEFAULT_ROLE_ID && (
                  <div
                    role="status"
                    className="rounded border border-rule-divide bg-panel px-3 py-2"
                  >
                    <p className="type-label text-ink">{t('cloudAwaySummaryTitle')}</p>
                    <p className="mt-0.5 type-caption text-ink-muted">{awaySummary.text}</p>
                  </div>
                )}
                {!initialized || loadingHistoryRole === activeRoleId ? (
                  <div className="flex flex-1 items-center justify-center gap-2 py-12 type-caption text-ink-muted">
                    <Spinner size={15} />
                    <span>{t('cloudRolesLoadingHistory')}</span>
                  </div>
                ) : messages.length === 0 ? (
                  <EmptyState
                    icon={Cloud}
                    title={activeRoleSummary?.name || t('cloudSession')}
                    description={activeRoleSummary?.description || t('cloudSessionEmpty')}
                  />
                ) : (
                  renderedMessages
                )}
              </StreamingTranscript>

              {(pendingApprovals.length > 0 || runningSubagentCount > 0) && (
                <div className="flex flex-shrink-0 flex-col gap-2 border-t border-rule-divide bg-surface px-4 py-2">
                  {pendingApprovals.map((approval) => (
                    <CloudApprovalCard
                      key={approval.requestId}
                      approval={approval}
                      roles={activeRolesList}
                      language={language}
                      onRespond={async (requestId, action, reason) => {
                        const ok = await respondApproval(requestId, action, reason)
                        if (!ok) {
                          toast.error(useCloudStore.getState().error ?? t('unknownError'))
                        }
                      }}
                    />
                  ))}
                  <CloudSubtaskStrip
                    runs={subagentRuns}
                    language={language}
                    onCancel={async (runId) => {
                      const ok = await cancelSubtask(runId)
                      if (!ok) {
                        toast.error(useCloudStore.getState().error ?? t('unknownError'))
                      }
                    }}
                    onOpenPanel={() => setSubtasksOpen(true)}
                  />
                </div>
              )}

              <CloudChatComposer
                value={draft}
                onChange={setDraftForActive}
                onSend={send}
                canStopReply={canStopReply}
                onStopReply={() => void stopReply()}
                agentStatus={agentStatus}
                attachments={pendingAttachments}
                resolveAttachmentThumbUrl={resolveAttachmentThumbUrl}
                uploadingAttachments={uploadingAttachments}
                onSelectFiles={(files) => handleAttachFiles(files)}
                onRemoveAttachment={handleRemoveAttachment}
                replyTo={replyToByRole[activeRoleId] ?? null}
                onClearReplyTo={() =>
                  setReplyToByRole((prev) => {
                    const next = { ...prev }
                    delete next[activeRoleId]
                    return next
                  })
                }
                onRecordVoice={(file) => handleAttachFiles([file])}
                extraActions={
                  canCurrentRoleDispatch ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setAuthorizeOpen(true)}
                    >
                      <PenLine size={13} />
                      {t('cloudWebConfirmPlanAction')}
                    </Button>
                  ) : undefined
                }
                language={language}
                showIcons
                stopButtonVariant="ghost"
              />
            </>
          ) : (
            <PairingPane onBackHome={onBackHome} />
          )}
        </section>

        {!asideCollapsed ? (
          <aside
            id="cloud-side-rail"
            className="flex min-h-0 w-[360px] flex-shrink-0 flex-col border-l border-rule-divide bg-panel"
          >
            <div className="flex flex-shrink-0 items-center gap-2 border-b border-rule-divide px-2 py-1.5">
              <IconButton
                ref={collapseRailRef}
                icon={PanelRightClose}
                label={t('cloudCollapseAside')}
                size="sm"
                aria-controls="cloud-side-rail"
                aria-expanded={true}
                onClick={collapseAside}
              />
              <span className="type-label text-ink">{t('cloudAsideTitle')}</span>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
              <CloudTaskCard
                compact
                showElapsed
                language={language}
                tasks={[...running, ...finished]}
                devices={devices}
                stoppingTaskIds={stoppingTaskIds}
                answerDrafts={answerDraft}
                instructionDrafts={instructionDraft}
                onStopTask={(taskId) => void stopTask(taskId)}
                onSendAnswer={(taskId, text) => {
                  void answerQuestion(taskId, text).then((ok) => {
                    if (ok) {
                      setAnswerDraft((current) => ({ ...current, [taskId]: '' }))
                    } else {
                      toast.error(useCloudStore.getState().error ?? t('unknownError'))
                    }
                  })
                }}
                onAnswerDraft={(taskId, text) =>
                  setAnswerDraft((current) => ({ ...current, [taskId]: text }))
                }
                onSendInstruction={(taskId, text) => {
                  void sendTaskMessage(taskId, text).then((ok) => {
                    if (ok) {
                      setInstructionDraft((current) => ({ ...current, [taskId]: '' }))
                    } else {
                      toast.error(useCloudStore.getState().error ?? t('unknownError'))
                    }
                  })
                }}
                onInstructionDraft={(taskId, text) =>
                  setInstructionDraft((current) => ({ ...current, [taskId]: text }))
                }
                renderResult={(task) => (
                  <TaskResultSection
                    taskId={task.id}
                    summary={
                      task.result?.summary ??
                      (task.status === 'done' ? task.lastMilestone : undefined)
                    }
                    changedFiles={task.changedFiles ?? task.result?.changedFiles ?? []}
                    secretHits={task.secretHits ?? task.result?.secretHits ?? []}
                    compact
                    language={language}
                  />
                )}
              />

              <CloudUnitCard
                units={units}
                language={language}
                onCloseUnit={(unitId) => {
                  void closeUnit(unitId).then((sent) => {
                    if (sent) toast.success(t('cloudUnitCloseSent'))
                    else toast.error(t('cloudUnitCloseFailed'))
                  })
                }}
              />

              <CloudDeviceList
                devices={devices}
                language={language}
                showDetails
                onlineTone="accent"
                emptyLabel={t('cloudNoWorkspaces')}
              />

              <CloudAuthorizationCard
                authorizations={authorizations}
                showTargets
                language={language}
                onRevoke={linked ? handleRevokeAuthorization : undefined}
                action={
                  linked ? (
                    <Button variant="secondary" size="sm" onClick={() => setAuthorizeOpen(true)}>
                      <PenLine size={13} />
                      {t('cloudAuthorizeTitle')}
                    </Button>
                  ) : undefined
                }
              />

              {notices.length > 0 && (
                <CloudNoticeCard notices={notices} language={language} labels={{ empty: '' }} />
              )}
            </div>
          </aside>
        ) : (
          <button
            ref={expandRailRef}
            type="button"
            aria-label={t('cloudExpandAside')}
            title={t('cloudExpandAside')}
            aria-controls="cloud-side-rail"
            aria-expanded={false}
            onClick={expandAside}
            className="flex w-[26px] flex-shrink-0 items-center justify-center self-stretch border-l border-rule-divide bg-panel text-ink-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-offset-[-2px]"
          >
            <PanelRightOpen size={14} />
          </button>
        )}
      </div>

      <AuthorizeDialog open={authorizeOpen} onClose={() => setAuthorizeOpen(false)} />
      <CloudSubtasksModal
        open={subtasksOpen}
        onClose={() => setSubtasksOpen(false)}
        roles={roleDetails.length > 0 ? roleDetails : activeRolesList}
        onOpenKnowledgeDoc={(docId) => {
          setSubtasksOpen(false)
          setPendingKnowledgeDocId(docId)
          setKnowledgeOpen(true)
        }}
      />
      <CloudScheduleModal
        open={schedulesOpen}
        onClose={() => setSchedulesOpen(false)}
        roles={roleDetails.length > 0 ? roleDetails : activeRolesList}
        activeRoleId={activeRoleId}
      />
      <CloudKnowledgeModal
        open={knowledgeOpen}
        onClose={() => setKnowledgeOpen(false)}
        initialReadDocId={pendingKnowledgeDocId}
        onInitialReadHandled={() => setPendingKnowledgeDocId(null)}
      />
      <CloudMemoryModal
        open={memoryOpen}
        onClose={() => setMemoryOpen(false)}
        roles={roleDetails.length > 0 ? roleDetails : activeRolesList}
        activeRoleId={activeRoleId}
      />
      <CloudConfigModal open={configOpen} onClose={() => setConfigOpen(false)} />
      <CloudRoleEditorModal
        open={roleEditorOpen}
        role={editingRoleDetail}
        templates={roleTemplates}
        catalogModels={roleEditorModels}
        mcpServers={roleEditorMcpServers}
        skills={roleEditorSkills}
        language={language}
        onClose={() => setRoleEditorOpen(false)}
        onSave={async (input: CloudRoleSaveInput, existingId?: string) => {
          const res = existingId
            ? await api.cloudRolesUpdate({ ...input, id: existingId })
            : await api.cloudRolesCreate(input)
          if (!res.success || !res.role) {
            const err = res.error ?? t('unknownError')
            toast.error(err)
            return { ok: false, error: err }
          }
          toast.success(t('cloudRolesSaved'))
          await loadRoles()
          if (!existingId && !res.role.archived) {
            handleSelectRole(res.role.id)
          } else if (existingId && res.role.archived && existingId === activeRoleId) {
            handleSelectRole(CLOUD_DEFAULT_ROLE_ID)
          }
          return { ok: true }
        }}
        onDelete={async (roleId, options) => {
          const res = await api.cloudRolesDelete({
            id: roleId,
            deleteMemories: options?.deleteMemories,
          })
          if (!res.success) {
            const err = res.error ?? t('unknownError')
            toast.error(err)
            return { ok: false, error: err }
          }
          toast.success(t('cloudRolesDeleted'))
          await loadRoles()
          if (roleId === activeRoleId) {
            handleSelectRole(CLOUD_DEFAULT_ROLE_ID)
          }
          return { ok: true }
        }}
        onWizardTurn={async (input) => {
          if (typeof api.cloudRolesWizardTurn !== 'function') {
            return { ok: false, error: 'Role wizard unavailable' }
          }
          const res = await api.cloudRolesWizardTurn(input)
          if (!res.success) {
            return { ok: false, error: res.error ?? t('unknownError') }
          }
          return {
            ok: true,
            wizardId: res.wizardId,
            reply: res.reply ?? '',
            draft: res.draft,
            draftUpdated: Boolean(res.draftUpdated),
            turnCount: res.turnCount ?? 0,
            hasGlobalUserProfile: Boolean(res.hasGlobalUserProfile),
          }
        }}
        onWizardReset={async (wizardId) => {
          if (typeof api.cloudRolesWizardReset === 'function') {
            await api.cloudRolesWizardReset(wizardId).catch(() => undefined)
          }
        }}
      />
    </div>
    </StreamdownLinkProvider>
  )
}

const PairingPane: React.FC<{ onBackHome: () => void }> = ({ onBackHome }) => {
  const t = useI18nStore((state) => state.t)
  const pair = useCloudStore((state) => state.pair)
  const error = useCloudStore((state) => state.error)
  const linking = useCloudStore((state) => state.linking)
  const [baseUrl, setBaseUrl] = useState('')
  const [code, setCode] = useState('')
  const [deviceName, setDeviceName] = useState('Pi Workbench')
  const [testing, setTesting] = useState(false)
  const [testFeedback, setTestFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  const submit = async () => {
    const ok = await pair({ baseUrl: baseUrl.trim(), code: code.trim(), deviceName })
    if (ok) toast.success(t('cloudStatusConnecting'))
  }

  const testConnection = async () => {
    const target = baseUrl.trim()
    if (!target || testing || typeof api.cloudTestConnection !== 'function') return
    setTesting(true)
    setTestFeedback(null)
    try {
      const res = await api.cloudTestConnection(target)
      if (res.success) {
        setTestFeedback({
          ok: true,
          text: t('cloudTestConnectionOk', {
            latency: res.latencyMs ?? 0,
            version: res.version || 'unknown',
          }),
        })
      } else {
        setTestFeedback({
          ok: false,
          text: t('cloudTestConnectionFailed', { error: res.error ?? t('unknownError') }),
        })
      }
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-6 py-10">
      <div className="flex w-full max-w-md flex-col gap-4">
        <SectionHeader title={t('cloudPairTitle')} />
        <p className="type-caption text-ink-muted">{t('cloudPairHint')}</p>
        <p className="type-caption text-ink-muted">{t('cloudConnectFirst')}</p>
        <Field label={t('cloudAddress')} htmlFor="cloud-base-url">
          <Input
            id="cloud-base-url"
            value={baseUrl}
            onChange={(event) => {
              setBaseUrl(event.target.value)
              setTestFeedback(null)
            }}
            placeholder="https://cloud.example.com"
          />
        </Field>
        <Field label={t('cloudCode')} htmlFor="cloud-code">
          <Input
            id="cloud-code"
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
            inputMode="numeric"
            placeholder="000000"
          />
        </Field>
        <Field label={t('cloudDeviceName')} htmlFor="cloud-device-name">
          <Input
            id="cloud-device-name"
            value={deviceName}
            onChange={(event) => setDeviceName(event.target.value)}
          />
        </Field>
        {testFeedback && (
          <p className={`type-caption ${testFeedback.ok ? 'text-accent' : 'text-danger'}`}>
            {testFeedback.text}
          </p>
        )}
        {error && <p className="type-caption text-danger">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            onClick={() => void submit()}
            disabled={linking || !baseUrl.trim() || code.length !== 6}
          >
            {linking ? <Spinner size={13} /> : <Unplug size={13} />}
            {t('cloudPairAction')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void testConnection()}
            disabled={testing || !baseUrl.trim()}
          >
            {testing ? <Spinner size={13} /> : <Plug size={13} />}
            {t('cloudTestConnection')}
          </Button>
          <Button variant="ghost" size="sm" onClick={onBackHome}>
            {t('backToHome')}
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * 云端设置弹窗（模型配置 + 云端 MCP 服务器，F-01 / U-04 / Phase F）：
 * 薄包装 `@pi-workbench/cloud-ui` 的 `CloudConfigForm` 与 `CloudMcpManager`。
 */
const CloudConfigModal: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const t = useI18nStore((state) => state.t)
  const language = useI18nStore((state) => state.language)
  const [settingsTab, setSettingsTab] = useState<
    'model' | 'notifications' | 'web-search' | 'embedding' | 'voice' | 'mcp' | 'skills'
  >('model')
  const [providerId, setProviderId] = useState('deepseek')
  const [savedProviderId, setSavedProviderId] = useState<string | null>(null)
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [mask, setMask] = useState('')
  const [catalog, setCatalog] = useState<CloudCatalogModel[]>([])
  const [fetching, setFetching] = useState(false)
  const [saving, setSaving] = useState(false)
  const catalogReqRef = useRef(0)

  const [notifyConfig, setNotifyConfig] = useState<CloudNotificationConfigView | null>(null)
  const [notifyLoading, setNotifyLoading] = useState(false)
  const [notifyLoaded, setNotifyLoaded] = useState(false)

  const [webSearchConfig, setWebSearchConfig] = useState<WebSearchConfigView | null>(null)
  const [webSearchLoading, setWebSearchLoading] = useState(false)
  const [webSearchLoaded, setWebSearchLoaded] = useState(false)

  const [embeddingConfig, setEmbeddingConfig] = useState<CloudEmbeddingStatusView | null>(null)
  const [embeddingLoading, setEmbeddingLoading] = useState(false)
  const [embeddingLoaded, setEmbeddingLoaded] = useState(false)

  const [voiceConfig, setVoiceConfig] = useState<CloudVoiceConfigView | null>(null)
  const [voiceLoading, setVoiceLoading] = useState(false)
  const [voiceLoaded, setVoiceLoaded] = useState(false)

  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([])
  const [mcpLoading, setMcpLoading] = useState(false)
  const [mcpLoaded, setMcpLoaded] = useState(false)
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null)
  const [approvalPolicies, setApprovalPolicies] = useState<CloudToolApprovalPolicyRow[]>([])

  const [skills, setSkills] = useState<CloudSkillSummary[]>([])
  const [skillsRuntime, setSkillsRuntime] = useState<CloudSkillRuntimeStatus | null>(null)
  const [skillsLoading, setSkillsLoading] = useState(false)
  const [skillsLoaded, setSkillsLoaded] = useState(false)

  const loadSkills = useCallback(async () => {
    if (typeof api.cloudSkillsList !== 'function') return
    setSkillsLoading(true)
    try {
      const res = await api.cloudSkillsList()
      if (res.success) {
        setSkills(res.skills)
        if (res.runtime) setSkillsRuntime(res.runtime)
      } else if (res.error) {
        toast.error(res.error)
      }
      setSkillsLoaded(true)
    } finally {
      setSkillsLoading(false)
    }
  }, [])

  const loadNotifyConfig = useCallback(async () => {
    if (typeof api.cloudNotificationsGet !== 'function') return
    setNotifyLoading(true)
    try {
      const res = await api.cloudNotificationsGet()
      if (res.success && res.config) {
        setNotifyConfig(res.config)
      } else if (res.error) {
        toast.error(res.error)
      }
      setNotifyLoaded(true)
    } finally {
      setNotifyLoading(false)
    }
  }, [])

  const loadWebSearchConfig = useCallback(async () => {
    if (typeof api.cloudWebSearchGet !== 'function') return
    setWebSearchLoading(true)
    try {
      const res = await api.cloudWebSearchGet()
      if (res.success && res.config) {
        setWebSearchConfig({
          provider: res.config.provider as WebSearchProviderId | null,
          endpoint: res.config.endpoint,
          configuredKeys: res.config.configuredKeys as Partial<Record<WebSearchProviderId, boolean>>,
        })
      } else if (res.error) {
        toast.error(res.error)
      }
      setWebSearchLoaded(true)
    } finally {
      setWebSearchLoading(false)
    }
  }, [])

  const loadEmbeddingConfig = useCallback(async () => {
    if (typeof api.cloudEmbeddingGet !== 'function') return
    setEmbeddingLoading(true)
    try {
      const res = await api.cloudEmbeddingGet()
      if (res.success && res.config) {
        setEmbeddingConfig(res.config)
      } else if (res.error) {
        toast.error(res.error)
      }
      setEmbeddingLoaded(true)
    } finally {
      setEmbeddingLoading(false)
    }
  }, [])

  const loadVoiceConfig = useCallback(async () => {
    if (typeof api.cloudVoiceGet !== 'function') return
    setVoiceLoading(true)
    try {
      const res = await api.cloudVoiceGet()
      if (res.success && res.config) {
        setVoiceConfig(res.config)
      } else if (res.error) {
        toast.error(res.error)
      }
      setVoiceLoaded(true)
    } finally {
      setVoiceLoading(false)
    }
  }, [])

  const loadMcpServers = useCallback(async () => {
    if (typeof api.cloudMcpList !== 'function') return
    setMcpLoading(true)
    try {
      const [res, apprRes] = await Promise.all([
        api.cloudMcpList(),
        typeof api.cloudApprovalsList === 'function'
          ? api.cloudApprovalsList()
          : Promise.resolve({ success: true, pending: [], policies: [] }),
      ])
      if (res.success) {
        setMcpServers(res.servers)
      } else if (res.error) {
        toast.error(res.error)
      }
      if (apprRes.success) {
        setApprovalPolicies(apprRes.policies)
      }
      setMcpLoaded(true)
    } finally {
      setMcpLoading(false)
    }
  }, [])

  const loadCatalog = useCallback(
    async (targetProviderId: string, preferredModel?: string) => {
      const reqId = ++catalogReqRef.current
      setFetching(true)
      try {
        const result = await api.cloudFetchModels({ providerId: targetProviderId })
        if (reqId !== catalogReqRef.current) return
        if (!result.success) {
          setCatalog([])
          setModel('')
          toast.error(t('cloudFetchModelsFailed', { error: result.error ?? t('unknownError') }))
          return
        }
        const entries: CloudCatalogModel[] =
          result.catalog && result.catalog.length > 0
            ? result.catalog
            : result.models.map((id) => ({ id }))
        setCatalog(entries)
        setModel((current) => {
          const desired = preferredModel ?? current
          if (desired && entries.some((entry) => entry.id === desired)) return desired
          return entries[0]?.id ?? ''
        })
      } finally {
        if (reqId === catalogReqRef.current) setFetching(false)
      }
    },
    [t]
  )

  useEffect(() => {
    if (!open) {
      catalogReqRef.current += 1
      setSettingsTab('model')
      setNotifyLoaded(false)
      setWebSearchLoaded(false)
      setMcpLoaded(false)
      setSkillsLoaded(false)
      return
    }
    let cancelled = false
    void (async () => {
      const result = await api.cloudGetConfig()
      if (cancelled) return
      const nextProvider =
        result.success &&
        result.config?.configured &&
        result.config.providerId &&
        CLOUD_PROVIDER_PRESETS.some((item) => item.id === result.config?.providerId)
          ? result.config.providerId
          : 'deepseek'
      const savedModel =
        result.success && result.config?.configured ? (result.config.model ?? '') : ''
      const configuredProvider =
        result.success && result.config?.configured && result.config.providerId
          ? result.config.providerId
          : null
      setProviderId(nextProvider)
      setSavedProviderId(configuredProvider)
      setModel(savedModel)
      setMask(result.success && result.config?.configured ? (result.config.apiKeyMasked ?? '') : '')
      setApiKey('')
      await loadCatalog(nextProvider, savedModel)
    })()
    return () => {
      cancelled = true
      catalogReqRef.current += 1
    }
  }, [open, loadCatalog])

  useEffect(() => {
    if (open && settingsTab === 'notifications' && !notifyLoaded && !notifyLoading) {
      void loadNotifyConfig()
    }
  }, [open, settingsTab, notifyLoaded, notifyLoading, loadNotifyConfig])

  useEffect(() => {
    if (open && settingsTab === 'web-search' && !webSearchLoaded && !webSearchLoading) {
      void loadWebSearchConfig()
    }
  }, [open, settingsTab, webSearchLoaded, webSearchLoading, loadWebSearchConfig])

  useEffect(() => {
    if (open && settingsTab === 'embedding' && !embeddingLoaded && !embeddingLoading) {
      void loadEmbeddingConfig()
    }
  }, [open, settingsTab, embeddingLoaded, embeddingLoading, loadEmbeddingConfig])

  useEffect(() => {
    if (open && settingsTab === 'voice' && !voiceLoaded && !voiceLoading) {
      void loadVoiceConfig()
    }
  }, [open, settingsTab, voiceLoaded, voiceLoading, loadVoiceConfig])

  useEffect(() => {
    if (open && settingsTab === 'mcp' && !mcpLoaded && !mcpLoading) {
      void loadMcpServers()
    }
  }, [open, settingsTab, mcpLoaded, mcpLoading, loadMcpServers])

  useEffect(() => {
    if (open && settingsTab === 'skills' && !skillsLoaded && !skillsLoading) {
      void loadSkills()
    }
  }, [open, settingsTab, skillsLoaded, skillsLoading, loadSkills])

  const save = async () => {
    const cleanProvider = providerId.trim()
    const cleanModel = model.trim()
    const cleanKey = apiKey.trim()
    if (!cleanProvider || !cleanModel) return
    const canReuseSavedKey = Boolean(mask) && savedProviderId === cleanProvider
    if (!cleanKey && !canReuseSavedKey) {
      toast.error(t('cloudApiKeyRequired'))
      return
    }
    setSaving(true)
    try {
      const result = await api.cloudSaveConfig({
        providerId: cleanProvider,
        model: cleanModel,
        ...(cleanKey ? { apiKey: cleanKey } : {}),
      })
      if (result.success) {
        const warning = result.result?.warning
        const baseMsg = result.result?.reusedCredential
          ? t('cloudConfigReusedKey')
          : t('cloudSaved')
        toast.success(warning ? `${baseMsg} (${warning})` : baseMsg)
        setApiKey('')
        setSavedProviderId(cleanProvider)
        if (result.result?.apiKeyMasked) {
          setMask(result.result.apiKeyMasked)
        } else {
          const refreshed = await api.cloudGetConfig()
          if (refreshed.success && refreshed.config?.apiKeyMasked) {
            setMask(refreshed.config.apiKeyMasked)
          }
        }
      } else {
        toast.error(result.error ?? t('unknownError'))
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('cloudConfigTitle')}
      size="lg"
      closeLabel={t('close')}
      footer={
        settingsTab === 'model' ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadCatalog(providerId)}
              disabled={fetching}
            >
              {fetching ? <Spinner size={13} /> : <RefreshCw size={13} />}
              {fetching ? t('cloudFetchingModels') : t('cloudFetchModels')}
            </Button>
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t('close')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void save()}
              disabled={saving || !providerId.trim() || !model.trim()}
            >
              {saving ? <Spinner size={13} /> : null}
              {t('cloudSave')}
            </Button>
          </>
        ) : (
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t('close')}
          </Button>
        )
      }
    >
      <div
        role="tablist"
        aria-label={t('cloudConfigTitle')}
        className="flex border-b border-rule-divide bg-panel px-4"
      >
        <Tab
          active={settingsTab === 'model'}
          label={t('cloudConfigTitle')}
          onSelect={() => setSettingsTab('model')}
        />
        <Tab
          active={settingsTab === 'notifications'}
          label={t('cloudNotificationsSection')}
          onSelect={() => setSettingsTab('notifications')}
        />
        <Tab
          active={settingsTab === 'web-search'}
          label={t('cloudWebSearchSection')}
          onSelect={() => setSettingsTab('web-search')}
        />
        <Tab
          active={settingsTab === 'embedding'}
          label={t('cloudEmbeddingTitle')}
          onSelect={() => setSettingsTab('embedding')}
        />
        <Tab
          active={settingsTab === 'voice'}
          label={t('cloudVoiceSettingsTitle')}
          onSelect={() => setSettingsTab('voice')}
        />
        <Tab
          active={settingsTab === 'mcp'}
          label={t('mcpCloudSection')}
          onSelect={() => setSettingsTab('mcp')}
        />
        <Tab
          active={settingsTab === 'skills'}
          label={t('cloudTabSkills')}
          onSelect={() => setSettingsTab('skills')}
        />
      </div>

      {settingsTab === 'model' ? (
        <CloudConfigForm
          className="px-5 py-4"
          idPrefix="cloud"
          providerId={providerId}
          savedProviderId={savedProviderId}
          model={model}
          apiKey={apiKey}
          apiKeyMasked={mask}
          models={catalog}
          fetching={fetching}
          language={language}
          showMaskedKeyInHint
          showModelIdInOption
          onProviderChange={(next) => {
            setProviderId(next)
            setModel('')
            void loadCatalog(next, '')
          }}
          onModelChange={setModel}
          onApiKeyChange={setApiKey}
        />
      ) : settingsTab === 'notifications' ? (
        <CloudNotificationSettings
          className="px-5 py-4"
          framed={false}
          mode="desktop"
          language={language}
          config={notifyConfig}
          loading={notifyLoading}
          onRefresh={loadNotifyConfig}
          onSavePrefs={async (prefs) => {
            const res = await api.cloudNotificationsSave(prefs)
            if (!res.success) {
              toast.error(res.error ?? t('unknownError'))
              return { ok: false, error: res.error }
            }
            if (res.prefs) {
              setNotifyConfig((prev) => (prev ? { ...prev, prefs: res.prefs! } : prev))
            }
            toast.success(t('cloudNotificationsSaved'))
            return { ok: true, prefs: res.prefs }
          }}
          onDeleteSubscription={async (id) => {
            const res = await api.cloudNotificationsDeleteSub(id)
            if (!res.success) {
              toast.error(res.error ?? t('unknownError'))
              return { ok: false, error: res.error }
            }
            await loadNotifyConfig()
            return { ok: true }
          }}
          onSendTest={async (subscriptionId) => {
            const res = await api.cloudNotificationsTest(subscriptionId)
            if (!res.success) {
              toast.error(res.error ?? t('unknownError'))
              return { ok: false, error: res.error }
            }
            await loadNotifyConfig()
            return { ok: true, result: res.result }
          }}
        />
      ) : settingsTab === 'web-search' ? (
        <CloudWebSearchForm
          className="px-5 py-4"
          idPrefix="cloud-desktop-web-search"
          framed={false}
          language={language}
          config={webSearchConfig}
          loading={webSearchLoading}
          onRefresh={loadWebSearchConfig}
          onSave={async (payload) => {
            const res = await api.cloudWebSearchSave({
              provider: payload.provider,
              endpoint: payload.endpoint,
              ...(payload.keys ? { keys: payload.keys as Record<string, string> } : {}),
              ...(payload.clearKeys ? { clearKeys: payload.clearKeys } : {}),
            })
            if (!res.success) {
              toast.error(res.error ?? t('unknownError'))
              return { ok: false, error: res.error }
            }
            if (res.config) {
              setWebSearchConfig({
                provider: res.config.provider as WebSearchProviderId | null,
                endpoint: res.config.endpoint,
                configuredKeys: res.config.configuredKeys as Partial<
                  Record<WebSearchProviderId, boolean>
                >,
              })
            }
            toast.success(t('cloudWebSearchSaved'))
            return { ok: true }
          }}
        />
      ) : settingsTab === 'embedding' ? (
        <div className="p-4">
          <CloudEmbeddingSettings
            config={embeddingConfig}
            loading={embeddingLoading}
            language={language}
            onRefresh={loadEmbeddingConfig}
            onSave={async (payload) => {
              const res = await api.cloudEmbeddingSave(payload)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              if (res.config) setEmbeddingConfig(res.config)
              toast.success(t('cloudSaved'))
              return { ok: true, config: res.config }
            }}
            onWarmup={async () => {
              const res = await api.cloudEmbeddingWarmup()
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              if (res.status) setEmbeddingConfig(res.status)
              return { ok: true, status: res.status, indexed: res.indexed }
            }}
            onUnload={async () => {
              const res = await api.cloudEmbeddingUnload()
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              if (res.config) setEmbeddingConfig(res.config)
              return { ok: true, config: res.config }
            }}
          />
        </div>
      ) : settingsTab === 'voice' ? (
        <div className="p-4">
          <CloudVoiceSettings
            config={voiceConfig}
            loading={voiceLoading}
            language={language}
            onRefresh={loadVoiceConfig}
            onSave={async (payload) => {
              const res = await api.cloudVoiceSave(payload)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              if (res.config) setVoiceConfig(res.config)
              toast.success(t('cloudSaved'))
              return { ok: true, config: res.config }
            }}
          />
        </div>
      ) : settingsTab === 'mcp' ? (
        <div className="p-4">
          <CloudMcpManager
            language={language}
            servers={mcpServers}
            loading={mcpLoading}
            busyId={mcpBusyId}
            toolPolicies={approvalPolicies}
            onSetToolPolicy={async (toolName, policy) => {
              const res = await api.cloudApprovalsSetPolicy({ toolName, policy })
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              await loadMcpServers()
              return { ok: true }
            }}
            onDeleteToolPolicy={async (toolName) => {
              const res = await api.cloudApprovalsDeletePolicy(toolName)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              await loadMcpServers()
              return { ok: true }
            }}
            onRefresh={loadMcpServers}
            onSave={async (input: McpServerInput) => {
              const res = await api.cloudMcpSave(input)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('mcpSaved'))
              await loadMcpServers()
              return { ok: true }
            }}
            onToggle={async (server, enabled) => {
              setMcpBusyId(server.id)
              try {
                const res = await api.cloudMcpSave(cloudMcpStatusToInput(server, enabled))
                if (!res.success) {
                  toast.error(res.error ?? t('unknownError'))
                  return { ok: false, error: res.error }
                }
                await loadMcpServers()
                return { ok: true }
              } finally {
                setMcpBusyId(null)
              }
            }}
            onDelete={async (id) => {
              setMcpBusyId(id)
              try {
                const res = await api.cloudMcpDelete(id)
                if (!res.success) {
                  toast.error(res.error ?? t('unknownError'))
                  return { ok: false, error: res.error }
                }
                toast.success(t('mcpDeleted'))
                await loadMcpServers()
                return { ok: true }
              } finally {
                setMcpBusyId(null)
              }
            }}
            onTest={async (payload) => {
              const res = await api.cloudMcpTest(payload)
              if (res.success && res.result) return res.result
              return {
                ok: false,
                tools: [],
                latencyMs: 0,
                error: res.error ?? t('unknownError'),
              }
            }}
          />
        </div>
      ) : (
        <div className="p-4">
          <CloudSkillsManager
            language={language}
            skills={skills}
            runtime={skillsRuntime}
            loading={skillsLoading}
            onRefresh={loadSkills}
            onGetSkill={async (id) => {
              const res = await api.cloudSkillsGet(id)
              if (!res.success || !res.skill) {
                return { ok: false, error: res.error ?? t('unknownError') }
              }
              if (res.runtime) setSkillsRuntime(res.runtime)
              return { ok: true, skill: res.skill }
            }}
            onSaveSkill={async (id, content) => {
              const res = await api.cloudSkillsSave({ id, content })
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              if (res.runtime) setSkillsRuntime(res.runtime)
              return { ok: true, skill: res.skill, runtime: res.runtime }
            }}
            onDeleteSkill={async (id) => {
              const res = await api.cloudSkillsDelete(id)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              if (res.runtime) setSkillsRuntime(res.runtime)
              return { ok: true, runtime: res.runtime }
            }}
            onReadFile={async (id, filePath) => {
              const res = await api.cloudSkillsReadFile({ id, path: filePath })
              if (!res.success) {
                return { ok: false, error: res.error ?? t('unknownError') }
              }
              return {
                ok: true,
                path: res.path ?? filePath,
                content: res.content ?? '',
                editable: Boolean(res.editable),
              }
            }}
            onSaveFile={async (id, filePath, content) => {
              const res = await api.cloudSkillsSaveFile({ id, path: filePath, content })
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              if (res.runtime) setSkillsRuntime(res.runtime)
              return { ok: true, skill: res.skill, runtime: res.runtime }
            }}
            onDeleteFile={async (id, filePath) => {
              const res = await api.cloudSkillsDeleteFile({ id, path: filePath })
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              if (res.runtime) setSkillsRuntime(res.runtime)
              return { ok: true, skill: res.skill, runtime: res.runtime }
            }}
            onImportZip={async (input) => {
              const res = await api.cloudSkillsImportZip(input)
              if (!res.success) {
                if (!res.conflict) toast.error(res.error ?? t('unknownError'))
                return { ok: false, conflict: res.conflict, error: res.error }
              }
              if (res.runtime) setSkillsRuntime(res.runtime)
              return {
                ok: true,
                skill: res.skill,
                importedFiles: res.importedFiles ?? [],
                skippedFiles: res.skippedFiles ?? [],
                overwritten: Boolean(res.overwritten),
                runtime: res.runtime,
              }
            }}
            onRestartRuntime={async () => {
              const res = await api.cloudRuntimeRestart()
              if (!res.success) {
                if (!res.busy) toast.error(res.error ?? t('unknownError'))
                return { ok: false, busy: res.busy, error: res.error }
              }
              if (res.runtime) setSkillsRuntime(res.runtime)
              toast.success(t('cloudSkillsRestartSuccess'))
              return {
                ok: true,
                reloaded: res.reloaded,
                message: res.message,
                runtime: res.runtime,
              }
            }}
          />
        </div>
      )}
    </Modal>
  )
}

/**
 * 确认方案并授权（F-16 / F-17 / F-18）：薄包装 `@pi-workbench/cloud-ui` 的 `CloudConfirmPlanModal`，
 * 负责接入桌面端 store、双语文案与 toast 提示。
 */
const AuthorizeDialog: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const t = useI18nStore((state) => state.t)
  const language = useI18nStore((state) => state.language)
  const devices = useCloudStore((state) => state.devices)
  const confirmPlan = useCloudStore((state) => state.confirmPlan)

  return (
    <CloudConfirmPlanModal
      open={open}
      devices={devices}
      language={language}
      showDeviceIdInOption
      showRepoPathInOption
      onClose={onClose}
      labels={{
        title: t('cloudAuthorizeTitle'),
        confirm: t('cloudAuthorizeAction'),
      }}
      onSubmit={async (payload) => {
        const ok = await confirmPlan(payload)
        if (!ok) {
          toast.error(useCloudStore.getState().error ?? t('cloudAuthorizeFailed'))
          return false
        }
        toast.success(t('cloudAuthorizeSent'))
        return true
      }}
    />
  )
}

/**
 * 云端记忆、留存文档（AGENTS.md / SOUL.md）与梦境整理弹窗（F-39 / F-41 / C-03a）：
 * 薄包装 `@pi-workbench/cloud-ui` 的 `CloudMemoryManager`，接入桌面 IPC 与 toast。
 */
const CloudMemoryModal: React.FC<{
  open: boolean
  onClose: () => void
  roles: CloudRoleSummaryRow[]
  activeRoleId: string
}> = ({ open, onClose, roles, activeRoleId }) => {
  const t = useI18nStore((state) => state.t)
  const language = useI18nStore((state) => state.language)
  const [loading, setLoading] = useState(false)
  const [memories, setMemories] = useState<CloudMemoryItem[]>([])
  const [docs, setDocs] = useState<CloudDocItem[]>([])
  const [dreams, setDreams] = useState<CloudDreamItem[]>([])
  const [livingState, setLivingState] = useState<CloudRoleLivingStateRow | null>(null)
  const [diaries, setDiaries] = useState<CloudRoleDiaryRow[]>([])
  const [docDrafts, setDocDrafts] = useState<Record<string, string>>({})

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [res, livingRes, diaryRes] = await Promise.all([
        api.cloudGetMemoryData(activeRoleId),
        typeof api.cloudRolesLivingStateGet === 'function'
          ? api.cloudRolesLivingStateGet(activeRoleId)
          : Promise.resolve({ success: false, livingState: null as CloudRoleLivingStateRow | null }),
        typeof api.cloudRolesDiaryList === 'function'
          ? api.cloudRolesDiaryList(activeRoleId, 30)
          : Promise.resolve({ success: false, entries: [] as CloudRoleDiaryRow[] }),
      ])
      if (res.success) {
        setMemories(res.memories ?? [])
        setDocs(res.docs ?? [])
        setDreams(res.dreams ?? [])
      } else if (res.error) {
        toast.error(res.error)
      }
      if (livingRes.success) {
        setLivingState(livingRes.livingState ?? null)
      }
      if (diaryRes.success) {
        setDiaries(diaryRes.entries ?? [])
      }
    } finally {
      setLoading(false)
    }
  }, [activeRoleId])

  useEffect(() => {
    setDocDrafts({})
    if (open) void refresh()
  }, [open, activeRoleId, refresh])

  return (
    <Modal open={open} onClose={onClose} title={t('cloudMemorySection')} size="lg" closeLabel={t('close')}>
      {open && (
        <CloudMemoryManager
          memories={memories}
          docs={docs}
          dreams={dreams}
          docDrafts={docDrafts}
          roles={roles}
          activeRoleId={activeRoleId}
          loading={loading}
          language={language}
          layout="tabs"
          confirmDelete
          showKindFilter
          onDocDraftChange={(name, value) =>
            setDocDrafts((prev) => ({ ...prev, [name]: value }))
          }
          onRefresh={refresh}
          onAddMemory={async ({ kind, content, roleId }) => {
            const res = await api.cloudAddMemory({
              kind,
              content,
              ...(roleId !== undefined ? { roleId } : {}),
            })
            if (res.success && res.memory) {
              setMemories((prev) => [res.memory!, ...prev])
              toast.success(t('cloudSaved'))
              return { ok: true }
            }
            const err = res.error ?? t('unknownError')
            toast.error(err)
            return { ok: false, error: err }
          }}
          onUpdateMemory={async (payload) => {
            const res = await api.cloudUpdateMemory(payload)
            if (res.success && res.memory) {
              setMemories((prev) =>
                prev.map((entry) => (entry.id === payload.id ? res.memory! : entry))
              )
              if (payload.content !== undefined) toast.success(t('cloudMemoryEditHint'))
              return { ok: true }
            }
            if (res.error) toast.error(res.error)
            return { ok: false, error: res.error }
          }}
          onDeleteMemory={async (id) => {
            const res = await api.cloudDeleteMemory(id)
            if (res.success) {
              setMemories((prev) => prev.filter((entry) => entry.id !== id))
              return { ok: true }
            }
            if (res.error) toast.error(res.error)
            return { ok: false, error: res.error }
          }}
          onSaveDoc={async ({ name, content, roleId }) => {
            const targetRoleId = roleId ?? activeRoleId
            const isRoleDoc =
              name === 'SOUL.md' || name === 'ROLE_USER.md' || name === 'EXAMPLES.md'
            const res = await api.cloudSaveDoc({
              name,
              content,
              ...(isRoleDoc && targetRoleId ? { roleId: targetRoleId } : {}),
            })
            if (res.success && res.doc) {
              const saved = res.doc
              setDocs((prev) =>
                prev.some((d) => d.name === saved.name)
                  ? prev.map((d) => (d.name === saved.name ? saved : d))
                  : [...prev, saved]
              )
              setDocDrafts((prev) => {
                const next = { ...prev }
                delete next[saved.name]
                return next
              })
              toast.success(t('cloudDocSaved'))
              return { ok: true }
            }
            const err = res.error ?? t('unknownError')
            toast.error(err)
            return { ok: false, error: err }
          }}
          onRunDream={async (roleId) => {
            const res = await api.cloudRunDream(roleId)
            if (res.success) {
              await refresh()
              toast.success(res.dream?.summary || t('cloudSaved'))
              return { ok: true, summary: res.dream?.summary }
            }
            const err = res.error ?? t('unknownError')
            toast.error(err)
            return { ok: false, error: err }
          }}
          livingState={livingState}
          onSaveLivingState={async (input) => {
            const res = await api.cloudRolesLivingStateSave(input)
            if (res.success) {
              setLivingState(res.livingState ?? null)
              toast.success(t('cloudSaved'))
              return { ok: true }
            }
            const err = res.error ?? t('unknownError')
            toast.error(err)
            return { ok: false, error: err }
          }}
          diaries={diaries}
          onSaveDiary={async (input) => {
            const res = await api.cloudRolesDiarySave(input)
            if (res.success && res.entry) {
              const saved = res.entry
              setDiaries((prev) =>
                [saved, ...prev.filter((item) => item.id !== saved.id)].sort((a, b) =>
                  b.dateKey.localeCompare(a.dateKey)
                )
              )
              toast.success(t('cloudSaved'))
              return { ok: true }
            }
            const err = res.error ?? t('unknownError')
            toast.error(err)
            return { ok: false, error: err }
          }}
          onDeleteDiary={async (input) => {
            const res = await api.cloudRolesDiaryDelete(input)
            if (res.success) {
              setDiaries((prev) => prev.filter((item) => item.id !== input.entryId))
              return { ok: true }
            }
            const err = res.error ?? t('unknownError')
            toast.error(err)
            return { ok: false, error: err }
          }}
        />
      )}
    </Modal>
  )
}

/** 云端定时任务与提醒弹窗（Personal Agent M2a）：薄包装 `@pi-workbench/cloud-ui` 的 `CloudScheduleManager` */
const CloudScheduleModal: React.FC<{
  open: boolean
  onClose: () => void
  roles: CloudRoleSummaryRow[]
  activeRoleId: string
}> = ({ open, onClose, roles, activeRoleId }) => {
  const t = useI18nStore((state) => state.t)
  const language = useI18nStore((state) => state.language)
  const [loading, setLoading] = useState(false)
  const [schedules, setSchedules] = useState<CloudScheduleItem[]>([])
  const [runs, setRuns] = useState<CloudScheduleRunItem[]>([])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.cloudSchedulesList()
      if (res.success) {
        setSchedules(res.schedules)
        setRuns(res.runs ?? [])
      } else if (res.error) {
        toast.error(res.error)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('cloudSchedulesSection')}
      size="lg"
      closeLabel={t('close')}
    >
      {open && (
        <div className="p-4">
          <CloudScheduleManager
            schedules={schedules}
            recentRuns={runs}
            roles={roles}
            defaultRoleId={activeRoleId}
            loading={loading}
            language={language}
            onRefresh={refresh}
            onCreate={async (input) => {
              const res = await api.cloudSchedulesCreate(input)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('cloudScheduleSaved'))
              await refresh()
              return { ok: true }
            }}
            onUpdate={async (id, patch) => {
              const res = await api.cloudSchedulesUpdate({ id, ...patch })
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('cloudScheduleSaved'))
              await refresh()
              return { ok: true }
            }}
            onDelete={async (id) => {
              const res = await api.cloudSchedulesDelete(id)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('cloudScheduleDeleted'))
              await refresh()
              return { ok: true }
            }}
            onRunNow={async (id) => {
              const res = await api.cloudSchedulesRunNow(id)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('cloudScheduleRunTriggered'))
              await refresh()
              return { ok: true }
            }}
            onLoadRuns={async (scheduleId) => {
              if (typeof api.cloudSchedulesRuns !== 'function') return []
              const res = await api.cloudSchedulesRuns(scheduleId)
              if (!res.success && res.error) {
                toast.error(res.error)
                return []
              }
              return res.runs ?? []
            }}
          />
        </div>
      )}
    </Modal>
  )
}

/** 云端个人知识库弹窗（Personal Agent M3）：薄包装 `@pi-workbench/cloud-ui` 的 `CloudKnowledgeManager` */
const CloudKnowledgeModal: React.FC<{
  open: boolean
  onClose: () => void
  initialReadDocId?: string | null
  onInitialReadHandled?: () => void
}> = ({ open, onClose, initialReadDocId, onInitialReadHandled }) => {
  const t = useI18nStore((state) => state.t)
  const language = useI18nStore((state) => state.language)
  const [loading, setLoading] = useState(false)
  const [docs, setDocs] = useState<CloudKnowledgeDocItem[]>([])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.cloudKnowledgeList()
      if (res.success) {
        setDocs(res.docs)
      } else if (res.error) {
        toast.error(res.error)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('cloudKnowledgeSection')}
      size="lg"
      closeLabel={t('close')}
    >
      {open && (
        <div className="p-4">
          <CloudKnowledgeManager
            docs={docs}
            loading={loading}
            language={language}
            initialReadDocId={initialReadDocId}
            onInitialReadHandled={onInitialReadHandled}
            onRefresh={refresh}
            onUploadFile={async (file) => {
              const contentBase64 = await fileToBase64(file)
              const res = await api.cloudKnowledgeUpload({
                filename: file.name,
                mimeType: file.type || undefined,
                contentBase64,
              })
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('cloudKnowledgeSaved'))
              await refresh()
              return { ok: true }
            }}
            onAddNote={async (input) => {
              const res = await api.cloudKnowledgeAddNote(input)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('cloudKnowledgeSaved'))
              await refresh()
              return { ok: true }
            }}
            onReadDoc={async (docId) => {
              const res = await api.cloudKnowledgeRead(docId)
              if (!res.success || !res.doc) return null
              return { doc: res.doc, content: res.content ?? '' }
            }}
            onUpdateDoc={async (docId, input) => {
              const res = await api.cloudKnowledgeUpdate({ id: docId, ...input })
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('cloudKnowledgeUpdated'))
              await refresh()
              return { ok: true, doc: res.doc }
            }}
            onDelete={async (docId) => {
              const res = await api.cloudKnowledgeDelete(docId)
              if (!res.success) {
                toast.error(res.error ?? t('unknownError'))
                return { ok: false, error: res.error }
              }
              toast.success(t('cloudKnowledgeDeleted'))
              await refresh()
              return { ok: true }
            }}
            onSearch={async (query, tag) => {
              const res = await api.cloudKnowledgeSearch({
                query,
                ...(tag ? { tag } : {}),
                limit: 10,
              })
              return res.success ? res.hits : []
            }}
          />
        </div>
      )}
    </Modal>
  )
}

/** 后台轻量 Sub-Agent 任务与报告弹窗（Personal Agent P0-2） */
const CloudSubtasksModal: React.FC<{
  open: boolean
  onClose: () => void
  roles: CloudRoleSummaryRow[]
  onOpenKnowledgeDoc?: (docId: string) => void
}> = ({ open, onClose, roles, onOpenKnowledgeDoc }) => {
  const t = useI18nStore((state) => state.t)
  const language = useI18nStore((state) => state.language)
  const liveRuns = useCloudStore((state) => state.subagentRuns)
  const cancelSubtask = useCloudStore((state) => state.cancelSubtask)
  const [loading, setLoading] = useState(false)
  const [fetchedRuns, setFetchedRuns] = useState<CloudSubagentRunRow[]>([])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.cloudSubtasksList(30)
      if (res.success) {
        setFetchedRuns(res.runs)
      } else if (res.error) {
        toast.error(res.error)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  const mergedRuns = useMemo(
    () => mergeCloudSubagentRuns(fetchedRuns, liveRuns),
    [fetchedRuns, liveRuns]
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('cloudSubtasksSection')}
      size="lg"
      closeLabel={t('close')}
    >
      {open && (
        <div className="p-4">
          <CloudSubtaskManager
            runs={mergedRuns}
            roles={roles}
            loading={loading}
            language={language}
            onRefresh={refresh}
            onCancel={async (runId) => {
              const ok = await cancelSubtask(runId)
              if (!ok) {
                toast.error(useCloudStore.getState().error ?? t('unknownError'))
              }
              await refresh()
            }}
            onLoadFullReport={async (runId) => {
              const res = await api.cloudSubtasksGet(runId)
              return res.success && res.run ? res.run : null
            }}
            onOpenKnowledgeDoc={onOpenKnowledgeDoc}
          />
        </div>
      )}
    </Modal>
  )
}
