/**
 * 云端工具结果封装、授权记录视图投影与工单事件节流合并纯函数。
 */

import { CLOUD_DEFAULT_ROLE_ID, type CloudTaskEventPayload } from 'pi-bridge'
import type { AuthorizationRecord } from '../tasks/authorization.js'

/**
 * 授权记录 → 客户端可见视图（不含内部字段）。
 * UI 用它显示「已授权 N 张 / 剩 M 张」，据此决定是否提示重新确认（F-17）。
 */
export function authorizationView(record: AuthorizationRecord) {
  return {
    id: record.id,
    roleId: record.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID,
    items: record.items.map((item) => ({
      deviceId: item.deviceId,
      workspacePath: item.workspacePath,
    })),
    quota: record.quota,
    used: record.used,
    confirmedAt: record.confirmedAt,
    confirmedSummary: record.confirmedSummary,
    expiresAt: record.expiresAt,
  }
}

/** 工具执行失败的统一形状：让模型看到可读原因而不是抛异常中断整轮 */
export function toolError(reason: string) {
  return { content: [{ type: 'text' as const, text: reason }], isError: true, details: undefined }
}

export function toolText(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: false, details: undefined }
}

/** 事件唤醒优先级：提问 > 失败/异常终态 > 完成 > 停滞 > 里程碑/接单 */
export function eventKindPriority(kind: CloudTaskEventPayload['kind']): number {
  switch (kind) {
    case 'question':
      return 5
    case 'failed':
    case 'cancelled':
    case 'interrupted':
    case 'device-offline':
    case 'expired':
      return 4
    case 'done':
      return 3
    case 'stalled':
      return 2
    default:
      return 1
  }
}

export function mergeBatchChangedFiles(
  lists: Array<CloudTaskEventPayload['changedFiles']>
): NonNullable<CloudTaskEventPayload['changedFiles']> {
  const byPath = new Map<string, NonNullable<CloudTaskEventPayload['changedFiles']>[number]>()
  for (const list of lists) {
    if (!list) continue
    for (const item of list) {
      const prev = byPath.get(item.path)
      byPath.set(
        item.path,
        prev?.attention && !item.attention ? { ...item, attention: prev.attention } : item
      )
    }
  }
  return [...byPath.values()]
}

export function mergeBatchSecretHits(
  lists: Array<CloudTaskEventPayload['secretHits']>
): NonNullable<CloudTaskEventPayload['secretHits']> {
  const seen = new Set<string>()
  const merged: NonNullable<CloudTaskEventPayload['secretHits']> = []
  for (const list of lists) {
    if (!list) continue
    for (const hit of list) {
      const key = `${hit.path}:${hit.line}:${hit.kind}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(hit)
    }
  }
  return merged
}

/** 同一工单在 2s 节流窗口内收到多条事件时，保留更高优先级的 kind 并汇聚改动与密钥告警 */
export function mergeTaskEventPayloads(
  prev: CloudTaskEventPayload,
  next: CloudTaskEventPayload
): CloudTaskEventPayload {
  const keepPrevKind = eventKindPriority(prev.kind) > eventKindPriority(next.kind)
  const changedFiles = mergeBatchChangedFiles([prev.changedFiles, next.changedFiles])
  const secretHits = mergeBatchSecretHits([prev.secretHits, next.secretHits])
  const summary =
    prev.summary === next.summary
      ? next.summary
      : keepPrevKind
        ? `${prev.summary} / ${next.summary}`
        : `${next.summary} (${prev.summary})`
  return {
    ...next,
    kind: keepPrevKind ? prev.kind : next.kind,
    summary,
    status: next.status ?? prev.status,
    terminalReason: next.terminalReason ?? prev.terminalReason,
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(secretHits.length > 0 ? { secretHits } : {}),
  }
}
