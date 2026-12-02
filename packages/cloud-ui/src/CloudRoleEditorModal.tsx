import React, { useEffect, useRef, useState } from 'react'
import { Archive, ArchiveRestore, Trash2 } from 'lucide-react'
import {
  translate,
  type Language,
  type TranslationKey,
  type TranslationParams,
} from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  Field,
  Input,
  Modal,
  Select,
  StatusText,
  Tab,
  Textarea,
} from '@pi-workbench/ui'
import { cloudAudioPlayer } from './cloudAudioPlayer'
import { CloudConfirmDangerModal } from './ConfirmDangerModal'
import { CloudDocBudgetHint } from './CloudDocBudgetHint'
import { CloudRoleAvatarIcon } from './CloudRoleAvatarIcon'
import { CloudRoleWizardPanel } from './CloudRoleWizardPanel'
import { parseCloudTagsInput } from './format'
import {
  CLOUD_ROLE_AVATAR_KEYS,
  DEFAULT_ASSISTANT_COMPANION_CONFIG,
  DEFAULT_COMPANION_CONFIG,
  type CloudCatalogModel,
  type CloudRoleAvatarName,
  type CloudRoleCapabilitiesRow,
  type CloudRoleCompanionConfigRow,
  type CloudRoleDetailRow,
  type CloudRoleMcpModeName,
  type CloudRoleMemoryPolicyName,
  type CloudRoleModeName,
  type CloudRoleProactiveLevelName,
  type CloudRoleReplyLengthName,
  type CloudRoleSaveInput,
  type CloudRoleTemplateRow,
  type CloudRoleWizardDraft,
  type CloudRoleWizardMessage,
  type CloudRoleWizardTurnInput,
  type CloudRoleWizardTurnResult,
  type CloudSkillSummary,
} from './types'

const THINKING_OPTIONS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const DEFAULT_CAPABILITIES: CloudRoleCapabilitiesRow = {
  webSearch: true,
  knowledgeRead: true,
  knowledgeWrite: true,
  memoryReadWrite: true,
  schedules: true,
  desktopDispatch: false,
  subagents: false,
  bash: true,
  mcpMode: 'all',
  disabledSkillIds: [],
  allowAsSubagent: true,
}

export interface CloudRoleEditorModalProps {
  open: boolean
  /** 传入角色详情为编辑模式，传 null 为新建模式 */
  role: CloudRoleDetailRow | null
  templates?: CloudRoleTemplateRow[]
  catalogModels?: CloudCatalogModel[]
  mcpServers?: Array<{ id: string; name: string; enabled: boolean }>
  skills?: CloudSkillSummary[]
  language?: Language
  onClose: () => void
  onSave: (
    input: CloudRoleSaveInput,
    existingId?: string
  ) => Promise<{ ok: boolean; error?: string }>
  onDelete?: (
    roleId: string,
    options?: { deleteMemories?: boolean }
  ) => Promise<{ ok: boolean; error?: string }>
  /** 对话式新建角色临时向导（方案 B，传入后在新建弹窗启用「对话引导创建」标签） */
  onWizardTurn?: (input: CloudRoleWizardTurnInput) => Promise<CloudRoleWizardTurnResult>
  onWizardReset?: (wizardId: string) => Promise<void> | void
}

/**
 * 桌面端与云端 Web 共用的多角色创建/编辑弹窗（含对话引导创建、一键模板、能力白名单、记忆策略与 MCP 权限收敛）。
 */
