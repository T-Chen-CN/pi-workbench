import React, { useEffect, useState } from 'react'
import { translate, type Language } from '@pi-workbench/i18n'
import { Button, Caption, Card, CardHeader, Field, Input, Select, Spinner, StatusText } from '@pi-workbench/ui'
import type { CloudEmbeddingStatusView } from './types'

export interface CloudEmbeddingSavePayload {
  provider: 'local' | 'remote' | 'off'
  localModel?: string
  hfEndpoint?: string | null
  remoteBaseUrl?: string | null
  remoteModel?: string | null
  remoteApiKey?: string | null
  clearRemoteApiKey?: boolean
}

export interface CloudEmbeddingSettingsProps {
  config: CloudEmbeddingStatusView | null
  loading?: boolean
  language?: Language
  onRefresh: () => Promise<void>
  onSave: (
    payload: CloudEmbeddingSavePayload
  ) => Promise<{ ok: boolean; config?: CloudEmbeddingStatusView; error?: string }>
  onWarmup: () => Promise<{ ok: boolean; status?: CloudEmbeddingStatusView; indexed?: number; error?: string }>
  onUnload: () => Promise<{ ok: boolean; config?: CloudEmbeddingStatusView; error?: string }>
}

const LOCAL_MODEL_PRESETS = [
  'Xenova/bge-small-zh-v1.5',
  'Xenova/multilingual-e5-small',
] as const

