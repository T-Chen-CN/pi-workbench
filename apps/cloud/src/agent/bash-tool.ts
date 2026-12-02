/**
 * 云端受控 `bash` 工具（覆盖 Pi SDK 内置同名 `bash`，对齐 `{ command, timeout? }` Schema）。
 *
 * 工程护栏：
 * 1. 角色能力开关控制（`capabilities.bash`：助理默认 true，陪伴默认 false，可在角色编辑弹窗按需切换）；
 * 2. 严格清洗子进程环境变量：仅透传白名单无害变量与无凭据代理 URL，彻底剥离 `PI_CLOUD_*` 与所有 API Key/Secret；
 * 3. 默认工作目录固定在 `${dataDir}/workspace`（`HOME` 与 `TMPDIR` 同步收口），支持超时、AbortSignal 联动杀进程树、
 *    64 KiB 输出截断与密钥脱敏，并在服务停机/运行时重启时统一清理残留子进程。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import {
  CLOUD_DEFAULT_ROLE_ID,
  isCompanionModeConfig,
  normalizeCloudRoleCapabilities,
} from 'pi-bridge'
import { redactCloudMcpOutput } from '../mcp/cloud-mcp.js'
import { decodeUtf8SafeSlice } from '../roles/role-files.js'
import type { CloudStore } from '../store/store.js'
import { toolError, toolText } from './cloud-session.js'

export const CLOUD_BASH_TOOL_NAME = 'bash'
export const CLOUD_BASH_DEFAULT_TIMEOUT_MS = 60_000
export const CLOUD_BASH_MAX_TIMEOUT_MS = 300_000
export const CLOUD_BASH_MAX_OUTPUT_BYTES = 64 * 1024
const CLOUD_BASH_MAX_CAPTURE_BYTES = 128 * 1024

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'USER',
  'LOGNAME',
  'SHELL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'PYTHONUTF8',
  'PYTHONIOENCODING',
  'UV_CACHE_DIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  ...(process.platform === 'win32'
    ? ['SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'OS', 'PROCESSOR_ARCHITECTURE']
    : []),
])

const SAFE_ENV_KEYS_LOWER = new Set([...SAFE_ENV_KEYS].map((k) => k.toLowerCase()))

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const

const PROXY_ENV_KEYS_LOWER = new Set<string>(PROXY_ENV_KEYS.map((k) => k.toLowerCase()))

function isSafeProxyValue(key: string, value: string): boolean {
  const lower = key.toLowerCase()
  if (lower === 'no_proxy') return !/[\r\n]/.test(value)
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'socks5:' && parsed.protocol !== 'socks5h:') {
      return false
    }
    // 绝不透传带内嵌账号密码的代理 URL
    return !parsed.username && !parsed.password
  } catch {
    return false
  }
}

/** 构造清洗后的最小环境变量表（剥离所有 PI_CLOUD_* 与 API Key/Token/Secret） */
export function buildScrubbedCloudBashEnv(input: {
  workspaceDir: string
  userSkillsDir?: string
  bundledSkillsDir?: string
  sourceEnv?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  const src = input.sourceEnv ?? process.env
  const isWin = process.platform === 'win32'
  const env: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(src)) {
    const val = src[key]
    if (typeof val !== 'string') continue
    const lower = key.toLowerCase()
    if (isWin ? SAFE_ENV_KEYS_LOWER.has(lower) : SAFE_ENV_KEYS.has(key)) {
      env[key] = val
    } else if (PROXY_ENV_KEYS_LOWER.has(lower) && val.trim() && isSafeProxyValue(key, val.trim())) {
      env[key] = val.trim()
    }
  }
  const workspace = path.resolve(input.workspaceDir)
  const tmpDir = path.join(workspace, '.tmp')
  env.HOME = workspace
  env.TMPDIR = tmpDir
  env.TEMP = tmpDir
  env.TMP = tmpDir
  env.PI_CLOUD_WORKSPACE_DIR = workspace
  if (input.userSkillsDir) {
    env.PI_CLOUD_USER_SKILLS_DIR = path.resolve(input.userSkillsDir)
  }
  if (input.bundledSkillsDir && existsSync(input.bundledSkillsDir)) {
    env.PI_CLOUD_BUNDLED_SKILLS_DIR = path.resolve(input.bundledSkillsDir)
  }
  return env
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.unref?.()
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
}

