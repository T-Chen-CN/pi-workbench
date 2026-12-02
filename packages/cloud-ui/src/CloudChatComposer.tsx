import React, { useEffect, useRef, useState } from 'react'
import { FileText, Image as ImageIcon, Mic, Paperclip, Reply, Send, Square, Volume2, X } from 'lucide-react'
import { translate, type Language } from '@pi-workbench/i18n'
import { Button, Caption, Spinner, Textarea } from '@pi-workbench/ui'
import type { CloudAgentStatusName, CloudAttachmentRow } from './types'

export const CLOUD_ATTACHMENT_ACCEPT =
  'image/png,image/jpeg,image/webp,image/gif,audio/webm,audio/mp4,audio/mpeg,audio/ogg,audio/wav,.m4a,.pdf,.docx,.xlsx,.pptx,.odt,.ods,.odp,.epub,.md,.txt,.json,.csv'

const MAX_RECORDING_SECONDS = 60

function pickRecorderMimeType(): { mimeType: string; ext: string } {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return { mimeType: 'audio/webm', ext: 'webm' }
  }
  const candidates: Array<{ mimeType: string; ext: string }> = [
    { mimeType: 'audio/webm;codecs=opus', ext: 'webm' },
    { mimeType: 'audio/webm', ext: 'webm' },
    { mimeType: 'audio/mp4', ext: 'm4a' },
    { mimeType: 'audio/ogg;codecs=opus', ext: 'ogg' },
    { mimeType: 'audio/ogg', ext: 'ogg' },
  ]
  for (const item of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(item.mimeType)) return item
    } catch {
      // ignore
    }
  }
  return { mimeType: 'audio/webm', ext: 'webm' }
}

