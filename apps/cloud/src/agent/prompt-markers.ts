/**
 * 云端会话消息中的附件元标记、不可信文档块剥离与导出清洗纯函数。
 */

import type { CloudAttachmentMeta } from 'pi-bridge'
import type { CloudStore } from '../store/store.js'

export const CLOUD_ATTACHMENTS_MARKER_PREFIX = '[pi-cloud-attachments:'
const CLOUD_ATTACHMENTS_MARKER_RE = /\n*\[pi-cloud-attachments:([a-zA-Z0-9_,-]+)\]/g
const UNTRUSTED_ATTACHED_DOC_MARKER = '\n\n[UNTRUSTED ATTACHED DOCUMENT CONTENT'
const UNTRUSTED_ATTACHED_DOC_INLINE_MARKER = '[UNTRUSTED ATTACHED DOCUMENT CONTENT'
const UNTRUSTED_ATTACHED_DOC_BLOCK_RE =
  /\n*\[UNTRUSTED ATTACHED DOCUMENT CONTENT[^\n]*\n<(attached-document-data-[a-f0-9]+)>[\s\S]*?<\/\1>/g

export function formatCloudAttachmentsMetaMarker(ids: readonly string[]): string {
  return `${CLOUD_ATTACHMENTS_MARKER_PREFIX}${ids.join(',')}]`
}

/** 从原始用户 prompt 末尾提取附件元标记与附加文档 XML 块（供编辑重发保留已附文件） */
export function extractCloudAttachmentPromptSuffix(rawPrompt: string): string {
  const markerIdx = rawPrompt.indexOf(`\n\n${CLOUD_ATTACHMENTS_MARKER_PREFIX}`)
  const docIdx = rawPrompt.indexOf(UNTRUSTED_ATTACHED_DOC_MARKER)
  const indices = [markerIdx, docIdx].filter((i) => i >= 0)
  if (indices.length === 0) return ''
  return rawPrompt.slice(Math.min(...indices))
}

/** 从用户 prompt 中剥离内部附件元标记与不可信附加文档 XML 包装，避免回显上万字解析正文 */
export function stripCloudInternalPromptText(promptText: string): string {
  let out = promptText
  const docIdx = out.indexOf(UNTRUSTED_ATTACHED_DOC_MARKER)
  if (docIdx >= 0) {
    out = out.slice(0, docIdx)
  } else {
    const inlineIdx = out.indexOf(UNTRUSTED_ATTACHED_DOC_INLINE_MARKER)
    if (inlineIdx >= 0) {
      out = out.slice(0, inlineIdx)
    }
  }
  out = out.replace(CLOUD_ATTACHMENTS_MARKER_RE, '')
  return out.trim()
}

/** 从原始用户 prompt 文本中提取所有引用的附件 ID（顺序去重） */
export function extractCloudAttachmentIds(rawPrompt: string): string[] {
  const ids: string[] = []
  CLOUD_ATTACHMENTS_MARKER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CLOUD_ATTACHMENTS_MARKER_RE.exec(rawPrompt)) !== null) {
    for (const part of match[1].split(',')) {
      const clean = part.trim()
      if (clean && !ids.includes(clean)) ids.push(clean)
    }
  }
  return ids
}

/** 将 JSONL 中的用户消息正文还原为洁净展示文案与附件芯片元数据 */
export function extractCloudUserMessageView(
  rawPrompt: string,
  store?: Pick<CloudStore, 'getAttachment'>,
  preloadedAttachments?: ReadonlyMap<string, ReturnType<CloudStore['getAttachment']>>
): { text: string; attachments: CloudAttachmentMeta[] } {
  const ids = extractCloudAttachmentIds(rawPrompt)
  const attachments: CloudAttachmentMeta[] = []
  if (ids.length > 0 && (preloadedAttachments || (store && typeof store.getAttachment === 'function'))) {
    for (const id of ids) {
      const rec = preloadedAttachments ? preloadedAttachments.get(id) : store?.getAttachment(id)
      if (!rec) continue
      attachments.push({
        id: rec.id,
        filename: rec.filename,
        mimeType: rec.mimeType,
        kind: rec.kind,
        sizeBytes: rec.sizeBytes,
        ...(rec.kind === 'audio' && rec.extractedText ? { transcript: rec.extractedText } : {}),
      })
    }
  }
  const text = stripCloudInternalPromptText(rawPrompt)
  return { text, attachments }
}

/** 清理导出 Markdown 中的内部附件元标记与 XML 文档围栏 */
export function sanitizeExportedMarkdown(markdown: string): string {
  return markdown
    .replace(UNTRUSTED_ATTACHED_DOC_BLOCK_RE, '')
    .replace(CLOUD_ATTACHMENTS_MARKER_RE, '')
}
