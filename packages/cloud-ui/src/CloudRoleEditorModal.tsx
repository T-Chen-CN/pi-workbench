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
  Textarea,
} from '@pi-workbench/ui'
import { CloudConfirmDangerModal } from './ConfirmDangerModal'
import { CloudRoleAvatarIcon } from './CloudRoleAvatarIcon'
import { parseCloudTagsInput } from './format'
import {
  CLOUD_ROLE_AVATAR_KEYS,
  type CloudCatalogModel,
  type CloudRoleAvatarName,
  type CloudRoleCapabilitiesRow,
  type CloudRoleDetailRow,
  type CloudRoleMcpModeName,
  type CloudRoleMemoryPolicyName,
  type CloudRoleSaveInput,
  type CloudRoleTemplateRow,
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
  mcpMode: 'all',
  allowAsSubagent: true,
}

export interface CloudRoleEditorModalProps {
  open: boolean
  /** 传入角色详情为编辑模式，传 null 为新建模式 */
  role: CloudRoleDetailRow | null
  templates?: CloudRoleTemplateRow[]
  catalogModels?: CloudCatalogModel[]
  mcpServers?: Array<{ id: string; name: string; enabled: boolean }>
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
}

/**
 * 桌面端与云端 Web 共用的多角色创建/编辑弹窗（含一键模板、能力白名单、记忆策略与 MCP 权限收敛）。
 */
export const CloudRoleEditorModal: React.FC<CloudRoleEditorModalProps> = ({
  open,
  role,
  templates = [],
  catalogModels = [],
  mcpServers = [],
  language = 'zh',
  onClose,
  onSave,
  onDelete,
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
  const [memoryPolicy, setMemoryPolicy] = useState<CloudRoleMemoryPolicyName>('global_plus_role')
  const [tagsInput, setTagsInput] = useState('')
  const [capabilities, setCapabilities] = useState<CloudRoleCapabilitiesRow>(DEFAULT_CAPABILITIES)
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteMemories, setDeleteMemories] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const initializedKeyRef = useRef<string | null>(null)
  const dirtyRef = useRef(false)

  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null
      dirtyRef.current = false
      return
    }
    const nextKey = role
      ? `${role.id}:${role.updatedAt ?? 0}:${(role.systemPrompt ?? '').length}`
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
      setName(role.name)
      setSlug(role.slug)
      setDescription(role.description)
      setAvatar(role.avatar)
      setModelId(role.modelId ?? '')
      setThinkingLevel(role.thinkingLevel ?? '')
      setSystemPrompt(role.systemPrompt ?? '')
      setMemoryPolicy(role.memoryPolicy)
      setTagsInput(role.knowledgeTags.join(', '))
      setCapabilities(role.capabilities)
      setSelectedMcpIds(role.capabilities.mcpServerIds ?? [])
    } else {
      setName('')
      setSlug('')
      setDescription('')
      setAvatar('sparkles')
      setModelId('')
      setThinkingLevel('')
      setSystemPrompt('')
      setMemoryPolicy('global_plus_role')
      setTagsInput('')
      setCapabilities(DEFAULT_CAPABILITIES)
      setSelectedMcpIds([])
    }
  }, [open, role])

  const applyTemplate = (tpl: CloudRoleTemplateRow | null) => {
    if (!tpl) {
      setName('')
      setSlug('')
      setDescription('')
      setAvatar('sparkles')
      setSystemPrompt('')
      setMemoryPolicy('global_plus_role')
      setTagsInput('')
      setCapabilities(DEFAULT_CAPABILITIES)
      setSelectedMcpIds([])
      return
    }
    setName(tpl.name)
    setSlug(tpl.slug)
    setDescription(tpl.description)
    setAvatar(tpl.avatar)
    setSystemPrompt(tpl.systemPrompt)
    setMemoryPolicy(tpl.memoryPolicy)
    setTagsInput(tpl.knowledgeTags.join(', '))
    setCapabilities(tpl.capabilities)
    setSelectedMcpIds(tpl.capabilities.mcpServerIds ?? [])
  }

  const toggleCap = (
    key: Exclude<keyof CloudRoleCapabilitiesRow, 'mcpMode' | 'mcpServerIds'>
  ) => {
    setCapabilities((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const setMcpMode = (mode: CloudRoleMcpModeName) => {
    setCapabilities((prev) => ({
      ...prev,
      mcpMode: mode,
      ...(mode === 'selected' ? { mcpServerIds: selectedMcpIds } : {}),
    }))
  }

  const toggleMcpServer = (serverId: string) => {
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
      const payload: CloudRoleSaveInput = {
        name: name.trim(),
        ...(slug.trim() ? { slug: slug.trim() } : {}),
        avatar,
        description: description.trim(),
        systemPrompt,
        modelId: modelId.trim() || null,
        thinkingLevel: thinkingLevel.trim() || null,
        memoryPolicy,
        knowledgeTags: parseCloudTagsInput(tagsInput),
        capabilities: {
          ...capabilities,
          ...(capabilities.mcpMode === 'selected' ? { mcpServerIds: selectedMcpIds } : {}),
        },
      }
      const res = await onSave(payload, role?.id)
      if (!res.ok) {
        setError(res.error || 'Failed to save role')
        return
      }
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
    key: Exclude<keyof CloudRoleCapabilitiesRow, 'mcpMode' | 'mcpServerIds'>
    label: string
  }> = [
    { key: 'webSearch', label: t('cloudRolesCapWebSearch') },
    { key: 'knowledgeRead', label: t('cloudRolesCapKbRead') },
    { key: 'knowledgeWrite', label: t('cloudRolesCapKbWrite') },
    { key: 'memoryReadWrite', label: t('cloudRolesCapMemory') },
    { key: 'schedules', label: t('cloudRolesCapSchedules') },
    { key: 'desktopDispatch', label: t('cloudRolesCapDispatch') },
    { key: 'subagents', label: t('cloudRolesCapSubagents') },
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
                    onClick={() => setAvatar(key)}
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
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder={t('cloudRolesFieldPromptPlaceholder')}
              rows={5}
            />
          </Field>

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
                    checked={capabilities[item.key]}
                    onChange={() => toggleCap(item.key)}
                    className="h-3.5 w-3.5 rounded-sm border-rule-control accent-accent"
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>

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
