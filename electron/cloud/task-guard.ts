/**
 * 工单会话的工具守卫（G8 / D-32 / D4）。
 *
 * 约束：
 * 1. `write` / `edit` 以及 `read` / `ls` / `grep` / `find` 的显式目标路径必须落在工单工作树内（省略路径时默认工作树 cwd 放行）；
 * 2. `bash` / `powershell` 里 `git push`、`curl … | sh` 一类管道执行直接拒绝；
 * 3. `rm` / `del` / `rmdir` / `Remove-Item`（无论是否带递归/强制参数）的每个目标都必须落在工作树内。
 *
 * `tool_call` 的分发循环没有 try/catch，handler 自己抛错会掀掉整轮，
 * 所以任何异常都必须在这里 catch 掉并按拒绝处理（fail-closed）。
 */

import { execFile } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { isMcpToolName } from 'pi-bridge/mcp'
import { canonicalizePath, isPathInsideRoot, normalizeForComparison } from '../path-safety.js'
import { sanitizeTerminalEnv } from '../terminal-manager.js'

const execFileAsync = promisify(execFile)
const HOOK_GIT_TIMEOUT_MS = 10_000
const MAX_NESTED_SHELL_DEPTH = 3
const PRE_PUSH_SCRIPT =
  '#!/bin/sh\necho "[pi-workbench] git push is blocked in delegated task worktrees." >&2\nexit 1\n'

const WRITE_TOOLS = new Set(['write', 'edit'])
const READ_TOOLS = new Set(['read', 'ls', 'grep', 'find'])
const SHELL_TOOLS = new Set(['bash', 'powershell'])
const WRITE_PATH_KEYS = ['path', 'file_path', 'filePath', 'target'] as const
const READ_PATH_KEYS = ['path', 'file_path', 'filePath', 'target', 'dir', 'directory', 'cwd'] as const
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

/** 管道执行：下载内容直接进 shell / 解释器，或下载落地后直接执行 */
const PIPE_TO_SHELL =
  /(?:^|[^\w])(curl|wget|iwr|invoke-webrequest)\b[\s\S]*?(?:\||>\s*\S*\s*|(?:-o|--output|-O|--output-document|-OutFile)\s+\S+[\s\S]*?(?:&&|;|\n))[\s\S]*?\b(?:sudo\s+)?(?:(?:ba|z|k|da)?sh|pwsh|powershell|iex|invoke-expression|python3?|node|eval)\b/i
