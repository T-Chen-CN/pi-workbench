import React, { useEffect, useState } from 'react'
import {
  Bookmark,
  FileText,
  Heart,
  Play,
  RefreshCw,
  Reply,
  Smile,
  Sparkles,
  Square,
  ThumbsUp,
  Volume2,
} from 'lucide-react'
import { translate, type Language } from '@pi-workbench/i18n'
import { Button, Caption, Spinner } from '@pi-workbench/ui'
import { cloudAudioPlayer } from './cloudAudioPlayer'
import { stripCompanionSplitMarkers, type CloudAttachmentRow } from './types'

export const CLOUD_REACTION_OPTIONS = [
  { key: 'heart', icon: Heart, labelZh: '喜欢', labelEn: 'Like' },
  { key: 'thumbs-up', icon: ThumbsUp, labelZh: '赞同', labelEn: 'Agree' },
  { key: 'sparkles', icon: Sparkles, labelZh: '有共鸣', labelEn: 'Resonate' },
  { key: 'smile', icon: Smile, labelZh: '微笑', labelEn: 'Smile' },
  { key: 'bookmark', icon: Bookmark, labelZh: '收藏', labelEn: 'Bookmark' },
] as const

export interface CloudAudioBubbleProps {
  attachment: CloudAttachmentRow
  language?: Language
  resolveAudioSrc: (attachment: CloudAttachmentRow) => Promise<string | null> | string | undefined
  /** 手动转写或重新转写音频附件（决策 #10） */
  onTranscribe?: (attachmentId: string, force?: boolean) => Promise<string | null>
}

/** 微信式语音条气泡：经由全局单实例协调器播放/停止，支持手动转写/重转与展开文字 */
export const CloudAudioBubble: React.FC<CloudAudioBubbleProps> = ({
  attachment,
  language = 'zh',
  resolveAudioSrc,
  onTranscribe,
}) => {
  const playerId = `audio:${attachment.id}`
  const [playerSnap, setPlayerSnap] = useState(() => cloudAudioPlayer.getSnapshot())
  const [localTranscript, setLocalTranscript] = useState<string>(attachment.transcript ?? '')
  const [showTranscript, setShowTranscript] = useState(Boolean(attachment.transcript))
  const [transcribing, setTranscribing] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)

  useEffect(() => {
    if (attachment.transcript) {
      setLocalTranscript(attachment.transcript)
    }
  }, [attachment.transcript])

  useEffect(() => {
    const unsub = cloudAudioPlayer.subscribe(setPlayerSnap)
    return () => {
      unsub()
      cloudAudioPlayer.stop(playerId)
    }
  }, [playerId])

  const playing = playerSnap.playingId === playerId
  const loading = playerSnap.loadingId === playerId
  const error =
    localError ||
    (playerSnap.errorId === playerId
      ? translate(language, 'cloudVoicePlayFailed')
      : null)

  const togglePlay = async () => {
    setLocalError(null)
    const outcome = await cloudAudioPlayer.togglePlay(
      playerId,
      async () => {
        const src = await Promise.resolve(resolveAudioSrc(attachment))
        if (!src) throw new Error(translate(language, 'cloudVoicePlayFailed'))
        return src
      },
      { cacheKey: playerId }
    )
    if (!outcome.ok && outcome.error) {
      setLocalError(translate(language, 'cloudVoicePlayFailed'))
    }
  }

  const handleTranscribe = async () => {
    if (!onTranscribe || transcribing) return
    setTranscribing(true)
    setLocalError(null)
    try {
      const hasExisting = localTranscript.trim().length > 0
      const text = await onTranscribe(attachment.id, hasExisting)
      if (typeof text === 'string' && text.trim()) {
        setLocalTranscript(text.trim())
        setShowTranscript(true)
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : translate(language, 'cloudVoiceUnsupported'))
    } finally {
      setTranscribing(false)
    }
  }

  const hasTranscript = localTranscript.trim().length > 0

  return (
    <div className="flex flex-col gap-1">
      <div className="inline-flex flex-wrap items-center gap-2 rounded border border-rule-divide bg-surface px-2.5 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={loading}
          onClick={() => void togglePlay()}
          aria-label={
            playing
              ? translate(language, 'cloudVoiceStopRecord')
              : translate(language, 'cloudVoicePlayReply')
          }
        >
          {loading ? (
            <Spinner size={12} />
          ) : playing ? (
            <Square size={12} aria-hidden="true" />
          ) : (
            <Play size={12} aria-hidden="true" />
          )}
          <Volume2 size={12} aria-hidden="true" />
          <span className="type-caption text-ink">
            {attachment.durationSec ? `${Math.round(attachment.durationSec)}″` : attachment.filename}
          </span>
        </Button>
        {onTranscribe && (
          <button
            type="button"
            disabled={transcribing}
            onClick={() => void handleTranscribe()}
            className="inline-flex items-center gap-1 rounded-sm border border-rule-hairline bg-raised px-1.5 py-0.5 type-caption text-ink-muted hover:border-rule-control hover:text-ink disabled:opacity-50"
            title={
              hasTranscript
                ? translate(language, 'cloudVoiceRetranscribe')
                : translate(language, 'cloudVoiceTranscribe')
            }
          >
            {transcribing ? (
              <Spinner size={10} />
            ) : hasTranscript ? (
              <RefreshCw size={10} aria-hidden="true" />
            ) : (
              <FileText size={10} aria-hidden="true" />
            )}
            <span>
              {transcribing
                ? translate(language, 'cloudVoiceTranscribing')
                : hasTranscript
                  ? translate(language, 'cloudVoiceRetranscribe')
                  : translate(language, 'cloudVoiceTranscribe')}
            </span>
          </button>
        )}
        {hasTranscript && (
          <button
            type="button"
            className="type-caption text-ink-muted hover:text-ink"
            onClick={() => setShowTranscript((v) => !v)}
          >
            {showTranscript ? '−' : '+'}
          </button>
        )}
      </div>
      {showTranscript && hasTranscript && (
        <Caption className="border-l-2 border-rule-control pl-2 text-ink-muted">
          {localTranscript}
        </Caption>
      )}
      {error && <Caption className="text-danger">{error}</Caption>}
    </div>
  )
}

