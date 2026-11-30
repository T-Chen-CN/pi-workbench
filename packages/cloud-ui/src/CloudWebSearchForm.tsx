import React, { useEffect, useMemo, useState } from 'react'
import { Globe, RefreshCw, Trash2 } from 'lucide-react'
import { translate, type Language, type TranslationKey } from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  Card,
  CardHeader,
  Field,
  Input,
  Select,
  Spinner,
} from '@pi-workbench/ui'
import {
  WEB_SEARCH_PROVIDERS,
  getWebSearchProvider,
  providerRequiresKey,
  type WebSearchConfigView,
  type WebSearchEndpoint,
  type WebSearchProviderId,
} from 'pi-bridge/web-search'

const PROVIDER_LABEL_KEYS: Record<WebSearchProviderId, TranslationKey> = {
  tavily: 'webSearchProviderTavily',
  exa: 'webSearchProviderExa',
  brave: 'webSearchProviderBrave',
  firecrawl: 'webSearchProviderFirecrawl',
  perplexity: 'webSearchProviderPerplexity',
  parallel: 'webSearchProviderParallel',
  jina: 'webSearchProviderJina',
  bocha: 'webSearchProviderBocha',
  zai: 'webSearchProviderZai',
  duckduckgo: 'webSearchProviderDuckDuckGo',
}

const PROVIDER_NOTE_KEYS: Record<WebSearchProviderId, TranslationKey> = {
  tavily: 'webSearchNoteTavily',
  exa: 'webSearchNoteExa',
  brave: 'webSearchNoteBrave',
  firecrawl: 'webSearchNoteFirecrawl',
  perplexity: 'webSearchNotePerplexity',
  parallel: 'webSearchNoteParallel',
  jina: 'webSearchNoteJina',
  bocha: 'webSearchNoteBocha',
  zai: 'webSearchNoteZai',
  duckduckgo: 'webSearchNoteDuckDuckGo',
}

export interface CloudWebSearchSavePayload {
  provider: WebSearchProviderId | null
  endpoint: WebSearchEndpoint
  keys?: Partial<Record<WebSearchProviderId, string>>
  clearKeys?: WebSearchProviderId[]
}

export interface CloudWebSearchFormProps {
  config: WebSearchConfigView | null
  loading?: boolean
  language?: Language
  idPrefix?: string
  /** 是否包裹在 Card 容器内（Web 设置页用 Card；桌面弹窗 Tab 内可直接铺开） */
  framed?: boolean
  onRefresh?: () => Promise<void> | void
  onSave: (
    payload: CloudWebSearchSavePayload
  ) => Promise<{ ok: boolean; config?: WebSearchConfigView; error?: string }>
  className?: string
}

/**
 * 桌面端 CloudView 设置弹窗与云端 Web 设置页共用的云端联网搜索配置面板：
 * 复用 `pi-bridge/web-search` 的 10 家供应商目录，API Key 仅加密保存在云服务器。
 */
