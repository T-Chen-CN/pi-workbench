import React, { useEffect, useRef, useState } from 'react'
import { Heart, Play, Reply, Smile, Sparkles, Square, ThumbsUp, Volume2 } from 'lucide-react'
import { translate, type Language } from '@pi-workbench/i18n'
import { Button, Caption, Spinner } from '@pi-workbench/ui'
import { stripCompanionSplitMarkers, type CloudAttachmentRow } from './types'

export const CLOUD_REACTION_OPTIONS = [
  { key: 'heart', icon: Heart, labelZh: '喜欢', labelEn: 'Like' },
  { key: 'thumbs-up', icon: ThumbsUp, labelZh: '赞同', labelEn: 'Agree' },
  { key: 'sparkles', icon: Sparkles, labelZh: '有共鸣', labelEn: 'Resonate' },
  { key: 'smile', icon: Smile, labelZh: '微笑', labelEn: 'Smile' },
] as const

export interface CloudAudioBubbleProps {
  attachment: CloudAttachmentRow
  language?: Language
  resolveAudioSrc: (attachment: CloudAttachmentRow) => Promise<string | null> | string | undefined
}

/** 微信式语音条气泡：点击播放/停止，支持展开查看 STT 转写文字 */
export const CloudAudioBubble: React.FC<CloudAudioBubbleProps> = ({
  attachment,
  language = 'zh',
  resolveAudioSrc,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [loading, setLoading] = useState(false)
  const [showTranscript, setShowTranscript] = useState(Boolean(attachment.transcript))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause()
        audioRef.current = null
      }
    }
  }, [])

  const togglePlay = async () => {
    if (playing && audioRef.current) {
      audioRef.current.pause()
      audioRef.current.currentTime = 0
      setPlaying(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const src = await Promise.resolve(resolveAudioSrc(attachment))
      if (!src) {
        setError(translate(language, 'cloudVoiceUnsupported'))
        return
      }
      if (!audioRef.current) {
        const audio = new Audio(src)
        audio.onended = () => setPlaying(false)
        audio.onerror = () => {
          setPlaying(false)
          setError(translate(language, 'cloudVoiceUnsupported'))
        }
        audioRef.current = audio
      } else if (audioRef.current.src !== src) {
        audioRef.current.src = src
      }
      await audioRef.current.play()
      setPlaying(true)
    } catch {
      setPlaying(false)
      setError(translate(language, 'cloudVoiceUnsupported'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="inline-flex items-center gap-2 rounded border border-rule-divide bg-surface px-2.5 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={loading}
          onClick={() => void togglePlay()}
          aria-label={playing ? translate(language, 'cloudVoiceStopRecord') : translate(language, 'cloudVoicePlayReply')}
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
        {attachment.transcript && (
          <button
            type="button"
            className="type-caption text-ink-muted hover:text-ink"
            onClick={() => setShowTranscript((v) => !v)}
          >
            {showTranscript ? '−' : '+'}
          </button>
        )}
      </div>
      {showTranscript && attachment.transcript && (
        <Caption className="border-l-2 border-rule-control pl-2 text-ink-muted">
          {attachment.transcript}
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
  onPlayTts?: (text: string) => Promise<string | null>
  onReplyTo?: () => void
  onToggleReaction?: (reactionKey: string) => void | Promise<void>
}

/** 气泡轻量交互栏：按需 TTS 朗读 + 引用回复 + Lucide 图标反应 */
export const CloudMessageActionBar: React.FC<CloudMessageActionBarProps> = ({
  text,
  language = 'zh',
  reactions = [],
  voiceEnabled = false,
  onPlayTts,
  onReplyTo,
  onToggleReaction,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [ttsState, setTtsState] = useState<'idle' | 'loading' | 'playing'>('idle')

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause()
        audioRef.current = null
      }
    }
  }, [])

  const handleTts = async () => {
    if (!onPlayTts) return
    if (ttsState === 'playing' && audioRef.current) {
      audioRef.current.pause()
      audioRef.current.currentTime = 0
      setTtsState('idle')
      return
    }
    setTtsState('loading')
    try {
      const src = await onPlayTts(stripCompanionSplitMarkers(text, false, '\n'))
      if (!src) {
        setTtsState('idle')
        return
      }
      if (!audioRef.current) {
        const audio = new Audio(src)
        audio.onended = () => setTtsState('idle')
        audio.onerror = () => setTtsState('idle')
        audioRef.current = audio
      } else {
        audioRef.current.src = src
      }
      await audioRef.current.play()
      setTtsState('playing')
    } catch {
      setTtsState('idle')
    }
  }

  if (!voiceEnabled && !onReplyTo && !onToggleReaction) return null

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {voiceEnabled && onPlayTts && text.trim() && (
        <button
          type="button"
          onClick={() => void handleTts()}
          className="inline-flex items-center gap-1 rounded-sm border border-rule-hairline bg-surface px-1.5 py-0.5 type-caption text-ink-muted hover:border-rule-control hover:text-ink"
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
          onClick={onReplyTo}
          className="inline-flex items-center gap-1 rounded-sm border border-rule-hairline bg-surface px-1.5 py-0.5 type-caption text-ink-muted hover:border-rule-control hover:text-ink"
          aria-label={language === 'zh' ? '引用回复' : 'Reply'}
          title={language === 'zh' ? '引用回复' : 'Reply'}
        >
          <Reply size={11} aria-hidden="true" />
        </button>
      )}
      {onToggleReaction &&
        CLOUD_REACTION_OPTIONS.map((opt) => {
          const Icon = opt.icon
          const active = reactions.includes(opt.key)
          const label = language === 'zh' ? opt.labelZh : opt.labelEn
          return (
            <button
              key={opt.key}
              type="button"
              onClick={() => void onToggleReaction(opt.key)}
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
  )
}
