/**
 * 会话模式与工具可用性策略（纯函数）
 *
 * 模式决定“允许哪些工具”，平台决定“工具在当前环境是否可用”；
 * 两者分开，避免模式逻辑被环境分支污染。
 */
import type { SessionMode } from './approval-policy.js'
import { isMcpToolName } from './mcp-types.js'

export interface ResolveModeToolsOptions {
  /** 判断动态工具（如 MCP 工具）是否声明了只读属性 */
  isReadOnlyTool?: (name: string) => boolean
  /** 存在 allowlist 时是否允许放行已连接的 MCP 工具（仍受模式只读规则约束） */
  allowMcpTools?: boolean
  /** 可选按工具名细粒度过滤 MCP 工具（例如多角色仅放行选定 MCP 服务器） */
  isAllowedMcpTool?: (name: string) => boolean
}

/**
 * 只读模式可用工具。
 * 联网工具只读地访问外部信息，不修改本地状态，因此只读与计划模式都允许使用。
 */
export const READ_ONLY_TOOLS = [
  'read',
  'grep',
  'find',
  'ls',
  'web_search',
  'fetch_content',
  'get_search_content',
  'source_check',
] as const

/** 只在 Plan 模式有效的工具；执行模式必须排除 */
export const PLAN_ONLY_TOOLS = ['submit_plan'] as const

/** Plan 模式工具集 */
export const PLAN_MODE_TOOLS = [...READ_ONLY_TOOLS, ...PLAN_ONLY_TOOLS] as const

/**
 * 模式白名单。
 * null 表示“所有已注册工具”，执行模式再排除 PLAN_ONLY_TOOLS。
 */
const MODE_ALLOWLIST: Record<SessionMode, readonly string[] | null> = {
  readonly: READ_ONLY_TOOLS,
  plan: PLAN_MODE_TOOLS,
  ask: null,
  auto: null,
}

const PLAN_ONLY_TOOLS_SET = new Set<string>(PLAN_ONLY_TOOLS)

/** 只在 Windows 上可用的 SDK 工具 */
const WINDOWS_ONLY_TOOLS = new Set(['powershell'])

export function isToolAvailableOnPlatform(
  name: string,
  platform: NodeJS.Platform
): boolean {
  if (WINDOWS_ONLY_TOOLS.has(name)) return platform === 'win32'
  return true
}

/**
 * 计算某个会话模式下实际激活的工具名。
 *
 * - readonly / plan：使用固定白名单，并放行显式声明 `readOnlyHint: true` 的 MCP 工具
 * - ask / auto：所有已注册工具（含全部 MCP 工具），减去 Plan-only 和当前平台不可用的工具
 * - `allowlist`（G2）：给定时再与它取交集；空数组表示一个工具都不激活；
 *   若 `options.allowMcpTools === true`，通过模式检查的 MCP 工具不受内置白名单裁剪
 *
 * 结果只取决于模式、注册表、平台、白名单与工具只读元信息，不受会话历史影响。
 */
export function resolveModeTools(
  mode: SessionMode,
  registered: readonly string[],
  platform: NodeJS.Platform = process.platform,
  allowlist?: readonly string[],
  options?: ResolveModeToolsOptions
): string[] {
  const available = registered.filter((name) => isToolAvailableOnPlatform(name, platform))
  const allow = MODE_ALLOWLIST[mode]
  const mcpFilter = (name: string): boolean =>
    options?.isAllowedMcpTool ? options.isAllowedMcpTool(name) : true
  const byMode = allow
    ? available.filter(
        (name) =>
          allow.includes(name) ||
          (isMcpToolName(name) && options?.isReadOnlyTool?.(name) === true && mcpFilter(name))
      )
    : available.filter(
        (name) => !PLAN_ONLY_TOOLS_SET.has(name) && (!isMcpToolName(name) || mcpFilter(name))
      )

  if (!allowlist) return byMode
  const allowed = new Set(allowlist)
  const allowMcp = options?.allowMcpTools === true
  return byMode.filter(
    (name) => allowed.has(name) || (allowMcp && isMcpToolName(name) && mcpFilter(name))
  )
}
