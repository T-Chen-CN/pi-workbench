import React, { useCallback, useRef, useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  FileCode2,
  FolderOpen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  translate,
  type Language,
  type TranslationKey,
  type TranslationParams,
} from '@pi-workbench/i18n'
import {
  Button,
  Caption,
  Card,
  CardHeader,
  DataText,
  EmptyState,
  Field,
  IconButton,
  Input,
  Modal,
  StatusText,
  Textarea,
} from '@pi-workbench/ui'
import { CloudConfirmDangerModal } from './ConfirmDangerModal'
import {
  isValidCloudSkillId,
  type CloudSkillDetail,
  type CloudSkillRuntimeStatus,
  type CloudSkillSource,
  type CloudSkillSummary,
} from './types'

const MAX_CLIENT_ZIP_BYTES = 1024 * 1024

export interface CloudSkillsMutationResult {
  ok: boolean
  error?: string
  skill?: CloudSkillDetail
  runtime?: CloudSkillRuntimeStatus
}

export interface CloudSkillsReadFileResult {
  ok: boolean
  path?: string
  content?: string
  editable?: boolean
  error?: string
}

export interface CloudSkillsImportResult {
  ok: boolean
  skill?: CloudSkillDetail
  importedFiles?: string[]
  skippedFiles?: string[]
  overwritten?: boolean
  runtime?: CloudSkillRuntimeStatus
  conflict?: boolean
  error?: string
}

export interface CloudSkillsRestartResult {
  ok: boolean
  reloaded?: boolean
  message?: string
  runtime?: CloudSkillRuntimeStatus
  busy?: boolean
  error?: string
}

export interface CloudSkillsManagerProps {
  language?: Language
  skills: CloudSkillSummary[]
  runtime?: CloudSkillRuntimeStatus | null
  loading?: boolean
  onRefresh: () => Promise<void> | void
  onGetSkill: (id: string) => Promise<{ ok: boolean; skill?: CloudSkillDetail; error?: string }>
  onSaveSkill: (id: string, content: string) => Promise<CloudSkillsMutationResult>
  onDeleteSkill: (id: string) => Promise<CloudSkillsMutationResult>
  onReadFile: (id: string, path: string) => Promise<CloudSkillsReadFileResult>
  onSaveFile: (id: string, path: string, content: string) => Promise<CloudSkillsMutationResult>
  onDeleteFile: (id: string, path: string) => Promise<CloudSkillsMutationResult>
  onImportZip: (input: {
    base64: string
    skillId?: string
    overwrite?: boolean
  }) => Promise<CloudSkillsImportResult>
  onRestartRuntime: () => Promise<CloudSkillsRestartResult>
}

function buildSkillTemplate(skillId: string): string {
  const safeName = skillId.trim() || 'my-skill'
  return [
    '---',
    `name: ${safeName}`,
    'description: Describe when and how the agent should use this skill.',
    '---',
    '',
    `# ${safeName}`,
    '',
    '## Instructions',
    '',
    '1. State the exact goal and workflow.',
    '2. Mention any companion scripts or references in this skill folder.',
    '',
  ].join('\n')
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function sourceLabelKey(source: CloudSkillSource): TranslationKey {
  if (source === 'bundled') return 'cloudSkillsSourceBundled'
  if (source === 'user') return 'cloudSkillsSourceUser'
  return 'cloudSkillsSourceAgent'
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Failed to read ZIP file'))
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : ''
      const comma = raw.indexOf(',')
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw)
    }
    reader.readAsDataURL(file)
  })
}

/**
 * 桌面端 `CloudView` 与云端 Web 控制台共用的云端 Skills 全生命周期管理组件：
 * - 在线创建 / 编辑 / 查看 `SKILL.md` 与附属文件（`references/`、`scripts/` 等）
 * - 支持 `.zip` 技能包导入与同名覆盖确认
 * - 顶部提供显式「重启 Agent 运行时」按钮及脏状态警告横幅，不静默重启运行中的会话
 */
