/**
 * 云端会话历史切片投影、游标分页与关键词检索纯逻辑（供 CloudSession 委托调用）。
 */

import type { AgentManager, CloudChatMessage, CloudChatTraceItem } from 'pi-bridge'
import { stripCompanionSplitMarkers } from 'pi-bridge'
import type { CloudStore } from '../store/store.js'
import {
  extractCloudAttachmentIds,
  extractCloudUserMessageView,
  stripCloudInternalPromptText,
} from './prompt-markers.js'

export type RawHistoryMessage = NonNullable<
  Awaited<ReturnType<AgentManager['openSession']>>['history']
>[number]

export interface CloudHistoryPageResult {
  total: number
  messages: CloudChatMessage[]
  hasMore: boolean
  nextBefore: number | null
  query?: string
}

/** 仅将指定索引切片投影为 CloudChatMessage，并批量一次查询 SQLite 水合全部附件元信息（避免 N+1） */
export function projectCloudHistorySlice(
  entries: ReadonlyArray<{ seqIndex: number; message: RawHistoryMessage }>,
  store: CloudStore,
  now: () => number
): CloudChatMessage[] {
  if (entries.length === 0) return []
  const attachmentIds = new Set<string>()
  for (const { message } of entries) {
    if (message.role !== 'user') continue
    for (const id of extractCloudAttachmentIds(message.content)) {
      attachmentIds.add(id)
    }
  }
  const attachmentMap =
    attachmentIds.size > 0
      ? typeof store.getAttachmentsByIds === 'function'
        ? store.getAttachmentsByIds([...attachmentIds])
        : new Map(
            [...attachmentIds]
              .map((id) => {
                const rec = store.getAttachment?.(id)
                return rec ? ([id, rec] as const) : null
              })
              .filter(
                (
                  pair
                ): pair is readonly [string, NonNullable<ReturnType<CloudStore['getAttachment']>>] =>
                  Boolean(pair)
              )
          )
      : undefined

  const messages: CloudChatMessage[] = []
  for (const { seqIndex, message } of entries) {
    if (message.role === 'user') {
      const view = extractCloudUserMessageView(message.content, store, attachmentMap)
      messages.push({
        id: `h-${seqIndex}`,
        role: 'user',
        text: view.text,
        at: message.timestamp || now(),
        ...(view.attachments.length > 0 ? { attachments: view.attachments } : {}),
      })
      continue
    }
    const parts = message.parts ?? []
    let thinking = ''
    let thinkingRedacted = false
    let thinkingDurationMs = 0
    const traces: CloudChatTraceItem[] = []
    for (const part of parts) {
      if (part.type === 'thinking') {
        if (part.text) thinking = thinking ? `${thinking}\n\n${part.text}` : part.text
        if (part.redacted) thinkingRedacted = true
        if (typeof part.durationMs === 'number') thinkingDurationMs += part.durationMs
      } else if (part.type === 'tool') {
        traces.push({
          id: part.toolCallId,
          toolName: part.toolName,
          summary: part.resultPreview || part.argsSummary || '',
          status:
            part.status === 'error' || part.isError
              ? 'error'
              : part.status === 'running'
                ? 'running'
                : 'ok',
          durationMs: part.durationMs,
          resultPreview: part.resultPreview,
        })
      }
    }
    messages.push({
      id: `h-${seqIndex}`,
      role: message.role,
      text: message.content,
      at: message.timestamp || now(),
      ...(thinking ? { thinking } : {}),
      ...(thinkingRedacted ? { thinkingRedacted: true } : {}),
      ...(thinkingDurationMs > 0 ? { thinkingDurationMs } : {}),
      ...(traces.length > 0 ? { traces: traces.slice(-30) } : {}),
    })
  }
  return messages
}

/** 计算冷盘未读数与最近一条非空消息预览 */
export function computeColdHistoryMetadata(
  raw: readonly RawHistoryMessage[],
  persistedReadAt: number | undefined,
  now: () => number
): {
  unreadCount: number
  lastPreview?: string
  lastMessageAt?: number
  lastRawContent?: string
} {
  let unreadCount = 0
  if (typeof persistedReadAt === 'number' && Number.isFinite(persistedReadAt)) {
    for (const msg of raw) {
      if (msg.role === 'assistant' && (msg.timestamp || 0) > persistedReadAt) unreadCount += 1
    }
  }
  let lastPreview: string | undefined
  let lastMessageAt: number | undefined
  let lastRawContent: string | undefined
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const msg = raw[i]!
    const cleanText =
      msg.role === 'user'
        ? stripCloudInternalPromptText(msg.content)
        : stripCompanionSplitMarkers(msg.content)
    if (cleanText.trim()) {
      const cleaned = cleanText.replace(/\s+/g, ' ').trim()
      lastPreview = cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned
      lastMessageAt = msg.timestamp || now()
      lastRawContent = msg.content
      break
    }
  }
  return {
    unreadCount,
    ...(lastPreview ? { lastPreview } : {}),
    ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
    ...(lastRawContent !== undefined ? { lastRawContent } : {}),
  }
}

/** 按游标分页或关键词全文检索投影会话历史 */
export function paginateCloudHistory(
  raw: readonly RawHistoryMessage[],
  options: { before?: number; limit?: number; query?: string },
  store: CloudStore,
  now: () => number
): CloudHistoryPageResult {
  const total = raw.length
  const cleanQuery = typeof options.query === 'string' ? options.query.trim() : ''

  if (cleanQuery) {
    const limit = Math.min(50, Math.max(1, Math.floor(options.limit ?? 30)))
    const terms = cleanQuery
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 8)
    const matchedEntries: Array<{ seqIndex: number; message: RawHistoryMessage }> = []
    for (let i = raw.length - 1; i >= 0; i -= 1) {
      const message = raw[i]!
      const visibleText =
        message.role === 'user' ? stripCloudInternalPromptText(message.content) : message.content
      const thinkingText = (message.parts ?? [])
        .filter((p) => p.type === 'thinking' && p.text)
        .map((p) => (p.type === 'thinking' ? p.text : ''))
        .join('\n')
      const haystack = `${visibleText}\n${thinkingText}`.toLowerCase()
      if (terms.every((term) => haystack.includes(term))) {
        matchedEntries.push({ seqIndex: i, message })
        if (matchedEntries.length >= limit) break
      }
    }
    return {
      total,
      messages: projectCloudHistorySlice(matchedEntries, store, now),
      hasMore: false,
      nextBefore: null,
      query: cleanQuery,
    }
  }

  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)))
  const end =
    typeof options.before === 'number' && Number.isFinite(options.before)
      ? Math.min(total, Math.max(0, Math.floor(options.before)))
      : total
  const start = Math.max(0, end - limit)
  return {
    total,
    messages: projectCloudHistorySlice(
      raw.slice(start, end).map((message, offset) => ({ seqIndex: start + offset, message })),
      store,
      now
    ),
    hasMore: start > 0,
    nextBefore: start > 0 ? start : null,
  }
}
