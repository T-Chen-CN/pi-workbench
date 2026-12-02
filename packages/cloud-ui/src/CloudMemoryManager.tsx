import React, { useEffect, useMemo, useState } from 'react'
import { Pencil, Pin, Plus, RefreshCw, Sparkles, Trash2 } from 'lucide-react'
import { translate, type Language, type TranslationKey } from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  Card,
  CardHeader,
  DataText,
  Input,
  Select,
  Spinner,
  Tab,
  Textarea,
} from '@pi-workbench/ui'
import { CloudConfirmDangerModal } from './ConfirmDangerModal'
import { CloudDocBudgetHint } from './CloudDocBudgetHint'
import { CloudProactivePanel } from './CloudProactivePanel'
import { formatCloudLocalDateKey, formatCloudTime, parseCloudTagsInput } from './format'
import type {
  CloudDocItem,
  CloudDreamItem,
  CloudEditableDocName,
  CloudMemoryItem,
  CloudMemoryKind,
  CloudProactiveLogRow,
  CloudRoleDiaryRow,
  CloudRoleLivingStateRow,
  CloudRoleOpenThreadRow,
  CloudRoleSummaryRow,
} from './types'

export const CLOUD_MEMORY_KINDS: readonly CloudMemoryKind[] = [
  'fact',
  'preference',
  'project',
  'decision',
  'todo',
  'episode',
  'milestone',
  'boundary',
  'relationship',
] as const

const MEMORY_KIND_KEY: Record<CloudMemoryKind, TranslationKey> = {
  fact: 'cloudMemoryKindFact',
  preference: 'cloudMemoryKindPreference',
  project: 'cloudMemoryKindProject',
  decision: 'cloudMemoryKindDecision',
  todo: 'cloudMemoryKindTodo',
  episode: 'cloudMemoryKindEpisode',
  milestone: 'cloudMemoryKindMilestone',
  boundary: 'cloudMemoryKindBoundary',
  relationship: 'cloudMemoryKindRelationship',
}

export function getCloudMemoryKindLabel(kind: CloudMemoryKind, language: Language = 'zh'): string {
  const key = MEMORY_KIND_KEY[kind]
  return key ? translate(language, key) : kind
}

export interface CloudMemoryMutationResult {
  ok: boolean
  error?: string
}

export interface CloudMemoryDreamResult {
  ok: boolean
  summary?: string
  error?: string
}

type FeedbackState = { text: string; tone: 'info' | 'error' } | null

export interface CloudMemoryManagerProps {
  memories: CloudMemoryItem[]
  docs: CloudDocItem[]
  dreams: CloudDreamItem[]
  docDrafts: Record<string, string>
  roles?: CloudRoleSummaryRow[]
  activeRoleId?: string
  loading?: boolean
  language?: Language
  /** `tabs` 用于桌面端弹窗；`cards` 用于云端 Web 独立标签页 */
  layout?: 'tabs' | 'cards'
  confirmDelete?: boolean
  showKindFilter?: boolean
  onDocDraftChange: (name: CloudEditableDocName, content: string) => void
  onRefresh: () => Promise<void>
  onAddMemory: (input: {
    kind: CloudMemoryKind
    content: string
    roleId?: string | null
  }) => Promise<CloudMemoryMutationResult>
  onUpdateMemory: (input: {
    id: string
    kind?: CloudMemoryKind
    content?: string
    tags?: string[]
    pinned?: boolean
    roleId?: string | null
  }) => Promise<CloudMemoryMutationResult>
  onDeleteMemory: (id: string) => Promise<CloudMemoryMutationResult>
  onSaveDoc: (input: {
    name: CloudEditableDocName
    content: string
    roleId?: string
  }) => Promise<CloudMemoryMutationResult>
  onRunDream: (roleId?: string | null) => Promise<CloudMemoryDreamResult>
  livingState?: CloudRoleLivingStateRow | null
  onSaveLivingState?: (input: {
    roleId: string
    summary: string
    moodHint: string
    openThreads: CloudRoleOpenThreadRow[]
  }) => Promise<CloudMemoryMutationResult>
  diaries?: CloudRoleDiaryRow[]
  onSaveDiary?: (input: {
    roleId: string
    dateKey: string
    content: string
    mood?: string | null
  }) => Promise<CloudMemoryMutationResult>
  onDeleteDiary?: (input: { roleId: string; entryId: string }) => Promise<CloudMemoryMutationResult>
  onLoadProactiveLogs?: (roleId: string, limit?: number) => Promise<CloudProactiveLogRow[]>
  onProactiveCheckNow?: (roleId: string) => Promise<{ ok?: boolean; error?: string } | void>
}

/**
 * 桌面端 CloudView 记忆弹窗与云端 Web 记忆页共用的记忆 / 留存文档 / 梦境整理管理组件。
 * 零桌面 store / Electron / fetch 耦合，全部操作通过回调注入。
 */