export const CloudWebSearchForm: React.FC<CloudWebSearchFormProps> = ({
  config,
  loading = false,
  language = 'zh',
  idPrefix = 'cloud-web-search',
  framed = true,
  onRefresh,
  onSave,
  className = '',
}) => {
  const [provider, setProvider] = useState<WebSearchProviderId | null>(config?.provider ?? null)
  const [endpoint, setEndpoint] = useState<WebSearchEndpoint>(config?.endpoint ?? 'china')
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [clearCurrentKey, setClearCurrentKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; tone: 'info' | 'error' }>({
    text: '',
    tone: 'info',
  })

  useEffect(() => {
    if (!config) return
    setProvider(config.provider)
    setEndpoint(config.endpoint)
    setApiKeyDraft('')
    setClearCurrentKey(false)
  }, [config])

  const selectedSpec = useMemo(
    () => (provider ? getWebSearchProvider(provider) : undefined),
    [provider]
  )

  const hasSavedKey = Boolean(provider && config?.configuredKeys?.[provider] && !clearCurrentKey)
  const needsKey = providerRequiresKey(selectedSpec)

  const handleSave = async () => {
    const trimmedKey = apiKeyDraft.trim()
    if (provider && needsKey && !trimmedKey && !hasSavedKey) {
      setFeedback({ text: translate(language, 'webSearchKeyRequired'), tone: 'error' })
      return
    }
    setSaving(true)
    setFeedback({ text: '', tone: 'info' })
    try {
      const payload: CloudWebSearchSavePayload = {
        provider,
        endpoint,
        ...(provider && trimmedKey ? { keys: { [provider]: trimmedKey } } : {}),
        ...(provider && clearCurrentKey && !trimmedKey ? { clearKeys: [provider] } : {}),
      }
      const res = await onSave(payload)
      if (res.ok) {
        setApiKeyDraft('')
        setClearCurrentKey(false)
        setFeedback({ text: translate(language, 'cloudWebSearchSaved'), tone: 'info' })
      } else {
        setFeedback({
          text: translate(language, 'cloudWebSearchSaveFailed', {
            error: res.error || translate(language, 'unknownError'),
          }),
          tone: 'error',
        })
      }
    } finally {
      setSaving(false)
    }
  }

  const body = (
    <div className="flex flex-col gap-3">
      <Caption className="text-ink-muted">{translate(language, 'cloudWebSearchDesc')}</Caption>

      <Field
        label={translate(language, 'webSearchProviderLabel')}
        htmlFor={`${idPrefix}-provider`}
        hint={
          provider
            ? translate(language, PROVIDER_NOTE_KEYS[provider])
            : translate(language, 'webSearchDefaultHint')
        }
      >
        <Select
          id={`${idPrefix}-provider`}
          value={provider ?? ''}
          disabled={loading || saving}
          onChange={(event) => {
            const raw = event.target.value
            setProvider(raw ? (raw as WebSearchProviderId) : null)
            setApiKeyDraft('')
            setClearCurrentKey(false)
            setFeedback({ text: '', tone: 'info' })
          }}
        >
          <option value="">{translate(language, 'webSearchProviderDefault')}</option>
          {WEB_SEARCH_PROVIDERS.map((spec) => (
            <option key={spec.id} value={spec.id}>
              {translate(language, PROVIDER_LABEL_KEYS[spec.id])}
              {config?.configuredKeys?.[spec.id] ? ' ✓' : ''}
            </option>
          ))}
        </Select>
      </Field>

      {selectedSpec?.endpoint && (
        <Field label={translate(language, 'webSearchEndpoint')} htmlFor={`${idPrefix}-endpoint`}>
          <Select
            id={`${idPrefix}-endpoint`}
            value={endpoint}
            disabled={loading || saving}
            onChange={(event) =>
              setEndpoint(event.target.value === 'global' ? 'global' : 'china')
            }
          >
            <option value="china">{translate(language, 'webSearchEndpointChina')}</option>
            <option value="global">{translate(language, 'webSearchEndpointGlobal')}</option>
          </Select>
        </Field>
      )}

      {selectedSpec?.keyField && (
        <Field
          label={
            needsKey
              ? translate(language, 'webSearchApiKey')
              : `${translate(language, 'webSearchApiKey')} (${translate(language, 'webSearchApiKeyOptional')})`
          }
          htmlFor={`${idPrefix}-api-key`}
          hint={translate(language, 'cloudWebSearchKeyHint')}
        >
          <div className="flex items-center gap-2">
            <Input
              id={`${idPrefix}-api-key`}
              type="password"
              autoComplete="off"
              className="flex-1"
              value={apiKeyDraft}
              disabled={loading || saving}
              placeholder={
                hasSavedKey
                  ? translate(language, 'cloudWebSearchKeyConfigured')
                  : needsKey
                    ? 'api-key...'
                    : translate(language, 'webSearchApiKeyOptional')
              }
              onChange={(event) => {
                setApiKeyDraft(event.target.value)
                if (clearCurrentKey) setClearCurrentKey(false)
              }}
            />
            {hasSavedKey && (
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                aria-label={translate(language, 'cloudWebSearchClearKey')}
                title={translate(language, 'cloudWebSearchClearKey')}
                onClick={() => {
                  setClearCurrentKey(true)
                  setApiKeyDraft('')
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
              </Button>
            )}
          </div>
        </Field>
      )}

      {feedback.text && (
        <Caption
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={feedback.tone === 'error' ? 'text-danger' : 'text-ink-muted'}
        >
          {feedback.text}
        </Caption>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button
          variant="primary"
          size="sm"
          disabled={loading || saving}
          onClick={() => void handleSave()}
        >
          {saving ? <Spinner size={13} /> : <Globe size={13} aria-hidden="true" />}
          {translate(language, 'webSearchSave')}
        </Button>
        {onRefresh && (
          <Button
            variant="secondary"
            size="sm"
            disabled={loading || saving}
            onClick={() => void onRefresh()}
          >
            {loading ? <Spinner size={13} /> : <RefreshCw size={13} aria-hidden="true" />}
            {translate(language, 'mcpRefresh')}
          </Button>
        )}
      </div>
    </div>
  )

  if (!framed) {
    return <div className={className}>{body}</div>
  }

  return (
    <Card className={className}>
      <CardHeader title={translate(language, 'cloudWebSearchSection')} />
      {body}
    </Card>
  )
}
