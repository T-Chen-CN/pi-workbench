/**
 * 桌面端 IPC 与云端 Web HTTP/WS 共用的云端前端传输层契约（零 Electron / Zustand 依赖）。
 */

import type { Language } from '@pi-workbench/i18n'
import type {
  CloudAttachmentRow,
  CloudMessageReactionRow,
  CloudProactiveLogRow,
  CloudSessionHistoryPage,
  CloudSessionStatusView,
  CloudToolApprovalAction,
} from './types'

export interface CloudActionResult {
  ok: boolean
  error?: string
}

export interface CloudSessionTransport {
  loadSessionStatus: (roleId: string) => Promise<CloudSessionStatusView | null>
  compactSession: (roleId: string) => Promise<CloudActionResult>
  setThinkingLevel: (roleId: string, level: string) => Promise<CloudActionResult & { thinkingLevel?: string }>
  exportMarkdown: (
    roleId: string,
    language: Language
  ) => Promise<CloudActionResult & { filename?: string; content?: string }>
  loadHistory: (params: {
    roleId: string
    before?: number
    limit?: number
    query?: string
  }) => Promise<CloudSessionHistoryPage | null>
  uploadAttachment: (
    file: File,
    roleId: string
  ) => Promise<CloudActionResult & { attachment?: CloudAttachmentRow }>
  deleteAttachment: (attachmentId: string) => Promise<void>
  transcribeAudio?: (attachmentId: string, force?: boolean) => Promise<string | null>
  synthesizeTts?: (input: {
    text: string
    roleId: string
    voiceId?: string
    speed?: number
  }) => Promise<string | null>
  listReactions?: (roleId: string) => Promise<CloudMessageReactionRow[]>
  toggleReaction?: (
    roleId: string,
    messageId: string,
    reactionKey: string
  ) => Promise<string[] | null>
  listProactiveLogs?: (roleId: string, limit?: number) => Promise<CloudProactiveLogRow[]>
  triggerProactiveCheck?: (roleId: string) => Promise<CloudActionResult>
  respondApproval: (
    requestId: string,
    action: CloudToolApprovalAction,
    reason?: string
  ) => Promise<void> | void
  cancelSubtask: (runId: string) => Promise<void> | void
}
