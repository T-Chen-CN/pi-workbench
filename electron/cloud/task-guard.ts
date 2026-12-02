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

/** 管道执行（兼容导出）：下载内容直接进 shell / 解释器，或下载落地后直接执行 */
const PIPE_TO_SHELL =
  /(?:^|[^\w])(curl|wget|iwr|invoke-webrequest)\b[\s\S]*?(?:\||>\s*\S*\s*|(?:-o|--output|-O|--output-document|-OutFile)\s+\S+[\s\S]*?(?:&&|;|\n))[\s\S]*?\b(?:sudo\s+)?(?:(?:ba|z|k|da)?sh|pwsh|powershell|iex|invoke-expression|python3?|node|eval)\b/i
const SINGLE_STMT_PIPE_TO_SHELL =
  /(?:^|[^\w])(curl|wget|iwr|invoke-webrequest)\b[^;&\n]*\|[^;&\n]*\b(?:sudo\s+)?(?:(?:ba|z|k|da)?sh|pwsh|powershell|iex|invoke-expression|python3?|node|eval)\b/i
const DOWNLOAD_AND_EXEC_SHELL =
  /(?:^|[^\w])(curl|wget|iwr|invoke-webrequest)\b[^;&|\n]*(?:>\s*\S+|(?:-o|--output|-O|--output-document|-OutFile)\s+\S+)[\s\S]*?\b(?:sudo\s+)?(?:(?:ba|z|k|da)?sh|pwsh|powershell|iex|invoke-expression|python3?|node|eval)\b/i