export const CloudMemoryManager: React.FC<CloudMemoryManagerProps> = ({
  memories,
  docs,
  dreams,
  docDrafts,
  roles = [],
  activeRoleId = 'default',
  loading = false,
  language = 'zh',
  layout = 'cards',
  confirmDelete = true,
  showKindFilter = false,
  onDocDraftChange,
  onRefresh,
  onAddMemory,
  onUpdateMemory,
  onDeleteMemory,
  onSaveDoc,
  onRunDream,
  livingState = null,
  onSaveLivingState,
  diaries = [],
  onSaveDiary,
  onDeleteDiary,
  onLoadProactiveLogs,
  onProactiveCheckNow,
}) => {
  const [tab, setTab] = useState<'memories' | 'docs' | 'dreams' | 'living' | 'diary' | 'proactive'>(
    'memories'
  )
  const [livingSummary, setLivingSummary] = useState('')
  const [livingMood, setLivingMood] = useState('')
  const [livingThreads, setLivingThreads] = useState<CloudRoleOpenThreadRow[]>([])
  const [newThreadTopic, setNewThreadTopic] = useState('')
  const [livingSaving, setLivingSaving] = useState(false)
  const [livingFeedback, setLivingFeedback] = useState<FeedbackState>(null)

  const [diaryDateKey, setDiaryDateKey] = useState(() => formatCloudLocalDateKey())
  const [diaryMood, setDiaryMood] = useState('')
  const [diaryContent, setDiaryContent] = useState('')
  const [diarySaving, setDiarySaving] = useState(false)
  const [diaryFeedback, setDiaryFeedback] = useState<FeedbackState>(null)

  useEffect(() => {
    setLivingSummary(livingState?.summary ?? '')
    setLivingMood(livingState?.moodHint ?? '')
    setLivingThreads(Array.isArray(livingState?.openThreads) ? livingState.openThreads : [])
  }, [livingState, activeRoleId])
  const [kindFilter, setKindFilter] = useState<'all' | CloudMemoryKind>('all')
  const [kind, setKind] = useState<CloudMemoryKind>('fact')
  const [scopeFilter, setScopeFilter] = useState<string>('all')
  const [targetRoleId, setTargetRoleId] = useState<string>(
    activeRoleId && activeRoleId !== 'default' ? activeRoleId : ''
  )
  useEffect(() => {
    setTargetRoleId(activeRoleId && activeRoleId !== 'default' ? activeRoleId : '')
  }, [activeRoleId])
  const [content, setContent] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [memoryFeedback, setMemoryFeedback] = useState<FeedbackState>(null)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editKind, setEditKind] = useState<CloudMemoryKind>('fact')
  const [editContent, setEditContent] = useState('')
  const [editTags, setEditTags] = useState('')
  const [editRoleId, setEditRoleId] = useState<string>('')
  const [pendingDelete, setPendingDelete] = useState<CloudMemoryItem | null>(null)
  const [deletingMemory, setDeletingMemory] = useState(false)

  const [selectedDoc, setSelectedDoc] = useState<CloudEditableDocName>('AGENTS.md')
  const [docSaving, setDocSaving] = useState(false)
  const [docFeedback, setDocFeedback] = useState<FeedbackState>(null)

  const [dreamScope, setDreamScope] = useState<'all' | 'current'>('all')
  const [dreamRunning, setDreamRunning] = useState(false)
  const [dreamFeedback, setDreamFeedback] = useState<FeedbackState>(null)

  const activeRoles = useMemo(() => roles.filter((r) => !r.archived), [roles])
  const selectableNonDefaultRoles = useMemo(
    () => activeRoles.filter((r) => r.id !== 'default'),
    [activeRoles]
  )
  const hasMultipleRoles = roles.length > 1
  const currentRoleSummary = roles.find((r) => r.id === activeRoleId)
  const currentRoleName = currentRoleSummary?.name ?? activeRoleId
  const currentRoleIgnoresGlobalUser = currentRoleSummary?.useGlobalUserProfile === false
  const resolveRoleLabel = (rid?: string | null): string | null => {
    if (!rid) return null
    return roles.find((r) => r.id === rid)?.name ?? rid
  }

  const filteredMemories = useMemo(() => {
    let list = memories
    if (scopeFilter === 'global') list = list.filter((item) => !item.roleId)
    else if (scopeFilter !== 'all') list = list.filter((item) => item.roleId === scopeFilter)
    return kindFilter === 'all' ? list : list.filter((item) => item.kind === kindFilter)
  }, [memories, kindFilter, scopeFilter])

  const currentDocMeta = docs.find((doc) => doc.name === selectedDoc)
  const currentDocValue =
    selectedDoc in docDrafts ? docDrafts[selectedDoc] : (currentDocMeta?.content ?? '')

  const sourceLabel = (source: CloudMemoryItem['source']): string =>
    source === 'manual'
      ? translate(language, 'cloudMemorySourceManual')
      : source === 'dream'
        ? translate(language, 'cloudMemorySourceDream')
        : translate(language, 'cloudMemorySourceAuto')

  const handleAddMemory = async () => {
    if (submitting) return
    const trimmed = content.trim()
    if (!trimmed) return
    setSubmitting(true)
    try {
      const roleId = hasMultipleRoles && targetRoleId ? targetRoleId : null
      const res = await onAddMemory({
        kind,
        content: trimmed,
        ...(hasMultipleRoles ? { roleId } : {}),
      })
      if (res.ok) {
        setContent('')
        setMemoryFeedback({ text: translate(language, 'cloudWebMemoryAdded'), tone: 'info' })
      } else if (res.error) {
        setMemoryFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const startEdit = (item: CloudMemoryItem) => {
    setEditingId(item.id)
    setEditKind(item.kind || 'fact')
    setEditContent(item.content || '')
    setEditTags(Array.isArray(item.tags) ? item.tags.join(', ') : '')
    setEditRoleId(item.roleId ?? '')
  }

  const handleSaveEdit = async (id: string) => {
    if (submitting) return
    const trimmed = editContent.trim()
    if (!trimmed) return
    setSubmitting(true)
    try {
      const res = await onUpdateMemory({
        id,
        kind: editKind,
        content: trimmed,
        tags: parseCloudTagsInput(editTags),
        ...(hasMultipleRoles ? { roleId: editRoleId || null } : {}),
      })
      if (res.ok) {
        setEditingId(null)
        setMemoryFeedback({ text: translate(language, 'cloudWebMemoryEditSaved'), tone: 'info' })
      } else if (res.error) {
        setMemoryFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleTogglePin = async (item: CloudMemoryItem) => {
    const res = await onUpdateMemory({ id: item.id, pinned: !item.pinned })
    if (!res.ok && res.error) {
      setMemoryFeedback({ text: res.error, tone: 'error' })
    }
  }

  const handleDeleteDirect = async (id: string) => {
    const res = await onDeleteMemory(id)
    if (res.ok) {
      if (editingId === id) setEditingId(null)
    } else if (res.error) {
      setMemoryFeedback({ text: res.error, tone: 'error' })
    }
  }

  const docDisplayLabel = (name: CloudEditableDocName): string => {
    if (name === 'USER.md') return translate(language, 'cloudDocLabelGlobalUser')
    if (name === 'ROLE_USER.md') return translate(language, 'cloudDocLabelRoleUser')
    if (name === 'EXAMPLES.md') return translate(language, 'cloudDocLabelExamples')
    return name
  }

  const handleSaveDoc = async () => {
    if (docSaving) return
    setDocSaving(true)
    try {
      const isRoleDoc =
        selectedDoc === 'SOUL.md' || selectedDoc === 'ROLE_USER.md' || selectedDoc === 'EXAMPLES.md'
      const res = await onSaveDoc({
        name: selectedDoc,
        content: currentDocValue,
        ...(isRoleDoc && activeRoleId ? { roleId: activeRoleId } : {}),
      })
      if (res.ok) {
        setDocFeedback({
          text: translate(language, 'cloudWebDocsSavedName', { name: docDisplayLabel(selectedDoc) }),
          tone: 'info',
        })
      } else if (res.error) {
        setDocFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setDocSaving(false)
    }
  }

  const handleRunDream = async () => {
    if (dreamRunning) return
    setDreamRunning(true)
    setDreamFeedback({
      text: translate(language, 'cloudWebDreamsRunningFeedback'),
      tone: 'info',
    })
    try {
      const scopeArg =
        hasMultipleRoles && dreamScope === 'current'
          ? activeRoleId === 'default'
            ? null
            : activeRoleId
          : undefined
      const res = await onRunDream(scopeArg)
      if (res.ok) {
        setDreamFeedback({
          text: res.summary || translate(language, 'cloudWebDreamsDone'),
          tone: 'info',
        })
      } else if (res.error) {
        setDreamFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setDreamRunning(false)
    }
  }

  const isTabs = layout === 'tabs'

  const memorySectionBody = (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-28 flex-shrink-0">
          <Select
            aria-label={translate(language, 'cloudWebMemoryKindAria')}
            value={kind}
            onChange={(event) => setKind(event.target.value as CloudMemoryKind)}
          >
            {CLOUD_MEMORY_KINDS.map((value) => (
              <option key={value} value={value}>
                {getCloudMemoryKindLabel(value, language)}
              </option>
            ))}
          </Select>
        </div>
        {hasMultipleRoles && selectableNonDefaultRoles.length > 0 && (
          <div className="w-36 flex-shrink-0">
            <Select
              aria-label={translate(language, 'cloudRolesMemoryTargetScope')}
              value={targetRoleId}
              onChange={(event) => setTargetRoleId(event.target.value)}
            >
              <option value="">{translate(language, 'cloudRolesMemoryScopeGlobal')}</option>
              {selectableNonDefaultRoles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
          </div>
        )}
        <Input
          aria-label={translate(language, 'cloudWebMemoryAddAria')}
          placeholder={translate(
            language,
            isTabs ? 'cloudMemoryAddPlaceholder' : 'cloudWebMemoryAddHint'
          )}
          value={content}
          onChange={(event) => setContent(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229 &&
              !submitting &&
              content.trim()
            ) {
              event.preventDefault()
              void handleAddMemory()
            }
          }}
        />
        <Button
          variant="primary"
          size="sm"
          className="flex-shrink-0"
          disabled={submitting || !content.trim()}
          onClick={() => void handleAddMemory()}
        >
          {translate(language, 'cloudMemoryAdd')}
        </Button>
      </div>

      {hasMultipleRoles && memories.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant={scopeFilter === 'all' ? 'primary' : 'ghost'}
            size="sm"
            onClick={() => setScopeFilter('all')}
          >
            {translate(language, 'cloudRolesMemoryScopeAll')}
          </Button>
          <Button
            variant={scopeFilter === 'global' ? 'primary' : 'ghost'}
            size="sm"
            onClick={() => setScopeFilter('global')}
          >
            {translate(language, 'cloudRolesMemoryScopeGlobal')}
          </Button>
          {roles
            .filter((r) => r.id !== 'default')
            .map((r) => (
              <Button
                key={r.id}
                variant={scopeFilter === r.id ? 'primary' : 'ghost'}
                size="sm"
                onClick={() => setScopeFilter(r.id)}
              >
                {r.name}
              </Button>
            ))}
        </div>
      )}

      {showKindFilter && memories.length > 0 && (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label={translate(language, 'cloudWebMemoryKindFilterAria')}>
          <Button
            variant={kindFilter === 'all' ? 'primary' : 'ghost'}
            size="sm"
            onClick={() => setKindFilter('all')}
          >
            {translate(language, 'cloudWebMemoryKindFilterAll')}
          </Button>
          {CLOUD_MEMORY_KINDS.map((value) => (
            <Button
              key={value}
              variant={kindFilter === value ? 'primary' : 'ghost'}
              size="sm"
              onClick={() => setKindFilter(value)}
            >
              {getCloudMemoryKindLabel(value, language)}
            </Button>
          ))}
        </div>
      )}

      {!isTabs && memoryFeedback && (
        <Caption className={memoryFeedback.tone === 'error' ? 'text-danger' : 'text-accent'}>
          {memoryFeedback.text}
        </Caption>
      )}

      {filteredMemories.length === 0 ? (
        <Caption className="text-ink-muted">
          {translate(language, isTabs ? 'cloudMemoryEmpty' : 'cloudWebMemoryEmptyLong')}
        </Caption>
      ) : (
        <ul
          className={
            isTabs
              ? 'm-0 flex max-h-80 list-none flex-col gap-2 overflow-y-auto p-0'
              : 'm-0 flex list-none flex-col gap-2.5 p-0'
          }
        >
          {filteredMemories.map((item) => {
            const kindText = getCloudMemoryKindLabel(item.kind, language)
            const sourceText = sourceLabel(item.source)

            if (editingId === item.id) {
              return (
                <li
                  key={item.id}
                  className="mem-edit-box flex flex-col gap-2 border border-rule-hairline bg-sunken p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="type-label text-ink-muted">
                      {translate(
                        language,
                        isTabs ? 'cloudMemoryEditHint' : 'cloudWebMemoryEditHeader'
                      )}
                    </span>
                    <div className="flex items-center gap-2">
                      {hasMultipleRoles && selectableNonDefaultRoles.length > 0 && (
                        <div className="w-32 flex-shrink-0">
                          <Select
                            aria-label={translate(language, 'cloudMemoryEditRoleScopeAria')}
                            value={editRoleId}
                            onChange={(event) => setEditRoleId(event.target.value)}
                          >
                            <option value="">
                              {translate(language, 'cloudRolesMemoryScopeGlobal')}
                            </option>
                            {selectableNonDefaultRoles.map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.name}
                              </option>
                            ))}
                            {editRoleId &&
                              !selectableNonDefaultRoles.some((r) => r.id === editRoleId) && (
                                <option value={editRoleId}>
                                  {resolveRoleLabel(editRoleId) ?? editRoleId}
                                </option>
                              )}
                          </Select>
                        </div>
                      )}
                      <div className="w-28 flex-shrink-0">
                        <Select
                          aria-label={translate(language, 'cloudWebMemoryEditKindAria')}
                          value={editKind}
                          onChange={(event) => setEditKind(event.target.value as CloudMemoryKind)}
                        >
                          {CLOUD_MEMORY_KINDS.map((value) => (
                            <option key={value} value={value}>
                              {getCloudMemoryKindLabel(value, language)}
                            </option>
                          ))}
                        </Select>
                      </div>
                    </div>
                  </div>
                  <Textarea
                    aria-label={translate(language, 'cloudWebMemoryEditContentAria')}
                    rows={3}
                    value={editContent}
                    onChange={(event) => setEditContent(event.target.value)}
                  />
                  <Input
                    aria-label={translate(language, 'cloudWebMemoryEditTagsAria')}
                    placeholder={translate(language, 'cloudMemoryTagsPlaceholder')}
                    value={editTags}
                    onChange={(event) => setEditTags(event.target.value)}
                  />
                  <div className="flex items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={submitting || !editContent.trim()}
                      onClick={() => void handleSaveEdit(item.id)}
                    >
                      {translate(language, 'cloudSave')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={submitting}
                      onClick={() => setEditingId(null)}
                    >
                      {translate(language, 'cancel')}
                    </Button>
                  </div>
                </li>
              )
            }

            return (
              <li
                key={item.id}
                className={
                  isTabs
                    ? 'flex flex-col gap-1.5 rounded border border-rule-divide bg-panel px-3 py-2'
                    : 'flex flex-col gap-1 border-b border-rule-divide pb-2.5 last:border-b-0 last:pb-0'
                }
              >
                <div className="flex items-center gap-2">
                  <Caption className="text-ink-muted">
                    {kindText} · {sourceText}
                    {(() => {
                      const roleLabel = resolveRoleLabel(item.roleId)
                      return roleLabel ? ` · ${roleLabel}` : ''
                    })()}
                    {item.pinned ? ` · ${translate(language, 'cloudWebMemoryPinnedTag')}` : ''}
                  </Caption>
                  <div className="ml-auto flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => startEdit(item)}
                      title={translate(language, 'cloudMemoryEdit')}
                      aria-label={translate(language, 'cloudMemoryEdit')}
                    >
                      {isTabs ? <Pencil size={12} aria-hidden="true" /> : translate(language, 'cloudMemoryEdit')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void handleTogglePin(item)}
                      title={translate(
                        language,
                        item.pinned ? 'cloudMemoryUnpin' : 'cloudMemoryPin'
                      )}
                      aria-label={translate(
                        language,
                        item.pinned ? 'cloudMemoryUnpin' : 'cloudMemoryPin'
                      )}
                    >
                      {isTabs ? (
                        <Pin
                          size={12}
                          aria-hidden="true"
                          className={item.pinned ? 'text-accent' : undefined}
                        />
                      ) : (
                        translate(language, item.pinned ? 'cloudMemoryUnpin' : 'cloudMemoryPin')
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className={isTabs ? undefined : 'text-danger hover:bg-danger/10 hover:text-danger'}
                      onClick={() => {
                        if (confirmDelete) setPendingDelete(item)
                        else void handleDeleteDirect(item.id)
                      }}
                      title={translate(language, 'delete')}
                      aria-label={translate(language, 'delete')}
                    >
                      {isTabs ? <Trash2 size={12} aria-hidden="true" /> : translate(language, 'delete')}
                    </Button>
                  </div>
                </div>
                <p className="m-0 whitespace-pre-wrap type-body text-ink">{item.content}</p>
                {(item.eventAt || item.expiresAt || (Array.isArray(item.tags) && item.tags.length > 0)) && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {typeof item.eventAt === 'number' && item.eventAt > 0 && (
                      <span className="border border-accent bg-sunken px-1.5 py-0.5 type-data text-accent">
                        {new Date(item.eventAt).toLocaleDateString()}
                      </span>
                    )}
                    {typeof item.expiresAt === 'number' && item.expiresAt > 0 && (
                      <span className="border border-rule-control bg-sunken px-1.5 py-0.5 type-data text-ink-subtle">
                        ~{new Date(item.expiresAt).toLocaleDateString()}
                      </span>
                    )}
                    {Array.isArray(item.tags) &&
                      item.tags.map((tag) => (
                        <span
                          key={tag}
                          className="border border-rule-control bg-sunken px-1.5 py-0.5 type-data text-ink-muted"
                        >
                          {tag}
                        </span>
                      ))}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )

  const docSwitcher = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <div className="flex flex-wrap items-center gap-1">
        <Caption className="mr-0.5 text-ink-subtle">{translate(language, 'cloudDocsGroupGlobal')}</Caption>
        {(['AGENTS.md', 'USER.md'] as const).map((name) => (
          <Button
            key={name}
            variant={selectedDoc === name ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => {
              setSelectedDoc(name)
              setDocFeedback(null)
            }}
          >
            {docDisplayLabel(name)}
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Caption className="mr-0.5 text-ink-subtle">
          {translate(language, 'cloudDocsGroupRole', { name: currentRoleName })}
        </Caption>
        {(['SOUL.md', 'ROLE_USER.md', 'EXAMPLES.md'] as const).map((name) => (
          <Button
            key={name}
            variant={selectedDoc === name ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => {
              setSelectedDoc(name)
              setDocFeedback(null)
            }}
          >
            {docDisplayLabel(name)}
          </Button>
        ))}
      </div>
    </div>
  )

  const docPlaceholder =
    selectedDoc === 'USER.md'
      ? translate(language, 'cloudWebDocsGlobalUserPlaceholder')
      : selectedDoc === 'ROLE_USER.md'
        ? translate(language, 'cloudWebDocsRoleUserPlaceholder')
        : selectedDoc === 'EXAMPLES.md'
          ? translate(language, 'cloudWebDocsExamplesPlaceholder')
          : selectedDoc === 'SOUL.md'
            ? translate(language, 'cloudWebDocsSoulPlaceholder')
            : isTabs
              ? translate(language, 'cloudDocPlaceholder')
              : translate(language, 'cloudWebDocsAgentsPlaceholder')

  const docEditorBody = (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        {docSwitcher}
        <Caption className="ml-auto text-ink-muted">
          {isTabs
            ? currentDocMeta?.updatedAt
              ? new Date(currentDocMeta.updatedAt).toLocaleString()
              : translate(language, 'cloudDocUnsaved')
            : currentDocMeta?.updatedAt
              ? translate(language, 'cloudWebDocsLastSaved', {
                  time: new Date(currentDocMeta.updatedAt).toLocaleString(),
                })
              : translate(language, 'cloudWebDocsUnsavedHint')}
        </Caption>
      </div>
      {selectedDoc === 'SOUL.md' && hasMultipleRoles && (
        <Caption className="text-accent">
          {translate(language, 'cloudMemorySoulForRole', { name: currentRoleName })}
        </Caption>
      )}
      {selectedDoc === 'USER.md' && (
        <Caption className={currentRoleIgnoresGlobalUser ? 'text-danger' : 'text-ink-muted'}>
          {currentRoleIgnoresGlobalUser
            ? translate(language, 'cloudMemoryGlobalUserIgnoredHint', { name: currentRoleName })
            : translate(language, 'cloudMemoryGlobalUserForAll')}
        </Caption>
      )}
      {selectedDoc === 'ROLE_USER.md' && (
        <Caption className="text-accent">
          {translate(language, 'cloudMemoryRoleUserForRole', {
            name: currentRoleName,
            id: activeRoleId,
          })}
        </Caption>
      )}
      {selectedDoc === 'EXAMPLES.md' && (
        <Caption className="text-accent">
          {translate(language, 'cloudMemoryExamplesForRole', {
            name: currentRoleName,
            id: activeRoleId,
          })}
        </Caption>
      )}
      <Textarea
        aria-label={translate(language, 'cloudWebDocsEditorAria', { name: selectedDoc })}
        rows={isTabs ? 12 : 10}
        value={currentDocValue}
        placeholder={docPlaceholder}
        onChange={(event) => onDocDraftChange(selectedDoc, event.target.value)}
      />
      <CloudDocBudgetHint docName={selectedDoc} content={currentDocValue} language={language} />
      {!isTabs && docFeedback && (
        <Caption className={docFeedback.tone === 'error' ? 'text-danger' : 'text-accent'}>
          {docFeedback.text}
        </Caption>
      )}
      <div className={isTabs ? 'flex justify-end' : ''}>
        <Button variant="primary" size="sm" disabled={docSaving} onClick={() => void handleSaveDoc()}>
          {isTabs && docSaving ? <Spinner size={13} /> : null}
          {docSaving && !isTabs
            ? translate(language, 'saving')
            : translate(language, 'cloudDocSave')}
        </Button>
      </div>
    </div>
  )

  const dreamScopeControl = hasMultipleRoles ? (
    <div className="w-36 flex-shrink-0">
      <Select
        aria-label={translate(language, 'cloudMemoryRunDream')}
        value={dreamScope}
        onChange={(event) =>
          setDreamScope(event.target.value === 'current' ? 'current' : 'all')
        }
      >
        <option value="all">{translate(language, 'cloudMemoryDreamScopeAll')}</option>
        <option value="current">
          {translate(language, 'cloudMemoryDreamScopeCurrent')} ({currentRoleName})
        </option>
      </Select>
    </div>
  ) : null

  const dreamsBody = (
    <div className="flex flex-col gap-2.5">
      {isTabs && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Caption className="text-ink-muted">
            {dreams.length === 0 ? translate(language, 'cloudDreamsEmpty') : ''}
          </Caption>
          <div className="flex items-center gap-2">
            {dreamScopeControl}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handleRunDream()}
              disabled={dreamRunning}
            >
              {dreamRunning ? <Spinner size={13} /> : <Sparkles size={13} aria-hidden="true" />}
              {translate(language, 'cloudMemoryRunDream')}
            </Button>
          </div>
        </div>
      )}
      {!isTabs && dreamFeedback && (
        <Caption className={dreamFeedback.tone === 'error' ? 'text-danger' : 'text-accent'}>
          {dreamFeedback.text}
        </Caption>
      )}
      {dreams.length === 0 ? (
        !isTabs ? (
          <Caption className="text-ink-muted">
            {translate(language, 'cloudWebDreamsEmptyHint')}
          </Caption>
        ) : null
      ) : (
        <ul
          className={
            isTabs
              ? 'm-0 flex max-h-80 list-none flex-col gap-2 overflow-y-auto p-0'
              : 'm-0 flex list-none flex-col gap-2 p-0'
          }
        >
          {dreams.map((dream) => (
            <li
              key={dream.id}
              className={
                isTabs
                  ? 'flex flex-col gap-1 rounded border border-rule-divide bg-panel px-3 py-2'
                  : 'flex flex-col gap-0.5 border-b border-rule-divide pb-2 last:border-b-0 last:pb-0'
              }
            >
              <div className="flex items-center gap-2">
                <DataText className="text-ink-muted">
                  {isTabs
                    ? new Date(dream.at).toLocaleString()
                    : formatCloudTime(dream.at, true)}
                </DataText>
                <Caption className="text-ink-muted">
                  {isTabs ? '· ' : ''}
                  {translate(
                    language,
                    dream.trigger === 'manual' ? 'cloudDreamTriggerManual' : 'cloudDreamTriggerIdle'
                  )}
                </Caption>
                <DataText className="ml-auto text-ink-muted">
                  +{dream.added} / -{dream.removed}
                </DataText>
              </div>
              <p className="m-0 type-body text-ink">{dream.summary}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )

  const showLivingStateTab = Boolean(onSaveLivingState)
  const showDiaryTab = Boolean(onSaveDiary || onDeleteDiary || diaries.length > 0)
  const showProactiveTab = Boolean(onLoadProactiveLogs)

  const handleSaveLivingState = async () => {
    if (!onSaveLivingState || livingSaving) return
    setLivingSaving(true)
    setLivingFeedback(null)
    try {
      const res = await onSaveLivingState({
        roleId: activeRoleId,
        summary: livingSummary.trim(),
        moodHint: livingMood.trim(),
        openThreads: livingThreads,
      })
      if (res.ok) {
        setLivingFeedback({ text: translate(language, 'cloudSaved'), tone: 'info' })
      } else if (res.error) {
        setLivingFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setLivingSaving(false)
    }
  }

  const handleAddOpenThread = () => {
    const topic = newThreadTopic.trim()
    if (!topic || livingThreads.length >= 8) return
    setLivingThreads((prev) => [
      ...prev.slice(0, 7),
      {
        id: `th-${Date.now().toString(36)}`,
        topic: topic.slice(0, 120),
        createdAt: Date.now(),
      },
    ])
    setNewThreadTopic('')
  }

  const handleSaveDiary = async () => {
    if (!onSaveDiary || diarySaving) return
    const trimmed = diaryContent.trim()
    if (!trimmed) return
    setDiarySaving(true)
    setDiaryFeedback(null)
    try {
      const res = await onSaveDiary({
        roleId: activeRoleId,
        dateKey: diaryDateKey.trim() || formatCloudLocalDateKey(),
        content: trimmed,
        mood: diaryMood.trim() || null,
      })
      if (res.ok) {
        setDiaryContent('')
        setDiaryMood('')
        setDiaryFeedback({ text: translate(language, 'cloudSaved'), tone: 'info' })
      } else if (res.error) {
        setDiaryFeedback({ text: res.error, tone: 'error' })
      }
    } finally {
      setDiarySaving(false)
    }
  }

  const livingStateBody = (
    <div className="flex flex-col gap-3">
      {!livingState && !livingSummary && livingThreads.length === 0 && (
        <Caption className="text-ink-muted">{translate(language, 'cloudLivingStateEmpty')}</Caption>
      )}
      <div className="flex flex-col gap-1.5">
        <span className="type-label text-ink">
          {translate(language, 'cloudLivingStateSummaryLabel')} ({currentRoleName})
        </span>
        <Textarea
          aria-label={translate(language, 'cloudLivingStateSummaryLabel')}
          rows={3}
          value={livingSummary}
          onChange={(event) => setLivingSummary(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="type-label text-ink">
          {translate(language, 'cloudLivingStateMoodLabel')}
        </span>
        <Input
          aria-label={translate(language, 'cloudLivingStateMoodLabel')}
          value={livingMood}
          onChange={(event) => setLivingMood(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="type-label text-ink">
          {translate(language, 'cloudLivingStateThreadsLabel')}
        </span>
        <div className="flex items-center gap-2">
          <Input
            aria-label={translate(language, 'cloudLivingStateThreadsLabel')}
            value={newThreadTopic}
            disabled={livingThreads.length >= 8}
            onChange={(event) => setNewThreadTopic(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && newThreadTopic.trim()) {
                event.preventDefault()
                handleAddOpenThread()
              }
            }}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={!newThreadTopic.trim() || livingThreads.length >= 8}
            onClick={handleAddOpenThread}
          >
            <Plus size={12} aria-hidden="true" />
            {language === 'zh' ? '添加事项' : 'Add thread'}
          </Button>
        </div>
        {livingThreads.length >= 8 && (
          <Caption className="text-warning">
            {translate(language, 'cloudMemoryOpenThreadsLimitHint')}
          </Caption>
        )}
        {livingThreads.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {livingThreads.map((thread) => (
              <li
                key={thread.id}
                className="flex items-center justify-between gap-2 rounded border border-rule-divide bg-panel px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <p className="m-0 type-body text-ink">{thread.topic}</p>
                  {thread.note && <Caption className="text-ink-muted">{thread.note}</Caption>}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={translate(language, 'delete')}
                  onClick={() =>
                    setLivingThreads((prev) => prev.filter((item) => item.id !== thread.id))
                  }
                >
                  <Trash2 size={12} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {livingFeedback && (
        <Caption className={livingFeedback.tone === 'error' ? 'text-danger' : 'text-accent'}>
          {livingFeedback.text}
        </Caption>
      )}
      {onSaveLivingState && (
        <div className="flex justify-end">
          <Button
            variant="primary"
            size="sm"
            disabled={livingSaving}
            onClick={() => void handleSaveLivingState()}
          >
            {livingSaving ? <Spinner size={13} /> : null}
            {translate(language, 'cloudLivingStateSave')}
          </Button>
        </div>
      )}
    </div>
  )

  const diaryBody = (
    <div className="flex flex-col gap-3">
      {onSaveDiary && (
        <div className="flex flex-col gap-2 rounded border border-rule-divide bg-sunken p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-36">
              <Input
                type="date"
                aria-label={translate(language, 'cloudDiaryDateLabel')}
                value={diaryDateKey}
                onChange={(event) => setDiaryDateKey(event.target.value)}
              />
            </div>
            <div className="flex-1">
              <Input
                aria-label={translate(language, 'cloudDiaryMoodLabel')}
                placeholder={translate(language, 'cloudDiaryMoodLabel')}
                value={diaryMood}
                onChange={(event) => setDiaryMood(event.target.value)}
              />
            </div>
          </div>
          <Textarea
            aria-label={translate(language, 'cloudMemoryTabDiary')}
            rows={3}
            value={diaryContent}
            onChange={(event) => setDiaryContent(event.target.value)}
          />
          <div className="flex items-center justify-between gap-2">
            {diaryFeedback ? (
              <Caption className={diaryFeedback.tone === 'error' ? 'text-danger' : 'text-accent'}>
                {diaryFeedback.text}
              </Caption>
            ) : (
              <span />
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={diarySaving || !diaryContent.trim()}
              onClick={() => void handleSaveDiary()}
            >
              {diarySaving ? <Spinner size={13} /> : null}
              {language === 'zh' ? '保存日记' : 'Save diary'}
            </Button>
          </div>
        </div>
      )}
      {diaries.length === 0 ? (
        <Caption className="text-ink-muted">{translate(language, 'cloudDiaryEmpty')}</Caption>
      ) : (
        <ul
          className={
            isTabs
              ? 'm-0 flex max-h-80 list-none flex-col gap-2 overflow-y-auto p-0'
              : 'm-0 flex list-none flex-col gap-2 p-0'
          }
        >
          {diaries.map((entry) => (
            <li
              key={entry.id}
              className="flex flex-col gap-1 rounded border border-rule-divide bg-panel px-3 py-2"
            >
              <div className="flex items-center gap-2">
                <DataText className="text-ink-muted">{entry.dateKey}</DataText>
                {entry.mood && <Caption className="text-accent">{entry.mood}</Caption>}
                {onDeleteDiary && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto"
                    aria-label={translate(language, 'cloudDiaryDelete')}
                    onClick={() => {
                      void onDeleteDiary({ roleId: entry.roleId, entryId: entry.id }).then((res) => {
                        if (!res.ok && res.error) {
                          setDiaryFeedback({ text: res.error, tone: 'error' })
                        }
                      })
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </Button>
                )}
              </div>
              <p className="m-0 whitespace-pre-wrap type-body text-ink">{entry.content}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )

  const deleteConfirmModal = confirmDelete ? (
    <CloudConfirmDangerModal
      open={Boolean(pendingDelete)}
      language={language}
      title={translate(language, 'cloudWebMemoryDeleteTitle')}
      description={
        pendingDelete
          ? translate(language, 'cloudWebMemoryDeleteConfirm', {
              preview: `${pendingDelete.content.slice(0, 80)}${
                pendingDelete.content.length > 80 ? '…' : ''
              }`,
            })
          : ''
      }
      confirmLabel={translate(language, 'cloudWebMemoryDeleteConfirmAction')}
      busy={deletingMemory}
      onCancel={() => setPendingDelete(null)}
      onConfirm={async () => {
        if (!pendingDelete || deletingMemory) return
        setDeletingMemory(true)
        try {
          const res = await onDeleteMemory(pendingDelete.id)
          if (res.ok) {
            if (editingId === pendingDelete.id) setEditingId(null)
            setPendingDelete(null)
          } else {
            if (res.error) setMemoryFeedback({ text: res.error, tone: 'error' })
            setPendingDelete(null)
          }
        } finally {
          setDeletingMemory(false)
        }
      }}
    />
  ) : null

  if (isTabs) {
    return (
      <div className="flex flex-col gap-3 px-5 py-4">
        <div className="flex items-center gap-2 border-b border-rule-divide">
          <div
            role="tablist"
            aria-label={translate(language, 'cloudMemorySection')}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          >
            <Tab
              size="sm"
              active={tab === 'memories'}
              label={`${translate(language, 'cloudMemoryItemsTab')} (${memories.length})`}
              onSelect={() => setTab('memories')}
            />
            <Tab
              size="sm"
              active={tab === 'docs'}
              label={translate(language, 'cloudMemoryDocsTab')}
              onSelect={() => setTab('docs')}
            />
            <Tab
              size="sm"
              active={tab === 'dreams'}
              label={`${translate(language, 'cloudMemoryDreamsTab')} (${dreams.length})`}
              onSelect={() => setTab('dreams')}
            />
            {showLivingStateTab && (
              <Tab
                size="sm"
                active={tab === 'living'}
                label={translate(language, 'cloudMemoryTabLivingState')}
                onSelect={() => setTab('living')}
              />
            )}
            {showDiaryTab && (
              <Tab
                size="sm"
                active={tab === 'diary'}
                label={`${translate(language, 'cloudMemoryTabDiary')} (${diaries.length})`}
                onSelect={() => setTab('diary')}
              />
            )}
            {showProactiveTab && (
              <Tab
                size="sm"
                active={tab === 'proactive'}
                label={translate(language, 'cloudProactivePanelTitle')}
                onSelect={() => setTab('proactive')}
              />
            )}
          </div>
          <div className="ml-auto flex-shrink-0 pb-1">
            <Button variant="ghost" size="sm" onClick={() => void onRefresh()} disabled={loading}>
              {loading ? <Spinner size={13} /> : <RefreshCw size={13} aria-hidden="true" />}
              {translate(language, 'cloudRefresh')}
            </Button>
          </div>
        </div>

        {tab === 'memories' && memorySectionBody}
        {tab === 'docs' && docEditorBody}
        {tab === 'dreams' && dreamsBody}
        {tab === 'living' && showLivingStateTab && livingStateBody}
        {tab === 'diary' && showDiaryTab && diaryBody}
        {tab === 'proactive' && showProactiveTab && onLoadProactiveLogs && (
          <CloudProactivePanel
            roleId={activeRoleId}
            language={language}
            onLoadLogs={onLoadProactiveLogs}
            onCheckNow={onProactiveCheckNow}
          />
        )}
        {deleteConfirmModal}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader
          title={translate(language, 'cloudWebMemoryTitle')}
          action={
            <Button
              variant="secondary"
              size="sm"
              disabled={loading}
              onClick={() => void onRefresh()}
            >
              {loading
                ? translate(language, 'cloudWebMemoryRefreshing')
                : translate(language, 'cloudRefresh')}
            </Button>
          }
        />
        <div className="mt-3">{memorySectionBody}</div>
      </Card>

      {showLivingStateTab && (
        <Card>
          <CardHeader title={translate(language, 'cloudMemoryTabLivingState')} />
          <div className="mt-3">{livingStateBody}</div>
        </Card>
      )}

      {showDiaryTab && (
        <Card>
          <CardHeader title={translate(language, 'cloudMemoryTabDiary')} />
          <div className="mt-3">{diaryBody}</div>
        </Card>
      )}

      {showProactiveTab && onLoadProactiveLogs && (
        <Card>
          <CloudProactivePanel
            roleId={activeRoleId}
            language={language}
            onLoadLogs={onLoadProactiveLogs}
            onCheckNow={onProactiveCheckNow}
          />
        </Card>
      )}

      <Card>
        <CardHeader title={translate(language, 'cloudWebDocsTitle')} />
        <div className="mt-3">{docEditorBody}</div>
      </Card>

      <Card>
        <CardHeader
          title={translate(language, 'cloudWebDreamsTitle')}
          action={
            <div className="flex flex-wrap items-center gap-2">
              {dreamScopeControl}
              <Button
                variant="secondary"
                size="sm"
                disabled={dreamRunning}
                onClick={() => void handleRunDream()}
              >
                {dreamRunning
                  ? translate(language, 'cloudWebDreamsRunning')
                  : translate(language, 'cloudMemoryRunDream')}
              </Button>
            </div>
          }
        />
        <div className="mt-3">{dreamsBody}</div>
      </Card>

      {deleteConfirmModal}
    </div>
  )
}
