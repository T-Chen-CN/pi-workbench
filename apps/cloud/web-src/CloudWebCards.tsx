import React, { useEffect, useRef, useState } from 'react'
import { translate, type Language } from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  Card,
  CardHeader,
  CloudAuthorizationCard,
  CloudConfigForm,
  CloudConfirmDangerModal,
  CloudConfirmPlanModal,
  CloudDeviceList,
  CloudMemoryManager,
  CloudNoticeCard,
  CloudTaskCard,
  CloudUnitCard,
  Field,
  Input,
  TaskResultSection,
  getCloudTaskStatusLabel,
  type CloudProactiveLogRow,
  type CloudRoleDiaryRow,
  type CloudRoleLivingStateRow,
  type CloudRoleSummaryRow,
} from '@pi-workbench/cloud-ui'
import type {
  CloudAuthorizationRow,
  CloudDeviceRow,
  CloudDocItem,
  CloudDreamItem,
  CloudMemoryItem,
  CloudNotice,
  CloudUnitRow,
  RequestResult,
  WebCatalogModel,
  WebCloudConfig,
  WebConfigDraft,
  WebPairCode,
  WebTaskItem,
} from './cloudWebClient'

export type WebRequestFn = <T = unknown>(
  method: string,
  path: string,
  body?: unknown
) => Promise<RequestResult<T>>
export type WebSendFn = (frame: Record<string, unknown>) => boolean
export type FeedbackTone = 'info' | 'error'

export const TaskCard: React.FC<{
  tasks: WebTaskItem[]
  devices: CloudDeviceRow[]
  stoppingTaskIds: Record<string, true>
  answerDrafts: Record<string, string>
  instructionDrafts: Record<string, string>
  compact?: boolean
  language?: Language
  onAnswerDraft: (taskId: string, value: string) => void
  onInstructionDraft: (taskId: string, value: string) => void
  onSendAnswer: (taskId: string, text: string) => void
  onSendInstruction: (taskId: string, text: string) => void
  onStopTask: (taskId: string) => void
}> = ({ compact = false, language = 'zh', ...rest }) => (
  <CloudTaskCard
    {...rest}
    compact={compact}
    showCount
    showElapsed
    language={language}
    labels={{ statusLabel: (status) => getCloudTaskStatusLabel(status, language) }}
    renderResult={(task) => (
      <TaskResultSection
        taskId={task.id}
        summary={task.result?.summary ?? (task.status === 'done' ? task.lastMilestone : undefined)}
        changedFiles={task.changedFiles ?? task.result?.changedFiles ?? []}
        secretHits={task.secretHits ?? task.result?.secretHits ?? []}
        compact={compact}
        language={language}
      />
    )}
  />
)

export const UnitCard: React.FC<{
  units: CloudUnitRow[]
  language?: Language
  onCloseUnit: (unitId: string) => void
}> = ({ units, language = 'zh', onCloseUnit }) => (
  <CloudUnitCard units={units} language={language} onCloseUnit={onCloseUnit} />
)

export const DeviceCard: React.FC<{
  devices: CloudDeviceRow[]
  pairCode: WebPairCode | null
  language?: Language
  onGeneratePairCode: () => Promise<void>
  onRemoveDevice: (deviceId: string) => Promise<void>
}> = ({ devices, pairCode, language = 'zh', onGeneratePairCode, onRemoveDevice }) => (
  <CloudDeviceList
    devices={devices}
    pairCode={pairCode}
    language={language}
    showCount
    showDetails
    onlineTone="success"
    onGeneratePairCode={onGeneratePairCode}
    onRemoveDevice={onRemoveDevice}
  />
)