export interface CloudBashExecResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  output: string
  truncated: boolean
}

export interface CloudBashRuntimeOptions {
  workspaceDir: string
  userSkillsDir?: string
  bundledSkillsDir?: string
  defaultTimeoutMs?: number
  maxTimeoutMs?: number
}

/** 管理云端 `bash` 子进程生命周期，确保服务停机或运行时重启时无孤儿进程残留 */
export class CloudBashRuntime {
  private readonly activeChildren = new Set<ChildProcess>()
  private disposed = false

  constructor(private readonly options: CloudBashRuntimeOptions) {}

  async execute(
    command: string,
    execOptions?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<CloudBashExecResult> {
    if (this.disposed) {
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
        output: 'Cloud bash runtime is shutting down.',
        truncated: false,
      }
    }
    const workspaceDir = path.resolve(this.options.workspaceDir)
    const tmpDir = path.join(workspaceDir, '.tmp')
    await fs.mkdir(tmpDir, { recursive: true })

    const defaultTimeout = this.options.defaultTimeoutMs ?? CLOUD_BASH_DEFAULT_TIMEOUT_MS
    const maxTimeout = this.options.maxTimeoutMs ?? CLOUD_BASH_MAX_TIMEOUT_MS
    const rawTimeout = execOptions?.timeoutMs
    const timeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(maxTimeout, Math.max(1_000, Math.floor(rawTimeout)))
        : defaultTimeout

    if (execOptions?.signal?.aborted) {
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
        output: 'Command was aborted before starting.',
        truncated: false,
      }
    }

    const env = buildScrubbedCloudBashEnv({
      workspaceDir,
      userSkillsDir: this.options.userSkillsDir,
      bundledSkillsDir: this.options.bundledSkillsDir,
    })

    const isWin = process.platform === 'win32'
    const shellBin = isWin
      ? process.env.ComSpec || 'cmd.exe'
      : existsSync('/bin/bash')
        ? '/bin/bash'
        : '/bin/sh'

    return new Promise<CloudBashExecResult>((resolve) => {
      let child: ChildProcess
      try {
        child = spawn(command, [], {
          shell: shellBin,
          cwd: workspaceDir,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: !isWin,
          windowsHide: true,
        })
      } catch (error) {
        resolve({
          exitCode: 1,
          signal: null,
          timedOut: false,
          aborted: false,
          output: `Failed to spawn shell: ${error instanceof Error ? error.message : String(error)}`,
          truncated: false,
        })
        return
      }

      this.activeChildren.add(child)
      const chunks: Buffer[] = []
      let capturedBytes = 0
      let overflowed = false
      let timedOut = false
      let aborted = false
      let settled = false

      const appendChunk = (chunk: Buffer) => {
        if (capturedBytes >= CLOUD_BASH_MAX_CAPTURE_BYTES) {
          overflowed = true
          return
        }
        const remaining = CLOUD_BASH_MAX_CAPTURE_BYTES - capturedBytes
        if (chunk.length <= remaining) {
          chunks.push(chunk)
          capturedBytes += chunk.length
        } else {
          chunks.push(chunk.subarray(0, remaining))
          capturedBytes += remaining
          overflowed = true
        }
      }

      child.stdout?.on('data', (data: Buffer) => appendChunk(data))
      child.stderr?.on('data', (data: Buffer) => appendChunk(data))

      const onAbort = () => {
        aborted = true
        killProcessTree(child)
      }
      execOptions?.signal?.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, timeoutMs)
      timer.unref?.()

      const finish = (exitCode: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        execOptions?.signal?.removeEventListener('abort', onAbort)
        this.activeChildren.delete(child)

        const rawBuf = Buffer.concat(chunks)
        const truncated = overflowed || rawBuf.length > CLOUD_BASH_MAX_OUTPUT_BYTES
        const slicedText =
          rawBuf.length > CLOUD_BASH_MAX_OUTPUT_BYTES
            ? decodeUtf8SafeSlice(rawBuf, CLOUD_BASH_MAX_OUTPUT_BYTES)
            : rawBuf.toString('utf8')
        let output = redactCloudMcpOutput(slicedText).trimEnd()
        if (spawnErr && !output) {
          output = `Shell error: ${spawnErr.message}`
        }
        resolve({ exitCode, signal, timedOut, aborted, output, truncated })
      }

      child.on('error', (error) => finish(1, null, error))
      child.on('close', (code, signal) => finish(code, signal))
    })
  }

  dispose(): void {
    this.disposed = true
    for (const child of [...this.activeChildren]) {
      killProcessTree(child)
    }
    this.activeChildren.clear()
  }
}

