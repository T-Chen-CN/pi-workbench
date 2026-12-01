// @vitest-environment node

import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { MAX_CLOUD_FRAME_BYTES, type CloudTaskSpec } from 'pi-bridge'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => process.env.TEMP ?? '/tmp',
  },
}))

const { wsUrl } = await import('../../electron/cloud/link-store')
const { createTaskGuardExtension } = await import('../../electron/cloud/task-guard')
const { redactSecrets, sanitizeDiffExcerpt, scanDiffForSecrets } = await import(
  '../../electron/cloud/task-report'
)
const { describeWorkspaces, sanitizeRemoteUrl } = await import('../../electron/cloud/inventory')
const { CloudTaskRunner, taskRunnerInternals, trimTaskResultToFrameBudget } = await import(
  '../../electron/cloud/task-runner'
)
const { extractCloudFrameNotification } = await import('../../electron/notifications')
import type { CloudNotificationTrackers } from '../../electron/notifications'
import { parseContractArgs } from '../../electron/ipc/contract'

const execFileAsync = promisify(execFile)

async function runGuard(
  toolName: string,
  input: Record<string, unknown>,
  options: { cwd?: string; isReadOnlyMcpTool?: (name: string) => boolean } = {}
): Promise<{ block?: boolean; reason?: string } | undefined> {
  let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | null = null
  const factory = createTaskGuardExtension({
    logger: { info: () => undefined, warn: () => undefined },
    isReadOnlyMcpTool: options.isReadOnlyMcpTool,
  })
  factory({
    on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      if (name === 'tool_call') handler = fn
    },
  } as never)
  expect(handler).not.toBeNull()
  return (await handler!(
    { toolName, input, toolCallId: 'call-1' },
    { cwd: options.cwd ?? path.join(os.tmpdir(), 'pi-phase5-guard-wt') }
  )) as { block?: boolean; reason?: string } | undefined
}

describe('Phase 5.1 · link-store wsUrl & cloud IPC schemas', () => {
  it('wsUrl preserves reverse-proxy subpaths and throws clearly on invalid baseUrl', () => {
    expect(wsUrl('https://cloud.example.com/pi-cloud/', '/client/ws')).toBe(
      'wss://cloud.example.com/pi-cloud/client/ws'
    )
    expect(wsUrl('http://127.0.0.1:4789/sub', '/device/ws')).toBe(
      'ws://127.0.0.1:4789/sub/device/ws'
    )
    expect(wsUrl('https://cloud.example.com', '/client/ws')).toBe(
      'wss://cloud.example.com/client/ws'
    )
    expect(() => wsUrl('http://remote.example.com', '/client/ws')).toThrow(/Invalid cloud base URL/)
    expect(() => wsUrl('   ', '/client/ws')).toThrow(/Invalid cloud base URL/)
  })

  it('cloud IPC schemas allow partial role update without name, accept roleId on updateMemory/runDream, and strip unknown saveConfig keys', () => {
    const partialRole = parseContractArgs('cloud:roles:update', [{ id: 'role-1', archived: true }])
    expect(partialRole.ok).toBe(true)

    const badRole = parseContractArgs('cloud:roles:create', [{ name: '' }])
    expect(badRole.ok).toBe(false)

    const memUpdate = parseContractArgs('cloud:updateMemory', [
      { id: 'mem-1', content: 'updated', roleId: 'role-1' },
    ])
    expect(memUpdate.ok).toBe(true)

    const dreamGlobal = parseContractArgs('cloud:runDream', [null])
    expect(dreamGlobal.ok).toBe(true)

    const dreamDefault = parseContractArgs('cloud:runDream', [undefined])
    expect(dreamDefault.ok).toBe(true)

    const cfg = parseContractArgs('cloud:saveConfig', [
      { providerId: 'openai', model: 'gpt-4o', apiKey: 'k', extraInjected: 'evil' },
    ])
    expect(cfg.ok).toBe(true)
    if (cfg.ok) {
      expect((cfg.data[0] as unknown as Record<string, unknown>).extraInjected).toBeUndefined()
    }
  })
})

