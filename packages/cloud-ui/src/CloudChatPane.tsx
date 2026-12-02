import React, { useMemo } from 'react'
import { Cloud, RefreshCw } from 'lucide-react'
import { translate, type Language } from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  EmptyState,
  Spinner,
  StreamingTranscript,
  type StreamingTranscriptHandle,
} from '@pi-workbench/ui'
import { CloudApprovalCard } from './CloudApprovalCard'
import { CloudChatComposer, type CloudReplyQuote } from './CloudChatComposer'
import { CloudChatMessageRow, type CloudChatMessageRowProps } from './CloudChatMessageRow'
import { CloudRoleMobileBar } from './CloudRoleSidebar'
import { CloudSessionControls } from './CloudSessionControls'
import { CloudSubtaskStrip } from './CloudSubtaskPanel'
import {
  CLOUD_DEFAULT_ROLE_ID,
  type CloudAgentStatusName,
  type CloudAttachmentRow,
  type CloudAwaySummaryRow,
  type CloudChatRow,
  type CloudPendingApprovalRow,
  type CloudRoleSummaryRow,
  type CloudSessionHistoryPage,
  type CloudSessionStatusView,
  type CloudSubagentRunRow,
  type CloudToolApprovalAction,
} from './types'

export interface CloudChatPaneProps {
  language: Language
  activeRoleId: string
  activeRoles: CloudRoleSummaryRow[]
  archivedRoles: CloudRoleSummaryRow[]
  activeRoleSummary: CloudRoleSummaryRow | null
  alwaysShowMobileRoleBar?: boolean
  onSelectRole: (roleId: string) => void
  onCreateRole: () => void
  onEditRole: (roleId: string) => void

  isCompanionMode: boolean
  companionSplitReplies: boolean
  showCompanionTech: boolean
  onToggleCompanionTech: (show: boolean) => void

  sessionStatus: CloudSessionStatusView | null
  sessionStatusLoading: boolean
  canStopReply: boolean
  agentStatus: CloudAgentStatusName
  agentStatusText?: string
  onRefreshSessionStatus: () => Promise<void> | void
  onCompactSession: () => Promise<{ ok: boolean; error?: string }>
  onChangeThinking: (level: string) => Promise<{ ok: boolean; error?: string }>
  onExportMarkdown: () => Promise<{ ok: boolean; error?: string }>
  onSearchHistory?: (query: string) => Promise<CloudSessionHistoryPage | null>

  transcriptRef: React.RefObject<StreamingTranscriptHandle | null>
  messages: CloudChatRow[]
  initialized?: boolean
  loadingHistory?: boolean
  historyError?: string | null
  onRetryHistory?: () => void
  earliestHistoryIndex: number | null
  loadingEarlierHistory: boolean
  onLoadEarlierHistory: () => Promise<void> | void
  awaySummary: CloudAwaySummaryRow | null
  emptyTitleFallback: string

  canRewind: boolean
  withSeconds?: boolean
  reactionsByMessage: Record<string, string[]>
  voiceEnabled: boolean
  onRetryLast: () => void
  onEditResendLast: (nextText: string) => void
  onOpenAttachment?: (attachment: CloudAttachmentRow) => void
  resolveAttachmentHref?: (attachment: CloudAttachmentRow) => string | undefined
  resolveAttachmentThumbUrl?: (attachment: CloudAttachmentRow) => string | undefined
  resolveAudioSrc?: (attachment: CloudAttachmentRow) => Promise<string | null> | string | undefined
  onTranscribeAudio?: (attachmentId: string, force?: boolean) => Promise<string | null>
  onPlayTts?: (text: string) => Promise<string | null>
  onReplyToMessage: (message: CloudChatRow) => void
  onToggleReaction: (reactionKey: string, messageId: string) => void | Promise<void>
  renderMarkdown?: CloudChatMessageRowProps['renderMarkdown']

  pendingApprovals: CloudPendingApprovalRow[]
  onRespondApproval: (
    requestId: string,
    action: CloudToolApprovalAction,
    reason?: string
  ) => void | Promise<void>
  subagentRuns: CloudSubagentRunRow[]
  runningSubagentCount: number
  onCancelSubtask: (runId: string) => void | Promise<void>
  onOpenSubtasksPanel: () => void

  draft: string
  onDraftChange: (value: string) => void
  onSend: () => void
  onStopReply: () => void
  pendingAttachments: CloudAttachmentRow[]
  uploadingAttachments: boolean
  onSelectFiles: (files: File[]) => void | Promise<void>
  onRemoveAttachment: (attachmentId: string) => void
  replyTo: CloudReplyQuote | null
  onClearReplyTo: () => void
  onRecordVoice: (file: File, durationSec?: number) => void | Promise<void>
  composerExtraActions?: React.ReactNode
  composerClassName?: string
  composerShowIcons?: boolean
  composerStopButtonVariant?: 'ghost' | 'secondary'
  composerShortcutClassName?: string
  composerStatusClassName?: string
  approvalsBarClassName?: string
  sectionClassName?: string
}