export const AuthCard: React.FC<{
  authorizations: CloudAuthorizationRow[]
  language?: Language
  onRevoke: (id: string) => Promise<void>
}> = ({ authorizations, language = 'zh', onRevoke }) => {
  const [pendingRevoke, setPendingRevoke] = useState<CloudAuthorizationRow | null>(null)
  const [revoking, setRevoking] = useState(false)

  return (
    <>
      <CloudAuthorizationCard
        authorizations={authorizations}
        language={language}
        onRevoke={(id) => {
          const found = authorizations.find((item) => item.id === id)
          if (found) setPendingRevoke(found)
        }}
      />
      <CloudConfirmDangerModal
        open={Boolean(pendingRevoke)}
        language={language}
        title={translate(language, 'cloudWebRevokeAuthTitle')}
        description={
          pendingRevoke
            ? translate(language, 'cloudWebRevokeAuthConfirm', {
                used: pendingRevoke.used,
                quota: pendingRevoke.quota,
              })
            : ''
        }
        confirmLabel={translate(language, 'cloudWebRevokeAuthConfirmAction')}
        busy={revoking}
        onCancel={() => setPendingRevoke(null)}
        onConfirm={async () => {
          if (!pendingRevoke || revoking) return
          setRevoking(true)
          try {
            await onRevoke(pendingRevoke.id)
            setPendingRevoke(null)
          } finally {
            setRevoking(false)
          }
        }}
      />
    </>
  )
}

export const NoticeCard: React.FC<{ notices: CloudNotice[]; language?: Language }> = ({
  notices,
  language = 'zh',
}) => <CloudNoticeCard notices={notices} withSeconds language={language} />

