/**
 * 阶段 0 安全加固与核心正确性回归测试（SEC-01 ~ SEC-12 / R-1 ~ R-4）。
 */

// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
  },
}))

const { sanitizeAgentShellEnv } = await import('../../pi-bridge/src/agent-manager')
const { createApprovalExtension } = await import('../../pi-bridge/src/approval-extension')
const { sanitizeChildEnv } = await import('../../electron/env-sanitize')
const { sanitizeTerminalEnv } = await import('../../electron/terminal-manager')
const { sanitizeInstallEnv } = await import('../../electron/worktree-deps')
const { sanitizedChildEnv } = await import('../../electron/ipc/web-search-config')
const {
  canonicalizePath,
  resolveAllowedFileTarget,
  trustWorkspace,
  trustedWorkspaceRoots,
} = await import('../../electron/workspace-trust')
const { branchHasNewCommits } = await import('../../electron/git-worktrees')

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  trustedWorkspaceRoots.clear()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('SEC-06：环境变量大小写无关脱敏', () => {
  it('sanitizeChildEnv、sanitizeAgentShellEnv、sanitizeTerminalEnv、sanitizeInstallEnv 与 sanitizedChildEnv 均剥离全量敏感凭据', () => {
    const dirty: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/user',
      PI_WORKBENCH_API_KEY: 'secret-1',
      pi_workbench_web_search_key_tavily: 'secret-2',
      Pi_Workbench_Custom: 'secret-3',
      PI_CODING_AGENT_DIR: '/data/agent',
      pi_coding_agent_session_dir: '/data/agent/sessions',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      anthropic_auth_token: 'tok-ant',
      OPENAI_API_KEY: 'sk-openai-secret',
      openai_api_key: 'sk-openai-lower',
      GEMINI_API_KEY: 'sk-gemini',
      DEEPSEEK_API_KEY: 'sk-deepseek',
      XIAOMI_TOKEN_PLAN_CN_API_KEY: 'sk-xiaomi',
      GITHUB_TOKEN: 'ghp_secret',
      gh_token: 'ghp_lower',
      COPILOT_GITHUB_TOKEN: 'ghu_copilot',
      NPM_TOKEN: 'npm_secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      AWS_SESSION_TOKEN: 'aws-session',
      CUSTOM_SERVICE_SECRET_KEY: 'custom-secret',
      STRIPE_PRIVATE_KEY: 'stripe-priv',
      MY_APP_ACCESS_TOKEN: 'access-tok',
      SAFE_VAR: 'keep-me',
    }
    for (const clean of [
      sanitizeChildEnv(dirty),
      sanitizeAgentShellEnv(dirty),
      sanitizeTerminalEnv(dirty),
      sanitizeInstallEnv(dirty),
      sanitizedChildEnv(dirty),
    ]) {
      expect(clean).toEqual({
        PATH: '/usr/bin',
        HOME: '/home/user',
        SAFE_VAR: 'keep-me',
      })
    }
  })
})

describe('SEC-04：悬挂符号链接越界阻断', () => {
  it('canonicalizePath 穿透悬挂软链并被 resolveAllowedFileTarget 拒绝', async () => {
    const root = await makeTempDir('pw-trust-root-')
    const outside = await makeTempDir('pw-trust-outside-')
    const linkPath = path.join(root, 'dangling-escape')
    const missingTarget = path.join(outside, 'brand-new-secret.txt')

    let symlinkCreated = false
    try {
      await fsp.symlink(missingTarget, linkPath, 'file')
      symlinkCreated = true
    } catch {
      // 无符号链接权限的 Windows 环境跳过软链创建用例
    }
    if (!symlinkCreated) return

    expect(trustWorkspace(root)).not.toBeNull()
    const canonical = canonicalizePath(linkPath)
    expect(canonical).not.toBeNull()
    expect(canonical!.toLowerCase()).toContain(path.basename(outside).toLowerCase())
    expect(resolveAllowedFileTarget(linkPath)).toBeNull()
  })
})

describe('Git 分支删除 fail-closed（branchHasNewCommits）', () => {
  it('空 ref、非法 ref 或不存在的 base 均按有新提交处理，避免误删分支', async () => {
    const repo = await makeTempDir('pw-git-failclosed-')
    const git = (args: string[]) => execFileAsync('git', ['-C', repo, ...args])
    await git(['init', '-b', 'main'])
    await git(['config', 'user.email', 'test@example.com'])
    await git(['config', 'user.name', 'Test'])
    await fsp.writeFile(path.join(repo, 'a.txt'), 'init\n')
    await git(['add', '.'])
    await git(['commit', '-m', 'init'])

    expect(await branchHasNewCommits(repo, '', 'main')).toBe(true)
    expect(await branchHasNewCommits(repo, 'main', '')).toBe(true)
    expect(await branchHasNewCommits(repo, '--bad-ref', 'main')).toBe(true)
    expect(await branchHasNewCommits(repo, 'main', 'nonexistent-base-ref')).toBe(true)
    expect(await branchHasNewCommits(repo, 'main', 'main')).toBe(false)
  })
})

describe('审批挂起时 abort 立即 fail-closed 解除阻塞', () => {
  it('ctx.signal 触发 abort 时不等永不兑现的 requestApproval，立即返回 block: true', async () => {
    let handler: ((event: unknown, ctx?: { signal?: AbortSignal }) => Promise<unknown>) | null = null
    const factory = createApprovalExtension(
      {
        workspaceDir: '/ws/main',
        logger: { info: vi.fn(), warn: vi.fn() },
        requestApproval: () => new Promise(() => undefined),
      },
      'sess-1',
      () => ({ mode: 'ask', grants: [] }),
      () => undefined
    )
    factory({
      on: (name: string, fn: (event: unknown, ctx?: { signal?: AbortSignal }) => Promise<unknown>) => {
        if (name === 'tool_call') handler = fn
      },
    } as never)

    const controller = new AbortController()
    const pending = handler!(
      { toolName: 'write', toolCallId: 'tc-1', input: { path: 'a.ts' } },
      { signal: controller.signal }
    )
    controller.abort()
    const result = (await pending) as { block?: boolean; reason?: string }
    expect(result.block).toBe(true)
    expect(result.reason?.toLowerCase()).toContain('aborted')
  })
})