/** 保留兼容导出的基础正则；完整拦截由词法级 `detectBlockedGitCommand` 执行 */
const GIT_PUSH =
  /(?:^|[;&|\n`($]\s*|\s)(?:(?:[^\s"';&|]*[\\/])?\\?g['"\\]*i['"\\]*t(?:\.exe)?)(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree|namespace|super-prefix|exec-path|config-env)\s+\S+|-[^\s]+|--[a-z-]+(?:=\S+)?))*\s+(?:\\?p['"\\]*u['"\\]*s['"\\]*h|send-pack)\b/i

const CD_COMMANDS = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir'])
const RM_COMMANDS = new Set(['rm', 'del', 'rmdir', 'rd', 'erase', 'remove-item', 'ri'])
const SHELL_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'pwsh',
  'powershell',
  'cmd',
])
const COMMAND_WRAPPERS = new Set([
  'sudo',
  'env',
  'command',
  'builtin',
  'nohup',
  'exec',
  'time',
  'nice',
  'ionice',
  'timeout',
  'then',
  'do',
  'else',
  'elif',
  'if',
  'while',
  'until',
  '!',
])
const WRAPPER_OPTS_WITH_ARG = new Map<string, Set<string>>([
  ['sudo', new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U'])],
  ['env', new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string'])],
  ['timeout', new Set(['-k', '-s', '--kill-after', '--signal'])],
  ['nice', new Set(['-n', '--adjustment'])],
])
const GIT_OPTS_WITH_ARG = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
  '--list-cmds',
])

export interface TaskGuardInfo {
  toolName: string
  reason: string
  cwd: string
}

export interface TaskGuardContext {
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
  /** 被拦下时上报给 device agent，便于在工单进度里展示（不阻塞） */
  onBlocked?: (info: TaskGuardInfo) => void
  /** 判断 MCP 工具是否声明为只读；工单工作树内非只读 MCP 工具一律拒绝（fail-closed） */
  isReadOnlyMcpTool?: (toolName: string) => boolean
}

function isInside(root: string, target: string): boolean {
  return isPathInsideRoot(root, target)
}

/**
 * 解析工具参数里的路径，与 Pi SDK `resolveToCwd` 对齐：
 * 剥离前导 `@`、归一化 Unicode 空格、展开 `~` / `~/`，再按 cwd 解析并经 fail-closed `canonicalizePath` 规范化。
 * 遇到符号链接循环或超深路径时返回 `null`（绝不 fail-open 回落到未解析的 `path.resolve`）。
 */
function resolveToolPath(cwd: string, input: string): string | null {
  let normalized = input.replace(UNICODE_SPACES, ' ')
  if (normalized.startsWith('@')) normalized = normalized.slice(1)
  if (normalized === '~') {
    normalized = os.homedir()
  } else if (normalized.startsWith('~/') || normalized.startsWith('~\\')) {
    normalized = path.join(os.homedir(), normalized.slice(2))
  }
  const resolved = path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(cwd, normalized)
  return canonicalizePath(resolved)
}

/** 取出该次调用涉及的写入路径（不同工具参数名不一致） */
function writeTargets(input: Record<string, unknown>): string[] {
  const targets: string[] = []
  for (const key of WRITE_PATH_KEYS) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) targets.push(value.trim())
  }
  return targets
}

/** 取出该次读/列/搜工具显式指定的路径；省略路径参数时默认落在工作树 cwd，返回空数组 */
function readTargets(input: Record<string, unknown>): string[] {
  const targets: string[] = []
  for (const key of READ_PATH_KEYS) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) targets.push(value.trim())
  }
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) {
      if (typeof item === 'string' && item.trim()) targets.push(item.trim())
    }
  }
  return targets
}

/** 折叠行续接（`\\\n` 与 PowerShell `` `\n ``）以便多行命令无法绕过正则 */
function flattenCommand(command: string): string {
  return command.replace(/(?:\\|`)\r?\n/g, ' ')
}

/**
 * 引号感知的 shell 参数分词器：
 * 必须把相邻的引号片段与裸字符拼成同一个参数（例如 `'.'./outside` → `../outside`），
 * 否则攻击者可用引号拆段绕过路径越界校验；同时保留未加引号的 Windows 路径反斜杠。
 */
function tokenizeShellArgs(args: string): string[] {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let i = 0
  while (i < args.length) {
    const ch = args[i]
    if (/\s/.test(ch)) {
      if (hasToken) {
        if (current.length > 0) tokens.push(current)
        current = ''
        hasToken = false
      }
      i += 1
      continue
    }
    if (ch === '"') {
      hasToken = true
      i += 1
      while (i < args.length && args[i] !== '"') {
        if (args[i] === '\\' && i + 1 < args.length && (args[i + 1] === '"' || args[i + 1] === '\\')) {
          current += args[i + 1]
          i += 2
          continue
        }
        current += args[i]
        i += 1
      }
      if (i < args.length && args[i] === '"') i += 1
      continue
    }
    if (ch === "'") {
      hasToken = true
      i += 1
      while (i < args.length && args[i] !== "'") {
        current += args[i]
        i += 1
      }
      if (i < args.length && args[i] === "'") i += 1
      continue
    }
    hasToken = true
    current += ch
    i += 1
  }
  if (hasToken && current.length > 0) tokens.push(current)
  return tokens
}

/** 按未加引号的命令分隔符（`&&`/`||`/`;`/`&`/`|`/`\n`/子壳括号/反引号）切分命令片段，并去除首尾空白 */
function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  const flush = () => {
    const trimmed = current.trim()
    if (trimmed) segments.push(trimmed)
    current = ''
  }
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote) {
      current += ch
      if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        current += command[i + 1]
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '$' && command[i + 1] === '(') {
      flush()
      i += 1
      continue
    }
    if (ch === '&' || ch === '|') {
      flush()
      if (command[i + 1] === ch) i += 1
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '`' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      flush()
      continue
    }
    current += ch
  }
  flush()
  return segments
}

/** 归一化命令词：剥离路径前缀、引号、反斜杠转义与 Windows 可执行后缀 */
function normalizeCommandWord(raw: string): string {
  const noQuotes = raw.replace(/['"]/g, '').trim()
  if (!noQuotes) return ''
  let base = noQuotes
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/|\.\.?[\\/])/.test(noQuotes)) {
    const parts = noQuotes.split(/[\\/]/)
    base = parts[parts.length - 1] ?? ''
  }
  return base
    .replace(/\\/g, '')
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|ps1)$/, '')
}