describe('Phase 5.2 · task-guard, task-report & inventory hardening', () => {
  it('blocks cd/pushd/subshell/single-&/quoted-concat/backslash/PowerShell rm bypasses', async () => {
    const cases = [
      'true &&   cd .. && rm -rf sibling',
      'cd .. & rm -rf outside',
      'cd && rm -rf sensitive',
      '(cd .. && rm -rf sibling)',
      'pushd .. && rm -rf sibling',
      "rm -rf '.'./outside",
      '\\rm -rf ../outside',
      "'rm' -rf ../outside",
      'rd /s /q ..\\outside',
      'erase /f ..\\outside.txt',
      'Remove-Item -Path:../outside -Recurse -Force',
      'Remove-Item ok.txt,../outside',
      'Remove-Item -Path ok.txt, ../outside',
    ]
    for (const command of cases) {
      const res = await runGuard('bash', { command })
      expect(res?.block, `Expected blocked for: ${command}`).toBe(true)
    }
    // Worktree-internal operations remain allowed
    expect(await runGuard('bash', { command: 'rm -rf dist && git status' })).toBeUndefined()
    expect(
      await runGuard('bash', { command: 'git commit -m "do not git push or rm -rf /"' })
    ).toBeUndefined()
  })

  it('blocks git push/send-pack/hooksPath bypasses including backslashes, long opts & Windows paths', async () => {
    const cases = [
      '\\git push --no-verify origin main',
      'git --git-dir /tmp/other push origin main',
      'git --work-tree . push origin main',
      'git send-pack origin HEAD:refs/heads/main',
      'git -c core.hooksPath=/dev/null commit -m "bypass"',
      'git config core.hooksPath /tmp/hooks',
      '"C:\\Program Files\\Git\\cmd\\git.exe" push origin main',
      'bash -c "git push origin main"',
    ]
    for (const command of cases) {
      const res = await runGuard('bash', { command })
      expect(res?.block, `Expected blocked for: ${command}`).toBe(true)
    }
  })

  it('only permits read-only MCP tools in delegated task worktrees', async () => {
    const readOnlySet = new Set(['mcp__docs__search'])
    const isReadOnlyMcpTool = (name: string) => readOnlySet.has(name)

    expect(await runGuard('mcp__docs__search', { q: 'hi' }, { isReadOnlyMcpTool })).toBeUndefined()
    const writeBlocked = await runGuard('mcp__fs__delete', { path: 'a' }, { isReadOnlyMcpTool })
    expect(writeBlocked?.block).toBe(true)
    // Fail-closed when predicate omitted
    const unknownBlocked = await runGuard('mcp__docs__search', { q: 'hi' })
    expect(unknownBlocked?.block).toBe(true)
  })

  it('npm-token regex is linear-time (no ReDoS on 512 KB adversarial line)', () => {
    const adversarial = `${'//registry/a/b/c'.repeat(32_000)} no-auth-here`
    const started = Date.now()
    const redacted = redactSecrets(adversarial)
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(250)
    expect(redacted.length).toBe(adversarial.length)

    const validNpm = '//registry.npmjs.org/:_authToken=npm_LiveSecret98765432ab'
    expect(redactSecrets(validNpm)).toBe('[REDACTED: npm-token]')
  })

  it('scans and redacts +++ content lines inside hunks and secrets following placeholders on same line', () => {
    const fakeGh = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].join('')
    const fakeKey = ['sk-proj-', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456'].join('')
    const diff = [
      'diff --git a/src/sample.txt b/src/sample.txt',
      '--- a/src/sample.txt',
      '+++ b/src/sample.txt',
      '@@ -1,0 +1,3 @@',
      `+++ token = "${fakeGh}"`,
      `+after = "${fakeKey}"`,
      '+password=changeme1234567890 password=RealProdPassword99887766',
    ].join('\n')

    const hits = scanDiffForSecrets(diff)
    expect(hits).toEqual([
      { path: 'src/sample.txt', line: 1, kind: 'github-token' },
      { path: 'src/sample.txt', line: 2, kind: 'api-key' },
      { path: 'src/sample.txt', line: 3, kind: 'secret-assignment' },
    ])

    const sanitized = sanitizeDiffExcerpt(diff, 4096)
    expect(sanitized?.excerpt).not.toContain(fakeGh)
    expect(sanitized?.excerpt).not.toContain(fakeKey)
    expect(sanitized?.excerpt).not.toContain('RealProdPassword99887766')
    expect(sanitized?.excerpt).toContain('+[REDACTED: github-token]')
    expect(sanitized?.excerpt).toContain('+[REDACTED: api-key]')
    expect(sanitized?.excerpt).toContain('+[REDACTED: secret-assignment]')
  })

  it('sanitizeRemoteUrl strips credentials and describeWorkspaces deduplicates monorepo subdirs', async () => {
    expect(sanitizeRemoteUrl('https://ghp_secret123@github.com/org/repo.git')).toBe(
      'https://github.com/org/repo.git'
    )
    expect(sanitizeRemoteUrl('https://alice:s3cr3t@gitlab.com/org/repo.git')).toBe(
      'https://gitlab.com/org/repo.git'
    )
    expect(sanitizeRemoteUrl('git@github.com:org/repo.git')).toBe('git@github.com:org/repo.git')
    expect(sanitizeRemoteUrl('user:pass@git.example.com:org/repo.git')).toBe(
      'git.example.com:org/repo.git'
    )

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-mono-inv-'))
    try {
      await execFileAsync('git', ['-C', tmp, 'init', '-b', 'main'])
      await execFileAsync('git', [
        '-C',
        tmp,
        'remote',
        'add',
        'origin',
        'https://ghp_neverleak@github.com/acme/mono.git',
      ])
      const pkgA = path.join(tmp, 'packages', 'a')
      const pkgB = path.join(tmp, 'packages', 'b')
      await fs.mkdir(pkgA, { recursive: true })
      await fs.mkdir(pkgB, { recursive: true })

      const listed = await describeWorkspaces([pkgA, pkgB])
      expect(listed).toHaveLength(1)
      expect(listed[0].isGit).toBe(true)
      expect(listed[0].remote).toBe('https://github.com/acme/mono.git')
      expect(listed[0].remote).not.toContain('ghp_neverleak')
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
    }
  })
})