const PROCESS_SUB_DOWNLOAD =
  /(?:\b(?:sudo\s+)?(?:(?:ba|z|k|da)?sh|pwsh|powershell|python3?|node|eval|source|\.)\s+<\(\s*(?:curl|wget)\b|<\(\s*(?:curl|wget)\b)/i
/** 保留兼容导出的基础正则；完整拦截由词法级 `detectBlockedGitCommand` 执行 */
const GIT_PUSH =
  /(?:^|[;&|\n`($]\s*|\s)(?:(?:[^\s"';&|]*[\\/])?\\?g['"\\]*i['"\\]*t(?:\.exe)?)(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree|namespace|super-prefix|exec-path|config-env|attr-source)\s+\S+|-[^\s]+|--[a-z-]+(?:=\S+)?))*\s+(?:\\?p['"\\]*u['"\\]*s['"\\]*h|send-pack)\b/i

const CD_COMMANDS = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir'])
const POPD_COMMANDS = new Set(['popd', 'pop-location'])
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
  '--attr-source',
])
const GIT_CONFIG_ENV_VAR_RE = /^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/i
const PS_ENCODED_CMD_RE =
  /^-(?:e|ec|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i
const PS_FULL_PATH_ASSIGNED_RE = /^-(?:literal)?path[:=](.+)$/i
const PS_FULL_PATH_FLAG_RE = /^-(?:literal)?path$/i
const PS_ABBREV_PATH_ASSIGNED_RE = /^-(?:lp|lit(?:eral)?p(?:ath)?|p(?:a(?:t(?:h)?)?)?)[:=](.+)$/i
const PS_ABBREV_PATH_FLAG_RE = /^-(?:lp|lit(?:eral)?p(?:ath)?|p(?:a(?:t(?:h)?)?)?)$/i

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

/** 剥离 PowerShell 单引号之外的反引号字符转义（例如 `` g`it p`ush `` / `` r`m ../x ``） */
function stripPowerShellBackticks(command: string): string {
  let out = ''
  let inSingle = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (ch === "'") {
      inSingle = !inSingle
      out += ch
      continue
    }
    if (!inSingle && ch === '`' && i + 1 < command.length) {
      // 仅对转义后的普通字符解包；保留换行控制转义以防粘连命令词
      const next = command[i + 1]
      if (next === 'n' || next === 'r' || next === 't') {
        out += ' '
      } else {
        out += next
      }
      i += 1
      continue
    }
    out += ch
  }
  return out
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

interface ShellSegment {
  text: string
  sepBefore: string
  enterSubshell?: boolean
  exitSubshell?: boolean
}

/**
 * 按未加引号的命令分隔符切分命令片段：
 * - 保留参数内的 `{a,b}` 花括号展开与 `$(...)` / `` `...` `` 命令替换在当前片段内，确保 `rm` 目标不会丢参数；
 * - 同时递归抽出 `$(...)` 与 `` `...` `` 内部命令作为额外片段，确保内嵌 `git push` / `rm` 同样受检；
 * - 记录分隔符类型与子壳边界，供 `escapingRmTarget` 维护保守工作目录集合。
 */
function splitShellSegmentsWithMeta(command: string): ShellSegment[] {
  const segments: ShellSegment[] = []
  const nestedSubBodies: string[] = []
  let current = ''
  let sepBefore = ''
  let pendingEnter = false
  let pendingExit = false
  let quote: '"' | "'" | null = null

  const flush = (nextSep: string, enter = false, exit = false) => {
    const trimmed = current.trim()
    if (trimmed) {
      segments.push({
        text: trimmed,
        sepBefore,
        ...(pendingEnter ? { enterSubshell: true } : {}),
        ...(pendingExit ? { exitSubshell: true } : {}),
      })
      pendingEnter = false
      pendingExit = false
    }
    current = ''
    sepBefore = nextSep
    if (enter) pendingEnter = true
    if (exit) pendingExit = true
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
      if (quote === '"' && ch === '$' && command[i + 1] === '(') {
        let depth = 1
        let j = i + 2
        while (j < command.length && depth > 0) {
          if (command[j] === '(') depth += 1
          else if (command[j] === ')') depth -= 1
          j += 1
        }
        const inner = command.slice(i + 2, depth === 0 ? j - 1 : j)
        if (inner.trim()) nestedSubBodies.push(inner)
        current += command.slice(i + 1, j)
        i = j - 1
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
      let depth = 1
      let j = i + 2
      let innerQuote: '"' | "'" | null = null
      while (j < command.length && depth > 0) {
        const c = command[j]
        if (innerQuote) {
          if (innerQuote === '"' && c === '\\' && j + 1 < command.length) {
            j += 2
            continue
          }
          if (c === innerQuote) innerQuote = null
        } else if (c === '"' || c === "'") {
          innerQuote = c
        } else if (c === '(') {
          depth += 1
        } else if (c === ')') {
          depth -= 1
        }
        j += 1
      }
      const inner = command.slice(i + 2, depth === 0 ? j - 1 : j)
      if (inner.trim()) nestedSubBodies.push(inner)
      // 保留 `$(...)` 在当前段中，防止 `rm $(...)` 失去目标参数而逃逸
      current += command.slice(i, j)
      i = j - 1
      continue
    }
    if (ch === '`') {
      let j = i + 1
      while (j < command.length && command[j] !== '`') {
        if (command[j] === '\\' && j + 1 < command.length) {
          j += 2
          continue
        }
        j += 1
      }
      const endIdx = j < command.length ? j + 1 : j
      const inner = command.slice(i + 1, j)
      if (inner.trim()) nestedSubBodies.push(inner)
      current += command.slice(i, endIdx)
      i = endIdx - 1
      continue
    }
    if (ch === '&' || ch === '|') {
      const doubled = command[i + 1] === ch
      flush(doubled ? ch + ch : ch)
      if (doubled) i += 1
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      flush(ch)
      continue
    }
    if (ch === '(') {
      flush('(', true, false)
      continue
    }
    if (ch === ')') {
      flush(')', false, true)
      continue
    }
    // 仅把独立命令组 `{ cmd; }` 的花括号当作分隔符，保留 `{a,b}` 花括号展开参数不被拆散
    if (ch === '{' && current.trim() === '' && (i + 1 >= command.length || /[\s\r\n]/.test(command[i + 1]))) {
      flush('{')
      continue
    }
    if (ch === '}' && current.trim() === '' && (i + 1 >= command.length || /[\s;\r\n&|)]/.test(command[i + 1]))) {
      flush('}')
      continue
    }
    current += ch
  }
  flush('')

  for (const body of nestedSubBodies) {
    for (const nested of splitShellSegmentsWithMeta(body)) {
      segments.push({ ...nested, sepBefore: ';' })
    }
  }
  return segments
}

/** 按逻辑语句边界（`;`/`\n`/`&&`/`||`）切分，用于精准判定单条管线里的 `curl | sh` 而避免跨语句误报 */
function splitLogicalStatements(command: string): string[] {
  const statements: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  const flush = () => {
    const trimmed = current.trim()
    if (trimmed) statements.push(trimmed)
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
    if (ch === ';' || ch === '\n' || ch === '\r') {
      flush()
      continue
    }
    if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      flush()
      i += 1
      continue
    }
    current += ch
  }
  flush()
  return statements
}

/** 检测下载内容直接送进 shell/解释器（含进程替换 `bash <(curl ...)`），并按语句边界隔离管道检测减少误报 */
function detectPipeToShell(flatCommand: string): boolean {
  if (PROCESS_SUB_DOWNLOAD.test(flatCommand)) return true
  if (DOWNLOAD_AND_EXEC_SHELL.test(flatCommand)) return true
  for (const stmt of splitLogicalStatements(flatCommand)) {
    if (SINGLE_STMT_PIPE_TO_SHELL.test(stmt)) return true
  }
  return false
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

/** 定位命令片段内真实执行的命令位置（收集环境变量赋值并跳过 shell 关键字与 sudo/env 等包装命令） */
function extractInvocations(
  tokens: string[]
): Array<{ cmd: string; args: string[]; envAssignments: string[] }> {
  const invocations: Array<{ cmd: string; args: string[]; envAssignments: string[] }> = []
  const envAssignments: string[] = []
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      envAssignments.push(tok)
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
    invocations.push({ cmd: word, args: tokens.slice(i + 1), envAssignments: [...envAssignments] })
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
        if (nested) {
          invocations.push({
            cmd: nested,
            args: tokens.slice(i + 1),
            envAssignments: [...envAssignments],
          })
        }
      }
    } else if (word === 'find') {
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (tokens[j] === '-exec' || tokens[j] === '-execdir') {
          const endIdx = tokens.findIndex((t, idx) => idx > j && (t === ';' || t === '\\;' || t === '+'))
          const slice = tokens.slice(j + 1, endIdx >= 0 ? endIdx : tokens.length)
          if (slice.length > 0) {
            const nested = normalizeCommandWord(slice[0])
            if (nested) {
              invocations.push({
                cmd: nested,
                args: slice.slice(1),
                envAssignments: [...envAssignments],
              })
            }
          }
        }
      }
    }
    break
  }
  return invocations
}