/**
 * 桌面端 CloudView 与云端 Web 共用的核心聊天栏（角色移动端栏 + 陪伴极简顶栏 / 会话控制栏 +
 * 粘底滚动对话流 + 审批/子任务条 + 输入合成器）。
 */
export const CloudChatPane: React.FC<CloudChatPaneProps> = ({
  language,
  activeRoleId,
  activeRoles,
  archivedRoles,
  activeRoleSummary,
  alwaysShowMobileRoleBar = false,
  onSelectRole,
  onCreateRole,
  onEditRole,
  isCompanionMode,
  companionSplitReplies,
  showCompanionTech,
  onToggleCompanionTech,
  sessionStatus,
  sessionStatusLoading,
  canStopReply,
  agentStatus,
  agentStatusText,
  onRefreshSessionStatus,
  onCompactSession,
  onChangeThinking,
  onExportMarkdown,
  onSearchHistory,
  transcriptRef,
  messages,
  initialized = true,
  loadingHistory = false,
  historyError = null,
  onRetryHistory,
  earliestHistoryIndex,
  loadingEarlierHistory,
  onLoadEarlierHistory,
  awaySummary,
  emptyTitleFallback,
  canRewind,
  withSeconds = false,
  reactionsByMessage,
  voiceEnabled,
  onRetryLast,
  onEditResendLast,
  onOpenAttachment,
  resolveAttachmentHref,
  resolveAttachmentThumbUrl,
  resolveAudioSrc,
  onTranscribeAudio,
  onPlayTts,
  onReplyToMessage,
  onToggleReaction,
  renderMarkdown,
  pendingApprovals,
  onRespondApproval,
  subagentRuns,
  runningSubagentCount,
  onCancelSubtask,
  onOpenSubtasksPanel,
  draft,
  onDraftChange,
  onSend,
  onStopReply,
  pendingAttachments,
  uploadingAttachments,
  onSelectFiles,
  onRemoveAttachment,
  replyTo,
  onClearReplyTo,
  onRecordVoice,
  composerExtraActions,
  composerClassName,
  composerShowIcons = false,
  composerStopButtonVariant = 'secondary',
  composerShortcutClassName,
  composerStatusClassName,
  approvalsBarClassName = 'flex flex-shrink-0 flex-col gap-2 border-t border-rule-divide bg-surface px-4 py-2',
  sectionClassName = 'flex min-h-0 min-w-0 flex-1 flex-col',
}) => {
  const roleLabel = activeRoleSummary?.name || 'CLOUD'

  const renderedMessages = useMemo(() => {
    if (!initialized || messages.length === 0) return null
    let lastUserIndex = -1
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') {
        lastUserIndex = i
        break
      }
    }
    const canRewindNow = canRewind && lastUserIndex >= 0
    return messages.map((message, index) => {
      const isLastUser = index === lastUserIndex
      const isLastMessage = index === messages.length - 1
      return (
        <CloudChatMessageRow
          key={`${activeRoleId}:${message.id}`}
          roleId={activeRoleId}
          message={message}
          language={language}
          assistantLabel={roleLabel}
          companionMode={isCompanionMode}
          splitReplies={companionSplitReplies}
          hideTraces={isCompanionMode && !showCompanionTech}
          canEdit={canRewindNow && isLastUser}
          canRetry={canRewindNow && isLastMessage}
          withSeconds={withSeconds}
          onRetry={canRewindNow && isLastMessage ? onRetryLast : undefined}
          onEditResend={canRewindNow && isLastUser ? onEditResendLast : undefined}
          onOpenAttachment={onOpenAttachment}
          resolveAttachmentHref={resolveAttachmentHref}
          resolveAttachmentThumbUrl={resolveAttachmentThumbUrl}
          resolveAudioSrc={resolveAudioSrc}
          onTranscribeAudio={onTranscribeAudio}
          reactions={reactionsByMessage[message.id]}
          voiceEnabled={voiceEnabled}
          onPlayTts={onPlayTts}
          onReplyToMessage={onReplyToMessage}
          onToggleReaction={onToggleReaction}
          renderMarkdown={renderMarkdown}
        />
      )
    })
  }, [
    initialized,
    messages,
    activeRoleId,
    canRewind,
    roleLabel,
    isCompanionMode,
    companionSplitReplies,
    showCompanionTech,
    language,
    withSeconds,
    onRetryLast,
    onEditResendLast,
    onOpenAttachment,
    resolveAttachmentHref,
    resolveAttachmentThumbUrl,
    resolveAudioSrc,
    onTranscribeAudio,
    reactionsByMessage,
    voiceEnabled,
    onPlayTts,
    onReplyToMessage,
    onToggleReaction,
    renderMarkdown,
  ])

  return (
    <section className={sectionClassName}>
      <CloudRoleMobileBar
        roles={activeRoles}
        archivedRoles={archivedRoles}
        activeRoleId={activeRoleId}
        language={language}
        alwaysVisible={alwaysShowMobileRoleBar}
        onSelectRole={onSelectRole}
        onCreateRole={onCreateRole}
        onEditRole={onEditRole}
      />
      {isCompanionMode && !showCompanionTech ? (
        <div className="flex items-center justify-between gap-2 border-b border-rule-hairline bg-panel px-4 py-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate type-label text-ink">{roleLabel}</span>
              <span className="rounded-sm border border-accent bg-sunken px-1 type-caption text-accent">
                {translate(language, 'cloudRolesCompanionBadge')}
              </span>
              {canStopReply && (
                <span className="type-caption text-ink-muted">
                  {translate(language, 'cloudRolesCompanionTyping')}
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
            onClick={() => onToggleCompanionTech(true)}
          >
            {translate(language, 'cloudRolesShowTechDetails')}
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
                onClick={() => onToggleCompanionTech(false)}
              >
                {translate(language, 'cloudRolesHideTechDetails')}
              </Button>
            </div>
          )}
          <CloudSessionControls
            key={`controls:${activeRoleId}`}
            status={sessionStatus}
            loading={sessionStatusLoading}
            busy={canStopReply}
            language={language}
            assistantLabel={roleLabel}
            onRefresh={onRefreshSessionStatus}
            onCompact={onCompactSession}
            onChangeThinking={onChangeThinking}
            onExportMarkdown={onExportMarkdown}
            onSearchHistory={onSearchHistory}
          />
        </>
      )}

      <StreamingTranscript
        key={`transcript:${activeRoleId}`}
        ref={transcriptRef}
        messageCount={messages.length}
        tailKey={messages[messages.length - 1]?.id ?? null}
        scrollToBottomLabel={translate(language, 'scrollToBottom')}
        newMessagesLabel={(count) => translate(language, 'newMessages', { count })}
      >
        {earliestHistoryIndex !== null && earliestHistoryIndex > 0 && (
          <div className="flex justify-center py-1">
            <Button
              variant="secondary"
              size="sm"
              disabled={loadingEarlierHistory}
              onClick={() => void onLoadEarlierHistory()}
            >
              {loadingEarlierHistory
                ? translate(language, 'cloudHistoryLoading')
                : translate(language, 'cloudHistoryLoadEarlier', { count: earliestHistoryIndex })}
            </Button>
          </div>
        )}
        {awaySummary?.text && activeRoleId === CLOUD_DEFAULT_ROLE_ID && (
          <div role="status" className="rounded border border-rule-divide bg-panel px-3 py-2">
            <p className="m-0 type-label text-ink">
              {translate(language, 'cloudAwaySummaryTitle')}
            </p>
            <p className="m-0 mt-0.5 whitespace-pre-wrap type-caption text-ink-muted">
              {awaySummary.text}
            </p>
          </div>
        )}
        {!initialized || loadingHistory ? (
          <div className="flex flex-1 items-center justify-center gap-2 py-12 type-caption text-ink-muted">
            <Spinner size={15} />
            <span>{translate(language, 'cloudRolesLoadingHistory')}</span>
          </div>
        ) : historyError && messages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12">
            <Caption className="text-danger">{historyError}</Caption>
            {onRetryHistory && (
              <Button variant="secondary" size="sm" onClick={onRetryHistory}>
                <RefreshCw size={12} aria-hidden="true" />
                {translate(language, 'cloudHistoryRetry')}
              </Button>
            )}
          </div>
        ) : messages.length === 0 ? (
          <EmptyState
            icon={Cloud}
            title={activeRoleSummary?.name || emptyTitleFallback}
            description={activeRoleSummary?.description || translate(language, 'cloudSessionEmpty')}
          />
        ) : (
          renderedMessages
        )}
      </StreamingTranscript>

      {(pendingApprovals.length > 0 || runningSubagentCount > 0) && (
        <div className={approvalsBarClassName}>
          {pendingApprovals.map((approval) => (
            <CloudApprovalCard
              key={approval.requestId}
              approval={approval}
              roles={activeRoles}
              language={language}
              onRespond={onRespondApproval}
            />
          ))}
          <CloudSubtaskStrip
            runs={subagentRuns}
            language={language}
            onCancel={onCancelSubtask}
            onOpenPanel={onOpenSubtasksPanel}
          />
        </div>
      )}

      <CloudChatComposer
        className={composerClassName}
        value={draft}
        onChange={onDraftChange}
        onSend={onSend}
        canStopReply={canStopReply}
        onStopReply={onStopReply}
        agentStatus={agentStatus}
        agentStatusText={agentStatusText}
        attachments={pendingAttachments}
        resolveAttachmentThumbUrl={resolveAttachmentThumbUrl}
        uploadingAttachments={uploadingAttachments}
        onSelectFiles={onSelectFiles}
        onRemoveAttachment={onRemoveAttachment}
        replyTo={replyTo}
        onClearReplyTo={onClearReplyTo}
        onRecordVoice={onRecordVoice}
        extraActions={composerExtraActions}
        language={language}
        showIcons={composerShowIcons}
        stopButtonVariant={composerStopButtonVariant}
        shortcutClassName={composerShortcutClassName}
        statusClassName={composerStatusClassName}
      />
    </section>
  )
}
