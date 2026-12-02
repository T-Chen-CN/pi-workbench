import React, { useCallback, useState } from 'react'
import { FileText, Image as ImageIcon, PenLine, RotateCcw } from 'lucide-react'
import { translate, type Language } from '@pi-workbench/i18n'
import {
  Button,
  DataText,
  IconButton,
  StreamdownView,
  Textarea,
} from '@pi-workbench/ui'
import { CloudAudioBubble, CloudMessageActionBar } from './CloudMessageExtras'
import { CloudTraceSection } from './CloudTraceSection'
import { formatCloudTime } from './format'
import {
  splitCompanionBubbles,
  stripCompanionSplitMarkers,
  type CloudAttachmentRow,
  type CloudChatRow,
} from './types'

export interface CloudChatMessageRowProps {
  message: CloudChatRow
  roleId: string
  language: Language
  assistantLabel?: string
  companionMode?: boolean
  splitReplies?: boolean
  hideTraces?: boolean
  canRetry?: boolean
  canEdit?: boolean
  withSeconds?: boolean
  onRetry?: () => void
  onEditResend?: (nextText: string) => void
  /** 桌面端传入按钮点击回调；Web 端传入 resolveAttachmentHref 直接渲染链接 */
  onOpenAttachment?: (attachment: CloudAttachmentRow) => void
  resolveAttachmentHref?: (attachment: CloudAttachmentRow) => string | undefined
  resolveAttachmentThumbUrl?: (attachment: CloudAttachmentRow) => string | undefined
  resolveAudioSrc?: (attachment: CloudAttachmentRow) => Promise<string | null> | string | undefined
  onTranscribeAudio?: (attachmentId: string, force?: boolean) => Promise<string | null>
  reactions?: readonly string[]
  voiceEnabled?: boolean
  onPlayTts?: (text: string) => Promise<string | null>
  onReplyToMessage?: (message: CloudChatRow) => void
  onToggleReaction?: (reactionKey: string, messageId: string) => void | Promise<void>
  /** 可选自定义 Markdown 渲染器（桌面端可注入 StreamingMarkdown，默认使用共享 StreamdownView） */
  renderMarkdown?: (props: {
    content: string
    isStreaming: boolean
    showCursor: boolean
    highlight: boolean
    language: Language
  }) => React.ReactNode
}

/**
 * 桌面端 CloudView 与云端 Web 共用的单条聊天消息行（支持陪伴气泡拆分、思考/工具轨迹、内联编辑重发、
 * 语音气泡转写、图片/文件附件、消息轻量反应与非流式历史行 content-visibility 渲染优化）。
 */
export const CloudChatMessageRow: React.FC<CloudChatMessageRowProps> = React.memo(
  function CloudChatMessageRow({
    message,
    roleId,
    language,
    assistantLabel = 'CLOUD',
    companionMode = false,
    splitReplies = false,
    hideTraces = false,
    canRetry,
    canEdit,
    withSeconds = false,
    onRetry,
    onEditResend,
    onOpenAttachment,
    resolveAttachmentHref,
    resolveAttachmentThumbUrl,
    resolveAudioSrc,
    onTranscribeAudio,
    reactions,
    voiceEnabled = false,
    onPlayTts,
    onReplyToMessage,
    onToggleReaction,
    renderMarkdown,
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

    const handleReplyAction = useCallback(() => {
      onReplyToMessage?.(message)
    }, [onReplyToMessage, message])

    const bubbles =
      companionMode && splitReplies && !isUser && message.text
        ? splitCompanionBubbles(message.text, Boolean(message.streaming))
        : null

    const renderMd = (content: string, isStreaming: boolean) => {
      const highlight = content.length <= 20_000
      if (renderMarkdown) {
        return renderMarkdown({
          content,
          isStreaming,
          showCursor: isStreaming,
          highlight,
          language,
        })
      }
      return (
        <StreamdownView
          content={content}
          isStreaming={isStreaming}
          showCursor={isStreaming}
          highlight={highlight}
          language={language}
        />
      )
    }

    return (
      <article
        style={
          !message.streaming
            ? { contentVisibility: 'auto', containIntrinsicSize: 'auto 120px' }
            : undefined
        }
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
          <span className="type-data">{formatCloudTime(message.at, withSeconds)}</span>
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
                  icon={PenLine}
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
                    {renderMd(segment, isTailStreaming)}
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
              {renderMd(
                stripCompanionSplitMarkers(message.text, Boolean(message.streaming), '\n\n'),
                Boolean(message.streaming)
              )}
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
                    onTranscribe={onTranscribeAudio}
                  />
                )
              }
              const thumbUrl = att.kind === 'image' ? resolveAttachmentThumbUrl?.(att) : undefined
              const iconNode = thumbUrl ? (
                <img
                  src={thumbUrl}
                  alt={att.filename}
                  loading="lazy"
                  className="h-5 w-5 flex-shrink-0 rounded-sm object-cover"
                />
              ) : att.kind === 'image' ? (
                <ImageIcon size={11} className="flex-shrink-0 text-accent" aria-hidden="true" />
              ) : (
                <FileText size={11} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
              )
              if (onOpenAttachment) {
                return (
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
                )
              }
              const href = resolveAttachmentHref?.(att)
              if (href) {
                return (
                  <a
                    key={att.id}
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex max-w-[240px] items-center gap-1.5 rounded border border-rule-divide bg-panel px-2 py-0.5 type-caption text-ink-muted hover:text-ink"
                  >
                    {iconNode}
                    <span className="truncate" title={att.filename}>
                      {att.filename}
                    </span>
                  </a>
                )
              }
              return (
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

        {!message.streaming && !editing && (!isUser || companionMode) && (
          <CloudMessageActionBar
            messageId={message.id}
            text={message.text}
            language={language}
            reactions={reactions}
            voiceEnabled={voiceEnabled && !isUser}
            ttsCacheKey={`tts:${roleId}:${message.id}`}
            onPlayTts={!isUser ? onPlayTts : undefined}
            onReplyTo={onReplyToMessage ? handleReplyAction : undefined}
            onToggleReaction={onToggleReaction}
          />
        )}

        {message.error && <DataText className="text-danger">{message.error}</DataText>}
      </article>
    )
  }
)