export const CloudSkillsManager: React.FC<CloudSkillsManagerProps> = ({
  language = 'zh',
  skills,
  runtime = null,
  loading = false,
  onRefresh,
  onGetSkill,
  onSaveSkill,
  onDeleteSkill,
  onReadFile,
  onSaveFile,
  onDeleteFile,
  onImportZip,
  onRestartRuntime,
}) => {
  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(language, key, params),
    [language]
  )

  const [refreshing, setRefreshing] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [importing, setImporting] = useState(false)
  const [feedback, setFeedback] = useState<{
    text: string
    tone: 'success' | 'warning' | 'danger'
  } | null>(null)

  // SKILL.md 弹窗状态
  const [editorOpen, setEditorOpen] = useState(false)
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | 'view'>('create')
  const [editorId, setEditorId] = useState('')
  const [editorContent, setEditorContent] = useState('')
  const [editorSaving, setEditorSaving] = useState(false)
  const [editorError, setEditorError] = useState<string | null>(null)

  // 删除技能确认弹窗
  const [deleteTarget, setDeleteTarget] = useState<CloudSkillSummary | null>(null)
  const [deleting, setDeleting] = useState(false)

  // 附属文件管理弹窗
  const [filesSkill, setFilesSkill] = useState<CloudSkillDetail | null>(null)
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [filePathInput, setFilePathInput] = useState('')
  const [fileContentInput, setFileContentInput] = useState('')
  const [fileLoading, setFileLoading] = useState(false)
  const [fileSaving, setFileSaving] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  const [fileFeedback, setFileFeedback] = useState<string | null>(null)
  const [deleteFileTarget, setDeleteFileTarget] = useState<string | null>(null)
  const [deletingFile, setDeletingFile] = useState(false)

  // .zip 导入同名覆盖确认
  const [pendingOverwriteZip, setPendingOverwriteZip] = useState<{
    base64: string
    label: string
  } | null>(null)
  const zipInputRef = useRef<HTMLInputElement | null>(null)
  const skillReqSeqRef = useRef(0)
  const fileReqSeqRef = useRef(0)

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }

  const handleRestart = async () => {
    setRestarting(true)
    setFeedback(null)
    try {
      const res = await onRestartRuntime()
      if (!res.ok) {
        setFeedback({
          text: res.busy ? t('cloudSkillsRestartBusy') : res.error || t('unknownError'),
          tone: res.busy ? 'warning' : 'danger',
        })
        return
      }
      setFeedback({
        text: t('cloudSkillsRestartSuccess'),
        tone: 'success',
      })
      await onRefresh()
    } finally {
      setRestarting(false)
    }
  }

  const openCreateModal = () => {
    setEditorMode('create')
    setEditorId('')
    setEditorContent(buildSkillTemplate('my-skill'))
    setEditorError(null)
    setEditorOpen(true)
  }

  const openSkillModal = async (skill: CloudSkillSummary) => {
    const seq = ++skillReqSeqRef.current
    setFeedback(null)
    const res = await onGetSkill(skill.id)
    if (skillReqSeqRef.current !== seq) return
    if (!res.ok || !res.skill) {
      setFeedback({ text: res.error || t('unknownError'), tone: 'danger' })
      return
    }
    setEditorMode(res.skill.editable ? 'edit' : 'view')
    setEditorId(res.skill.id)
    setEditorContent(res.skill.content)
    setEditorError(null)
    setEditorOpen(true)
  }

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault()
    if (editorMode === 'view') return
    const cleanId = editorId.trim().toLowerCase()
    if (!isValidCloudSkillId(cleanId)) {
      setEditorError(t('cloudSkillsIdInvalid'))
      return
    }
    setEditorSaving(true)
    setEditorError(null)
    try {
      const res = await onSaveSkill(cleanId, editorContent)
      if (!res.ok) {
        setEditorError(res.error || t('unknownError'))
        return
      }
      setEditorOpen(false)
      setFeedback({
        text: t('cloudSkillsSaved', { id: cleanId }),
        tone: 'success',
      })
      await onRefresh()
    } finally {
      setEditorSaving(false)
    }
  }

  const handleConfirmDeleteSkill = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    setFeedback(null)
    try {
      const res = await onDeleteSkill(deleteTarget.id)
      if (!res.ok) {
        setFeedback({ text: res.error || t('unknownError'), tone: 'danger' })
        setDeleteTarget(null)
        return
      }
      setFeedback({
        text: t('cloudSkillsDeleted', { id: deleteTarget.id }),
        tone: 'success',
      })
      setDeleteTarget(null)
      await onRefresh()
    } finally {
      setDeleting(false)
    }
  }

  const openFilesModal = async (skill: CloudSkillSummary) => {
    const seq = ++skillReqSeqRef.current
    setFeedback(null)
    const res = await onGetSkill(skill.id)
    if (skillReqSeqRef.current !== seq) return
    if (!res.ok || !res.skill) {
      setFeedback({ text: res.error || t('unknownError'), tone: 'danger' })
      return
    }
    fileReqSeqRef.current += 1
    setFilesSkill(res.skill)
    setSelectedFilePath(null)
    setFilePathInput('')
    setFileContentInput('')
    setFileError(null)
    setFileFeedback(null)
  }

  const handleSelectCompanionFile = async (relPath: string) => {
    if (!filesSkill) return
    const seq = ++fileReqSeqRef.current
    setFileLoading(true)
    setFileError(null)
    setFileFeedback(null)
    try {
      const res = await onReadFile(filesSkill.id, relPath)
      if (fileReqSeqRef.current !== seq) return
      if (!res.ok) {
        setFileError(res.error || t('unknownError'))
        return
      }
      setSelectedFilePath(res.path ?? relPath)
      setFilePathInput(res.path ?? relPath)
      setFileContentInput(res.content ?? '')
    } finally {
      if (fileReqSeqRef.current === seq) {
        setFileLoading(false)
      }
    }
  }

  const handleStartNewCompanionFile = () => {
    setSelectedFilePath(null)
    setFilePathInput('references/notes.md')
    setFileContentInput('')
    setFileError(null)
    setFileFeedback(null)
  }

  const handleSaveCompanionFile = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!filesSkill || !filesSkill.editable) return
    const relPath = filePathInput.trim()
    if (!relPath) {
      setFileError(t('cloudSkillsFilesPathLabel'))
      return
    }
    setFileSaving(true)
    setFileError(null)
    setFileFeedback(null)
    try {
      const res = await onSaveFile(filesSkill.id, relPath, fileContentInput)
      if (!res.ok) {
        setFileError(res.error || t('unknownError'))
        return
      }
      if (res.skill) {
        setFilesSkill(res.skill)
      }
      setSelectedFilePath(relPath)
      setFileFeedback(t('cloudSkillsFilesSaved', { path: relPath }))
      await onRefresh()
    } finally {
      setFileSaving(false)
    }
  }

  const handleConfirmDeleteFile = async () => {
    if (!filesSkill || !deleteFileTarget) return
    setDeletingFile(true)
    setFileError(null)
    setFileFeedback(null)
    try {
      const res = await onDeleteFile(filesSkill.id, deleteFileTarget)
      if (!res.ok) {
        setFileError(res.error || t('unknownError'))
        setDeleteFileTarget(null)
        return
      }
      if (res.skill) {
        setFilesSkill(res.skill)
      }
      if (selectedFilePath === deleteFileTarget) {
        setSelectedFilePath(null)
        setFilePathInput('')
        setFileContentInput('')
      }
      setFileFeedback(t('cloudSkillsFilesDeleted', { path: deleteFileTarget }))
      setDeleteFileTarget(null)
      await onRefresh()
    } finally {
      setDeletingFile(false)
    }
  }

  const runZipImport = async (base64: string, label: string, overwrite: boolean) => {
    setImporting(true)
    setFeedback(null)
    try {
      const res = await onImportZip({ base64, overwrite })
      if (!res.ok) {
        if (res.conflict && !overwrite) {
          setPendingOverwriteZip({ base64, label })
          return
        }
        setFeedback({ text: res.error || t('unknownError'), tone: 'danger' })
        return
      }
      setPendingOverwriteZip(null)
      const importedCount = res.importedFiles?.length ?? 0
      const skippedCount = res.skippedFiles?.length ?? 0
      const baseText = t('cloudSkillsImportSuccess', {
        id: res.skill?.id ?? label,
        imported: importedCount,
      })
      const skippedText =
        skippedCount > 0 ? t('cloudSkillsImportSkipped', { skipped: skippedCount }) : ''
      setFeedback({
        text: `${baseText}${skippedText}`,
        tone: 'success',
      })
      await onRefresh()
    } finally {
      setImporting(false)
    }
  }

  const handleZipFilePicked = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > MAX_CLIENT_ZIP_BYTES) {
      setFeedback({ text: t('cloudSkillsImportTooLarge'), tone: 'danger' })
      return
    }
    try {
      const base64 = await readFileAsBase64(file)
      const label = file.name.replace(/\.zip$/i, '')
      await runZipImport(base64, label, false)
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : t('unknownError'),
        tone: 'danger',
      })
    }
  }

  const companionFiles = filesSkill
    ? filesSkill.files.filter((file) => file.path !== 'SKILL.md')
    : []
  const isDirty = Boolean(runtime?.skillsDirty)

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader
          title={t('cloudSkillsTitle')}
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={refreshing || loading}
                onClick={() => void handleRefresh()}
                className="gap-1"
              >
                <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} aria-hidden="true" />
                <span>{t('cloudSkillsRefresh')}</span>
              </Button>
              <input
                ref={zipInputRef}
                type="file"
                accept=".zip,application/zip"
                aria-label={t('cloudSkillsImportZip')}
                onChange={(e) => void handleZipFilePicked(e)}
                className="hidden"
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={importing}
                onClick={() => zipInputRef.current?.click()}
                className="gap-1"
              >
                <Upload size={13} aria-hidden="true" />
                <span>{importing ? t('cloudSkillsImporting') : t('cloudSkillsImportZip')}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                onClick={openCreateModal}
                className="gap-1"
              >
                <Plus size={13} aria-hidden="true" />
                <span>{t('cloudSkillsNew')}</span>
              </Button>
            </div>
          }
        />
        <Caption className="mt-2 block text-ink-muted">{t('cloudSkillsSubtitle')}</Caption>

        {/* 显式运行时状态栏与重启按钮 */}
        <div
          className={`mt-3 flex flex-wrap items-center justify-between gap-2 rounded-sm border px-3 py-2.5 ${
            isDirty
              ? 'border-warning bg-sunken'
              : 'border-rule-hairline bg-sunken'
          }`}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            {isDirty ? (
              <AlertTriangle size={15} className="mt-0.5 flex-shrink-0 text-warning" aria-hidden="true" />
            ) : (
              <RotateCw size={14} className="mt-0.5 flex-shrink-0 text-ink-muted" aria-hidden="true" />
            )}
            <div className="min-w-0">
              {isDirty ? (
                <StatusText tone="warning">{t('cloudSkillsDirtyBanner')}</StatusText>
              ) : (
                <Caption className="block text-ink-muted">
                  {runtime?.agentReady
                    ? t('cloudSkillsRuntimeReady', { count: skills.length })
                    : t('cloudSkillsRuntimeNotStarted', { count: skills.length })}
                </Caption>
              )}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant={isDirty ? 'primary' : 'secondary'}
            disabled={restarting}
            onClick={() => void handleRestart()}
            className="flex-shrink-0 gap-1.5"
          >
            <RotateCw size={13} className={restarting ? 'animate-spin' : ''} aria-hidden="true" />
            <span>{restarting ? t('cloudSkillsRestarting') : t('cloudSkillsRestartBtn')}</span>
          </Button>
        </div>

        {feedback && (
          <div className="mt-2">
            <StatusText tone={feedback.tone}>{feedback.text}</StatusText>
          </div>
        )}

        {/* 技能清单 */}
        <div className="mt-3">
          {skills.length === 0 && !loading ? (
            <EmptyState
              icon={BookOpen}
              title={t('cloudSkillsEmpty')}
              description={t('cloudSkillsEmptyHint')}
            />
          ) : (
            <ul className="m-0 list-none space-y-2 p-0">
              {skills.map((skill) => (
                <li
                  key={skill.id}
                  className="rounded-sm border border-rule-hairline bg-surface p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="type-label text-ink">{skill.name}</span>
                        <DataText className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-ink-muted">
                          {skill.id}
                        </DataText>
                        <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-ink-muted">
                          {t(sourceLabelKey(skill.source))}
                        </Caption>
                        {!skill.editable && (
                          <Caption className="rounded-sm border border-rule-hairline bg-sunken px-1.5 py-0.5 text-ink-muted">
                            {t('cloudSkillsReadOnlyBadge')}
                          </Caption>
                        )}
                      </div>
                      {skill.description && (
                        <Caption className="block text-ink-muted">{skill.description}</Caption>
                      )}
                      <div className="flex flex-wrap items-center gap-3">
                        <Caption className="text-ink-muted">
                          {t('cloudSkillsFilesCount', { count: skill.fileCount })}
                        </Caption>
                        <Caption className="text-ink-muted">
                          {t('cloudSkillsRolesCount', { count: skill.assignedRoleCount })}
                        </Caption>
                      </div>
                      {skill.diagnostics && skill.diagnostics.length > 0 && (
                        <div className="mt-1 space-y-0.5">
                          {skill.diagnostics.map((diag, idx) => (
                            <StatusText
                              key={`${skill.id}-diag-${idx}`}
                              tone={diag.type === 'collision' ? 'danger' : 'warning'}
                            >
                              {t('cloudSkillsDiagnosticsLabel')}: {diag.message}
                            </StatusText>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => void openSkillModal(skill)}
                        className="gap-1"
                      >
                        <Pencil size={12} aria-hidden="true" />
                        <span>
                          {skill.editable ? t('cloudSkillsEditBtn') : t('cloudSkillsViewBtn')}
                        </span>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => void openFilesModal(skill)}
                        className="gap-1"
                      >
                        <FolderOpen size={12} aria-hidden="true" />
                        <span>{t('cloudSkillsFilesBtn')}</span>
                      </Button>
                      {skill.editable && (
                        <IconButton
                          icon={Trash2}
                          size="sm"
                          label={t('cloudSkillsDeleteBtn')}
                          onClick={() => setDeleteTarget(skill)}
                        />
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      {/* SKILL.md 新建 / 编辑 / 查看弹窗 */}
      <Modal
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
        title={
          editorMode === 'create'
            ? t('cloudSkillsEditorCreateTitle')
            : editorMode === 'edit'
              ? t('cloudSkillsEditorEditTitle', { id: editorId })
              : t('cloudSkillsEditorViewTitle', { id: editorId })
        }
      >
        <form onSubmit={(e) => void handleSaveSkill(e)} className="space-y-3 px-5 py-4">
          {editorMode === 'create' && (
            <Field
              label={t('cloudSkillsFieldId')}
              hint={t('cloudSkillsFieldIdHint')}
              htmlFor="cloud-skill-id"
            >
              <Input
                id="cloud-skill-id"
                value={editorId}
                onChange={(e) => setEditorId(e.target.value)}
                placeholder="daily-briefing"
                maxLength={64}
                required
              />
            </Field>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="cloud-skill-content" className="type-label text-ink">
                {t('cloudSkillsFieldContent')}
              </label>
              {editorMode !== 'view' && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setEditorContent(buildSkillTemplate(editorId))}
                >
                  {t('cloudSkillsInsertTemplate')}
                </Button>
              )}
            </div>
            <Textarea
              id="cloud-skill-content"
              value={editorContent}
              onChange={(e) => setEditorContent(e.target.value)}
              readOnly={editorMode === 'view'}
              rows={14}
            />
          </div>

          {editorError && <StatusText tone="danger">{editorError}</StatusText>}

          <div className="flex items-center justify-end gap-2 border-t border-rule-hairline pt-3">
            <Button type="button" size="sm" variant="secondary" onClick={() => setEditorOpen(false)}>
              {t('cancel')}
            </Button>
            {editorMode !== 'view' && (
              <Button type="submit" size="sm" variant="primary" disabled={editorSaving}>
                {t('cloudSkillsSave')}
              </Button>
            )}
          </div>
        </form>
      </Modal>

      {/* 附属文件管理弹窗 */}
      <Modal
        open={filesSkill !== null}
        onClose={() => setFilesSkill(null)}
        title={filesSkill ? t('cloudSkillsFilesTitle', { id: filesSkill.id }) : ''}
      >
        {filesSkill && (
          <div className="space-y-3 px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Caption className="text-ink-muted">
                {t('cloudSkillsFilesCount', { count: filesSkill.fileCount })}
              </Caption>
              {filesSkill.editable && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={handleStartNewCompanionFile}
                  className="gap-1"
                >
                  <Plus size={12} aria-hidden="true" />
                  <span>{t('cloudSkillsFilesAdd')}</span>
                </Button>
              )}
            </div>

            {companionFiles.length === 0 ? (
              <Caption className="block rounded-sm border border-rule-hairline bg-sunken px-3 py-2 text-ink-muted">
                {t('cloudSkillsFilesNoExtra')}
              </Caption>
            ) : (
              <ul className="m-0 max-h-44 list-none space-y-1 overflow-y-auto rounded-sm border border-rule-hairline bg-sunken p-2">
                {companionFiles.map((file) => {
                  const active = selectedFilePath === file.path
                  return (
                    <li
                      key={file.path}
                      className={`flex items-center justify-between gap-2 rounded-sm px-2 py-1 ${
                        active ? 'bg-panel' : 'hover:bg-hover'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => void handleSelectCompanionFile(file.path)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        <FileCode2 size={13} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
                        <DataText className="truncate text-ink">{file.path}</DataText>
                        <Caption className="flex-shrink-0 text-ink-muted">
                          {formatByteSize(file.sizeBytes)}
                        </Caption>
                      </button>
                      {filesSkill.editable && (
                        <IconButton
                          icon={Trash2}
                          size="sm"
                          label={t('cloudSkillsDeleteBtn')}
                          onClick={() => setDeleteFileTarget(file.path)}
                        />
                      )}
                    </li>
                  )
                })}
              </ul>
            )}

            {(filesSkill.editable || selectedFilePath) && (
              <form onSubmit={(e) => void handleSaveCompanionFile(e)} className="space-y-2.5">
                <Field label={t('cloudSkillsFilesPathLabel')} htmlFor="cloud-skill-file-path">
                  <Input
                    id="cloud-skill-file-path"
                    value={filePathInput}
                    onChange={(e) => setFilePathInput(e.target.value)}
                    placeholder={t('cloudSkillsFilesPathPlaceholder')}
                    readOnly={!filesSkill.editable}
                    maxLength={256}
                  />
                </Field>
                <Field label={t('cloudSkillsFilesContentLabel')} htmlFor="cloud-skill-file-content">
                  <Textarea
                    id="cloud-skill-file-content"
                    value={fileContentInput}
                    onChange={(e) => setFileContentInput(e.target.value)}
                    readOnly={!filesSkill.editable || fileLoading}
                    rows={10}
                  />
                </Field>

                {fileError && <StatusText tone="danger">{fileError}</StatusText>}
                {fileFeedback && <StatusText tone="success">{fileFeedback}</StatusText>}

                <div className="flex items-center justify-end gap-2 border-t border-rule-hairline pt-2.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setFilesSkill(null)}
                  >
                    {t('cancel')}
                  </Button>
                  {filesSkill.editable && (
                    <Button type="submit" size="sm" variant="primary" disabled={fileSaving}>
                      {t('cloudSkillsFilesSave')}
                    </Button>
                  )}
                </div>
              </form>
            )}
          </div>
        )}
      </Modal>

      {/* 删除技能二次确认 */}
      <CloudConfirmDangerModal
        open={deleteTarget !== null}
        title={
          deleteTarget
            ? t('cloudSkillsDeleteConfirmTitle', { name: deleteTarget.name || deleteTarget.id })
            : ''
        }
        description={t('cloudSkillsDeleteConfirmDesc')}
        confirmLabel={t('cloudSkillsDeleteBtn')}
        language={language}
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDeleteSkill()}
      />

      {/* 删除附属文件二次确认 */}
      <CloudConfirmDangerModal
        open={deleteFileTarget !== null}
        title={
          deleteFileTarget ? t('cloudSkillsFilesDeleteConfirmTitle', { path: deleteFileTarget }) : ''
        }
        description={t('cloudSkillsFilesDeleteConfirmDesc')}
        confirmLabel={t('cloudSkillsDeleteBtn')}
        language={language}
        busy={deletingFile}
        onCancel={() => setDeleteFileTarget(null)}
        onConfirm={() => void handleConfirmDeleteFile()}
      />

      {/* .zip 同名技能覆盖确认 */}
      <CloudConfirmDangerModal
        open={pendingOverwriteZip !== null}
        title={
          pendingOverwriteZip
            ? t('cloudSkillsImportOverwriteTitle', { id: pendingOverwriteZip.label })
            : ''
        }
        description={t('cloudSkillsImportOverwriteDesc')}
        confirmLabel={t('cloudSkillsImportOverwriteConfirm')}
        language={language}
        busy={importing}
        onCancel={() => setPendingOverwriteZip(null)}
        onConfirm={() => {
          if (pendingOverwriteZip) {
            void runZipImport(pendingOverwriteZip.base64, pendingOverwriteZip.label, true)
          }
        }}
      />
    </div>
  )
}