/** 定位命令片段内真实执行的命令位置（跳过环境变量赋值、shell 关键字与 sudo/env 等包装命令） */
function extractInvocations(tokens: string[]): Array<{ cmd: string; args: string[] }> {
  const invocations: Array<{ cmd: string; args: string[] }> = []
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i += 1
      continue
    }
    const word = normalizeCommandWord(tok)
    if (!word) {
      i += 1
      continue
    }
    if (COMMAND_WRAPPERS.has(word)) {
      i += 1
      const optsWithArg = WRAPPER_OPTS_WITH_ARG.get(word)
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i]
        i += 1
        if (optsWithArg?.has(flag) && i < tokens.length) i += 1
      }
      // `timeout <duration> <cmd>` 的首参数是时长
      if (word === 'timeout' && i < tokens.length && /^\d/.test(tokens[i])) i += 1
      continue
    }
    invocations.push({ cmd: word, args: tokens.slice(i + 1) })
    // 兼顾 `find . -exec rm -rf ../x \;` 与 `xargs rm -rf ../x`
    if (word === 'xargs') {
      i += 1
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i]
        i += 1
        if (['-I', '-L', '-n', '-P', '-d', '-E', '-s'].includes(flag) && i < tokens.length) i += 1
      }
      if (i < tokens.length) {
        const nested = normalizeCommandWord(tokens[i])
        if (nested) invocations.push({ cmd: nested, args: tokens.slice(i + 1) })
      }
    } else if (word === 'find') {
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (tokens[j] === '-exec' || tokens[j] === '-execdir') {
          const endIdx = tokens.findIndex((t, idx) => idx > j && (t === ';' || t === '\\;' || t === '+'))
          const slice = tokens.slice(j + 1, endIdx >= 0 ? endIdx : tokens.length)
          if (slice.length > 0) {
            const nested = normalizeCommandWord(slice[0])
            if (nested) invocations.push({ cmd: nested, args: slice.slice(1) })
          }
        }
      }
    }
    break
  }
  return invocations
}

/** 若命令是 `bash -c "..."` / `cmd /c "..."` / `powershell -Command "..."`，取出内嵌脚本文本 */
function extractNestedShellScripts(cmd: string, args: string[]): string[] {
  if (!SHELL_INTERPRETERS.has(cmd)) return []
  const scripts: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i].toLowerCase()
    if (
      (flag === '-c' || flag === '-lc' || flag === '/c' || flag === '-command' || flag === '-cmd') &&
      i + 1 < args.length
    ) {
      scripts.push(args[i + 1])
      i += 1
    }
  }
  return scripts
}