export const ConfigCard: React.FC<{
  config: WebCloudConfig | null
  draft: WebConfigDraft | null
  models: WebCatalogModel[]
  feedback: string
  feedbackTone?: FeedbackTone
  language?: Language
  onDraftChange: React.Dispatch<React.SetStateAction<WebConfigDraft | null>>
  onModelsChange: (models: WebCatalogModel[]) => void
  onFeedbackChange: (message: string, tone?: FeedbackTone) => void
  onReloadAuxiliary: () => Promise<void>
  request: WebRequestFn
}> = ({
  config,
  draft,
  models,
  feedback,
  feedbackTone,
  language = 'zh',
  onDraftChange,
  onModelsChange,
  onFeedbackChange,
  onReloadAuxiliary,
  request,
}) => {
  const [saving, setSaving] = useState(false)
  const [fetching, setFetching] = useState(false)
  const [catalogProviderId, setCatalogProviderId] = useState<string | null>(null)
  const [localFeedbackTone, setLocalFeedbackTone] = useState<FeedbackTone>('info')
  const catalogReqRef = useRef(0)
  const initializedFromConfigRef = useRef(false)

  const effectiveFeedbackTone = feedbackTone ?? localFeedbackTone
  const updateFeedback = (message: string, tone: FeedbackTone = 'info') => {
    setLocalFeedbackTone(tone)
    onFeedbackChange(message, tone)
  }

  const effectiveDraft: WebConfigDraft = draft ?? {
    providerId: config?.providerId || 'deepseek',
    model: config?.model || '',
    apiKey: '',
  }

  const loadCatalog = async (providerId: string) => {
    const reqId = ++catalogReqRef.current
    setFetching(true)
    try {
      const result = await request<{ models?: WebCatalogModel[] }>(
        'GET',
        `/v1/cloud-config/catalog?providerId=${encodeURIComponent(providerId)}`
      )
      if (reqId !== catalogReqRef.current) return
      const nextModels =
        result.ok && Array.isArray(result.payload?.models) ? result.payload.models : []
      setCatalogProviderId(providerId)
      onModelsChange(nextModels)
      if (nextModels.length > 0) {
        // 函数式更新：只补默认模型，绝不覆盖拉取期间用户已输入的 API Key
        onDraftChange((prev) => {
          const base: WebConfigDraft = prev ?? {
            providerId,
            model: config?.model || '',
            apiKey: '',
          }
          if (base.providerId !== providerId) return base
          if (nextModels.some((item) => item.id === base.model)) return base
          return { ...base, model: nextModels[0].id }
        })
      }
    } finally {
      if (reqId === catalogReqRef.current) setFetching(false)
    }
  }

  useEffect(() => {
    // 必须等服务端配置加载完成再初始化草稿并拉取目录，避免 config 为 null 时把供应商锁死为 deepseek
    if (!config || initializedFromConfigRef.current) return
    initializedFromConfigRef.current = true
    const targetProvider = draft?.providerId || config.providerId || 'deepseek'
    if (!draft) {
      onDraftChange({
        providerId: targetProvider,
        model: config.model || '',
        apiKey: '',
      })
    }
    if (models.length === 0) {
      void loadCatalog(targetProvider)
    }
    // 仅在 config 首次到达时初始化，避免覆盖用户后续手动编辑的草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config])

  const selectedModel = models.find((item) => item.id === effectiveDraft.model) ?? models[0]

  const handleSave = async () => {
    if (saving) return
    const providerId = effectiveDraft.providerId.trim()
    const model = (effectiveDraft.model || selectedModel?.id || '').trim()
    const apiKey = effectiveDraft.apiKey.trim()
    if (!providerId || !model) {
      updateFeedback(translate(language, 'cloudWebConfigProviderModelRequired'), 'error')
      return
    }
    const canReuseSavedKey = Boolean(config?.apiKeyMasked) && config?.providerId === providerId
    if (!apiKey && !config?.apiKeyMasked) {
      updateFeedback(translate(language, 'cloudWebConfigFirstKeyRequired'), 'error')
      return
    }
    if (!apiKey && !canReuseSavedKey) {
      updateFeedback(translate(language, 'cloudWebConfigReenterKeyRequired'), 'error')
      return
    }
    setSaving(true)
    try {
      const result = await request<{
        warning?: string
        reusedCredential?: boolean
        error?: string
      }>('PUT', '/v1/cloud-config', {
        providerId,
        model,
        ...(apiKey ? { apiKey } : {}),
      })
      if (!result.ok) {
        updateFeedback(
          result.payload?.error || translate(language, 'cloudWebConfigSaveFailed'),
          'error'
        )
        return
      }
      const baseSuccess = result.payload?.reusedCredential
        ? translate(language, 'cloudConfigReusedKey')
        : translate(language, 'cloudSaved')
      updateFeedback(
        result.payload?.warning
          ? translate(language, 'cloudWebConfigSavedWarning', { warning: result.payload.warning })
          : baseSuccess,
        'info'
      )
      // 落盘成功后清空 draft：Key 不再留在页面状态里
      onDraftChange(null)
      await onReloadAuxiliary()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader title={translate(language, 'cloudConfigTitle')} />
      <CloudConfigForm
        className="mt-3"
        idPrefix="cloud-config"
        providerId={effectiveDraft.providerId}
        savedProviderId={config?.configured ? (config.providerId ?? null) : null}
        model={effectiveDraft.model || selectedModel?.id || ''}
        apiKey={effectiveDraft.apiKey}
        apiKeyMasked={config?.apiKeyMasked}
        models={models}
        catalogProviderId={catalogProviderId}
        fetching={fetching || config === null}
        feedback={feedback}
        feedbackTone={effectiveFeedbackTone}
        language={language}
        showModelCountInLabel
        onProviderChange={(nextProvider) => {
          const nextDraft: WebConfigDraft = {
            ...effectiveDraft,
            providerId: nextProvider,
            model: '',
          }
          onDraftChange(nextDraft)
          onModelsChange([])
          updateFeedback('', 'info')
          void loadCatalog(nextProvider)
        }}
        onModelChange={(nextModel) => onDraftChange({ ...effectiveDraft, model: nextModel })}
        onApiKeyChange={(nextKey) => onDraftChange({ ...effectiveDraft, apiKey: nextKey })}
        actions={
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              variant="primary"
              size="sm"
              disabled={saving || config === null}
              onClick={() => void handleSave()}
            >
              {translate(language, 'cloudSave')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={fetching}
              onClick={() => void loadCatalog(effectiveDraft.providerId)}
            >
              {translate(language, 'cloudFetchModels')}
            </Button>
            <div className="ml-auto">
              <Button
                variant="ghost"
                size="sm"
                className="text-danger hover:bg-danger/10 hover:text-danger"
                onClick={async () => {
                  await request('POST', '/v1/logout')
                  window.location.reload()
                }}
              >
                {translate(language, 'cloudWebLogout')}
              </Button>
            </div>
          </div>
        }
      />
    </Card>
  )
}

export const AccountPasswordCard: React.FC<{
  language?: Language
  request: WebRequestFn
}> = ({ language = 'zh', request }) => {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; tone: FeedbackTone } | null>(null)

  const handleSubmit = async () => {
    if (busy) return
    if (!currentPassword) {
      setFeedback({ text: translate(language, 'cloudWebLoginInvalid'), tone: 'error' })
      return
    }
    if (newPassword.length < 8) {
      setFeedback({ text: translate(language, 'cloudWebPasswordTooShort'), tone: 'error' })
      return
    }
    if (newPassword !== confirmPassword) {
      setFeedback({ text: translate(language, 'cloudAccountPasswordMismatch'), tone: 'error' })
      return
    }
    setBusy(true)
    setFeedback(null)
    try {
      const res = await request<{ ok?: boolean; error?: string }>(
        'POST',
        '/v1/account/password',
        { currentPassword, newPassword }
      )
      if (!res.ok) {
        setFeedback({
          text: res.payload?.error || translate(language, 'cloudWebConfigSaveFailed'),
          tone: 'error',
        })
        return
      }
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setFeedback({ text: translate(language, 'cloudAccountPasswordSaved'), tone: 'info' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader title={translate(language, 'cloudAccountPasswordTitle')} />
      <Caption className="mt-1.5 block text-ink-muted">
        {translate(language, 'cloudAccountPasswordDesc')}
      </Caption>
      <div className="mt-3 flex flex-col gap-3">
        <Field
          label={translate(language, 'cloudAccountCurrentPassword')}
          htmlFor="cloud-account-current-password"
        >
          <Input
            id="cloud-account-current-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
        </Field>
        <Field
          label={translate(language, 'cloudAccountNewPassword')}
          htmlFor="cloud-account-new-password"
        >
          <Input
            id="cloud-account-new-password"
            type="password"
            autoComplete="new-password"
            placeholder={translate(language, 'cloudWebPasswordPlaceholder')}
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
          />
        </Field>
        <Field
          label={translate(language, 'cloudAccountConfirmPassword')}
          htmlFor="cloud-account-confirm-password"
        >
          <Input
            id="cloud-account-confirm-password"
            type="password"
            autoComplete="new-password"
            placeholder={translate(language, 'cloudWebConfirmPasswordPlaceholder')}
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                void handleSubmit()
              }
            }}
          />
        </Field>
        {feedback && (
          <Caption className={feedback.tone === 'error' ? 'text-danger' : 'text-accent'}>
            {feedback.text}
          </Caption>
        )}
        <div>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !currentPassword || !newPassword || !confirmPassword}
            onClick={() => void handleSubmit()}
          >
            {translate(language, 'cloudAccountPasswordAction')}
          </Button>
        </div>
      </div>
    </Card>
  )
}

export const MemoryTab: React.FC<{
  memories: CloudMemoryItem[]
  docs: CloudDocItem[]
  dreams: CloudDreamItem[]
  livingState?: CloudRoleLivingStateRow | null
  diaries?: CloudRoleDiaryRow[]
  busy: boolean
  docDrafts: Record<string, string>
  roles?: CloudRoleSummaryRow[]
  activeRoleId?: string
  language?: Language
  onDocDraftChange: (name: string, content: string) => void
  onClearDocDraft: (name: string) => void
  onMemoriesChange: React.Dispatch<React.SetStateAction<CloudMemoryItem[]>>
  onDocsChange: React.Dispatch<React.SetStateAction<CloudDocItem[]>>
  onLivingStateChange?: React.Dispatch<React.SetStateAction<CloudRoleLivingStateRow | null>>
  onDiariesChange?: React.Dispatch<React.SetStateAction<CloudRoleDiaryRow[]>>
  onRefresh: () => Promise<void>
  request: WebRequestFn
}> = ({
  memories,
  docs,
  dreams,
  livingState = null,
  diaries = [],
  busy,
  docDrafts,
  roles = [],
  activeRoleId,
  language = 'zh',
  onDocDraftChange,
  onClearDocDraft,
  onMemoriesChange,
  onDocsChange,
  onLivingStateChange,
  onDiariesChange,
  onRefresh,
  request,
}) => (
  <CloudMemoryManager
    memories={memories}
    docs={docs}
    dreams={dreams}
    docDrafts={docDrafts}
    roles={roles}
    activeRoleId={activeRoleId}
    loading={busy}
    language={language}
    layout="cards"
    confirmDelete
    showKindFilter
    onDocDraftChange={(name, val) => onDocDraftChange(name, val)}
    onRefresh={onRefresh}
    onAddMemory={async ({ kind, content, roleId }) => {
      const res = await request<{ memory?: CloudMemoryItem; error?: string }>(
        'POST',
        '/v1/memories',
        { kind, content, ...(roleId !== undefined ? { roleId } : {}) }
      )
      if (res.ok && res.payload?.memory) {
        const added = res.payload.memory
        onMemoriesChange((prev) => [added, ...prev])
        return { ok: true }
      }
      return {
        ok: false,
        error:
          res.payload?.error ||
          translate(language, 'cloudWebMemorySaveFailedHttp', { status: res.status }),
      }
    }}
    onUpdateMemory={async ({ id, kind, content, tags, pinned, roleId }) => {
      const body: Record<string, unknown> = {}
      if (kind !== undefined) body.kind = kind
      if (content !== undefined) body.content = content
      if (tags !== undefined) body.tags = tags
      if (pinned !== undefined) body.pinned = pinned
      if (roleId !== undefined) body.roleId = roleId
      const res = await request<{ memory?: CloudMemoryItem; error?: string }>(
        'PATCH',
        `/v1/memories/${encodeURIComponent(id)}`,
        body
      )
      if (res.ok && res.payload?.memory) {
        const updated = res.payload.memory
        onMemoriesChange((prev) => prev.map((m) => (m.id === id ? updated : m)))
        return { ok: true }
      }
      return {
        ok: false,
        error:
          res.payload?.error ||
          translate(language, 'cloudWebMemorySaveFailedHttp', { status: res.status }),
      }
    }}
    onDeleteMemory={async (id) => {
      const res = await request<{ error?: string }>(
        'DELETE',
        `/v1/memories/${encodeURIComponent(id)}`
      )
      if (res.ok) {
        onMemoriesChange((prev) => prev.filter((m) => m.id !== id))
        return { ok: true }
      }
      return {
        ok: false,
        error:
          res.payload?.error ||
          translate(language, 'cloudWebMemoryDeleteFailedHttp', { status: res.status }),
      }
    }}
    onSaveDoc={async ({ name, content, roleId }) => {
      const targetRoleId = roleId ?? activeRoleId
      const isRoleDoc = name === 'SOUL.md' || name === 'ROLE_USER.md' || name === 'EXAMPLES.md'
      const res = await request<{ doc?: CloudDocItem; error?: string }>(
        'PUT',
        `/v1/cloud-docs/${encodeURIComponent(name)}`,
        {
          content,
          ...(isRoleDoc && targetRoleId ? { roleId: targetRoleId } : {}),
        }
      )
      if (res.ok && res.payload?.doc) {
        const saved = res.payload.doc
        onDocsChange((prev) =>
          prev.some((d) => d.name === saved.name)
            ? prev.map((d) => (d.name === saved.name ? saved : d))
            : [...prev, saved]
        )
        onClearDocDraft(saved.name)
        return { ok: true }
      }
      return {
        ok: false,
        error:
          res.payload?.error ||
          translate(language, 'cloudWebMemorySaveFailedHttp', { status: res.status }),
      }
    }}
    onRunDream={async (roleId) => {
      const body =
        roleId === null
          ? { roleId: null }
          : typeof roleId === 'string' && roleId.trim()
            ? { roleId: roleId.trim() }
            : {}
      const res = await request<{ dream?: { summary?: string }; error?: string }>(
        'POST',
        '/v1/dreams/run',
        body
      )
      if (res.ok) {
        await onRefresh()
        return { ok: true, summary: res.payload?.dream?.summary }
      }
      return {
        ok: false,
        error:
          res.payload?.error ||
          translate(language, 'cloudWebDreamsFailedHttp', { status: res.status }),
      }
    }}
    livingState={livingState}
    onSaveLivingState={async (input) => {
      const res = await request<{ livingState?: CloudRoleLivingStateRow | null; error?: string }>(
        'PUT',
        `/v1/roles/${encodeURIComponent(input.roleId)}/living-state`,
        {
          summary: input.summary,
          moodHint: input.moodHint,
          openThreads: input.openThreads,
        }
      )
      if (res.ok) {
        onLivingStateChange?.(res.payload?.livingState ?? null)
        return { ok: true }
      }
      return {
        ok: false,
        error:
          res.payload?.error ||
          translate(language, 'cloudWebMemorySaveFailedHttp', { status: res.status }),
      }
    }}
    diaries={diaries}
    onSaveDiary={async (input) => {
      const res = await request<{ entry?: CloudRoleDiaryRow; error?: string }>(
        'PUT',
        `/v1/roles/${encodeURIComponent(input.roleId)}/diary`,
        {
          dateKey: input.dateKey,
          content: input.content,
          mood: input.mood ?? null,
        }
      )
      if (res.ok && res.payload?.entry) {
        const saved = res.payload.entry
        onDiariesChange?.((prev) =>
          [saved, ...prev.filter((item) => item.id !== saved.id)].sort((a, b) =>
            b.dateKey.localeCompare(a.dateKey)
          )
        )
        return { ok: true }
      }
      return {
        ok: false,
        error:
          res.payload?.error ||
          translate(language, 'cloudWebMemorySaveFailedHttp', { status: res.status }),
      }
    }}
    onDeleteDiary={async (input) => {
      const res = await request<{ ok?: boolean; error?: string }>(
        'DELETE',
        `/v1/roles/${encodeURIComponent(input.roleId)}/diary/${encodeURIComponent(input.entryId)}`
      )
      if (res.ok) {
        onDiariesChange?.((prev) => prev.filter((item) => item.id !== input.entryId))
        return { ok: true }
      }
      return {
        ok: false,
        error:
          res.payload?.error ||
          translate(language, 'cloudWebMemoryDeleteFailedHttp', { status: res.status }),
      }
    }}
    onLoadProactiveLogs={async (roleId, limit = 30) => {
      const res = await request<{ logs?: CloudProactiveLogRow[] }>(
        'GET',
        `/v1/roles/${encodeURIComponent(roleId)}/proactive-logs?limit=${limit}`
      )
      return res.ok && Array.isArray(res.payload?.logs) ? res.payload.logs : []
    }}
    onProactiveCheckNow={async (roleId) => {
      const res = await request<{ ok?: boolean; error?: string }>(
        'POST',
        `/v1/roles/${encodeURIComponent(roleId)}/proactive-check`,
        {}
      )
      if (!res.ok) {
        return { ok: false, error: res.payload?.error || `HTTP ${res.status}` }
      }
      return { ok: true }
    }}
  />
)

export const ConfirmPlanModal: React.FC<{
  open: boolean
  devices: CloudDeviceRow[]
  language?: Language
  onClose: () => void
  onSubmit: (payload: {
    planText: string
    items: Array<{ deviceId: string; workspacePath: string }>
    quota: number
  }) => boolean
}> = ({ open, devices, language = 'zh', onClose, onSubmit }) => (
  <CloudConfirmPlanModal
    open={open}
    devices={devices}
    language={language}
    showDeviceIdInOption
    showRepoPathInOption
    onClose={onClose}
    onSubmit={onSubmit}
  />
)