export interface CloudReplyQuote {
  id: string
  senderLabel: string
  preview: string
}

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
  /** 可选引用回复预览条（Phase 4） */
  replyTo?: CloudReplyQuote | null
  onClearReplyTo?: () => void
  /** 可选微信式录音回调（传入合成好的音频 File 与录得秒数，默认走附件上传链路） */
  onRecordVoice?: (file: File, durationSec?: number) => void | Promise<void>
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
 * 内置 Enter 发送 / Shift+Enter 换行 / IME 组合态保护 + 图片/文档/语音附件选择、拖拽上传、剪贴板粘贴、录音与引用回复。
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
  replyTo = null,
  onClearReplyTo,
  onRecordVoice,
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

  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const cancelRecordRef = useRef(false)
  const recordStartedAtRef = useRef(0)
  const recordTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const [recording, setRecording] = useState(false)
  const [recordSeconds, setRecordSeconds] = useState(0)
  const [recordError, setRecordError] = useState<string | null>(null)
  const [draggingFiles, setDraggingFiles] = useState(false)

  const cleanupRecording = () => {
    if (recordTimerRef.current) {
      clearInterval(recordTimerRef.current)
      recordTimerRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop()
        } catch {
          // ignore
        }
      }
      streamRef.current = null
    }
    recorderRef.current = null
    chunksRef.current = []
    recordStartedAtRef.current = 0
    setRecording(false)
    setRecordSeconds(0)
  }

  useEffect(() => {
    return () => {
      cancelRecordRef.current = true
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop()
        } catch {
          // ignore
        }
      }
      cleanupRecording()
    }
  }, [])

  const startRecording = async () => {
    if (!onRecordVoice || recording || uploadingAttachments) return
    setRecordError(null)
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setRecordError(translate(language, 'cloudVoiceUnsupported'))
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const picked = pickRecorderMimeType()
      let recorder: MediaRecorder
      try {
        recorder = new MediaRecorder(stream, { mimeType: picked.mimeType })
      } catch {
        recorder = new MediaRecorder(stream)
      }
      streamRef.current = stream
      recorderRef.current = recorder
      chunksRef.current = []
      cancelRecordRef.current = false
      const startedAt = Date.now()
      recordStartedAtRef.current = startedAt

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data)
        }
      }
      recorder.onstop = () => {
        const wasCanceled = cancelRecordRef.current
        const durationSec = Math.max(
          1,
          Math.min(MAX_RECORDING_SECONDS, Math.round((Date.now() - recordStartedAtRef.current) / 1000))
        )
        const mime = (recorder.mimeType || picked.mimeType).split(';')[0] || 'audio/webm'
        const blob = new Blob(chunksRef.current, { type: mime })
        cleanupRecording()
        if (!wasCanceled && blob.size > 0) {
          const ext = mime.includes('mp4')
            ? 'm4a'
            : mime.includes('ogg')
              ? 'ogg'
              : mime.includes('mpeg')
                ? 'mp3'
                : 'webm'
          const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: mime })
          void Promise.resolve(onRecordVoice(file, durationSec))
        }
      }
      recorder.start(250)
      setRecording(true)
      setRecordSeconds(0)
      recordTimerRef.current = setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt) / 1000)
        setRecordSeconds(elapsed)
        if (elapsed >= MAX_RECORDING_SECONDS) {
          if (recorderRef.current && recorderRef.current.state !== 'inactive') {
            recorderRef.current.stop()
          }
        }
      }, 500)
    } catch (err) {
      cleanupRecording()
      const errName =
        err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : ''
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError' || errName === 'SecurityError') {
        setRecordError(translate(language, 'cloudVoiceMicDenied'))
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setRecordError(translate(language, 'cloudVoiceMicNotFound'))
      } else {
        setRecordError(translate(language, 'cloudVoiceUnsupported'))
      }
    }
  }

  const stopRecording = (cancel: boolean) => {
    cancelRecordRef.current = cancel
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop()
      } catch {
        cleanupRecording()
      }
    } else {
      cleanupRecording()
    }
  }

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

  const canSend = (value.trim().length > 0 || attachments.length > 0) && !uploadingAttachments && !recording

  return (
    <div
      className={`${className}${draggingFiles ? ' ring-1 ring-inset ring-accent' : ''}`}
      onDragOver={(event) => {
        if (!onSelectFiles) return
        if (event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes('Files')) {
          event.preventDefault()
          setDraggingFiles(true)
        }
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setDraggingFiles(false)
      }}
      onDrop={(event) => {
        setDraggingFiles(false)
        if (!onSelectFiles) return
        const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : []
        if (files.length > 0) {
          event.preventDefault()
          handleSelectFilesLocked(files)
        }
      }}
    >
      <div className={innerClassName}>
        {replyTo && (
          <div className="flex items-center gap-2 rounded border border-rule-divide bg-surface px-2.5 py-1">
            <Reply size={12} className="flex-shrink-0 text-accent" aria-hidden="true" />
            <Caption className="min-w-0 flex-1 truncate text-ink-muted">
              <span className="font-medium text-ink">{replyTo.senderLabel}</span>: {replyTo.preview}
            </Caption>
            {onClearReplyTo && (
              <button
                type="button"
                aria-label={translate(language, 'close')}
                onClick={onClearReplyTo}
                className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-hover hover:text-ink"
              >
                <X size={11} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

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
                  ) : att.kind === 'audio' ? (
                    <Volume2 size={12} className="flex-shrink-0 text-accent" aria-hidden="true" />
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
        {recordError && <Caption className="text-danger">{recordError}</Caption>}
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
          {onRecordVoice &&
            (recording ? (
              <div className="inline-flex items-center gap-1.5 rounded border border-accent bg-sunken px-2 py-0.5">
                <Caption className="text-accent">
                  {translate(language, 'cloudVoiceRecording', { seconds: recordSeconds })}
                </Caption>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => stopRecording(false)}
                >
                  <Square size={11} aria-hidden="true" />
                  {translate(language, 'cloudVoiceStopRecord')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => stopRecording(true)}
                >
                  {translate(language, 'cloudVoiceCancelRecord')}
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={uploadingAttachments}
                onClick={() => void startRecording()}
                aria-label={translate(language, 'cloudVoiceStartRecord')}
              >
                <Mic size={13} aria-hidden="true" />
                {translate(language, 'cloudVoiceStartRecord')}
              </Button>
            ))}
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
                disabled={uploadingAttachments || recording}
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