export const CloudRoleEditorModal: React.FC<CloudRoleEditorModalProps> = ({
  open,
  role,
  templates = [],
  catalogModels = [],
  mcpServers = [],
  skills = [],
  language = 'zh',
  onClose,
  onSave,
  onDelete,
  onWizardTurn,
  onWizardReset,
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const isEditing = role !== null

  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const [avatar, setAvatar] = useState<CloudRoleAvatarName>('sparkles')
  const [modelId, setModelId] = useState('')
  const [thinkingLevel, setThinkingLevel] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [userProfile, setUserProfile] = useState('')
  const [useGlobalUserProfile, setUseGlobalUserProfile] = useState(true)
  const [examples, setExamples] = useState('')
  const [companionConfig, setCompanionConfig] = useState<CloudRoleCompanionConfigRow>(
    DEFAULT_ASSISTANT_COMPANION_CONFIG
  )
  const [memoryPolicy, setMemoryPolicy] = useState<CloudRoleMemoryPolicyName>('global_plus_role')
  const [tagsInput, setTagsInput] = useState('')
  const [capabilities, setCapabilities] = useState<CloudRoleCapabilitiesRow>(DEFAULT_CAPABILITIES)
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([])
  const [disabledSkillIds, setDisabledSkillIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteMemories, setDeleteMemories] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const hasWizard = Boolean(onWizardTurn)
  const [createTab, setCreateTab] = useState<'wizard' | 'form'>(!role && hasWizard ? 'wizard' : 'form')
  const [wizardId, setWizardId] = useState<string | undefined>(undefined)
  const [wizardMessages, setWizardMessages] = useState<CloudRoleWizardMessage[]>([])
  const [wizardDraft, setWizardDraft] = useState<CloudRoleWizardDraft>({})
  const [wizardTurnCount, setWizardTurnCount] = useState(0)
  const [wizardSending, setWizardSending] = useState(false)
  const [wizardError, setWizardError] = useState('')
  const initializedKeyRef = useRef<string | null>(null)
  const dirtyRef = useRef(false)
  const wizardIdRef = useRef<string | undefined>(undefined)
  const onWizardResetRef = useRef(onWizardReset)
  wizardIdRef.current = wizardId
  onWizardResetRef.current = onWizardReset

  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null
      dirtyRef.current = false
      const prevWizardId = wizardIdRef.current
      if (prevWizardId) {
        wizardIdRef.current = undefined
        void Promise.resolve(onWizardResetRef.current?.(prevWizardId)).catch(() => undefined)
      }
      setWizardId(undefined)
      setWizardMessages([])
      setWizardDraft({})
      setWizardTurnCount(0)
      setWizardError('')
      return
    }
    if (role) {
      setCreateTab('form')
    } else if (!hasWizard) {
      setCreateTab('form')
    } else if (initializedKeyRef.current === null) {
      setCreateTab('wizard')
    }
    const v = role?.companionConfig?.voice
    const voiceKey = v
      ? `${v.enabled ? 1 : 0}:${v.voiceId ?? ''}:${v.speed ?? ''}:${v.autoPlay ? 1 : 0}`
      : 'none'
    const nextKey = role
      ? `${role.id}:${role.updatedAt ?? 0}:${(role.systemPrompt ?? '').length}:${(role.userProfile ?? '').length}:${role.useGlobalUserProfile !== false}:${(role.examples ?? '').length}:${role.companionConfig?.mode ?? 'assistant'}:${voiceKey}:${role.capabilities.bash !== false}:${(role.capabilities.disabledSkillIds ?? []).join(',')}`
      : '__new__'
    const prevRoleId = initializedKeyRef.current?.split(':')[0] ?? null
    const nextRoleId = role ? role.id : '__new__'
    // 同角色在用户已开始手改后不再被后台刷新覆盖；若未动过表单且拉回更新的详情/SOUL.md，则同步刷新表单
    if (initializedKeyRef.current === nextKey) return
    if (prevRoleId === nextRoleId && dirtyRef.current) return
    initializedKeyRef.current = nextKey
    dirtyRef.current = false
    setError('')
    setDeleteOpen(false)
    setDeleteMemories(false)
    if (role) {
      const isCompanion = role.companionConfig?.mode === 'companion'
      setName(role.name)
      setSlug(role.slug)
      setDescription(role.description)
      setAvatar(role.avatar)
      setModelId(role.modelId ?? '')
      setThinkingLevel(role.thinkingLevel ?? '')
      setSystemPrompt(role.systemPrompt ?? '')
      setUserProfile(role.userProfile ?? '')
      setUseGlobalUserProfile(role.useGlobalUserProfile !== false)
      setExamples(role.examples ?? '')
      setCompanionConfig(
        role.companionConfig
          ? {
              ...DEFAULT_ASSISTANT_COMPANION_CONFIG,
              ...role.companionConfig,
              proactive: {
                ...DEFAULT_ASSISTANT_COMPANION_CONFIG.proactive,
                ...role.companionConfig.proactive,
              },
              ...(role.companionConfig.voice ? { voice: { ...role.companionConfig.voice } } : {}),
            }
          : DEFAULT_ASSISTANT_COMPANION_CONFIG
      )
      setMemoryPolicy(role.memoryPolicy)
      setTagsInput(role.knowledgeTags.join(', '))
      setCapabilities({
        ...role.capabilities,
        bash: typeof role.capabilities.bash === 'boolean' ? role.capabilities.bash : !isCompanion,
      })
      setSelectedMcpIds(role.capabilities.mcpServerIds ?? [])
      setDisabledSkillIds(role.capabilities.disabledSkillIds ?? [])
    } else {
      setName('')
      setSlug('')
      setDescription('')
      setAvatar('sparkles')
      setModelId('')
      setThinkingLevel('')
      setSystemPrompt('')
      setUserProfile('')
      setUseGlobalUserProfile(true)
      setExamples('')
      setCompanionConfig(DEFAULT_ASSISTANT_COMPANION_CONFIG)
      setMemoryPolicy('global_plus_role')
      setTagsInput('')
      setCapabilities(DEFAULT_CAPABILITIES)
      setSelectedMcpIds([])
      setDisabledSkillIds([])
    }
  }, [open, role, hasWizard])

  const applyTemplate = (tpl: CloudRoleTemplateRow | null) => {
    dirtyRef.current = true
    if (!tpl) {
      setName('')
      setSlug('')
      setDescription('')
      setAvatar('sparkles')
      setThinkingLevel('')
      setSystemPrompt('')
      setUserProfile('')
      setUseGlobalUserProfile(true)
      setExamples('')
      setCompanionConfig(DEFAULT_ASSISTANT_COMPANION_CONFIG)
      setMemoryPolicy('global_plus_role')
      setTagsInput('')
      setCapabilities(DEFAULT_CAPABILITIES)
      setSelectedMcpIds([])
      setDisabledSkillIds([])
      return
    }
    const isCompanionTpl = tpl.companionConfig?.mode === 'companion'
    setName(tpl.name)
    setSlug(tpl.slug)
    setDescription(tpl.description)
    setAvatar(tpl.avatar)
    setThinkingLevel(tpl.thinkingLevel ?? '')
    setSystemPrompt(tpl.systemPrompt)
    setUserProfile(tpl.userProfile ?? '')
    setUseGlobalUserProfile(tpl.useGlobalUserProfile !== false)
    setExamples(tpl.examples ?? '')
    setCompanionConfig(
      tpl.companionConfig
        ? {
            ...DEFAULT_COMPANION_CONFIG,
            ...tpl.companionConfig,
            proactive: {
              ...DEFAULT_COMPANION_CONFIG.proactive,
              ...tpl.companionConfig.proactive,
            },
          }
        : DEFAULT_ASSISTANT_COMPANION_CONFIG
    )
    setMemoryPolicy(tpl.memoryPolicy)
    setTagsInput(tpl.knowledgeTags.join(', '))
    setCapabilities({
      ...tpl.capabilities,
      bash: typeof tpl.capabilities.bash === 'boolean' ? tpl.capabilities.bash : !isCompanionTpl,
    })
    setSelectedMcpIds(tpl.capabilities.mcpServerIds ?? [])
    setDisabledSkillIds(tpl.capabilities.disabledSkillIds ?? [])
  }

  const switchRoleMode = (nextMode: CloudRoleModeName) => {
    dirtyRef.current = true
    const prevMode = companionConfig.mode
    if (prevMode !== nextMode) {
      // 陪伴模式默认关闭 Bash，切回助理模式恢复默认开启（用户仍可在下方手动覆盖）
      setCapabilities((prev) => ({
        ...prev,
        bash: nextMode === 'assistant',
      }))
    }
    setCompanionConfig((prev) => {
      if (prev.mode === nextMode) return prev
      if (nextMode === 'companion') {
        return {
          ...DEFAULT_COMPANION_CONFIG,
          ...prev,
          mode: 'companion',
          burstCoalesceMs: prev.burstCoalesceMs > 0 ? prev.burstCoalesceMs : 2000,
          splitReplies: prev.mode === 'assistant' ? true : prev.splitReplies,
          proactive:
            prev.proactive.level === 'off'
              ? { ...DEFAULT_COMPANION_CONFIG.proactive }
              : prev.proactive,
        }
      }
      return {
        ...prev,
        mode: 'assistant',
      }
    })
  }

  const toggleCap = (
    key: Exclude<keyof CloudRoleCapabilitiesRow, 'mcpMode' | 'mcpServerIds' | 'disabledSkillIds'>
  ) => {
    dirtyRef.current = true
    setCapabilities((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const toggleSkillEnabled = (skillId: string) => {
    dirtyRef.current = true
    setDisabledSkillIds((prev) =>
      prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId]
    )
  }

  const setMcpMode = (mode: CloudRoleMcpModeName) => {
    dirtyRef.current = true
    setCapabilities((prev) => ({
      ...prev,
      mcpMode: mode,
      ...(mode === 'selected' ? { mcpServerIds: selectedMcpIds } : {}),
    }))
  }

  const toggleMcpServer = (serverId: string) => {
    dirtyRef.current = true
    setSelectedMcpIds((prev) =>
      prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId]
    )
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      setError(t('cloudRolesFieldName'))
      return
    }
    setSaving(true)
    setError('')
    try {
      const cleanedDisabledSkills = Array.from(
        new Set(disabledSkillIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
      ).sort()
      const payload: CloudRoleSaveInput = {
        name: name.trim(),
        ...(slug.trim() ? { slug: slug.trim() } : {}),
        avatar,
        description: description.trim(),
        systemPrompt,
        userProfile,
        examples,
        modelId: modelId.trim() || null,
        thinkingLevel: thinkingLevel.trim() || null,
        memoryPolicy,
        knowledgeTags: parseCloudTagsInput(tagsInput),
        useGlobalUserProfile,
        companionConfig,
        capabilities: {
          ...capabilities,
          bash: Boolean(capabilities.bash),
          disabledSkillIds: cleanedDisabledSkills,
          ...(capabilities.mcpMode === 'selected' ? { mcpServerIds: selectedMcpIds } : {}),
        },
      }
      const res = await onSave(payload, role?.id)
      if (!res.ok) {
        setError(res.error || 'Failed to save role')
        return
      }
      if (role?.id) {
        cloudAudioPlayer.clearCache(`tts:${role.id}:`)
      }
      if (!role && wizardId) {
        void Promise.resolve(onWizardReset?.(wizardId)).catch(() => undefined)
        setWizardId(undefined)
        setWizardMessages([])
        setWizardDraft({})
        setWizardTurnCount(0)
        setWizardError('')
      }
      onClose()
    } finally {
      setSaving(false)
    }
  }

  const buildDraftFromCurrentForm = (): CloudRoleWizardDraft => {
    const tags = parseCloudTagsInput(tagsInput)
    return {
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(slug.trim() ? { slug: slug.trim() } : {}),
      avatar,
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(systemPrompt.trim() ? { systemPrompt } : {}),
      ...(userProfile.trim() ? { userProfile } : {}),
      ...(examples.trim() ? { examples } : {}),
      useGlobalUserProfile,
      memoryPolicy,
      ...(tags.length > 0 ? { knowledgeTags: tags } : {}),
      capabilities: {
        ...capabilities,
        bash: Boolean(capabilities.bash),
        disabledSkillIds,
        ...(capabilities.mcpMode === 'selected' ? { mcpServerIds: selectedMcpIds } : {}),
      },
      companionConfig,
    }
  }

  const applyDraftToFormFields = (draft: CloudRoleWizardDraft) => {
    dirtyRef.current = true
    if (draft.name) setName(draft.name)
    if (draft.slug) setSlug(draft.slug)
    if (draft.avatar) setAvatar(draft.avatar)
    if (draft.description !== undefined) setDescription(draft.description)
    if (draft.systemPrompt !== undefined) setSystemPrompt(draft.systemPrompt)
    if (draft.userProfile !== undefined) setUserProfile(draft.userProfile)
    if (draft.useGlobalUserProfile !== undefined) {
      setUseGlobalUserProfile(draft.useGlobalUserProfile)
    }
    if (draft.examples !== undefined) setExamples(draft.examples)
    if (draft.memoryPolicy) setMemoryPolicy(draft.memoryPolicy)
    if (Array.isArray(draft.knowledgeTags)) setTagsInput(draft.knowledgeTags.join(', '))
    const draftIsComp = draft.companionConfig?.mode === 'companion'
    if (draft.companionConfig) {
      const baseCfg = draftIsComp ? DEFAULT_COMPANION_CONFIG : DEFAULT_ASSISTANT_COMPANION_CONFIG
      setCompanionConfig({
        ...baseCfg,
        ...draft.companionConfig,
        proactive: {
          ...baseCfg.proactive,
          ...(draft.companionConfig.proactive ?? {}),
        },
      })
    }
    if (draft.capabilities) {
      setCapabilities((prev) => ({
        ...prev,
        ...draft.capabilities,
        bash:
          typeof draft.capabilities?.bash === 'boolean'
            ? draft.capabilities.bash
            : draft.companionConfig
              ? !draftIsComp
              : prev.bash,
      }))
      if (Array.isArray(draft.capabilities.mcpServerIds)) {
        setSelectedMcpIds(draft.capabilities.mcpServerIds)
      }
      if (Array.isArray(draft.capabilities.disabledSkillIds)) {
        setDisabledSkillIds(draft.capabilities.disabledSkillIds)
      }
    } else if (draft.companionConfig) {
      setCapabilities((prev) => ({ ...prev, bash: !draftIsComp }))
    }
  }

  const handleWizardSend = async (text: string) => {
    if (!onWizardTurn || wizardSending) return
    setWizardSending(true)
    setWizardError('')
    const userMsg: CloudRoleWizardMessage = {
      id: `wu-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      text,
    }
    setWizardMessages((prev) => [...prev, userMsg])
    try {
      const mergedDraft = dirtyRef.current
        ? { ...wizardDraft, ...buildDraftFromCurrentForm() }
        : Object.keys(wizardDraft).length > 0
          ? wizardDraft
          : undefined
      const res = await onWizardTurn({
        wizardId,
        message: text,
        currentDraft: mergedDraft,
        language,
      })
      if (!res.ok) {
        setWizardError(res.error || 'Wizard failed')
        setWizardMessages((prev) => prev.filter((m) => m.id !== userMsg.id))
        return
      }
      if (res.wizardId) setWizardId(res.wizardId)
      if (res.draft) setWizardDraft(res.draft)
      if (typeof res.turnCount === 'number') setWizardTurnCount(res.turnCount)
      const assistantMsg: CloudRoleWizardMessage = {
        id: `wa-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'assistant',
        text: res.reply ?? '',
        draftUpdated: Boolean(res.draftUpdated),
      }
      setWizardMessages((prev) => [...prev, assistantMsg])
    } catch (err) {
      setWizardError(err instanceof Error ? err.message : String(err))
      setWizardMessages((prev) => prev.filter((m) => m.id !== userMsg.id))
    } finally {
      setWizardSending(false)
    }
  }

  const handleWizardReset = async () => {
    const prevId = wizardId
    setWizardId(undefined)
    setWizardMessages([])
    setWizardDraft({})
    setWizardTurnCount(0)
    setWizardError('')
    if (prevId && onWizardReset) {
      await Promise.resolve(onWizardReset(prevId)).catch(() => undefined)
    }
  }

  const handleWizardApplyToForm = () => {
    applyDraftToFormFields(wizardDraft)
    setCreateTab('form')
  }

  const handleWizardCreateDirect = async () => {
    const finalName = wizardDraft.name?.trim()
    if (!finalName || saving) return
    setSaving(true)
    setWizardError('')
    try {
      const isComp = wizardDraft.companionConfig?.mode === 'companion'
      const baseCfg = isComp ? DEFAULT_COMPANION_CONFIG : DEFAULT_ASSISTANT_COMPANION_CONFIG
      const payload: CloudRoleSaveInput = {
        name: finalName,
        ...(wizardDraft.slug?.trim() ? { slug: wizardDraft.slug.trim() } : {}),
        avatar: wizardDraft.avatar ?? (isComp ? 'heart' : 'sparkles'),
        description: wizardDraft.description ?? '',
        systemPrompt: wizardDraft.systemPrompt ?? '',
        userProfile: wizardDraft.userProfile ?? '',
        examples: wizardDraft.examples ?? '',
        useGlobalUserProfile: wizardDraft.useGlobalUserProfile !== false,
        memoryPolicy: wizardDraft.memoryPolicy ?? (isComp ? 'role_only' : 'global_plus_role'),
        knowledgeTags: wizardDraft.knowledgeTags ?? [],
        capabilities: {
          ...DEFAULT_CAPABILITIES,
          desktopDispatch: false,
          mcpMode: 'none',
          bash: !isComp,
          ...(wizardDraft.capabilities ?? {}),
        },
        companionConfig: wizardDraft.companionConfig
          ? {
              ...baseCfg,
              ...wizardDraft.companionConfig,
              proactive: {
                ...baseCfg.proactive,
                ...(wizardDraft.companionConfig.proactive ?? {}),
              },
            }
          : DEFAULT_ASSISTANT_COMPANION_CONFIG,
      }
      const res = await onSave(payload, undefined)
      if (!res.ok) {
        setWizardError(res.error || 'Failed to save role')
        return
      }
      await handleWizardReset()
      onClose()
    } finally {
      setSaving(false)
    }
  }

  const handleToggleArchive = async () => {
    if (!role || role.isDefault) return
    setSaving(true)
    setError('')
    try {
      const res = await onSave(
        {
          name: role.name,
          archived: !role.archived,
        },
        role.id
      )
      if (!res.ok) {
        setError(res.error || 'Failed to update role')
        return
      }
      onClose()
    } finally {
      setSaving(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!role || !onDelete) return
    setDeleting(true)
    setError('')
    try {
      const res = await onDelete(role.id, { deleteMemories })
      if (!res.ok) {
        setError(res.error || 'Failed to delete role')
        setDeleteOpen(false)
        return
      }
      setDeleteOpen(false)
      onClose()
    } finally {
      setDeleting(false)
    }
  }

  const capCheckboxes: Array<{
    key: Exclude<keyof CloudRoleCapabilitiesRow, 'mcpMode' | 'mcpServerIds' | 'disabledSkillIds'>
    label: string
  }> = [
    { key: 'webSearch', label: t('cloudRolesCapWebSearch') },
    { key: 'knowledgeRead', label: t('cloudRolesCapKbRead') },
    { key: 'knowledgeWrite', label: t('cloudRolesCapKbWrite') },
    { key: 'memoryReadWrite', label: t('cloudRolesCapMemory') },
    { key: 'schedules', label: t('cloudRolesCapSchedules') },
    { key: 'desktopDispatch', label: t('cloudRolesCapDispatch') },
    { key: 'subagents', label: t('cloudRolesCapSubagents') },
    { key: 'bash', label: t('cloudRolesCapBash') },
    { key: 'allowAsSubagent', label: t('cloudRolesCapAllowAsSubagent') },
  ]

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title={isEditing ? `${t('cloudRolesEdit')} · ${role.name}` : t('cloudRolesNew')}
        size="lg"
        closeLabel={t('close')}
      >
        {!isEditing && Boolean(onWizardTurn) && (
          <div className="flex items-center gap-1 border-b border-rule-hairline px-5 pt-2">
            <Tab
              size="sm"
              active={createTab === 'wizard'}
              label={t('cloudRoleWizardTabChat')}
              onSelect={() => {
                if (dirtyRef.current) {
                  setWizardDraft((prev) => ({ ...prev, ...buildDraftFromCurrentForm() }))
                }
                setCreateTab('wizard')
              }}
            />
            <Tab
              size="sm"
              active={createTab === 'form'}
              label={t('cloudRoleWizardTabForm')}
              onSelect={() => setCreateTab('form')}
            />
          </div>
        )}

        {!isEditing && Boolean(onWizardTurn) && createTab === 'wizard' ? (
          <div className="px-5 py-4">
            <CloudRoleWizardPanel
              messages={wizardMessages}
              draft={wizardDraft}
              turnCount={wizardTurnCount}
              sending={wizardSending}
              savingRole={saving}
              error={wizardError}
              language={language}
              onSendMessage={handleWizardSend}
              onReset={handleWizardReset}
              onApplyToForm={handleWizardApplyToForm}
              onCreateDirect={handleWizardCreateDirect}
            />
          </div>
        ) : (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          onInput={() => {
            dirtyRef.current = true
          }}
          onChange={() => {
            dirtyRef.current = true
          }}
          className="space-y-4 px-5 py-4"
        >
          {!isEditing && templates.length > 0 && (
            <div className="space-y-1.5">
              <Caption className="text-ink-muted">{t('cloudRolesTemplatesLabel')}</Caption>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => applyTemplate(null)}
                >
                  {t('cloudRolesTemplateBlank')}
                </Button>
                {templates.map((tpl) => (
                  <Button
                    key={tpl.key}
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => applyTemplate(tpl)}
                    className="gap-1.5"
                  >
                    <CloudRoleAvatarIcon avatar={tpl.avatar} size={12} />
                    <span>{tpl.name}</span>
                  </Button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2 rounded-sm border border-rule-hairline bg-sunken p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="type-label text-ink">{t('cloudRolesModeLabel')}</span>
              <div className="inline-flex rounded-sm border border-rule-control bg-surface p-0.5">
                <button
                  type="button"
                  aria-pressed={companionConfig.mode === 'assistant'}
                  onClick={() => switchRoleMode('assistant')}
                  className={`rounded-sm px-2.5 py-1 type-caption transition-colors ${
                    companionConfig.mode === 'assistant'
                      ? 'bg-accent text-accent-fg'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {t('cloudRolesModeAssistant')}
                </button>
                <button
                  type="button"
                  aria-pressed={companionConfig.mode === 'companion'}
                  onClick={() => switchRoleMode('companion')}
                  className={`rounded-sm px-2.5 py-1 type-caption transition-colors ${
                    companionConfig.mode === 'companion'
                      ? 'bg-accent text-accent-fg'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {t('cloudRolesModeCompanion')}
                </button>
              </div>
            </div>
            {companionConfig.mode === 'companion' && (
              <div className="space-y-3 border-t border-rule-hairline pt-2.5">
                <Caption className="text-ink-muted">{t('cloudRolesModeCompanionHint')}</Caption>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label={t('cloudRolesFieldNickname')} htmlFor="cloud-role-nickname">
                    <Input
                      id="cloud-role-nickname"
                      value={companionConfig.userNickname ?? ''}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({ ...prev, userNickname: e.target.value }))
                      }
                      placeholder={t('cloudRolesFieldNicknamePlaceholder')}
                      maxLength={40}
                    />
                  </Field>
                  <Field label={t('cloudRolesFieldRelationship')} htmlFor="cloud-role-relationship">
                    <Input
                      id="cloud-role-relationship"
                      value={companionConfig.relationship ?? ''}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({ ...prev, relationship: e.target.value }))
                      }
                      placeholder={t('cloudRolesFieldRelationshipPlaceholder')}
                      maxLength={80}
                    />
                  </Field>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label={t('cloudRolesFieldReplyLength')}>
                    <Select
                      value={companionConfig.replyLength}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({
                          ...prev,
                          replyLength: e.target.value as CloudRoleReplyLengthName,
                        }))
                      }
                    >
                      <option value="short">{t('cloudRolesReplyShort')}</option>
                      <option value="balanced">{t('cloudRolesReplyBalanced')}</option>
                      <option value="detailed">{t('cloudRolesReplyDetailed')}</option>
                    </Select>
                  </Field>
                  <Field label={t('cloudRolesFieldBurstCoalesce')}>
                    <Select
                      value={String(companionConfig.burstCoalesceMs)}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({
                          ...prev,
                          burstCoalesceMs: Number.parseInt(e.target.value, 10) || 0,
                        }))
                      }
                    >
                      <option value="0">{t('cloudRolesBurstOff')}</option>
                      <option value="1500">1.5 s</option>
                      <option value="2000">2.0 s</option>
                      <option value="3000">3.0 s</option>
                    </Select>
                  </Field>
                </div>

                <div className="flex flex-wrap gap-4">
                  <label className="flex cursor-pointer items-center gap-2 type-caption text-ink">
                    <input
                      type="checkbox"
                      checked={companionConfig.antiSlop}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({ ...prev, antiSlop: e.target.checked }))
                      }
                      className="h-3.5 w-3.5 rounded-sm border-rule-control accent-accent"
                    />
                    <span>{t('cloudRolesFieldAntiSlop')}</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 type-caption text-ink">
                    <input
                      type="checkbox"
                      checked={companionConfig.splitReplies}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({ ...prev, splitReplies: e.target.checked }))
                      }
                      className="h-3.5 w-3.5 rounded-sm border-rule-control accent-accent"
                    />
                    <span>{t('cloudRolesFieldSplitReplies')}</span>
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field label={t('cloudRolesFieldProactiveLevel')}>
                    <Select
                      value={companionConfig.proactive.level}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({
                          ...prev,
                          proactive: {
                            ...prev.proactive,
                            level: e.target.value as CloudRoleProactiveLevelName,
                          },
                        }))
                      }
                    >
                      <option value="off">{t('cloudRolesProactiveOff')}</option>
                      <option value="events_only">{t('cloudRolesProactiveEventsOnly')}</option>
                      <option value="gentle">{t('cloudRolesProactiveGentle')}</option>
                    </Select>
                  </Field>
                  <Field label={t('cloudRolesFieldProactiveMaxPerDay')}>
                    <Select
                      value={String(companionConfig.proactive.maxPerDay)}
                      disabled={companionConfig.proactive.level === 'off'}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({
                          ...prev,
                          proactive: {
                            ...prev.proactive,
                            maxPerDay: Number.parseInt(e.target.value, 10) || 1,
                          },
                        }))
                      }
                    >
                      <option value="1">1</option>
                      <option value="2">2</option>
                      <option value="3">3</option>
                      <option value="4">4</option>
                    </Select>
                  </Field>
                  <Field label={t('cloudRolesFieldProactiveMinGapHours')}>
                    <Select
                      value={String(companionConfig.proactive.minGapHours)}
                      disabled={companionConfig.proactive.level === 'off'}
                      onChange={(e) =>
                        setCompanionConfig((prev) => ({
                          ...prev,
                          proactive: {
                            ...prev.proactive,
                            minGapHours: Number.parseInt(e.target.value, 10) || 6,
                          },
                        }))
                      }
                    >
                      <option value="2">2 h</option>
                      <option value="4">4 h</option>
                      <option value="6">6 h</option>
                      <option value="8">8 h</option>
                      <option value="12">12 h</option>
                      <option value="24">24 h</option>
                    </Select>
                  </Field>
                </div>

                <Field
                  label={t('cloudRolesFieldExamples')}
                  hint={t('cloudRolesFieldExamplesHint', {
                    slug: role?.id || slug.trim() || 'role-id',
                  })}
                >
                  <Textarea
                    value={examples}
                    onChange={(e) => setExamples(e.target.value)}
                    placeholder={t('cloudRolesFieldExamplesPlaceholder')}
                    rows={4}
                  />
                  <CloudDocBudgetHint docName="EXAMPLES.md" content={examples} language={language} />
                </Field>
              </div>
            )}
          </div>

          <div className="space-y-2 rounded-sm border border-rule-hairline bg-sunken p-3">
            <span className="type-label text-ink">{t('cloudRoleVoiceSection')}</span>
            <label className="flex cursor-pointer items-center gap-2 type-caption text-ink">
              <input
                type="checkbox"
                checked={Boolean(companionConfig.voice?.enabled)}
                onChange={(e) => {
                  dirtyRef.current = true
                  const checked = e.target.checked
                  setCompanionConfig((prev) => ({
                    ...prev,
                    voice: {
                      ...(prev.voice ?? { enabled: false }),
                      enabled: checked,
                    },
                  }))
                }}
                className="h-3.5 w-3.5 rounded-sm border-rule-control accent-accent"
              />
              <span>{t('cloudRoleVoiceEnabled')}</span>
            </label>
            {companionConfig.voice?.enabled && (
              <div className="space-y-2.5 border-t border-rule-hairline pt-2.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label={t('cloudRoleVoiceIdLabel')} htmlFor="cloud-role-voice-id">
                    <Input
                      id="cloud-role-voice-id"
                      value={companionConfig.voice.voiceId ?? ''}
                      onChange={(e) => {
                        dirtyRef.current = true
                        const val = e.target.value
                        setCompanionConfig((prev) => ({
                          ...prev,
                          voice: {
                            ...(prev.voice ?? { enabled: true }),
                            enabled: true,
                            voiceId: val,
                          },
                        }))
                      }}
                      placeholder="alloy / nova / shimmer"
                      maxLength={80}
                    />
                  </Field>
                  <Field label={t('cloudRoleVoiceSpeedLabel')} htmlFor="cloud-role-voice-speed">
                    <Select
                      id="cloud-role-voice-speed"
                      value={String(companionConfig.voice.speed ?? 1)}
                      onChange={(e) => {
                        dirtyRef.current = true
                        const parsed = Number.parseFloat(e.target.value)
                        setCompanionConfig((prev) => ({
                          ...prev,
                          voice: {
                            ...(prev.voice ?? { enabled: true }),
                            enabled: true,
                            speed: Number.isFinite(parsed) ? parsed : 1,
                          },
                        }))
                      }}
                    >
                      <option value="0.75">0.75x</option>
                      <option value="0.9">0.9x</option>
                      <option value="1">1.0x</option>
                      <option value="1.15">1.15x</option>
                      <option value="1.25">1.25x</option>
                      <option value="1.5">1.5x</option>
                    </Select>
                  </Field>
                </div>
                <label className="flex cursor-pointer items-center gap-2 type-caption text-ink">
                  <input
                    type="checkbox"
                    checked={Boolean(companionConfig.voice.autoPlay)}
                    onChange={(e) => {
                      dirtyRef.current = true
                      const checked = e.target.checked
                      setCompanionConfig((prev) => ({
                        ...prev,
                        voice: {
                          ...(prev.voice ?? { enabled: true }),
                          enabled: true,
                          autoPlay: checked,
                        },
                      }))
                    }}
                    className="h-3.5 w-3.5 rounded-sm border-rule-control accent-accent"
                  />
                  <span>{t('cloudRoleVoiceAutoPlay')}</span>
                </label>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('cloudRolesFieldName')} htmlFor="cloud-role-name">
              <Input
                id="cloud-role-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('cloudRolesFieldNamePlaceholder')}
                maxLength={80}
                required
              />
            </Field>
            <Field label={t('cloudRolesFieldSlug')} htmlFor="cloud-role-slug">
              <Input
                id="cloud-role-slug"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder={t('cloudRolesFieldSlugPlaceholder')}
                maxLength={48}
                disabled={Boolean(role?.isDefault)}
              />
            </Field>
          </div>

          <Field label={t('cloudRolesFieldDesc')} htmlFor="cloud-role-desc">
            <Input
              id="cloud-role-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('cloudRolesFieldDescPlaceholder')}
              maxLength={400}
            />
          </Field>

          <Field label={t('cloudRolesFieldAvatar')}>
            <div className="flex flex-wrap gap-1.5">
              {CLOUD_ROLE_AVATAR_KEYS.map((key) => {
                const selected = avatar === key
                return (
                  <button
                    key={key}
                    type="button"
                    aria-label={key}
                    aria-pressed={selected}
                    onClick={() => {
                      dirtyRef.current = true
                      setAvatar(key)
                    }}
                    className={`flex h-8 w-8 items-center justify-center rounded-sm border transition-colors ${
                      selected
                        ? 'border-accent bg-accent text-accent-fg'
                        : 'border-rule-control bg-surface text-ink-muted hover:bg-hover hover:text-ink'
                    }`}
                  >
                    <CloudRoleAvatarIcon avatar={key} size={15} />
                  </button>
                )
              })}
            </div>
          </Field>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('cloudRolesFieldModel')}>
              <Select value={modelId} onChange={(e) => setModelId(e.target.value)}>
                <option value="">{t('cloudRolesFieldModelInherit')}</option>
                {catalogModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name ? `${m.name} (${m.id})` : m.id}
                  </option>
                ))}
                {modelId && !catalogModels.some((m) => m.id === modelId) && (
                  <option value={modelId}>{modelId}</option>
                )}
              </Select>
            </Field>

            <Field label={t('cloudRolesFieldThinking')}>
              <Select
                value={thinkingLevel}
                onChange={(e) => {
                  dirtyRef.current = true
                  setThinkingLevel(e.target.value)
                }}
              >
                <option value="">{t('cloudRolesFieldThinkingInherit')}</option>
                {THINKING_OPTIONS.map((level) => {
                  const labelKeyMap: Record<string, TranslationKey> = {
                    off: 'cloudSessionThinkingOff',
                    minimal: 'cloudSessionThinkingMinimal',
                    low: 'cloudSessionThinkingLow',
                    medium: 'cloudSessionThinkingMedium',
                    high: 'cloudSessionThinkingHigh',
                    xhigh: 'cloudSessionThinkingXhigh',
                    max: 'cloudSessionThinkingMax',
                  }
                  const key = labelKeyMap[level]
                  return (
                    <option key={level} value={level}>
                      {key ? t(key) : level}
                    </option>
                  )
                })}
              </Select>
            </Field>
          </div>

          <Field
            label={t('cloudRolesFieldPrompt')}
            hint={
              role?.isDefault
                ? t('cloudRolesFieldPromptDefaultHint')
                : t('cloudRolesFieldPromptDiskHint', {
                    slug: role?.id || slug.trim() || 'role-id',
                  })
            }
          >
            <Textarea
              value={systemPrompt}
              onChange={(e) => {
                dirtyRef.current = true
                setSystemPrompt(e.target.value)
              }}
              placeholder={t('cloudRolesFieldPromptPlaceholder')}
              rows={5}
            />
            <CloudDocBudgetHint docName="SOUL.md" content={systemPrompt} language={language} />
          </Field>

          <div className="space-y-3 rounded-sm border border-rule-hairline bg-sunken p-3">
            <label className="flex cursor-pointer items-start gap-2 type-caption text-ink">
              <input
                type="checkbox"
                checked={useGlobalUserProfile}
                onChange={(e) => {
                  dirtyRef.current = true
                  setUseGlobalUserProfile(e.target.checked)
                }}
                className="mt-0.5 h-3.5 w-3.5 rounded-sm border-rule-control accent-accent"
              />
              <span className="flex flex-col gap-0.5">
                <span className="type-label text-ink">
                  {t('cloudRolesFieldUseGlobalUserProfile')}
                </span>
                <Caption className="text-ink-muted">
                  {t('cloudRolesFieldUseGlobalUserProfileHint')}
                </Caption>
              </span>
            </label>

            <Field
              label={t('cloudRolesFieldUserProfile')}
              hint={t('cloudRolesFieldUserProfileHint', {
                slug: role?.id || slug.trim() || 'role-id',
              })}
            >
              <Textarea
                value={userProfile}
                onChange={(e) => {
                  dirtyRef.current = true
                  setUserProfile(e.target.value)
                }}
                placeholder={t('cloudRolesFieldUserProfilePlaceholder')}
                rows={4}
              />
              <CloudDocBudgetHint
                docName="ROLE_USER.md"
                content={userProfile}
                language={language}
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('cloudRolesFieldMemoryPolicy')}>
              <Select
                value={memoryPolicy}
                onChange={(e) => setMemoryPolicy(e.target.value as CloudRoleMemoryPolicyName)}
              >
                <option value="global_plus_role">{t('cloudRolesMemoryGlobalPlusRole')}</option>
                <option value="role_only">{t('cloudRolesMemoryRoleOnly')}</option>
                <option value="global_only">{t('cloudRolesMemoryGlobalOnly')}</option>
              </Select>
            </Field>
            <Field label={t('cloudRolesFieldTags')}>
              <Input
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder={t('cloudRolesFieldTagsPlaceholder')}
              />
            </Field>
          </div>

          <div className="space-y-2 rounded-sm border border-rule-hairline bg-sunken p-3">
            <span className="type-label text-ink">{t('cloudRolesFieldCaps')}</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {capCheckboxes.map((item) => (
                <label
                  key={item.key}
                  className="flex cursor-pointer items-center gap-2 type-caption text-ink"
                >
                  <input
                    type="checkbox"
                    checked={Boolean(capabilities[item.key])}
                    onChange={() => toggleCap(item.key)}
                    className="h-3.5 w-3.5 rounded-sm border-rule-control accent-accent"
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>
            {companionConfig.mode === 'companion' && (
              <Caption className="block text-ink-muted">
                {t('cloudRolesCapBashCompanionHint')}
              </Caption>
            )}

            <div className="border-t border-rule-hairline pt-2">
              <Field label={t('cloudRolesFieldMcpMode')} htmlFor="cloud-role-mcp-mode">
                <Select
                  id="cloud-role-mcp-mode"
                  value={capabilities.mcpMode}
                  onChange={(e) => setMcpMode(e.target.value as CloudRoleMcpModeName)}
                >
                  <option value="all">{t('cloudRolesMcpAll')}</option>
                  <option value="selected">{t('cloudRolesMcpSelected')}</option>
                  <option value="none">{t('cloudRolesMcpNone')}</option>
                </Select>
              </Field>

              {capabilities.mcpMode === 'selected' && mcpServers.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {mcpServers.map((srv) => (
                    <label
                      key={srv.id}
                      className="flex cursor-pointer items-center gap-1.5 rounded-sm border border-rule-hairline bg-surface px-2 py-1 type-caption text-ink"
                    >
                      <input
                        type="checkbox"
                        checked={selectedMcpIds.includes(srv.id)}
                        onChange={() => toggleMcpServer(srv.id)}
                        className="h-3.5 w-3.5 accent-accent"
                      />
                      <span>{srv.name || srv.id}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2 border-t border-rule-hairline pt-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="type-label text-ink">{t('cloudRolesFieldSkills')}</span>
                  {skills.length > 0 && (
                    <Caption className="text-ink-muted">
                      {t('cloudRolesSkillsCount', {
                        enabled: skills.filter((s) => !disabledSkillIds.includes(s.id)).length,
                        total: skills.length,
                      })}
                    </Caption>
                  )}
                </div>
                {skills.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        dirtyRef.current = true
                        setDisabledSkillIds([])
                      }}
                    >
                      {t('cloudRolesSkillsSelectAll')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        dirtyRef.current = true
                        setDisabledSkillIds(skills.map((s) => s.id))
                      }}
                    >
                      {t('cloudRolesSkillsDeselectAll')}
                    </Button>
                  </div>
                )}
              </div>
              <Caption className="block text-ink-muted">{t('cloudRolesFieldSkillsHint')}</Caption>
              {skills.length === 0 ? (
                <Caption className="block text-ink-muted">{t('cloudRolesSkillsEmpty')}</Caption>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {skills.map((skill) => {
                    const enabled = !disabledSkillIds.includes(skill.id)
                    return (
                      <label
                        key={skill.id}
                        title={skill.description || skill.id}
                        className="flex cursor-pointer items-center gap-1.5 rounded-sm border border-rule-hairline bg-surface px-2 py-1 type-caption text-ink"
                      >
                        <input
                          type="checkbox"
                          checked={enabled}
                          onChange={() => toggleSkillEnabled(skill.id)}
                          className="h-3.5 w-3.5 accent-accent"
                        />
                        <span>{skill.name || skill.id}</span>
                        {skill.name && skill.name !== skill.id && (
                          <Caption className="text-ink-muted">({skill.id})</Caption>
                        )}
                      </label>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {error && <StatusText tone="danger">{error}</StatusText>}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule-hairline pt-3">
            <div className="flex items-center gap-2">
              {isEditing && !role.isDefault && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={saving}
                    onClick={() => void handleToggleArchive()}
                    className="gap-1.5"
                  >
                    {role.archived ? (
                      <>
                        <ArchiveRestore size={13} aria-hidden="true" />
                        <span>{t('cloudRolesUnarchive')}</span>
                      </>
                    ) : (
                      <>
                        <Archive size={13} aria-hidden="true" />
                        <span>{t('cloudRolesArchive')}</span>
                      </>
                    )}
                  </Button>
                  {onDelete && (
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      disabled={saving}
                      onClick={() => setDeleteOpen(true)}
                      className="gap-1.5"
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      <span>{t('cloudRolesDelete')}</span>
                    </Button>
                  )}
                </>
              )}
            </div>

            <div className="flex items-center gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={onClose}>
                {t('cancel')}
              </Button>
              <Button type="submit" variant="primary" size="sm" disabled={saving}>
                {isEditing ? t('cloudRolesSave') : t('cloudRolesCreate')}
              </Button>
            </div>
          </div>
        </form>
        )}
      </Modal>

      {isEditing && !role.isDefault && (
        <CloudConfirmDangerModal
          open={deleteOpen}
          title={t('cloudRolesDeleteConfirmTitle', { name: role.name })}
          description={t('cloudRolesDeleteConfirmDesc')}
          confirmLabel={t('cloudRolesDelete')}
          language={language}
          busy={deleting}
          onCancel={() => setDeleteOpen(false)}
          onConfirm={() => void handleConfirmDelete()}
        >
          <label className="mt-2 flex cursor-pointer items-center gap-2 type-caption text-ink">
            <input
              type="checkbox"
              checked={deleteMemories}
              onChange={(e) => setDeleteMemories(e.target.checked)}
              className="h-3.5 w-3.5 accent-danger"
            />
            <span>{t('cloudRolesDeleteAlsoMemories')}</span>
          </label>
        </CloudConfirmDangerModal>
      )}
    </>
  )
}