export const CloudEmbeddingSettings: React.FC<CloudEmbeddingSettingsProps> = ({
  config,
  loading = false,
  language = 'zh',
  onRefresh,
  onSave,
  onWarmup,
  onUnload,
}) => {
  const [provider, setProvider] = useState<'local' | 'remote' | 'off'>('local')
  const [localModel, setLocalModel] = useState<string>(LOCAL_MODEL_PRESETS[0])
  const [hfEndpoint, setHfEndpoint] = useState('')
  const [remoteBaseUrl, setRemoteBaseUrl] = useState('')
  const [remoteModel, setRemoteModel] = useState('')
  const [remoteApiKey, setRemoteApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [warming, setWarming] = useState(false)
  const [unloading, setUnloading] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; tone: 'info' | 'error' } | null>(null)

  useEffect(() => {
    if (!config) return
    setProvider(config.provider)
    setLocalModel(config.localModel || LOCAL_MODEL_PRESETS[0])
    setHfEndpoint(config.hfEndpoint ?? '')
    setRemoteBaseUrl(config.remoteBaseUrl ?? '')
    setRemoteModel(config.remoteModel ?? '')
    setRemoteApiKey('')
  }, [config])

  const statusTone =
    config?.status === 'ready'
      ? 'success'
      : config?.status === 'error'
        ? 'danger'
        : config?.status === 'loading'
          ? 'warning'
          : 'muted'

  const statusText =
    config?.status === 'ready'
      ? translate(language, 'cloudEmbeddingStatusReady')
      : config?.status === 'loading'
        ? translate(language, 'cloudEmbeddingStatusLoading')
        : config?.status === 'error'
          ? translate(language, 'cloudEmbeddingStatusError')
          : translate(language, 'cloudEmbeddingStatusNotReady')

  const submitSave = async (clearRemoteApiKey = false) => {
    if (saving) return
    setSaving(true)
    setFeedback(null)
    try {
      const res = await onSave({
        provider,
        localModel: localModel.trim() || LOCAL_MODEL_PRESETS[0],
        hfEndpoint: hfEndpoint.trim() || null,
        remoteBaseUrl: remoteBaseUrl.trim() || null,
        remoteModel: remoteModel.trim() || null,
        ...(clearRemoteApiKey
          ? { clearRemoteApiKey: true }
          : remoteApiKey.trim()
            ? { remoteApiKey: remoteApiKey.trim() }
            : {}),
      })
      if (res.ok) {
        setRemoteApiKey('')
        setFeedback({
          text: translate(
            language,
            clearRemoteApiKey ? 'cloudEmbeddingClearApiKeyDone' : 'cloudSaved'
          ),
          tone: 'info',
        })
      } else if (res.error) {
        setFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setSaving(false)
    }
  }

  const handleWarmup = async () => {
    if (warming) return
    setWarming(true)
    setFeedback(null)
    try {
      const res = await onWarmup()
      if (res.ok) {
        setFeedback({
          text: `${translate(language, 'cloudEmbeddingStatusReady')} (+${res.indexed ?? 0})`,
          tone: 'info',
        })
      } else if (res.error) {
        setFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setWarming(false)
    }
  }

  const handleUnload = async () => {
    if (unloading) return
    setUnloading(true)
    setFeedback(null)
    try {
      const res = await onUnload()
      if (res.ok) {
        setFeedback({ text: translate(language, 'cloudEmbeddingStatusNotReady'), tone: 'info' })
      } else if (res.error) {
        setFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setUnloading(false)
    }
  }

  return (
    <Card>
      <CardHeader
        title={translate(language, 'cloudEmbeddingTitle')}
        action={
          <Button variant="ghost" size="sm" disabled={loading} onClick={() => void onRefresh()}>
            {loading ? <Spinner size={12} /> : translate(language, 'cloudRefresh')}
          </Button>
        }
      />
      <div className="mt-3 flex flex-col gap-3">
        {config && (
          <div className="flex flex-wrap items-center gap-3">
            <StatusText tone={statusTone} dot>
              {statusText}
            </StatusText>
            <Caption className="text-ink-muted">
              {config.indexedCount} / {config.totalMemories}
            </Caption>
            {config.lastError && (
              <Caption className="text-danger">{config.lastError}</Caption>
            )}
          </div>
        )}

        <Field label={translate(language, 'cloudEmbeddingProviderLabel')} htmlFor="cloud-emb-provider">
          <Select
            id="cloud-emb-provider"
            value={provider}
            onChange={(event) =>
              setProvider(event.target.value as 'local' | 'remote' | 'off')
            }
          >
            <option value="local">{translate(language, 'cloudEmbeddingLocal')}</option>
            <option value="remote">{translate(language, 'cloudEmbeddingRemote')}</option>
            <option value="off">{translate(language, 'cloudEmbeddingOff')}</option>
          </Select>
        </Field>

        {provider === 'local' && (
          <>
            <Field label={translate(language, 'cloudEmbeddingModelLabel')} htmlFor="cloud-emb-local-model">
              <Select
                id="cloud-emb-local-model"
                value={
                  (LOCAL_MODEL_PRESETS as readonly string[]).includes(localModel)
                    ? localModel
                    : LOCAL_MODEL_PRESETS[0]
                }
                onChange={(event) => setLocalModel(event.target.value)}
              >
                {LOCAL_MODEL_PRESETS.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="HF_ENDPOINT" htmlFor="cloud-emb-hf-endpoint">
              <Input
                id="cloud-emb-hf-endpoint"
                value={hfEndpoint}
                placeholder="https://hf-mirror.com"
                onChange={(event) => setHfEndpoint(event.target.value)}
              />
            </Field>
          </>
        )}

        {provider === 'remote' && (
          <>
            <Field label="Base URL" htmlFor="cloud-emb-remote-url">
              <Input
                id="cloud-emb-remote-url"
                value={remoteBaseUrl}
                placeholder="https://api.openai.com/v1"
                onChange={(event) => setRemoteBaseUrl(event.target.value)}
              />
            </Field>
            <Field label={translate(language, 'cloudEmbeddingModelLabel')} htmlFor="cloud-emb-remote-model">
              <Input
                id="cloud-emb-remote-model"
                value={remoteModel}
                placeholder="text-embedding-3-small"
                onChange={(event) => setRemoteModel(event.target.value)}
              />
            </Field>
            <Field
              label={`${translate(language, 'cloudEmbeddingTitle')} · ${translate(language, 'cloudApiKey')}`}
              htmlFor="cloud-emb-remote-key"
            >
              <div className="flex items-center gap-2">
                <Input
                  id="cloud-emb-remote-key"
                  type="password"
                  value={remoteApiKey}
                  placeholder={config?.remoteKeyMask || 'sk-...'}
                  onChange={(event) => setRemoteApiKey(event.target.value)}
                />
                {config?.hasRemoteKey && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => void submitSave(true)}
                  >
                    {translate(language, 'cloudEmbeddingClearApiKey')}
                  </Button>
                )}
              </div>
            </Field>
          </>
        )}

        {feedback && (
          <Caption className={feedback.tone === 'error' ? 'text-danger' : 'text-accent'}>
            {feedback.text}
          </Caption>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" disabled={saving} onClick={() => void submitSave(false)}>
            {saving ? <Spinner size={12} /> : null}
            {`${translate(language, 'cloudSave')} · ${translate(language, 'cloudEmbeddingTitle')}`}
          </Button>
          {provider !== 'off' && (
            <Button
              variant="secondary"
              size="sm"
              disabled={warming}
              onClick={() => void handleWarmup()}
            >
              {warming ? <Spinner size={12} /> : null}
              {translate(language, 'cloudEmbeddingWarmup')}
            </Button>
          )}
          {provider === 'local' && (
            <Button
              variant="ghost"
              size="sm"
              disabled={unloading}
              onClick={() => void handleUnload()}
            >
              {unloading ? <Spinner size={12} /> : null}
              {translate(language, 'cloudEmbeddingUnload')}
            </Button>
          )}
        </div>
      </div>
    </Card>
  )
}
