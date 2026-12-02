// @vitest-environment node

import { EventEmitter } from 'node:events'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CloudTaskMilestone, CloudTaskResult, CloudTaskSpec, CloudTaskStatus } from 'pi-bridge'
import type { ParentPortLike, ParentPortMessageEvent } from '../../electron/agent-host-protocol.js'
import type { UtilityProcessForkFn, UtilityProcessLike } from '../../electron/agent-host-client.js'
import {
  attachCloudTaskAgentWorker,
  type CloudTaskRuntimeInstance,
} from '../../electron/cloud/task-agent-worker.js'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
  },
}))

const { CloudTaskRunner } = await import('../../electron/cloud/task-runner.js')

const execFileAsync = promisify(execFile)

interface PairedMockWorker {
  child: UtilityProcessLike
  crash: (exitCode: number) => void
  detach: () => void
  getLastInitConfig: () => Record<string, unknown> | null
}

function createPairedMockWorker(
  createAgent: () => CloudTaskRuntimeInstance
): PairedMockWorker {
  const childEmitter = new EventEmitter()
  const workerEmitter = new EventEmitter()
  let lastInitConfig: Record<string, unknown> | null = null
  let exited = false

  const parentPort: ParentPortLike = {
    on: (event, listener) => workerEmitter.on(event, listener),
    off: (event, listener) => workerEmitter.off(event, listener),
    removeListener: (event, listener) => workerEmitter.removeListener(event, listener),
    postMessage: (message) => {
      if (exited) return
      queueMicrotask(() => {
        if (!exited) childEmitter.emit('message', message)
      })
    },
  }

  const handle = attachCloudTaskAgentWorker(parentPort, {
    netFetch: null,
    createAgent: () => {
      const inner = createAgent()
      return {
        ...inner,
        initialize: async (cfg) => {
          lastInitConfig = cfg
          return inner.initialize(cfg)
        },
      }
    },
  })

  const child: UtilityProcessLike = {
    pid: 424242,
    postMessage: (message) => {
      if (exited) return
      const event: ParentPortMessageEvent = { data: message }
      queueMicrotask(() => {
        if (!exited) workerEmitter.emit('message', event)
      })
    },
    kill: () => {
      if (exited) return false
      exited = true
      handle.detach()
      queueMicrotask(() => childEmitter.emit('exit', 0))
      return true
    },
    on: ((event: string, listener: (...args: unknown[]) => void) =>
      childEmitter.on(event, listener)) as UtilityProcessLike['on'],
    once: ((event: string, listener: (...args: unknown[]) => void) =>
      childEmitter.once(event, listener)) as UtilityProcessLike['once'],
  }

  queueMicrotask(() => {
    if (!exited) childEmitter.emit('spawn')
  })

  return {
    child,
    crash: (exitCode: number) => {
      if (exited) return
      exited = true
      handle.detach()
      childEmitter.emit('exit', exitCode)
    },
    detach: () => {
      exited = true
      handle.detach()
    },
    getLastInitConfig: () => lastInitConfig,
  }
}

async function createTempGitRepo(root: string): Promise<string> {
  const repoDir = path.join(root, 'repo')
  await fs.mkdir(repoDir, { recursive: true })
  await execFileAsync('git', ['init'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
  await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n', 'utf8')
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoDir })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir })
  return repoDir
}