/** 若命令是 `bash -c "..."` / `cmd /c "..."` / `powershell -Command "..."`，取出内嵌脚本文本 */
function extractNestedShellScripts(
  cmd: string,
  args: string[]
): Array<{ script: string; toolName: 'bash' | 'powershell' }> {
  if (!SHELL_INTERPRETERS.has(cmd)) return []
  const nestedTool: 'bash' | 'powershell' =
    cmd === 'powershell' || cmd === 'pwsh' ? 'powershell' : 'bash'
  const scripts: Array<{ script: string; toolName: 'bash' | 'powershell' }> = []
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i].toLowerCase()
    if (
      (flag === '-c' ||
        flag === '-lc' ||
        flag === '/c' ||
        flag === '-command' ||
        flag === '-cmd') &&
      i + 1 < args.length
    ) {
      scripts.push({ script: args[i + 1], toolName: nestedTool })
      i += 1
    }
  }
  return scripts
}

/** 词法级检测禁止的 git 命令与嵌套混淆：push、send-pack、core.hooksPath、别名/环境变量配置绕过、PowerShell 编码命令 */
function detectBlockedGitCommand(
  command: string,
  depth = 0,
  toolName: 'bash' | 'powershell' = 'bash'
): string | null {
  if (depth > MAX_NESTED_SHELL_DEPTH) {
    return 'Command nesting depth exceeded security limit (fail-closed).'
  }
  const flatBase = flattenCommand(command)
  const flat = toolName === 'powershell' ? stripPowerShellBackticks(flatBase) : flatBase
  for (const segment of splitShellSegmentsWithMeta(flat)) {
    const tokens = tokenizeShellArgs(segment.text)
    for (const { cmd, args, envAssignments } of extractInvocations(tokens)) {
      if (cmd === 'powershell' || cmd === 'pwsh') {
        if (args.some((arg) => PS_ENCODED_CMD_RE.test(arg))) {
          return 'Encoded PowerShell commands (-EncodedCommand) are not allowed in a delegated task.'
        }
      }
      for (const nested of extractNestedShellScripts(cmd, args)) {
        const reason = detectBlockedGitCommand(nested.script, depth + 1, nested.toolName)
        if (reason) return reason
      }
      if (cmd !== 'git') continue
      for (const assignment of envAssignments) {
        const eqIdx = assignment.indexOf('=')
        const envKey = eqIdx > 0 ? assignment.slice(0, eqIdx) : assignment
        if (GIT_CONFIG_ENV_VAR_RE.test(envKey)) {
          return 'Overriding git configuration via GIT_CONFIG_* environment variables is not allowed in a delegated task.'
        }
      }
      let i = 0
      while (i < args.length) {
        const tok = args[i]
        const lower = tok.toLowerCase()
        if (tok === '-c' || lower === '--config-env') {
          const kv = args[i + 1] ?? ''
          if (/^core\.hookspath(?:=|$)/i.test(kv)) {
            return 'Modifying git core.hooksPath is not allowed in a delegated task.'
          }
          if (lower === '--config-env' && /^alias\./i.test(kv)) {
            return 'Overriding git aliases via --config-env is not allowed in a delegated task.'
          }
          if (/^alias\.[^=]+=\s*(?:!|.*?\b(?:push|send-pack)\b)/i.test(kv)) {
            return 'Pushing to a remote or running shell git aliases is not allowed in a delegated task.'
          }
          i += 2
          continue
        }
        if (/^-c/i.test(tok) && tok.length > 2) {
          const kv = tok.slice(2)
          if (/^core\.hookspath(?:=|$)/i.test(kv)) {
            return 'Modifying git core.hooksPath is not allowed in a delegated task.'
          }
          if (/^alias\.[^=]+=\s*(?:!|.*?\b(?:push|send-pack)\b)/i.test(kv)) {
            return 'Pushing to a remote or running shell git aliases is not allowed in a delegated task.'
          }
          i += 1
          continue
        }
        if (lower.startsWith('--config-env=')) {
          const kv = tok.slice('--config-env='.length)
          if (/^core\.hookspath(?:=|$)/i.test(kv)) {
            return 'Modifying git core.hooksPath is not allowed in a delegated task.'
          }
          if (/^alias\./i.test(kv)) {
            return 'Overriding git aliases via --config-env is not allowed in a delegated task.'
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
          if (rest.some((item) => /^alias\./i.test(item))) {
            return 'Defining or modifying git aliases is not allowed in a delegated task.'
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
function escapingRmTarget(
  cwd: string,
  root: string,
  command: string,
  depth = 0,
  toolName: 'bash' | 'powershell' = 'bash'
): string | null {
  if (depth > MAX_NESTED_SHELL_DEPTH) return '<nested-depth-exceeded>'
  const flatBase = flattenCommand(command)
  const flat = toolName === 'powershell' ? stripPowerShellBackticks(flatBase) : flatBase
  const canonicalRoot = canonicalizePath(root)
  // 维护可能工作目录集合：条件分支 `||`/分号/子壳返回时保留原目录，防止 `cd sub || true; rm ../x` 绕过
  let candidateCwds = new Set<string | null>([canonicalizePath(cwd)])
  const subshellStack: Array<Set<string | null>> = []
  const segments = splitShellSegmentsWithMeta(flat)

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const segment = segments[segIdx]
    if (segment.enterSubshell) {
      subshellStack.push(new Set(candidateCwds))
    }
    if (segment.exitSubshell) {
      const saved = subshellStack.pop()
      if (saved) {
        for (const item of saved) candidateCwds.add(item)
      } else {
        candidateCwds.add(canonicalizePath(cwd))
      }
    }

    const tokens = tokenizeShellArgs(segment.text)
    const invocations = extractInvocations(tokens)
    for (const { cmd, args } of invocations) {
      for (const nested of extractNestedShellScripts(cmd, args)) {
        for (const cand of candidateCwds) {
          const nestedEscaping = escapingRmTarget(cand ?? cwd, root, nested.script, depth + 1, nested.toolName)
          if (nestedEscaping) return nestedEscaping
        }
      }

      if (POPD_COMMANDS.has(cmd)) {
        // 无法静态确定目录栈来源时保守并入工作树外目录（fail-closed）
        candidateCwds.add(canonicalizePath(os.homedir()))
        continue
      }

      if (CD_COMMANDS.has(cmd)) {
        const isWinCd = cmd === 'chdir' || cmd === 'set-location' || cmd === 'sl'
        const isPsCd = toolName === 'powershell' || cmd === 'set-location' || cmd === 'sl'
        const pathAssignedRe = isPsCd ? PS_ABBREV_PATH_ASSIGNED_RE : PS_FULL_PATH_ASSIGNED_RE
        const pathFlagRe = isPsCd ? PS_ABBREV_PATH_FLAG_RE : PS_FULL_PATH_FLAG_RE
        let cdTarget: string | undefined
        for (let i = 0; i < args.length; i += 1) {
          const tok = args[i]
          const psAssigned = pathAssignedRe.exec(tok)
          if (psAssigned) {
            cdTarget = psAssigned[1]
            break
          }
          if (pathFlagRe.test(tok) && i + 1 < args.length) {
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
        const nextCwds = new Set<string | null>()
        // 裸 `cd` / `cd -` / 含变量或替换切目录保守按家目录处理（工作树外）
        if (!cdTarget || cdTarget === '-' || /[$%`{]/.test(cdTarget)) {
          nextCwds.add(canonicalizePath(os.homedir()))
        } else {
          for (const cand of candidateCwds) {
            nextCwds.add(cand ? resolveShellTargetPath(cand, cdTarget, isWinCd || isPsCd) : null)
          }
        }
        const nextSeg = segments[segIdx + 1]
        const strictChain =
          nextSeg?.sepBefore === '&&' && !nextSeg.enterSubshell && !nextSeg.exitSubshell
        if (strictChain) {
          candidateCwds = nextCwds
        } else {
          for (const item of nextCwds) candidateCwds.add(item)
        }
        continue
      }

      if (!RM_COMMANDS.has(cmd)) continue
      const isWindowsCmd = cmd === 'del' || cmd === 'rmdir' || cmd === 'rd' || cmd === 'erase'
      const isPowerShellCmd = cmd === 'remove-item' || cmd === 'ri'
      const isPowerShellContext = toolName === 'powershell' || isPowerShellCmd
      const pathAssignedRe = isPowerShellContext ? PS_ABBREV_PATH_ASSIGNED_RE : PS_FULL_PATH_ASSIGNED_RE
      const pathFlagRe = isPowerShellContext ? PS_ABBREV_PATH_FLAG_RE : PS_FULL_PATH_FLAG_RE

      const targets: string[] = []
      let afterDoubleDash = false
      for (let i = 0; i < args.length; i += 1) {
        const token = args[i]
        if (!afterDoubleDash) {
          if (token === '--') {
            afterDoubleDash = true
            continue
          }
          // 处理 PowerShell `-Path=...` / `-LiteralPath:...`（以及 PowerShell 上下文中的 `-p` / `-lp` 缩写）与逗号数组
          const psPathAssigned = pathAssignedRe.exec(token)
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
          if (pathFlagRe.test(token) && i + 1 < args.length) {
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
        pushTargets(targets, token, isPowerShellContext)
      }
      if (targets.length === 0) continue

      // fail-closed：无法解析工作树根或任一候选工作目录（如符号链接循环）时一律拒绝删除
      if (!canonicalRoot || candidateCwds.size === 0) return targets[0]

      const treatBackslashAsSep = isWindowsCmd || isPowerShellContext
      for (const raw of targets) {
        const cleaned = raw.replace(/^['"]|['"]$/g, '')
        if (!cleaned) continue
        // 命令替换、花括号展开、通配符、环境变量或家目录展开：含动态/越界语法一律 fail-closed
        if (/[$*?~%`{]/.test(cleaned)) {
          if (
            cleaned.startsWith('/') ||
            cleaned.startsWith('~') ||
            cleaned.includes('$') ||
            cleaned.includes('%') ||
            cleaned.includes('`') ||
            cleaned.includes('{') ||
            cleaned.includes('..') ||
            /^[A-Za-z]:/.test(cleaned)
          ) {
            return cleaned
          }
          const staticPrefix = cleaned.split(/[*?]/)[0].replace(/[\\/]+$/, '')
          for (const effCwd of candidateCwds) {
            if (!effCwd) return cleaned
            const prefixTarget = resolveShellTargetPath(
              effCwd,
              staticPrefix || '.',
              treatBackslashAsSep
            )
            if (!prefixTarget || !isPathInsideRoot(canonicalRoot, prefixTarget)) return cleaned
          }
          continue
        }
        for (const effCwd of candidateCwds) {
          if (!effCwd) return cleaned
          const target = resolveShellTargetPath(effCwd, cleaned, treatBackslashAsSep)
          if (!target || !isPathInsideRoot(canonicalRoot, target)) return target ?? cleaned
        }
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
          const shellTool: 'bash' | 'powershell' = toolName === 'powershell' ? 'powershell' : 'bash'
          const flat = flattenCommand(command)
          const blockedGit = detectBlockedGitCommand(flat, 0, shellTool)
          if (blockedGit) {
            return block(blockedGit)
          }
          if (detectPipeToShell(shellTool === 'powershell' ? stripPowerShellBackticks(flat) : flat)) {
            return block(
              'Running downloaded content through a shell (curl | sh) is not allowed in a delegated task.'
            )
          }
          const escaping = escapingRmTarget(root, root, flat, 0, shellTool)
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
