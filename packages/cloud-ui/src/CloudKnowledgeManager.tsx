import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  BookOpen,
  Download,
  Eye,
  FileText,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react'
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
  Select,
  Spinner,
  StreamdownView,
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
  /** 外部请求直接打开某篇文档阅读（例如从后台子任务报告徽章跳转） */
  initialReadDocId?: string | null
  onInitialReadHandled?: () => void
  onRefresh: () => Promise<void> | void
  onUploadFile: (file: File) => Promise<{ ok: boolean; error?: string }>
  onAddNote: (input: {
    title: string
    content: string
    tags: string[]
  }) => Promise<{ ok: boolean; error?: string }>
  onReadDoc?: (
    docId: string
  ) => Promise<{ doc: CloudKnowledgeDocItem; content: string } | null>
  onUpdateDoc?: (
    docId: string,
    input: { title?: string; tags?: string[]; content?: string }
  ) => Promise<{ ok: boolean; doc?: CloudKnowledgeDocItem; error?: string }>
  onDelete: (docId: string) => Promise<{ ok: boolean; error?: string }>
  onSearch: (query: string, tag?: string) => Promise<CloudKnowledgeSearchHitItem[]>
  className?: string
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function triggerMarkdownDownload(filename: string, content: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const safeName = filename.endsWith('.md')
    ? filename
    : `${filename.replace(/\.[^.]+$/, '') || 'document'}.md`
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = safeName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * 桌面端与云端 Web 共用的 SQLite FTS5 个人知识库管理面板（Personal Agent M3 + Phase 2 全文阅读/编辑/导出）。
 */
export const CloudKnowledgeManager: React.FC<CloudKnowledgeManagerProps> = ({
  docs,
  loading = false,
  language = 'zh',
  initialReadDocId = null,
  onInitialReadHandled,
  onRefresh,
  onUploadFile,
  onAddNote,
  onReadDoc,
  onUpdateDoc,
  onDelete,
  onSearch,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const readerSeqRef = useRef(0)
  const editorSeqRef = useRef(0)
  const searchSeqRef = useRef(0)

  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [noteOpen, setNoteOpen] = useState(false)
  const [noteTitle, setNoteTitle] = useState('')
  const [noteTags, setNoteTags] = useState('')
  const [noteContent, setNoteContent] = useState('')
  const [noteSaving, setNoteSaving] = useState(false)
  const [noteError, setNoteError] = useState('')

  const [readerDoc, setReaderDoc] = useState<CloudKnowledgeDocItem | null>(null)
  const [readerContent, setReaderContent] = useState('')
  const [readerLoading, setReaderLoading] = useState(false)
  const [readerError, setReaderError] = useState('')

  const [editingDoc, setEditingDoc] = useState<CloudKnowledgeDocItem | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editTags, setEditTags] = useState('')
  const [editContent, setEditContent] = useState('')
  const [editLoading, setEditLoading] = useState(false)
  const [editSaving, setEditSaving] = useState(false)
  const [editError, setEditError] = useState('')

  const [searchQuery, setSearchQuery] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchHits, setSearchHits] = useState<CloudKnowledgeSearchHitItem[] | null>(null)

  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<CloudKnowledgeDocItem | null>(null)

  const allTags = useMemo(() => {
    const set = new Set<string>()
    for (const doc of docs) {
      for (const tag of doc.tags) {
        if (tag.trim()) set.add(tag.trim())
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [docs])

  const visibleDocs = useMemo(
    () => (tagFilter ? docs.filter((doc) => doc.tags.includes(tagFilter)) : docs),
    [docs, tagFilter]
  )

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

  const closeReader = () => {
    readerSeqRef.current += 1
    setReaderDoc(null)
    setReaderLoading(false)
  }

  const closeEditor = () => {
    editorSeqRef.current += 1
    setEditingDoc(null)
    setEditLoading(false)
  }

  const openReader = async (doc: CloudKnowledgeDocItem) => {
    if (!onReadDoc) return
    const seq = ++readerSeqRef.current
    setReaderDoc(doc)
    setReaderContent('')
    setReaderError('')
    setReaderLoading(true)
    try {
      const full = await onReadDoc(doc.id)
      if (readerSeqRef.current !== seq) return
      if (!full) {
        setReaderError(t('unknownError'))
        return
      }
      setReaderDoc(full.doc)
      setReaderContent(full.content)
    } catch (error) {
      if (readerSeqRef.current !== seq) return
      setReaderError(error instanceof Error ? error.message : t('unknownError'))
    } finally {
      if (readerSeqRef.current === seq) {
        setReaderLoading(false)
      }
    }
  }

  const openEditor = async (doc: CloudKnowledgeDocItem, preloadedContent?: string) => {
    if (!onUpdateDoc) return
    const seq = ++editorSeqRef.current
    setEditingDoc(doc)
    setEditTitle(doc.title)
    setEditTags(doc.tags.join(', '))
    setEditContent(preloadedContent ?? '')
    setEditError('')
    setEditLoading(false)
    if (doc.source === 'note' && preloadedContent === undefined && onReadDoc) {
      setEditLoading(true)
      try {
        const full = await onReadDoc(doc.id)
        if (editorSeqRef.current !== seq) return
        if (full) {
          setEditContent(full.content)
        }
      } catch (error) {
        if (editorSeqRef.current !== seq) return
        setEditError(error instanceof Error ? error.message : t('unknownError'))
      } finally {
        if (editorSeqRef.current === seq) {
          setEditLoading(false)
        }
      }
    }
  }

  const submitEdit = async () => {
    if (!editingDoc || !onUpdateDoc) return
    const cleanTitle = editTitle.trim()
    if (!cleanTitle) {
      setEditError(language === 'zh' ? '请填写标题' : 'Title is required.')
      return
    }
    if (editingDoc.source === 'note' && !editContent.trim()) {
      setEditError(language === 'zh' ? '请填写正文内容' : 'Content is required.')
      return
    }
    setEditSaving(true)
    setEditError('')
    try {
      const res = await onUpdateDoc(editingDoc.id, {
        title: cleanTitle,
        tags: parseCloudTagsInput(editTags),
        ...(editingDoc.source === 'note' ? { content: editContent.trim() } : {}),
      })
      if (!res.ok) {
        setEditError(res.error || t('unknownError'))
        return
      }
      if (readerDoc?.id === editingDoc.id) {
        if (res.doc) setReaderDoc(res.doc)
        if (editingDoc.source === 'note') setReaderContent(editContent.trim())
      }
      closeEditor()
    } finally {
      setEditSaving(false)
    }
  }

  const runSearch = async (overrideTag?: string) => {
    const seq = ++searchSeqRef.current
    const q = searchQuery.trim()
    const effectiveTag = overrideTag !== undefined ? overrideTag : tagFilter
    if (!q) {
      setSearchHits(null)
      setSearching(false)
      return
    }
    setSearching(true)
    try {
      const hits = await onSearch(q, effectiveTag || undefined)
      if (searchSeqRef.current !== seq) return
      setSearchHits(hits)
    } finally {
      if (searchSeqRef.current === seq) {
        setSearching(false)
      }
    }
  }

  useEffect(() => {
    if (!initialReadDocId || !onReadDoc) return
    const found = docs.find((d) => d.id === initialReadDocId)
    if (!found) return
    void openReader(found)
    onInitialReadHandled?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialReadDocId, docs])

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

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Input
            aria-label={t('cloudKnowledgeSearchPlaceholder')}
            className="min-w-[180px] flex-1"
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
          {allTags.length > 0 && (
            <div className="w-36 flex-shrink-0">
              <Select
                aria-label={t('cloudKnowledgeTagFilterAria')}
                value={tagFilter}
                onChange={(event) => {
                  const nextTag = event.target.value
                  setTagFilter(nextTag)
                  if (searchQuery.trim()) {
                    void runSearch(nextTag)
                  }
                }}
              >
                <option value="">{t('cloudKnowledgeTagFilterAll')}</option>
                {allTags.map((tag) => (
                  <option key={tag} value={tag}>
                    {tag}
                  </option>
                ))}
              </Select>
            </div>
          )}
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
          <div className="mb-3 rounded-sm border border-rule-divide bg-surface p-2.5">
            {searchHits.length === 0 ? (
              <Caption className="text-ink-muted">{t('cloudKnowledgeSearchEmpty')}</Caption>
            ) : (
              <div className="flex flex-col divide-y divide-rule-divide">
                {searchHits.map((hit) => {
                  const matchedDoc = docs.find((d) => d.id === hit.docId)
                  return (
                    <div
                      key={`${hit.docId}-${hit.chunkIndex}`}
                      className="py-2 first:pt-0 last:pb-0"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        {onReadDoc && matchedDoc ? (
                          <button
                            type="button"
                            className="type-label text-left text-accent hover:underline"
                            onClick={() => void openReader(matchedDoc)}
                          >
                            {hit.title}
                          </button>
                        ) : (
                          <span className="type-label text-ink">{hit.title}</span>
                        )}
                        {hit.heading && <Caption className="text-ink-muted">· {hit.heading}</Caption>}
                        <DataText className="text-ink-muted">#{hit.chunkIndex}</DataText>
                      </div>
                      <p className="m-0 mt-1 whitespace-pre-wrap type-caption text-ink-muted">
                        {hit.snippet}
                      </p>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {visibleDocs.length === 0 ? (
          <EmptyState
            icon={BookOpen}
            title={t('cloudKnowledgeEmpty')}
            description={t('cloudKnowledgeEmptyDesc')}
          />
        ) : (
          <div className="flex flex-col divide-y divide-rule-divide border-t border-rule-divide">
            {visibleDocs.map((doc) => (
              <div key={doc.id} className="flex items-start justify-between gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <FileText size={13} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
                    {onReadDoc ? (
                      <button
                        type="button"
                        className="type-label text-left text-ink transition-colors hover:text-accent"
                        onClick={() => void openReader(doc)}
                      >
                        {doc.title}
                      </button>
                    ) : (
                      <span className="type-label text-ink">{doc.title}</span>
                    )}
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
                        className="rounded-sm border border-rule-divide px-1.5 py-0.5 text-ink-muted"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="flex flex-shrink-0 items-center gap-1">
                  {onReadDoc && (
                    <IconButton
                      size="sm"
                      icon={Eye}
                      label={t('cloudKnowledgeRead')}
                      onClick={() => void openReader(doc)}
                    />
                  )}
                  {onUpdateDoc && (
                    <IconButton
                      size="sm"
                      icon={Pencil}
                      label={t('cloudKnowledgeEdit')}
                      onClick={() => void openEditor(doc)}
                    />
                  )}
                  <IconButton
                    size="sm"
                    disabled={deletingId === doc.id}
                    icon={Trash2}
                    label={t('cloudKnowledgeDelete')}
                    onClick={() => setPendingDelete(doc)}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* 全文阅读器弹窗（Markdown 渲染 + .md 导出 + 一键编辑） */}
      <Modal
        open={Boolean(readerDoc)}
        onClose={closeReader}
        title={readerDoc?.title ?? t('cloudKnowledgeRead')}
        size="lg"
        closeLabel={t('close')}
        footer={
          <>
            {readerDoc && !readerLoading && readerContent && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => triggerMarkdownDownload(readerDoc.filename || readerDoc.title, readerContent)}
              >
                <Download size={13} aria-hidden="true" />
                {t('cloudKnowledgeExportMd')}
              </Button>
            )}
            {readerDoc && onUpdateDoc && !readerLoading && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  const current = readerDoc
                  const loaded = readerContent
                  closeReader()
                  void openEditor(current, current.source === 'note' ? loaded : undefined)
                }}
              >
                <Pencil size={13} aria-hidden="true" />
                {t('cloudKnowledgeEdit')}
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={closeReader}>
              {t('close')}
            </Button>
          </>
        }
      >
        <div className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto px-5 py-4">
          {readerDoc && (
            <div className="flex flex-wrap items-center gap-2 border-b border-rule-divide pb-2 type-caption text-ink-muted">
              <span>{readerDoc.filename}</span>
              <span>· {t('cloudKnowledgeChunksCount', { count: readerDoc.chunkCount })}</span>
              <span>· {formatBytes(readerDoc.sizeBytes)}</span>
              {readerDoc.tags.map((tag) => (
                <span
                  key={tag}
                  className="rounded-sm border border-rule-divide px-1.5 py-0.5 text-ink-muted"
                >
                  {tag}
                </span>
              ))}
            </div>
          )}
          {readerLoading ? (
            <div className="flex items-center gap-2 py-8 type-caption text-ink-muted">
              <Spinner size={14} />
              <span>{t('cloudKnowledgeLoadingContent')}</span>
            </div>
          ) : readerError ? (
            <Caption role="alert" className="text-danger">
              {readerError}
            </Caption>
          ) : (
            <div className="chat-markdown text-ink">
              <StreamdownView
                content={readerContent}
                highlight={readerContent.length <= 40_000}
                language={language}
              />
            </div>
          )}
        </div>
      </Modal>

      {/* 新建笔记弹窗 */}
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

      {/* 编辑知识库文档弹窗 */}
      <Modal
        open={Boolean(editingDoc)}
        onClose={closeEditor}
        title={t('cloudKnowledgeEdit')}
        size="md"
        closeLabel={t('close')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={closeEditor}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={editSaving || editLoading}
              onClick={() => void submitEdit()}
            >
              {editSaving ? <Spinner size={13} /> : null}
              {t('cloudSave')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 px-5 py-4">
          <Field label={t('cloudKnowledgeTitleLabel')} htmlFor="cloud-kb-edit-title">
            <Input
              id="cloud-kb-edit-title"
              value={editTitle}
              placeholder={t('cloudKnowledgeTitlePlaceholder')}
              onChange={(event) => setEditTitle(event.target.value)}
            />
          </Field>
          <Field label={t('cloudKnowledgeTagsLabel')} htmlFor="cloud-kb-edit-tags">
            <Input
              id="cloud-kb-edit-tags"
              value={editTags}
              placeholder={t('cloudKnowledgeTagsPlaceholder')}
              onChange={(event) => setEditTags(event.target.value)}
            />
          </Field>
          {editingDoc?.source === 'note' ? (
            <Field label={t('cloudKnowledgeContentLabel')} htmlFor="cloud-kb-edit-content">
              {editLoading ? (
                <div className="flex items-center gap-2 py-4 type-caption text-ink-muted">
                  <Spinner size={13} />
                  <span>{t('cloudKnowledgeLoadingContent')}</span>
                </div>
              ) : (
                <Textarea
                  id="cloud-kb-edit-content"
                  rows={8}
                  value={editContent}
                  placeholder={t('cloudKnowledgeContentPlaceholder')}
                  onChange={(event) => setEditContent(event.target.value)}
                />
              )}
            </Field>
          ) : (
            <Caption className="text-ink-muted">{t('cloudKnowledgeEditUploadHint')}</Caption>
          )}
          {editError && (
            <Caption role="alert" className="text-danger">
              {editError}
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