function makeSpec(repoPath: string, workUnitId: string, title = 'Worker Task'): CloudTaskSpec {
  return {
    title,
    background: 'test background',
    goal: 'test goal',
    acceptance: 'test acceptance',
    deviceId: 'dev-1',
    authorizationId: 'auth-test',
    repo: { workspacePath: repoPath },
    workUnitId,
    commit: false,
    output: { summary: true, changeList: true, testResult: false, diffLimitBytes: 64 * 1024 },
  }
}

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Phase 8: CloudTaskRunner utilityProcess isolation', () => {
  it('runs task-guard, trace streaming, and ask_cloud across the worker boundary and completes after user answer', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-task-worker-'))
    tempDirs.push(tmp)
    const repoDir = await createTempGitRepo(tmp)
    const dataDir = path.join(tmp, 'cloud-data')

    let registeredAskCloud:
      | ((
          toolCallId: string,
          params: { question?: string },
          signal?: AbortSignal,
          onUpdate?: unknown,
          ctx?: { sessionManager?: { getSessionId?: () => string }; cwd?: string }
        ) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError: boolean }>)
      | null = null
    let registeredToolCallHook:
      | ((
          event: { toolName: string; input?: Record<string, unknown> },
          ctx: { cwd: string }
        ) => unknown)
      | null = null
    const traceListeners = new Map<string, (ev: Record<string, unknown>) => void>()
    let chatCalls = 0
    let activeWorker: PairedMockWorker | null = null

    const forkUtilityProcess: UtilityProcessForkFn = () => {
      activeWorker = createPairedMockWorker(() => ({
        initialize: async (cfg) => {
          const factories = Array.isArray(cfg.extensionFactories)
            ? (cfg.extensionFactories as Array<(pi: unknown) => void>)
            : []
          const fakePi = {
            on: (name: string, fn: typeof registeredToolCallHook) => {
              if (name === 'tool_call') registeredToolCallHook = fn
            },
            registerTool: (def: { name: string; execute: typeof registeredAskCloud }) => {
              if (def.name === 'ask_cloud') registeredAskCloud = def.execute
            },
          }
          for (const factory of factories) factory(fakePi)
          return { success: true }
        },
        createSession: async () => ({ success: true, session: { id: 'sess-w1' } }),
        subscribeTrace: (sid, listener) => {
          traceListeners.set(sid, listener as (ev: Record<string, unknown>) => void)
          return () => traceListeners.delete(sid)
        },
        chat: async (sid, prompt) => {
          chatCalls += 1
          if (chatCalls === 1) {
            // 1. 触发 worker 内 task-guard 拦截 git push 并桥接 onBlocked 里程碑回主进程
            const blockedRes = (await registeredToolCallHook?.(
              { toolName: 'bash', input: { command: 'git push origin main' } },
              { cwd: repoDir }
            )) as { block?: boolean } | undefined
            expect(blockedRes?.block).toBe(true)

            // 2. 推送流式轨迹回主进程
            traceListeners.get(sid)?.({
              type: 'tool_end',
              toolCallId: 'tc-1',
              toolName: 'edit',
              status: 'success',
              filePath: path.join(repoDir, 'README.md'),
            })

            // 3. 在 worker 内调用 ask_cloud，通过 host:req RPC 触发主进程 waiting_human
            expect(registeredAskCloud).not.toBeNull()
            const askRes = await registeredAskCloud!(
              'tc-ask',
              { question: 'Proceed with release?' },
              undefined,
              undefined,
              { sessionManager: { getSessionId: () => sid }, cwd: repoDir }
            )
            expect(askRes.isError).toBe(false)
            return { success: true, response: 'Asked user' }
          }
          expect(prompt).toContain('Yes, proceed')
          return { success: true, response: 'Worker completed cleanly' }
        },
        closeSession: async () => undefined,
        abort: async () => undefined,
        dispose: async () => undefined,
      }))
      return activeWorker.child
    }

    const statuses: Array<{ taskId: string; status: CloudTaskStatus }> = []
    const milestones: CloudTaskMilestone[] = []
    const questions: Array<{ taskId: string; questionId: string; text: string }> = []
    const results: Array<{ taskId: string; result: CloudTaskResult }> = []
    const failed = vi.fn()
    const interrupted = vi.fn()

    const runner = new CloudTaskRunner({
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      dataDir,
      getApiConfig: async () => ({
        providerId: 'openai',
        modelId: 'gpt-4.1',
        fingerprint: 'fp-1',
      }),
      isAllowedWorkspace: () => true,
      getCoordinator: async () => ({
        bind: async () => ({ success: true, worktree: { path: repoDir, branch: 'pi/u-1' } }),
        getSessionBinding: () => ({ key: 'cloud:u-1', path: repoDir, branch: 'pi/u-1' }),
        hasBinding: () => true,
        release: async () => ({ success: true, removed: true, dirty: false }),
      }),
      installPrePushHook: async () => ({ ok: true }),
      forkUtilityProcess,
      onStatus: (taskId, status) => statuses.push({ taskId, status }),
      onWorktree: () => undefined,
      onMilestone: (_taskId, m) => milestones.push(m),
      onQuestion: (taskId, questionId, text) => questions.push({ taskId, questionId, text }),
      onResult: (taskId, result) => results.push({ taskId, result }),
      onFailed: failed,
      onInterrupted: interrupted,
      onUnitClosed: () => undefined,
      onUnitState: () => undefined,
    })

    await runner.load()
    await runner.start('T-1', makeSpec(repoDir, 'u-1'))

    // Worker 侧 ask_cloud 已令主进程进入 waiting_human
    expect(questions).toHaveLength(1)
    expect(questions[0]?.text).toBe('Proceed with release?')
    expect(statuses.some((s) => s.status === 'waiting_human')).toBe(true)
    // Worker 侧 task-guard 拦截已桥接回主进程里程碑，流式 edit 轨迹也触发了 first-change
    expect(milestones.some((m) => m.text.includes('已拦截一次越界操作'))).toBe(true)
    expect(milestones.some((m) => m.kind === 'first-change')).toBe(true)
    // 明文凭证绝不出现在 worker 初始化参数里
    const initCfg = activeWorker!.getLastInitConfig()
    expect(initCfg).not.toBeNull()
    expect(JSON.stringify(initCfg?.apiConfig)).not.toContain('apiKey')

    // 用户回答后继续在同一个 worker 里跑完第二轮并结算 done
    const answered = await runner.answer('T-1', 'Yes, proceed', questions[0]!.questionId)
    expect(answered).toBe(true)
    expect(results).toHaveLength(1)
    expect(results[0]?.result.summary).toBe('Worker completed cleanly')
    expect(failed).not.toHaveBeenCalled()
    expect(interrupted).not.toHaveBeenCalled()

    await runner.dispose()
  })

  it('settles active tasks as interrupted on worker crash and self-heals by spawning a fresh worker for the next task', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-task-crash-'))
    tempDirs.push(tmp)
    const repoDir = await createTempGitRepo(tmp)
    const dataDir = path.join(tmp, 'cloud-data')

    let forkCount = 0
    let firstWorker: PairedMockWorker | null = null
    let resolveChatStarted!: () => void
    const chatStarted = new Promise<void>((resolve) => {
      resolveChatStarted = resolve
    })

    const forkUtilityProcess: UtilityProcessForkFn = () => {
      forkCount += 1
      const currentFork = forkCount
      const worker = createPairedMockWorker(() => ({
        initialize: async () => ({ success: true }),
        createSession: async () => ({ success: true, session: { id: `sess-${currentFork}` } }),
        chat: async () => {
          if (currentFork === 1) {
            resolveChatStarted()
            // 模拟长耗时任务中途 worker 崩溃
            return await new Promise(() => undefined)
          }
          return { success: true, response: 'Recovered on worker #2' }
        },
        closeSession: async () => undefined,
        abort: async () => undefined,
        dispose: async () => undefined,
      }))
      if (currentFork === 1) firstWorker = worker
      return worker.child
    }

    const interrupted: Array<{ taskId: string; reason: string }> = []
    const results: Array<{ taskId: string; result: CloudTaskResult }> = []
    const failed = vi.fn()

    const runner = new CloudTaskRunner({
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      dataDir,
      getApiConfig: async () => ({
        providerId: 'openai',
        modelId: 'gpt-4.1',
        fingerprint: 'fp-1',
      }),
      isAllowedWorkspace: () => true,
      getCoordinator: async () => ({
        bind: async () => ({ success: true, worktree: { path: repoDir, branch: 'pi/u-crash' } }),
        getSessionBinding: () => ({ key: 'cloud:u-crash', path: repoDir, branch: 'pi/u-crash' }),
        hasBinding: () => true,
        release: async () => ({ success: true, removed: true, dirty: false }),
      }),
      installPrePushHook: async () => ({ ok: true }),
      forkUtilityProcess,
      onStatus: () => undefined,
      onWorktree: () => undefined,
      onMilestone: () => undefined,
      onQuestion: () => undefined,
      onResult: (taskId, result) => results.push({ taskId, result }),
      onFailed: failed,
      onInterrupted: (taskId, reason) => interrupted.push({ taskId, reason }),
      onUnitClosed: () => undefined,
      onUnitState: () => undefined,
    })

    await runner.load()
    const firstStart = runner.start('T-crash', makeSpec(repoDir, 'u-crash', 'Will crash'))
    await chatStarted

    // 模拟底层 utilityProcess 异常退出（SIGSEGV / OOM）
    firstWorker!.crash(139)
    await firstStart

    // 等待异步 worktreeClean 检查与 emitInterrupted 完成
    await vi.waitFor(() => {
      expect(interrupted).toHaveLength(1)
    })
    expect(interrupted[0]?.taskId).toBe('T-crash')
    expect(interrupted[0]?.reason).toContain('139')
    // 绝不因在途 chat() 随后 reject 而重复上报 failed
    expect(failed).not.toHaveBeenCalled()
    expect(runner.isRunning('T-crash')).toBe(false)

    // 下一张工单自动拉起第 2 个健康 worker 并正常完成
    await runner.start('T-recover', makeSpec(repoDir, 'u-crash', 'Self-heal task'))
    expect(forkCount).toBe(2)
    expect(results).toHaveLength(1)
    expect(results[0]?.taskId).toBe('T-recover')
    expect(results[0]?.result.summary).toBe('Recovered on worker #2')

    await runner.dispose()
  })
})
