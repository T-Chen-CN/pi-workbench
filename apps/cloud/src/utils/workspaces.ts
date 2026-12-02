/**
 * 客户端上报工作区列表的统一清洗校验（限制条目数与字段长度，不信任上报内容）。
 */

import type { CloudWorkspaceInfo } from 'pi-bridge'

const MAX_WORKSPACES_PER_DEVICE = 200

export function sanitizeWorkspaces(input: unknown): CloudWorkspaceInfo[] {
  if (!Array.isArray(input)) return []
  const result: CloudWorkspaceInfo[] = []
  for (const item of input.slice(0, MAX_WORKSPACES_PER_DEVICE)) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const workspacePath = String(record.path ?? '').trim()
    if (!workspacePath) continue
    result.push({
      path: workspacePath.slice(0, 1024),
      name: String(record.name ?? workspacePath.split(/[\\/]/).pop() ?? 'workspace').slice(0, 80),
      remote: record.remote ? String(record.remote).slice(0, 300) : undefined,
      defaultBranch: record.defaultBranch ? String(record.defaultBranch).slice(0, 120) : undefined,
      isGit: record.isGit !== false,
    })
  }
  return result
}