describe('Phase 5.3 · task-runner state machine & desktop notifications', () => {
  it('message() during waiting_human clears awaitingAnswer and completes without stalling; startChain does not block second unit assigned ACK', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-runner-p5-'))
    let runner: InstanceType<typeof CloudTaskRunner> | null = null
    const firstChatGate: {
      release: ((v: { success: boolean; response: string }) => void) | null
    } = { release: null }
    let p2: Promise<void> | null = null
    try {
      const wt1 = path.join(tmp, 'wt1')
      const wt2 = path.join(tmp, 'wt2')
      const dataDir = path.join(tmp, 'data')
      await fs.mkdir(wt1, { recursive: true })
      await fs.mkdir(wt2, { recursive: true })
      await fs.mkdir(dataDir, { recursive: true })

      const statuses: Array<{ taskId: string; status: string }> = []
      const results: Array<{ taskId: string; summary: string }> = []
      const closedUnits: Array<{ unitId: string; error?: string }> = []
      let askExec: ((id: string, params: { question: string }, s?: unknown, u?: unknown, ctx?: unknown) => Promise<unknown>) | null = null
      let task1Chats = 0

      runner = new CloudTaskRunner({
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        dataDir,
        getApiConfig: async () => null,
        installPrePushHook: async () => ({ ok: true }),
        getCoordinator: async (repoPath: string) => ({
          bind: async (_sid, _t, _b) => ({
            success: true,
            worktree: { path: repoPath, branch: repoPath === wt1 ? 'pi/u1' : 'pi/u2' },
          }),
          getSessionBinding: () => ({ key: '', path: repoPath, branch: 'pi/u1' }),
          hasBinding: () => true,
          release: async () => ({ success: true, removed: true, dirty: false, worktreePath: repoPath }),
        }),
        onStatus: (taskId, status) => statuses.push({ taskId, status }),
        onWorktree: () => undefined,
        onMilestone: () => undefined,
        onQuestion: () => undefined,
        onResult: (taskId, result) => results.push({ taskId, summary: result.summary }),
        onFailed: () => undefined,
        onInterrupted: () => undefined,
        onUnitClosed: (unitId, res) => closedUnits.push({ unitId, error: res.error }),
        onUnitState: () => undefined,
      })

      const ext = (runner as unknown as { createAskCloudExtension: () => (pi: unknown) => void }).createAskCloudExtension()
      ext({
        registerTool: (tool: { name: string; execute: typeof askExec }) => {
          if (tool.name === 'ask_cloud') askExec = tool.execute
        },
      })

      const fakeManager = {
        createSession: async (cwd: string) => ({
          success: true,
          session: { id: cwd === wt1 ? 'sess-1' : 'sess-2' },
        }),
        subscribeTrace: () => undefined,
        chat: async (sid: string) => {
          if (sid === 'sess-1') {
            task1Chats += 1
            if (task1Chats === 1) {
              await askExec!('tc-1', { question: 'Proceed?' }, undefined, undefined, {
                sessionManager: { getSessionId: () => 'sess-1' },
                cwd: wt1,
              })
              return { success: true, response: 'waiting' }
            }
            return { success: true, response: 'task-1-done' }
          }
          return await new Promise<{ success: boolean; response: string }>((resolve) => {
            firstChatGate.release = resolve
          })
        },
        abort: async () => undefined,
        dispose: async () => undefined,
      }
      ;(runner as unknown as { manager: unknown; ensureManager: () => Promise<unknown> }).manager =
        fakeManager
      ;(runner as unknown as { ensureManager: () => Promise<unknown> }).ensureManager = async () =>
        fakeManager

      const mkSpec = (unitId: string, repoPath: string): CloudTaskSpec => ({
        workUnitId: unitId,
        deviceId: 'dev-1',
        repo: { workspacePath: repoPath, baseBranch: 'main' },
        title: unitId,
        background: 'b',
        goal: 'g',
        acceptance: 'a',
        output: { summary: true, changeList: true, testResult: false },
        commit: false,
        authorizationId: 'auth-1',
      })

      // Task 2 blocks in chat(); Task 1 on another unit must still emit assigned & complete without waiting for Task 2
      p2 = runner.start('T-2', mkSpec('u-2', wt2))
      const runningDeadline = Date.now() + 5_000
      while (
        Date.now() < runningDeadline &&
        !statuses.some((s) => s.taskId === 'T-2' && s.status === 'running')
      ) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(statuses.some((s) => s.taskId === 'T-2' && s.status === 'running')).toBe(true)

      // closeUnit on active unit u-2 must emit unit_closed with error 'task-running'
      const closeRes = await runner.closeUnit('u-2')
      expect(closeRes).toEqual({ ok: false, error: 'task-running' })
      expect(closedUnits).toContainEqual({ unitId: 'u-2', error: 'task-running' })

      await runner.start('T-1', mkSpec('u-1', wt1))
      expect(statuses.some((s) => s.taskId === 'T-1' && s.status === 'waiting_human')).toBe(true)

      // Sending task_message during waiting_human delegates to answer() and completes T-1
      const okMsg = await runner.message('T-1', 'yes, go ahead')
      expect(okMsg).toBe(true)
      expect(results).toContainEqual({ taskId: 'T-1', summary: 'task-1-done' })

      firstChatGate.release!({ success: true, response: 'task-2-done' })
      firstChatGate.release = null
      await p2
      p2 = null
      expect(results).toContainEqual({ taskId: 'T-2', summary: 'task-2-done' })
    } finally {
      firstChatGate.release?.({ success: true, response: 'cleanup' })
      if (p2) await p2.catch(() => undefined)
      if (runner) await runner.dispose().catch(() => undefined)
      await fs
        .rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        .catch(() => undefined)
    }
  })

  it('parsePorcelainChangedFiles handles renames and trimTaskResultToFrameBudget enforces 512 KiB limit', () => {
    const parsed = taskRunnerInternals.parsePorcelainChangedFiles(
      'R  src/old.ts -> src/new.ts\n?? ./docs/中文.md\n'
    )
    expect(parsed).toEqual([
      { path: 'src/new.ts', kind: 'renamed' },
      { path: 'docs/中文.md', kind: 'added' },
    ])

    const hugeDiff = 'diff --git a/a.ts b/a.ts\n' + '+line-0123456789\n'.repeat(40_000)
    const trimmed = trimTaskResultToFrameBudget('T-big', {
      summary: 'S'.repeat(100_000),
      changedFiles: Array.from({ length: 150 }, (_, i) => ({
        path: `src/file-${i}.ts`,
        kind: 'modified' as const,
      })),
      diff: { bytes: Buffer.byteLength(hugeDiff, 'utf8'), excerpt: hugeDiff },
      worktreeClean: false,
    })
    const serializedBytes = Buffer.byteLength(
      JSON.stringify({ v: 1, type: 'task_result', taskId: 'T-big', result: trimmed, at: Date.now() }),
      'utf8'
    )
    expect(serializedBytes).toBeLessThan(MAX_CLOUD_FRAME_BYTES)
  })

  it('extractCloudFrameNotification forwards roleId and bounds taskStatuses map size', () => {
    const trackers: CloudNotificationTrackers = {
      taskStatuses: new Map(),
      subagentStatuses: new Map(),
    }
    const notice = extractCloudFrameNotification(
      {
        type: 'event',
        event: {
          type: 'message_end',
          roleId: 'role-research',
          messageId: 'm-1',
          text: 'Report ready',
        },
      },
      trackers,
      'en'
    )
    expect(notice?.target).toBe('cloud')
    expect(notice?.roleId).toBe('role-research')

    for (let i = 0; i < 230; i += 1) {
      extractCloudFrameNotification(
        {
          type: 'event',
          event: {
            type: 'task',
            task: { id: `T-${i}`, status: 'running', roleId: 'role-eng', spec: { title: 'x' } },
          },
        },
        trackers,
        'en'
      )
    }
    expect(trackers.taskStatuses.size).toBeLessThanOrEqual(200)
  })
})
