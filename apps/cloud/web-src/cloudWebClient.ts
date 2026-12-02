/**
 * 云端 Web 客户端协议帧归并适配、主题与语言偏好、HTTP 请求封装。
 * 共享类型、格式化工具与 WS 帧归并器统一来自 `@pi-workbench/cloud-ui`，翻译来自 `@pi-workbench/i18n`，
 * 零 Electron / zustand / 桌面 store 依赖。
 */

import { translate, type Language } from '@pi-workbench/i18n'
import {
  CLOUD_ACTIVE_TASK_STATUSES,
  CLOUD_PROVIDER_PRESETS,
  INITIAL_CLOUD_SESSION_STATE,
  applyCloudFrame,
  formatCloudTime,
  formatCloudTokens,
  parseCloudTagsInput,
  type ApplyCloudFrameResult,
  type CloudAuthorizationRow,
  type CloudAwaySummaryRow,
  type CloudCatalogModel,
  type CloudChatRow,
  type CloudDeviceRow,
  type CloudDocItem,
  type CloudDreamItem,
  type CloudMemoryItem,
  type CloudMemoryKind,
  type CloudNotice,
  type CloudPairCode,
  type CloudSessionState,
  type CloudTaskRow,
  type CloudUnitRow,
} from '@pi-workbench/cloud-ui'

export type WebTab =
  | 'chat'
  | 'tasks'
  | 'subtasks'
  | 'schedules'
  | 'knowledge'
  | 'devices'
  | 'memory'
  | 'settings'
export type WebTheme = 'light' | 'dark'
export type WebWsStatus = 'connecting' | 'open' | 'closed'

export interface WebMe {
  hasAccount: boolean
  authenticated: boolean
  requiresSetupToken?: boolean
  version?: string
}

export interface WebCloudConfig {
  configured: boolean
  providerId?: string
  model?: string
  apiKeyMasked?: string
}

export type WebCatalogModel = CloudCatalogModel

export interface WebConfigDraft {
  providerId: string
  model: string
  apiKey: string
}

export type WebPairCode = CloudPairCode
export type WebTaskItem = CloudTaskRow
export type WebSessionState = CloudSessionState
export type FrameApplyResult = ApplyCloudFrameResult

export interface RequestResult<T = unknown> {
  ok: boolean
  status: number
  payload: T | null
  networkError?: boolean
}

export const THEME_STORAGE_KEY = 'pi-cloud-theme'
export const LANG_STORAGE_KEY = 'pi-cloud-lang'
export const ACTIVE_TASK_STATUSES = CLOUD_ACTIVE_TASK_STATUSES
export const PROVIDER_PRESETS = CLOUD_PROVIDER_PRESETS
export const INITIAL_WEB_SESSION_STATE = INITIAL_CLOUD_SESSION_STATE

/** 构造 `/client/ws` 续传游标查询串（首连 lastSeq<=0 留空，重连同时携带 bootId 以识别服务重启） */
export function buildWebClientCursorQuery(lastSeq: number, bootId?: string | null): string {
  if (!Number.isFinite(lastSeq) || lastSeq <= 0) return ''
  const seq = Math.floor(lastSeq)
  const cleanBoot = typeof bootId === 'string' ? bootId.trim() : ''
  return cleanBoot
    ? `?lastAckSeq=${seq}&bootId=${encodeURIComponent(cleanBoot)}`
    : `?lastAckSeq=${seq}`
}

export function getAgentStatusLabel(status: string, language: Language = 'zh'): string {
  switch (status) {
    case 'idle':
      return translate(language, 'cloudWebAgentIdle')
    case 'thinking':
      return translate(language, 'cloudAgentThinking')
    case 'replying':
      return translate(language, 'cloudAgentReplying')
    case 'error':
      return translate(language, 'cloudWebAgentError')
    default:
      return status
  }
}

export function formatTime(ts?: number): string {
  return formatCloudTime(ts, true)
}

export const formatTokens = formatCloudTokens
export const parseTagsInput = parseCloudTagsInput

export function resolveInitialTheme(): WebTheme {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // 隐私模式可能禁用 localStorage
  }
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  return prefersDark ? 'dark' : 'light'
}

export function applyTheme(theme: WebTheme): void {
  const root = document.documentElement
  root.setAttribute('data-theme', theme)
  root.classList.toggle('dark', theme === 'dark')
  try {
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const accent = window.getComputedStyle(root).getPropertyValue('--surface-panel').trim()
      if (accent) meta.setAttribute('content', accent)
    }
  } catch {
    // 忽略 jsdom 或受限环境
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // 忽略存储限制
  }
}

export function resolveInitialLanguage(): Language {
  try {
    const saved = window.localStorage.getItem(LANG_STORAGE_KEY)
    if (saved === 'en' || saved === 'zh') return saved
  } catch {
    // 隐私模式可能禁用 localStorage
  }
  return 'zh'
}

export function applyLanguage(language: Language): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = language === 'en' ? 'en' : 'zh-CN'
  }
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, language)
  } catch {
    // 忽略存储限制
  }
}

export async function apiRequest<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  onUnauthorized?: () => void
): Promise<RequestResult<T>> {
  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    })
  } catch {
    return { ok: false, status: 0, payload: null, networkError: true }
  }
  let payload: T | null = null
  try {
    payload = (await response.json()) as T
  } catch {
    payload = null
  }
  if (response.status === 401 && path !== '/v1/login') {
    onUnauthorized?.()
  }
  return { ok: response.ok, status: response.status, payload }
}

/** 原始二进制流式上传（供附件与个人知识库使用，固定 octet-stream 并在 X-Mime-Type 透传真实类型，防 .json 被误判为 JSON API 载荷） */
export async function apiUploadBinary<T = unknown>(
  path: string,
  file: File,
  extraHeaders: Record<string, string> = {},
  onUnauthorized?: () => void
): Promise<RequestResult<T>> {
  let response: Response
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-mime-type': file.type || 'application/octet-stream',
        'x-filename': encodeURIComponent(file.name || 'attachment'),
        ...extraHeaders,
      },
      body: file,
      credentials: 'same-origin',
    })
  } catch {
    return { ok: false, status: 0, payload: null, networkError: true }
  }
  let payload: T | null = null
  try {
    payload = (await response.json()) as T
  } catch {
    payload = null
  }
  if (response.status === 401) {
    onUnauthorized?.()
  }
  return { ok: response.ok, status: response.status, payload }
}

/** 服务端 WS 帧纯状态归并：直接委派 `@pi-workbench/cloud-ui` 共享 reducer */
export function applyWebFrame(prev: WebSessionState, frame: unknown): FrameApplyResult {
  return applyCloudFrame(prev, frame, {
    matchOptimisticUserEcho: true,
    incrementUnreadOnEvents: true,
  })
}

export type {
  CloudAuthorizationRow,
  CloudAwaySummaryRow,
  CloudChatRow,
  CloudDeviceRow,
  CloudDocItem,
  CloudDreamItem,
  CloudMemoryItem,
  CloudMemoryKind,
  CloudNotice,
  CloudUnitRow,
  Language,
}
