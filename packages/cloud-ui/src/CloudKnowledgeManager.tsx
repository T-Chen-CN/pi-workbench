import React, { useRef, useState } from 'react'
import { BookOpen, FileText, Plus, RefreshCw, Search, Trash2, Upload } from 'lucide-react'
import { translate, type Language, type TranslationKey, type TranslationParams } from '@pi-workbench/i18n'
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
  Spinner,
  Textarea,
} from '@pi-workbench/ui'
import { formatCloudTime, parseCloudTagsInput } from './format'
import { CloudConfirmDangerModal } from './ConfirmDangerModal'
import type { CloudKnowledgeDocItem, CloudKnowledgeSearchHitItem } from './types'

const KNOWLEDGE_UPLOAD_ACCEPT =
  '.pdf,.docx,.xlsx,.pptx,.odt,.ods,.odp,.epub,.md,.txt,.json,.csv'

export interface CloudKnowledgeManagerProps {
  docs: CloudKnowledgeDocItem[]
  loading?: boolean
  language?: Language
  onRefresh: () => Promise<void> | void
  onUploadFile: (file: File) => Promise<{ ok: boolean; error?: string }>
  onAddNote: (input: {
    title: string
    content: string
    tags: string[]
  }) => Promise<{ ok: boolean; error?: string }>
  onDelete: (docId: string) => Promise<{ ok: boolean; error?: string }>
  onSearch: (query: string) => Promise<CloudKnowledgeSearchHitItem[]>
  className?: string
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 桌面端与云端 Web 共用的 SQLite FTS5 个人知识库管理面板（Personal Agent M3）。
 */
export const CloudKnowledgeManager: React.FC<CloudKnowledgeManagerProps> = ({
  docs,
  loading = false,
  language = 'zh',
  onRefresh,
  onUploadFile,
  onAddNote,
  onDelete,
  onSearch,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [noteOpen, setNoteOpen] = useState(false)
  const [noteTitle, setNoteTitle] = useState('')
  const [noteTags, setNoteTags] = useState('')
  const [noteContent, setNoteContent] = useState('')
  const [noteSaving, setNoteSaving] = useState(false)
  const [noteError, setNoteError] = useState('')

  const [searchQuery, setSearchQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchHits, setSearchHits] = useState<CloudKnowledgeSearchHitItem[] | null>(null)

  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<CloudKnowledgeDocItem | null>(null)

  const handleFileChange = async (files: File[]) => {
    if (files.length === 0) return
    setUploading(true)
    setUploadError('')
    try {
      for (const file of files) {
        const res = await onUploadFile(file)
        if (!res.ok) {
          setUploadError(res.error || t('unknownError'))
          break
        }
      }
    } finally {
      setUploading(false)
    }
  }

  const submitNote = async () => {
    const cleanTitle = noteTitle.trim()
    const cleanContent = noteContent.trim()
    if (!cleanTitle || !cleanContent) {
      setNoteError(language === 'zh' ? '请填写标题和正文内容' : 'Title and content are required.')
      return
    }
    setNoteSaving(true)
    setNoteError('')
    try {
      const res = await onAddNote({
        title: cleanTitle,
        content: cleanContent,
        tags: parseCloudTagsInput(noteTags),
      })
      if (!res.ok) {
        setNoteError(res.error || t('unknownError'))
        return
      }
      setNoteOpen(false)
      setNoteTitle('')
      setNoteTags('')
      setNoteContent('')
    } finally {
      setNoteSaving(false)
    }
  }

  const runSearch = async () => {
    const q = searchQuery.trim()
    if (!q) {
      setSearchHits(null)
      return
    }
    setSearching(true)
    try {
      const hits = await onSearch(q)
      setSearchHits(hits)
    } finally {
      setSearching(false)
    }
  }

  return (
    <div className={`flex flex-col gap-3 ${className}`}>
      <Card>
        <CardHeader
          title={t('cloudKnowledgeSection')}
          action={
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={KNOWLEDGE_UPLOAD_ACCEPT}
                className="hidden"
                onChange={(event) => {
                  const picked = event.target.files ? Array.from(event.target.files) : []
                  event.target.value = ''
                  void handleFileChange(picked)
                }}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={loading}
                onClick={() => void onRefresh()}
              >
                <RefreshCw size={13} aria-hidden="true" />
                {t('mcpRefresh')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading ? <Spinner size={13} /> : <Upload size={13} aria-hidden="true" />}
                {t('cloudKnowledgeUpload')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setNoteError('')
                  setNoteOpen(true)
                }}
              >
                <Plus size={13} aria-hidden="true" />
                {t('cloudKnowledgeAddNote')}
              </Button>
            </div>
          }
        />

        <Caption className="mb-3 block text-ink-muted">{t('cloudKnowledgeDesc')}</Caption>

        {uploadError && (
          <Caption role="alert" className="mb-2 block text-danger">
            {uploadError}
          </Caption>
        )}

        <div className="mb-3 flex items-center gap-2">
          <Input
            aria-label={t('cloudKnowledgeSearchPlaceholder')}
            className="flex-1"
            value={searchQuery}
            placeholder={t('cloudKnowledgeSearchPlaceholder')}
            onChange={(event) => {
              const next = event.target.value
              setSearchQuery(next)
              if (!next.trim()) setSearchHits(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void runSearch()
              }
            }}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={searching || !searchQuery.trim()}
            onClick={() => void runSearch()}
          >
            {searching ? <Spinner size={13} /> : <Search size={13} aria-hidden="true" />}
            {t('cloudKnowledgeSearchAction')}
          </Button>
        </div>

        {searchHits !== null && (
          <div className="mb-3 rounded border border-rule-divide bg-surface p-2.5">
            {searchHits.length === 0 ? (
              <Caption className="text-ink-muted">{t('cloudKnowledgeSearchEmpty')}</Caption>
            ) : (
              <div className="flex flex-col divide-y divide-rule-divide">
                {searchHits.map((hit) => (
                  <div key={`${hit.docId}-${hit.chunkIndex}`} className="py-2 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="type-label text-ink">{hit.title}</span>
                      {hit.heading && <Caption className="text-ink-muted">· {hit.heading}</Caption>}
                      <DataText className="text-ink-muted">#{hit.chunkIndex}</DataText>
                    </div>
                    <p className="m-0 mt-1 whitespace-pre-wrap type-caption text-ink-muted">
                      {hit.snippet}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {docs.length === 0 ? (
          <EmptyState
            icon={BookOpen}
            title={t('cloudKnowledgeEmpty')}
            description={t('cloudKnowledgeEmptyDesc')}
          />
        ) : (
          <div className="flex flex-col divide-y divide-rule-divide border-t border-rule-divide">
            {docs.map((doc) => (
              <div key={doc.id} className="flex items-start justify-between gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <FileText size={13} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
                    <span className="type-label text-ink">{doc.title}</span>
                    <DataText className="text-ink-muted">
                      {t('cloudKnowledgeChunksCount', { count: doc.chunkCount })} ·{' '}
                      {formatBytes(doc.sizeBytes)}
                    </DataText>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 type-caption text-ink-muted">
                    <span>{doc.filename}</span>
                    <span>· {formatCloudTime(doc.updatedAt, true)}</span>
                    {doc.tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded border border-rule-divide px-1.5 py-0.5 text-ink-muted"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
                <IconButton
                  size="sm"
                  disabled={deletingId === doc.id}
                  icon={Trash2}
                  label={t('cloudKnowledgeDelete')}
                  onClick={() => setPendingDelete(doc)}
                />
              </div>
            ))}
          </div>
        )}
      </Card>

      <Modal
        open={noteOpen}
        onClose={() => setNoteOpen(false)}
        title={t('cloudKnowledgeAddNote')}
        size="md"
        closeLabel={t('close')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setNoteOpen(false)}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={noteSaving}
              onClick={() => void submitNote()}
            >
              {t('cloudSave')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 px-5 py-4">
          <Field label={t('cloudKnowledgeTitleLabel')} htmlFor="cloud-kb-title">
            <Input
              id="cloud-kb-title"
              value={noteTitle}
              placeholder={t('cloudKnowledgeTitlePlaceholder')}
              onChange={(event) => setNoteTitle(event.target.value)}
            />
          </Field>
          <Field label={t('cloudKnowledgeTagsLabel')} htmlFor="cloud-kb-tags">
            <Input
              id="cloud-kb-tags"
              value={noteTags}
              placeholder={t('cloudKnowledgeTagsPlaceholder')}
              onChange={(event) => setNoteTags(event.target.value)}
            />
          </Field>
          <Field label={t('cloudKnowledgeContentLabel')} htmlFor="cloud-kb-content">
            <Textarea
              id="cloud-kb-content"
              rows={7}
              value={noteContent}
              placeholder={t('cloudKnowledgeContentPlaceholder')}
              onChange={(event) => setNoteContent(event.target.value)}
            />
          </Field>
          {noteError && (
            <Caption role="alert" className="text-danger">
              {noteError}
            </Caption>
          )}
        </div>
      </Modal>

      <CloudConfirmDangerModal
        open={Boolean(pendingDelete)}
        title={t('cloudKnowledgeDelete')}
        description={
          pendingDelete ? t('cloudKnowledgeDeleteConfirm', { title: pendingDelete.title }) : ''
        }
        confirmLabel={t('cloudKnowledgeDelete')}
        language={language}
        onCancel={() => setPendingDelete(null)}
        onConfirm={async () => {
          if (!pendingDelete) return
          const target = pendingDelete
          setPendingDelete(null)
          setDeletingId(target.id)
          try {
            await onDelete(target.id)
          } finally {
            setDeletingId(null)
          }
        }}
      />
    </div>
  )
}
