/**
 * 工作区清单上报（F-09）：只报路径、remote、默认分支，不报文件内容。
 *
 * 非 git 目录照样上报，但 `isGit: false` —— 云端据此在派活列表里标灰并拒绝（G10）。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { canonicalizePath, normalizeForComparison } from '../path-safety.js'
import { sanitizeTerminalEnv } from '../terminal-manager.js'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 8_000

export interface WorkspaceInventoryItem {
  path: string
  name: string
  remote?: string
  defaultBranch?: string
  isGit: boolean
}

/** 剥离 remote URL 中的凭据（如 `https://ghp_xxx@github.com/...` 或 `https://user:pass@host/...`），严禁把 PAT 上报给云端 */
export function sanitizeRemoteUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        parsed.username = ''
        parsed.password = ''
      } else {
        parsed.password = ''
        if (parsed.username && parsed.username !== 'git') {
          parsed.username = ''
        }
      }
      return parsed.toString()
    } catch {
      return trimmed.replace(/:\/\/[^/@\s]+@/, '://')
    }
  }
  // SCP 风格 `user:pass@host:org/repo.git` 去掉内嵌密码，保留常见无密 `git@host:org/repo.git`
  if (/^[^/@:\s]+:[^@\s]+@/.test(trimmed)) {
    return trimmed.replace(/^[^/@:\s]+:[^@\s]+@/, '')
  }
  return trimmed
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      env: sanitizeTerminalEnv(process.env),
    })
    return stdout.trim()
  } catch {
    return null
  }
}

export async function describeWorkspace(workspacePath: string): Promise<WorkspaceInventoryItem> {
  const name = path.basename(workspacePath) || workspacePath
  if (!existsSync(workspacePath)) return { path: workspacePath, name, isGit: false }

  const inside = await git(workspacePath, ['rev-parse', '--is-inside-work-tree'])
  if (inside !== 'true') return { path: workspacePath, name, isGit: false }

  // 子目录不是仓库根时派活会绑错地方，所以上报仓库根
  const root = (await git(workspacePath, ['rev-parse', '--show-toplevel'])) || workspacePath
  const remote = sanitizeRemoteUrl(await git(root, ['remote', 'get-url', 'origin']))
  const branch =
    (await git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']))?.replace(
      /^origin\//,
      ''
    ) ||
    (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])) ||
    undefined

  return {
    path: root,
    name: path.basename(root) || name,
    remote,
    defaultBranch: branch && branch !== 'HEAD' ? branch : undefined,
    isGit: true,
  }
}

export async function describeWorkspaces(paths: string[]): Promise<WorkspaceInventoryItem[]> {
  const unique = [...new Set(paths.filter((item) => typeof item === 'string' && item.trim()))]
  const items = await Promise.all(unique.map((item) => describeWorkspace(item)))
  // 按 rev-parse --show-toplevel 解析后的规范仓库根去重，避免同一 Monorepo 的多个子目录重复上报
  const deduped = new Map<string, WorkspaceInventoryItem>()
  for (const item of items) {
    const canonical = canonicalizePath(item.path) ?? path.resolve(item.path)
    const key = normalizeForComparison(canonical)
    if (!deduped.has(key)) deduped.set(key, item)
  }
  return [...deduped.values()].sort((a, b) => a.name.localeCompare(b.name))
}
