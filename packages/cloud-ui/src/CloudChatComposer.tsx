import React, { useRef } from 'react'
import { FileText, Image as ImageIcon, Paperclip, Send, Square, X } from 'lucide-react'
import { translate, type Language } from '@pi-workbench/i18n'
import { Button, Caption, Spinner, Textarea } from '@pi-workbench/ui'
import type { CloudAgentStatusName, CloudAttachmentRow } from './types'

export const CLOUD_ATTACHMENT_ACCEPT =
  'image/png,image/jpeg,image/webp,image/gif,.pdf,.docx,.xlsx,.pptx,.odt,.ods,.odp,.epub,.md,.txt,.json,.csv'

export interface CloudChatComposerProps {
  value: string
  onChange: (value: string) => void
  onSend: () => void
  canStopReply: boolean
  onStopReply: () => void
  language?: Language
  agentStatus?: CloudAgentStatusName
  /** 可选覆盖状态文案；未传时根据 `agentStatus` 按 `language` 自动生成 */
  agentStatusText?: string
  /** 待发送的已上传附件列表 */
  attachments?: CloudAttachmentRow[]
  /** 可选图片缩略图解析器（Web 传同源 URL，桌面传主进程代理 DataURL） */
  resolveAttachmentThumbUrl?: (attachment: CloudAttachmentRow) => string | undefined
  uploadingAttachments?: boolean
  onSelectFiles?: (files: File[]) => void | Promise<void>
  onRemoveAttachment?: (attachmentId: string) => void
  extraActions?: React.ReactNode
  showIcons?: boolean
  stopButtonVariant?: 'ghost' | 'secondary'
  textareaAriaLabel?: string
  placeholder?: string
  shortcutHint?: string
  className?: string
  innerClassName?: string
  shortcutClassName?: string
  statusClassName?: string
}

/**
 * 桌面端 CloudView 与云端 Web 共用的多行消息输入区：
 * 内置 Enter 发送 / Shift+Enter 换行 / IME 组合态保护 + 图片/文档附件选择与剪贴板粘贴。
 */
export const CloudChatComposer: React.FC<CloudChatComposerProps> = ({
  value,
  onChange,
  onSend,
  canStopReply,
  onStopReply,
  language = 'zh',
  agentStatus = 'idle',
  agentStatusText,
  attachments = [],
  resolveAttachmentThumbUrl,
  uploadingAttachments = false,
  onSelectFiles,
  onRemoveAttachment,
  extraActions,
  showIcons = false,
  stopButtonVariant = 'secondary',
  textareaAriaLabel,
  placeholder,
  shortcutHint,
  className = 'flex-shrink-0 border-t border-rule-divide bg-panel',
  innerClassName = 'flex flex-col gap-2 px-4 py-3',
  shortcutClassName = 'text-ink-muted',
  statusClassName = 'ml-auto text-ink-muted',
}) => {
  const composingRef = useRef(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const pasteUploadLockRef = useRef(false)

  const handleSelectFilesLocked = (files: File[]) => {
    if (!onSelectFiles || files.length === 0) return
    if (uploadingAttachments || pasteUploadLockRef.current) return
    pasteUploadLockRef.current = true
    void Promise.resolve(onSelectFiles(files)).finally(() => {
      pasteUploadLockRef.current = false
    })
  }

  const resolvedStatus =
    agentStatusText !== undefined
      ? agentStatusText
      : agentStatus === 'thinking'
        ? translate(language, 'cloudAgentThinking')
        : agentStatus === 'replying'
          ? translate(language, 'cloudAgentReplying')
          : ''

  const canSend = (value.trim().length > 0 || attachments.length > 0) && !uploadingAttachments

  return (
    <div className={className}>
      <div className={innerClassName}>
        {attachments.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {attachments.map((att) => {
              const thumbUrl = att.kind === 'image' ? resolveAttachmentThumbUrl?.(att) : undefined
              return (
                <span
                  key={att.id}
                  className="inline-flex max-w-[220px] items-center gap-1.5 rounded border border-rule-divide bg-surface px-2 py-0.5 type-caption text-ink"
                >
                  {thumbUrl ? (
                    <img
                      src={thumbUrl}
                      alt={att.filename}
                      className="h-5 w-5 flex-shrink-0 rounded-sm object-cover"
                    />
                  ) : att.kind === 'image' ? (
                    <ImageIcon size={12} className="flex-shrink-0 text-accent" aria-hidden="true" />
                  ) : (
                    <FileText size={12} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
                  )}
                  <span className="truncate" title={att.filename}>
                    {att.filename}
                  </span>
                  {onRemoveAttachment && (
                    <button
                      type="button"
                      aria-label={translate(language, 'cloudRemoveAttachment')}
                      onClick={() => onRemoveAttachment(att.id)}
                      className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-hover hover:text-ink"
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </span>
              )
            })}
          </div>
        )}

        <Textarea
          aria-label={textareaAriaLabel ?? translate(language, 'cloudWebComposerAria')}
          value={value}
          rows={3}
          placeholder={placeholder ?? translate(language, 'cloudSendPlaceholder')}
          onChange={(event) => onChange(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onPaste={(event) => {
            if (!onSelectFiles) return
            const items = event.clipboardData?.files
            if (!items || items.length === 0) return
            const picked = Array.from(items)
            if (picked.length > 0) {
              event.preventDefault()
              handleSelectFilesLocked(picked)
            }
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !composingRef.current &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault()
              if (canSend) onSend()
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" disabled={!canSend} onClick={onSend}>
            {showIcons && <Send size={13} aria-hidden="true" />}
            {translate(language, 'cloudSend')}
          </Button>
          <Button
            variant={stopButtonVariant}
            size="sm"
            disabled={!canStopReply}
            onClick={onStopReply}
          >
            {showIcons && <Square size={13} aria-hidden="true" />}
            {translate(language, 'cloudStopReply')}
          </Button>
          {onSelectFiles && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={CLOUD_ATTACHMENT_ACCEPT}
                className="hidden"
                onChange={(event) => {
                  const files = event.target.files ? Array.from(event.target.files) : []
                  event.target.value = ''
                  if (files.length > 0) handleSelectFilesLocked(files)
                }}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={uploadingAttachments}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploadingAttachments ? (
                  <Spinner size={13} />
                ) : (
                  <Paperclip size={13} aria-hidden="true" />
                )}
                {uploadingAttachments
                  ? translate(language, 'cloudUploadingAttachment')
                  : translate(language, 'cloudAttachFiles')}
              </Button>
            </>
          )}
          {extraActions}
          <Caption className={shortcutClassName}>
            {shortcutHint ?? translate(language, 'cloudSendShortcutHint')}
          </Caption>
          {resolvedStatus && <Caption className={statusClassName}>{resolvedStatus}</Caption>}
        </div>
      </div>
    </div>
  )
}