/** 词法级检测禁止的 git 命令：push、send-pack、core.hooksPath 篡改与别名绕过 */
function detectBlockedGitCommand(command: string, depth = 0): string | null {
  if (depth > MAX_NESTED_SHELL_DEPTH) return null
  const flat = flattenCommand(command)
  for (const segment of splitShellSegments(flat)) {
    const tokens = tokenizeShellArgs(segment)
    for (const { cmd, args } of extractInvocations(tokens)) {
      for (const nested of extractNestedShellScripts(cmd, args)) {
        const reason = detectBlockedGitCommand(nested, depth + 1)
        if (reason) return reason
      }
      if (cmd !== 'git') continue
      let i = 0
      while (i < args.length) {
        const tok = args[i]
        const lower = tok.toLowerCase()
        if (tok === '-c' || lower === '--config-env') {
          const kv = args[i + 1] ?? ''
          if (/^core\.hookspath(?:=|$)/i.test(kv)) {
            return 'Modifying git core.hooksPath is not allowed in a delegated task.'
          }
          if (/^alias\.[^=]+=\s*!?.*?\b(?:push|send-pack)\b/i.test(kv)) {
            return 'Pushing to a remote is not allowed in a delegated task. Commit locally if needed and report the branch instead.'
          }
          i += 2
          continue
        }
        if (/^-c/i.test(tok) && tok.length > 2) {
          const kv = tok.slice(2)
          if (/^core\.hookspath(?:=|$)/i.test(kv)) {
            return 'Modifying git core.hooksPath is not allowed in a delegated task.'
          }
          if (/^alias\.[^=]+=\s*!?.*?\b(?:push|send-pack)\b/i.test(kv)) {
            return 'Pushing to a remote is not allowed in a delegated task. Commit locally if needed and report the branch instead.'
          }
          i += 1
          continue
        }
        if (lower.startsWith('--config-env=')) {
          if (/^--config-env=core\.hookspath(?:=|$)/i.test(tok)) {
            return 'Modifying git core.hooksPath is not allowed in a delegated task.'
          }
          i += 1
          continue
        }
        if (GIT_OPTS_WITH_ARG.has(tok) || GIT_OPTS_WITH_ARG.has(lower)) {
          i += 2
          continue
        }
        if (tok.startsWith('-')) {
          i += 1
          continue
        }
        const sub = tok.replace(/['"\\]/g, '').toLowerCase()
        if (sub === 'push' || sub === 'send-pack') {
          return 'Pushing to a remote is not allowed in a delegated task. Commit locally if needed and report the branch instead.'
        }
        if (sub === 'config') {
          const rest = args.slice(i + 1)
          if (rest.some((item) => /core\.hookspath/i.test(item))) {
            return 'Modifying git core.hooksPath is not allowed in a delegated task.'
          }
        }
        break
      }
    }
  }
  return null
}

/** 提取 PowerShell/通用路径值（支持逗号分隔数组 `a,b`） */
function pushTargets(dest: string[], raw: string, splitCommas: boolean): void {
  if (!splitCommas) {
    if (raw) dest.push(raw)
    return
  }
  for (const part of raw.split(',')) {
    const cleaned = part.trim()
    if (cleaned) dest.push(cleaned)
  }
}

/** 归一化 shell 命令里的目标路径（跨平台兼容 Windows 命令的 `\` 分隔符与盘符/UNC 路径） */
function resolveShellTargetPath(cwd: string, rawTarget: string, treatBackslashAsSep: boolean): string | null {
  const cleaned = rawTarget.replace(/^['"]|['"]$/g, '').trim()
  if (!cleaned) return null
  // 在 POSIX 上遇到 Windows 盘符或 UNC 路径直接视为工作树外（fail-closed）
  if (process.platform !== 'win32' && (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith('\\\\'))) {
    return null
  }
  const normalized =
    treatBackslashAsSep || /^\.\.?\\/.test(cleaned) ? cleaned.replace(/\\/g, '/') : cleaned
  return resolveToolPath(cwd, normalized)
}

/** 从 rm / del / rmdir / rd / erase / Remove-Item 段里取出目标路径；返回越界的那一个（有则拒绝） */
function escapingRmTarget(cwd: string, root: string, command: string, depth = 0): string | null {
  if (depth > MAX_NESTED_SHELL_DEPTH) return null
  const flat = flattenCommand(command)
  const canonicalRoot = canonicalizePath(root)
  // 若命令前段含 cd / pushd / Set-Location 切目录，跟踪有效工作目录避免 `true && cd .. && rm -rf dir` 绕过
  let effectiveCwd: string | null = canonicalizePath(cwd)
  const segments = splitShellSegments(flat)
  for (const segment of segments) {
    const tokens = tokenizeShellArgs(segment)
    const invocations = extractInvocations(tokens)
    for (const { cmd, args } of invocations) {
      for (const nested of extractNestedShellScripts(cmd, args)) {
        const nestedEscaping = escapingRmTarget(effectiveCwd ?? cwd, root, nested, depth + 1)
        if (nestedEscaping) return nestedEscaping
      }

      if (CD_COMMANDS.has(cmd)) {
        const isWinCd = cmd === 'chdir' || cmd === 'set-location' || cmd === 'sl'
        let cdTarget: string | undefined
        for (let i = 0; i < args.length; i += 1) {
          const tok = args[i]
          const psAssigned = /^-(?:literal)?path[:=](.+)$/i.exec(tok)
          if (psAssigned) {
            cdTarget = psAssigned[1]
            break
          }
          if (/^-(?:literal)?path$/i.test(tok) && i + 1 < args.length) {
            cdTarget = args[i + 1]
            break
          }
          if (tok === '--') {
            cdTarget = args[i + 1]
            break
          }
          if (tok === '/d' || tok === '/D' || /^-[LPe@]+$/.test(tok)) continue
          cdTarget = tok
          break
        }
        // 裸 `cd` / `cd -` / 含变量展开切目录保守按家目录处理（工作树外）
        if (!cdTarget || cdTarget === '-' || /[$%`]/.test(cdTarget)) {
          effectiveCwd = canonicalizePath(os.homedir())
        } else {
          effectiveCwd = effectiveCwd ? resolveShellTargetPath(effectiveCwd, cdTarget, isWinCd) : null
        }
        continue
      }

      if (!RM_COMMANDS.has(cmd)) continue
      const isWindowsCmd = cmd === 'del' || cmd === 'rmdir' || cmd === 'rd' || cmd === 'erase'
      const isPowerShellCmd = cmd === 'remove-item' || cmd === 'ri'

      const targets: string[] = []
      let afterDoubleDash = false
      for (let i = 0; i < args.length; i += 1) {
        const token = args[i]
        if (!afterDoubleDash) {
          if (token === '--') {
            afterDoubleDash = true
            continue
          }
          // 处理 PowerShell `-Path=...` / `-Path:...` / `-LiteralPath:...` 与 `-Path <val1>, <val2>`
          const psPathAssigned = /^-(?:literal)?path[:=](.+)$/i.exec(token)
          if (psPathAssigned) {
            let chunk = psPathAssigned[1]
            pushTargets(targets, chunk, true)
            while (
              (chunk.endsWith(',') || (i + 1 < args.length && args[i + 1].startsWith(','))) &&
              i + 1 < args.length
            ) {
              chunk = args[++i]
              pushTargets(targets, chunk, true)
            }
            continue
          }
          if (/^-(?:literal)?path$/i.test(token) && i + 1 < args.length) {
            let chunk = args[++i]
            pushTargets(targets, chunk, true)
            while (
              (chunk.endsWith(',') || (i + 1 < args.length && args[i + 1].startsWith(','))) &&
              i + 1 < args.length
            ) {
              chunk = args[++i]
              pushTargets(targets, chunk, true)
            }
            continue
          }
          if (token.startsWith('-') || (isWindowsCmd && /^\/[a-zA-Z](?::\S*)?$/i.test(token))) {
            continue
          }
        }
        pushTargets(targets, token, isPowerShellCmd)
      }
      if (targets.length === 0) continue

      // fail-closed：无法解析工作树根或当前工作目录（如符号链接循环）时一律拒绝删除
      if (!canonicalRoot || !effectiveCwd) return targets[0]

      const treatBackslashAsSep = isWindowsCmd || isPowerShellCmd
      for (const raw of targets) {
        const cleaned = raw.replace(/^['"]|['"]$/g, '')
        if (!cleaned) continue
        // 通配符、环境变量或家目录展开：先检查静态前缀（阻断 `rm -rf link/*` 符号链接父目录）
        if (/[$*?~%]/.test(cleaned)) {
          if (
            cleaned.startsWith('/') ||
            cleaned.startsWith('~') ||
            cleaned.includes('$') ||
            cleaned.includes('%') ||
            cleaned.includes('..') ||
            /^[A-Za-z]:/.test(cleaned)
          ) {
            return cleaned
          }
          const staticPrefix = cleaned.split(/[*?]/)[0].replace(/[\\/]+$/, '')
          const prefixTarget = resolveShellTargetPath(
            effectiveCwd,
            staticPrefix || '.',
            treatBackslashAsSep
          )
          if (!prefixTarget || !isPathInsideRoot(canonicalRoot, prefixTarget)) return cleaned
          continue
        }
        const target = resolveShellTargetPath(effectiveCwd, cleaned, treatBackslashAsSep)
        if (!target || !isPathInsideRoot(canonicalRoot, target)) return target ?? cleaned
      }
    }
  }
  return null
}

export function createTaskGuardExtension(context: TaskGuardContext): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', async (event, extensionCtx) => {
      try {
        const eventRecord = event as unknown as Record<string, unknown>
        const toolName = String(eventRecord?.toolName ?? '')
        const input = (eventRecord?.input ?? eventRecord?.args ?? {}) as Record<string, unknown>
        const isMcp = isMcpToolName(toolName)
        const guarded =
          isMcp ||
          WRITE_TOOLS.has(toolName) ||
          READ_TOOLS.has(toolName) ||
          SHELL_TOOLS.has(toolName)
        const cwd = String((extensionCtx as { cwd?: unknown } | undefined)?.cwd ?? '')
        if (!cwd) {
          if (!guarded) return undefined
          // fail-closed：读写/命令/MCP 工具缺失 cwd 时无法校验工作树边界，必须拒绝
          return {
            block: true,
            reason: 'Cannot determine task working directory; blocking tool call (fail-closed).',
          }
        }
        const root = canonicalizePath(cwd)
        if (!root) {
          if (!guarded) return undefined
          return {
            block: true,
            reason: 'Cannot resolve task working directory; blocking tool call (fail-closed).',
          }
        }

        const block = (reason: string) => {
          try {
            context.logger.info(`[Cloud Task] Blocked ${toolName}: ${reason}`)
            context.onBlocked?.({ toolName, reason, cwd: root })
          } catch {
            // 上报失败不影响拦截结论
          }
          return { block: true, reason }
        }

        if (isMcp) {
          // 工单工作树在 auto 权限下运行：仅放行明确声明为 readOnly 的外部 MCP 工具，阻断不可控写操作
          if (context.isReadOnlyMcpTool?.(toolName) === true) {
            return undefined
          }
          return block(
            `Refusing to run non-read-only MCP tool "${toolName}" inside a delegated task worktree.`
          )
        }

        if (WRITE_TOOLS.has(toolName)) {
          for (const raw of writeTargets(input)) {
            const resolved = resolveToolPath(root, raw)
            if (!resolved) {
              return block(
                `Refusing to write to unresolvable path (possible symlink loop): ${raw}.`
              )
            }
            if (!isPathInsideRoot(root, resolved)) {
              return block(
                `Refusing to write outside the task worktree: ${resolved}. Stay inside ${root}.`
              )
            }
          }
          return undefined
        }

        if (READ_TOOLS.has(toolName)) {
          for (const raw of readTargets(input)) {
            const resolved = resolveToolPath(root, raw)
            if (!resolved) {
              return block(
                `Refusing to read unresolvable path (possible symlink loop): ${raw}.`
              )
            }
            if (!isPathInsideRoot(root, resolved)) {
              return block(
                `Refusing to read outside the task worktree: ${resolved}. Stay inside ${root}.`
              )
            }
          }
          return undefined
        }

        if (SHELL_TOOLS.has(toolName)) {
          const command = String(input.command ?? input.script ?? input.cmd ?? '')
          if (!command) return undefined
          const flat = flattenCommand(command)
          const blockedGit = detectBlockedGitCommand(flat)
          if (blockedGit) {
            return block(blockedGit)
          }
          if (PIPE_TO_SHELL.test(flat)) {
            return block(
              'Running downloaded content through a shell (curl | sh) is not allowed in a delegated task.'
            )
          }
          const escaping = escapingRmTarget(root, root, flat)
          if (escaping) {
            return block(
              `Refusing to delete outside the task worktree: ${escaping}. Stay inside ${root}.`
            )
          }
          return undefined
        }

        return undefined
      } catch (error) {
        // fail-closed：守卫自己出错时不允许调用通过，但绝不能把异常抛给分发循环
        try {
          context.logger.warn('[Cloud Task] Task guard failed, blocking call:', error)
        } catch {
          // ignore
        }
        return {
          block: true,
          reason: 'The task guard could not evaluate this tool call, so it was blocked.',
        }
      }
    })
  }
}

/**
 * 为工单工作树安装专属 `pre-push` hook（D-32 / A-44）。
 *
 * 必须通过 `extensions.worktreeConfig` + `git config --worktree core.hooksPath`
 * 把钩子限定在工单工作树私有的 `.git/worktrees/<name>/cloud-hooks` 里，
 * 绝不写入共享的 `.git/hooks`——否则会把用户自己在主工作树的正常推送一起拦掉。
 * 随 `git worktree remove` 自动清理。
 */
export async function installWorktreePrePushHook(
  repoPath: string,
  worktreePath: string
): Promise<{ ok: boolean; hookPath?: string; error?: string }> {
  const runGit = (cwd: string, args: string[]): Promise<string> =>
    execFileAsync('git', ['-C', cwd, ...args], {
      timeout: HOOK_GIT_TIMEOUT_MS,
      windowsHide: true,
      env: sanitizeTerminalEnv(process.env),
    }).then((result) => result.stdout.trim())

  try {
    const rawGitDir = await runGit(worktreePath, ['rev-parse', '--git-dir'])
    const rawCommonDir = await runGit(worktreePath, ['rev-parse', '--git-common-dir'])
    const gitDir = canonicalizePath(path.resolve(worktreePath, rawGitDir))
    const commonDir = canonicalizePath(path.resolve(worktreePath, rawCommonDir))
    if (!gitDir || !commonDir) {
      return { ok: false, error: 'Cannot resolve git directory paths for worktree' }
    }
    if (normalizeForComparison(commonDir) === normalizeForComparison(gitDir)) {
      return { ok: false, error: 'Refusing to install pre-push hook on the main worktree' }
    }

    const hooksDir = path.join(gitDir, 'cloud-hooks')
    const hookPath = path.join(hooksDir, 'pre-push')
    await fsp.mkdir(hooksDir, { recursive: true })
    await fsp.writeFile(hookPath, PRE_PUSH_SCRIPT, { encoding: 'utf-8', mode: 0o755 })
    await fsp.chmod(hookPath, 0o755).catch(() => undefined)

    await runGit(repoPath, ['config', 'extensions.worktreeConfig', 'true'])
    await runGit(worktreePath, [
      'config',
      '--worktree',
      'core.hooksPath',
      hooksDir.replace(/\\/g, '/'),
    ])
    return { ok: true, hookPath }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 给测试用的纯函数版本 */
export const taskGuardInternals = {
  isInside,
  escapingRmTarget,
  detectBlockedGitCommand,
  tokenizeShellArgs,
  PIPE_TO_SHELL,
  GIT_PUSH,
}