export interface CloudMessageActionBarProps {
  messageId: string
  text: string
  language?: Language
  reactions?: readonly string[]
  voiceEnabled?: boolean
  /** 结合角色语音配置的 TTS 缓存键（配置变更后自动失效旧缓存） */
  ttsCacheKey?: string
  onPlayTts?: (text: string) => Promise<string | null>
  onReplyTo?: (messageId: string) => void
  onToggleReaction?: (reactionKey: string, messageId: string) => void | Promise<void>
}

/** 气泡轻量交互栏：统一音频协调器按需 TTS 朗读 + 引用回复 + Lucide 图标反应 */
export const CloudMessageActionBar: React.FC<CloudMessageActionBarProps> = React.memo(
  function CloudMessageActionBar({
    messageId,
    text,
    language = 'zh',
    reactions = [],
    voiceEnabled = false,
    ttsCacheKey,
    onPlayTts,
    onReplyTo,
    onToggleReaction,
  }) {
    const playerId = `tts:${messageId}`
    const [playerSnap, setPlayerSnap] = useState(() => cloudAudioPlayer.getSnapshot())
    const [ttsError, setTtsError] = useState<string | null>(null)

    useEffect(() => {
      const unsub = cloudAudioPlayer.subscribe(setPlayerSnap)
      return () => {
        unsub()
        cloudAudioPlayer.stop(playerId)
      }
    }, [playerId])

    const ttsState: 'idle' | 'loading' | 'playing' =
      playerSnap.loadingId === playerId
        ? 'loading'
        : playerSnap.playingId === playerId
          ? 'playing'
          : 'idle'

    const handleTts = async () => {
      if (!onPlayTts || ttsState === 'loading') return
      setTtsError(null)
      const cleanedText = stripCompanionSplitMarkers(text, false, '\n')
      const outcome = await cloudAudioPlayer.togglePlay(
        playerId,
        async () => {
          const src = await onPlayTts(cleanedText)
          if (!src) throw new Error(translate(language, 'cloudVoicePlayFailed'))
          return src
        },
        { cacheKey: ttsCacheKey ? `${ttsCacheKey}:${cleanedText.slice(0, 120)}` : undefined }
      )
      if (!outcome.ok && outcome.error) {
        setTtsError(translate(language, 'cloudVoicePlayFailed'))
      }
    }

    if (!voiceEnabled && !onReplyTo && !onToggleReaction) return null

    const replyLabel = translate(language, 'cloudReplyToMessage')

    return (
      <div className="mt-1 flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1">
          {voiceEnabled && onPlayTts && text.trim() && (
            <button
              type="button"
              disabled={ttsState === 'loading'}
              onClick={() => void handleTts()}
              className="inline-flex items-center gap-1 rounded-sm border border-rule-hairline bg-surface px-1.5 py-0.5 type-caption text-ink-muted hover:border-rule-control hover:text-ink disabled:opacity-50"
              aria-label={translate(language, 'cloudVoicePlayReply')}
              title={translate(language, 'cloudVoicePlayReply')}
            >
              {ttsState === 'loading' ? (
                <Spinner size={11} />
              ) : ttsState === 'playing' ? (
                <Square size={11} aria-hidden="true" />
              ) : (
                <Volume2 size={11} aria-hidden="true" />
              )}
              <span>
                {ttsState === 'loading'
                  ? translate(language, 'cloudVoiceGenerating')
                  : translate(language, 'cloudVoicePlayReply')}
              </span>
            </button>
          )}
          {onReplyTo && (
            <button
              type="button"
              onClick={() => onReplyTo(messageId)}
              className="inline-flex items-center gap-1 rounded-sm border border-rule-hairline bg-surface px-1.5 py-0.5 type-caption text-ink-muted hover:border-rule-control hover:text-ink"
              aria-label={replyLabel}
              title={replyLabel}
            >
              <Reply size={11} aria-hidden="true" />
            </button>
          )}
          {onToggleReaction &&
            CLOUD_REACTION_OPTIONS.map((opt) => {
              const Icon = opt.icon
              const active = reactions.includes(opt.key)
              const label =
                opt.key === 'bookmark'
                  ? translate(language, 'cloudReactionBookmark')
                  : language === 'zh'
                    ? opt.labelZh
                    : opt.labelEn
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => void onToggleReaction(opt.key, messageId)}
                  aria-pressed={active}
                  aria-label={label}
                  title={label}
                  className={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 type-caption transition-colors ${
                    active
                      ? 'border-accent bg-sunken text-accent'
                      : 'border-rule-hairline bg-surface text-ink-muted hover:border-rule-control hover:text-ink'
                  }`}
                >
                  <Icon size={11} aria-hidden="true" />
                </button>
              )
            })}
        </div>
        {(ttsError || playerSnap.errorId === playerId) && (
          <Caption className="text-danger">
            {ttsError || translate(language, 'cloudVoicePlayFailed')}
          </Caption>
        )}
      </div>
    )
  }
)
