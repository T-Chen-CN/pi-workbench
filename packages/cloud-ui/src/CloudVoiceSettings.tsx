import React, { useEffect, useState } from 'react'
import { translate, type Language } from '@pi-workbench/i18n'
import { Button, Caption, Card, CardHeader, Field, Input, Spinner } from '@pi-workbench/ui'
import { cloudAudioPlayer } from './cloudAudioPlayer'
import type { CloudVoiceConfigView } from './types'

export interface CloudVoiceSavePayload {
  enabled: boolean
  baseUrl?: string | null
  sttModel: string
  ttsModel: string
  defaultVoice: string
  apiKey?: string | null
  clearApiKey?: boolean
  reuseCloudKey: boolean
}

export interface CloudVoiceSettingsProps {
  config: CloudVoiceConfigView | null
  loading?: boolean
  language?: Language
  onRefresh: () => Promise<void>
  onSave: (
    payload: CloudVoiceSavePayload
  ) => Promise<{ ok: boolean; config?: CloudVoiceConfigView; error?: string }>
}

export const CloudVoiceSettings: React.FC<CloudVoiceSettingsProps> = ({
  config,
  loading = false,
  language = 'zh',
  onRefresh,
  onSave,
}) => {
  const [enabled, setEnabled] = useState(false)
  const [baseUrl, setBaseUrl] = useState('')
  const [sttModel, setSttModel] = useState('whisper-1')
  const [ttsModel, setTtsModel] = useState('tts-1')
  const [defaultVoice, setDefaultVoice] = useState('alloy')
  const [reuseCloudKey, setReuseCloudKey] = useState(true)
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; tone: 'info' | 'error' } | null>(null)

  useEffect(() => {
    if (!config) return
    setEnabled(config.enabled)
    setBaseUrl(config.baseUrl ?? '')
    setSttModel(config.sttModel || 'whisper-1')
    setTtsModel(config.ttsModel || 'tts-1')
    setDefaultVoice(config.defaultVoice || 'alloy')
    setReuseCloudKey(config.reuseCloudKey !== false)
    setApiKey('')
  }, [config])

  const submitVoiceConfig = async (clearApiKey = false) => {
    if (saving) return
    setSaving(true)
    setFeedback(null)
    try {
      const res = await onSave({
        enabled,
        baseUrl: baseUrl.trim() || null,
        sttModel: sttModel.trim() || 'whisper-1',
        ttsModel: ttsModel.trim() || 'tts-1',
        defaultVoice: defaultVoice.trim() || 'alloy',
        reuseCloudKey,
        ...(clearApiKey
          ? { clearApiKey: true }
          : apiKey.trim()
            ? { apiKey: apiKey.trim() }
            : {}),
      })
      if (res.ok) {
        setApiKey('')
        cloudAudioPlayer.clearCache('tts:')
        setFeedback({
          text: translate(language, clearApiKey ? 'cloudVoiceClearApiKeyDone' : 'cloudSaved'),
          tone: 'info',
        })
      } else if (res.error) {
        setFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader
        title={translate(language, 'cloudVoiceSettingsTitle')}
        action={
          <Button variant="ghost" size="sm" disabled={loading} onClick={() => void onRefresh()}>
            {loading ? <Spinner size={12} /> : translate(language, 'cloudRefresh')}
          </Button>
        }
      />
      <div className="mt-3 flex flex-col gap-3">
        <label className="flex cursor-pointer items-center gap-2 type-label text-ink">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span>{translate(language, 'cloudVoiceProviderEnabled')}</span>
        </label>

        <Field label={translate(language, 'cloudVoiceBaseUrl')} htmlFor="cloud-voice-base-url">
          <Input
            id="cloud-voice-base-url"
            value={baseUrl}
            placeholder="https://api.openai.com/v1"
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </Field>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label={translate(language, 'cloudVoiceSttModel')} htmlFor="cloud-voice-stt">
            <Input
              id="cloud-voice-stt"
              value={sttModel}
              onChange={(event) => setSttModel(event.target.value)}
            />
          </Field>
          <Field label={translate(language, 'cloudVoiceTtsModel')} htmlFor="cloud-voice-tts">
            <Input
              id="cloud-voice-tts"
              value={ttsModel}
              onChange={(event) => setTtsModel(event.target.value)}
            />
          </Field>
          <Field label={translate(language, 'cloudVoiceDefaultVoice')} htmlFor="cloud-voice-id">
            <Input
              id="cloud-voice-id"
              value={defaultVoice}
              onChange={(event) => setDefaultVoice(event.target.value)}
            />
          </Field>
        </div>

        <label className="flex cursor-pointer items-center gap-2 type-caption text-ink-muted">
          <input
            type="checkbox"
            checked={reuseCloudKey}
            onChange={(event) => setReuseCloudKey(event.target.checked)}
          />
          <span>{translate(language, 'cloudVoiceReuseCloudKeyHint')}</span>
        </label>

        <Field
          label={`${translate(language, 'cloudVoiceSettingsTitle')} · ${translate(language, 'cloudApiKey')}`}
          htmlFor="cloud-voice-api-key"
        >
          <div className="flex items-center gap-2">
            <Input
              id="cloud-voice-api-key"
              type="password"
              value={apiKey}
              placeholder={config?.apiKeyMask || 'sk-...'}
              onChange={(event) => setApiKey(event.target.value)}
            />
            {config?.hasApiKey && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => void submitVoiceConfig(true)}
              >
                {translate(language, 'cloudVoiceClearApiKey')}
              </Button>
            )}
          </div>
        </Field>

        {feedback && (
          <Caption className={feedback.tone === 'error' ? 'text-danger' : 'text-accent'}>
            {feedback.text}
          </Caption>
        )}

        <div className="flex items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            disabled={saving}
            onClick={() => void submitVoiceConfig(false)}
          >
            {saving ? <Spinner size={12} /> : null}
            {`${translate(language, 'cloudSave')} · ${translate(language, 'cloudVoiceSettingsTitle')}`}
          </Button>
        </div>
      </div>
    </Card>
  )
}