export interface CloudBashToolDeps {
  store: CloudStore
  runtime: CloudBashRuntime
}

export function createCloudBashToolExtension(
  deps: CloudBashToolDeps,
  options: {
    roleId?: string
    /** 后台子任务等场景显式指定是否允许执行（已由交集策略判定） */
    allowOverride?: boolean
  } = {}
): ExtensionFactory {
  const callerRoleId = options.roleId?.trim() || CLOUD_DEFAULT_ROLE_ID
  return (pi) => {
    pi.registerTool({
      name: CLOUD_BASH_TOOL_NAME,
      label: 'Run cloud bash command',
      description:
        'Execute a shell command in the Cloud Agent workspace (for running Skill scripts, inspecting data, or lightweight shell utilities). Runs with scrubbed environment variables (no server secrets) and a timeout.',
      promptSnippet: 'Execute a shell command in the cloud workspace (supports running skill scripts)',
      promptGuidelines: [
        'Use bash for running Skill helper scripts or lightweight local data processing inside the cloud workspace.',
        'For reading/editing Cloud Markdown config documents (AGENTS.md, SOUL.md, USER.md, EXAMPLES.md), always use the dedicated read / edit / write tools instead of bash.',
      ],
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command to execute',
          },
          timeout: {
            type: 'number',
            description: 'Optional timeout in seconds (default 60, max 300)',
          },
        },
        required: ['command'],
      } as never,
      async execute(
        _toolCallId: string,
        params: { command?: unknown; timeout?: unknown },
        signal?: AbortSignal
      ) {
        if (options.allowOverride === false) {
          return toolError('bash tool is disabled for this execution scope.')
        }
        if (options.allowOverride !== true) {
          const role = deps.store.getRole(callerRoleId)
          if (!role || role.archived) {
            return toolError(`Active role "${callerRoleId}" is unavailable or archived.`)
          }
          const caps = normalizeCloudRoleCapabilities(role.capabilities, undefined, {
            companion: isCompanionModeConfig(role.companionConfig),
          })
          if (!caps.bash) {
            return toolError(
              `bash tool is disabled for role "${role.name}". Enable "Bash" in role settings if needed.`
            )
          }
        }

        const command = typeof params?.command === 'string' ? params.command.trim() : ''
        if (!command) {
          return toolError('command (non-empty string) is required.')
        }
        const timeoutSec =
          typeof params?.timeout === 'number' && Number.isFinite(params.timeout) && params.timeout > 0
            ? params.timeout
            : undefined
        const result = await deps.runtime.execute(command, {
          ...(timeoutSec ? { timeoutMs: timeoutSec * 1000 } : {}),
          ...(signal ? { signal } : {}),
        })

        const lines: string[] = []
        if (result.output) lines.push(result.output)
        if (result.truncated) {
          lines.push(`[Output truncated at ${CLOUD_BASH_MAX_OUTPUT_BYTES} bytes]`)
        }
        if (result.timedOut) {
          return toolError(
            `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}[Command timed out after ${timeoutSec ?? CLOUD_BASH_DEFAULT_TIMEOUT_MS / 1000}s]`
          )
        }
        if (result.aborted) {
          return toolError(
            `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}[Command aborted]`
          )
        }
        if (result.exitCode !== 0) {
          return toolError(
            `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}[Command exited with code ${String(result.exitCode ?? 'unknown')}]`
          )
        }
        return toolText(lines.join('\n') || '(Command completed with no output)')
      },
    })
  }
}
