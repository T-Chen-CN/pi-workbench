/** AgentManager 的公开类型 */

import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import type { CredentialStore, ModelsStore } from '@earendil-works/pi-ai'
import type {
  ApprovalDecision,
  ApprovalRequestPayload,
} from './approval-policy.js'
import type { StructuredPlan } from './plan.js'
import type { DocumentReadHook } from './read-with-documents.js'
import type { ModelOverrides } from './provider-presets.js'
import type { McpServerConfig } from './mcp-types.js'

export interface AgentLogger {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
}

/** 可展示的工具步骤 */
export type AgentTracePart =
  | { type: 'text'; id: string; text: string }
  | {
      type: 'thinking'
      id: string
      text: string
      redacted?: boolean
      durationMs?: number
    }
  | {
      type: 'tool'
      id: string
      toolCallId: string
      toolName: string
      argsSummary: string
      status: 'running' | 'success' | 'error'
      isError?: boolean
      durationMs?: number
      resultPreview?: string
      filePath?: string
      /** 嵌套调用（子 Agent）的父级工具调用 */
      parentToolCallId?: string
    }
  | {
      /** 上下文压缩点：作为 part 参与时间线排序，位置跟随压缩发生的先后 */
      type: 'compaction'
      id: string
      /** 对应 JSONL compaction entry id；实时与重载后共用同一锚点 */
      entryId?: string
      timestamp: number
      tokensBefore?: number
    }

/** 主进程归一化后的流式事件；文本、思考和工具共用同一条有序通道 */
export type AgentTraceEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'thinking_redacted' }
  | {
      type: 'tool_start'
      toolCallId: string
      toolName: string
      argsSummary: string
      startedAt: number
      /** 嵌套调用（子 Agent）的父级工具调用（R-16） */
      parentToolCallId?: string
    }
  | {
      type: 'tool_update'
      toolCallId: string
      resultPreview?: string
      parentToolCallId?: string
    }
  | {
      type: 'tool_end'
      toolCallId: string
      toolName: string
      status: 'success' | 'error'
      durationMs?: number
      resultPreview?: string
      filePath?: string
      parentToolCallId?: string
    }
  | {
      type: 'retry_start'
      attempt: number
      maxAttempts: number
      delayMs: number
      message?: string
    }
  | { type: 'retry_end'; success: boolean }
  | { type: 'compaction_start'; reason: 'manual' | 'threshold' | 'overflow' }
  | {
      type: 'compaction_end'
      reason: 'manual' | 'threshold' | 'overflow'
      tokensBefore?: number
      error?: string
      /** 压缩被取消或失败重试被放弃时置位：前端不画分隔线 */
      aborted?: boolean
      willRetry?: boolean
      /** 已落盘的 compaction entry id 与时间戳；重载后据此对齐分隔线 */
      entryId?: string
      timestamp?: number
    }
  | { type: 'plan_submitted'; plan: StructuredPlan }
  | { type: 'plan_updated'; plan: StructuredPlan }


/**
 * 内置扩展的装载开关。
 *
 * 缺省全开（与历史行为一致）。工单会话必须关掉 worktree：它用的是实例级
 * `workspaceDir`，而工单会话 cwd 是另一个仓库的工作树，留着会让 Agent 拿到
 * 指向错误 coordinator 的 `switch_worktree`。
 */
export interface AgentExtensionToggles {
  approval?: boolean
  plan?: boolean
  worktree?: boolean
}

/** 压缩前钩子收到的摘要；只传规模与原因，不复制整份历史 */
export interface SessionBeforeCompactInfo {
  reason: 'manual' | 'threshold' | 'overflow'
  tokensBefore?: number
  /** 压缩前分支条目数（`branchEntries.length`） */
  entryCount: number
  willRetry: boolean
}

/** 按会话覆写工具与 MCP 可用策略（例如云端多角色按能力开关裁剪工具） */
export interface SessionToolPolicy {
  toolAllowlist?: readonly string[]
  allowMcpTools?: boolean
  /** 当 allowMcpTools 为 true 且提供该数组时，仅放行所属 serverId 在列表内的 MCP 工具 */
  allowedMcpServerIds?: readonly string[]
}

export interface AgentConfig {
  workspaceDir: string
  /** Agent 数据目录（默认为 {workspace}/.pi-workbench/agent） */
  agentDir?: string
  /**
   * 供应商预设时代的模型选择。密钥不在这里（走 `credentials`），
   * `overrides` 是当前 provider 下按模型存的下调值，写进 models.json。
   */
  apiConfig: {
    providerId: string
    modelId: string
    overrides?: Record<string, ModelOverrides>
  }
  /** 凭证存储（pi-ai `CredentialStore`）；缺省时退化为只读环境变量 */
  credentials?: CredentialStore
  /** 目录缓存（SDK 格式）；缺省时 SDK 用内存缓存 */
  modelsStore?: ModelsStore
  /** 是否允许启动后联网刷新模型目录（pi.dev）；缺省 false */
  allowModelNetwork?: boolean
  /** 日志出口；主进程注入 agent.log，未注入时退回 console */
  logger?: AgentLogger
  /** 模型生成会话标题后回调（主进程转发给渲染层） */
  onSessionTitle?: (sessionId: string, title: string) => void
  /** 新会话的默认权限档位；只在创建会话运行时读取一次，之后会话自行持有权限 */
  getDefaultPermissionLevel?: () => unknown
  /** 应用语言；用于固定文案（如纯图片会话的标题），缺省按中文 */
  getLanguage?: () => 'zh' | 'en'
  /** 请求用户审批；未提供时按拒绝处理（fail-closed） */
  requestApproval?: (request: ApprovalRequestPayload) => Promise<ApprovalDecision>
  /** 会话当前绑定的工作树根；未提供时使用 workspaceDir */
  resolveSessionRoot?: (sessionId: string) => string | undefined
  /** 会话独立的 JSONL 落盘目录（例如云端各角色的 `roles/<roleId>/sessions/`）；缺省使用 `agentDir/sessions` */
  resolveSessionDir?: (sessionId: string) => string | undefined
  /**
   * 文档内容抽取（主进程实现）。`read` 工具遇到 pdf / docx / xlsx / pptx 等
   * 扩展名时回调它；返回 `null` 表示不是文档，交回内置 read 按文本处理。
   */
  readDocument?: DocumentReadHook
  /** 会话是否属于当前工作区（用于 listAll 结果过滤） */
  isSessionOfWorkspace?: (sessionId: string, headerCwd: string) => boolean
  /** 内置联网扩展（pi-web-access）的加载路径；缺省表示不加载 */
  webAccessExtensionPaths?: string[]
  /** 额外扫描的原生 Skill 目录路径（透传至 Pi SDK DefaultResourceLoader.additionalSkillPaths） */
  additionalSkillPaths?: string[]
  /** 按会话 ID 过滤加载的原生 Skill（例如按角色模式过滤工程类技能） */
  resolveSessionSkillsFilter?: (
    sessionId: string
  ) => ((skill: { name: string; filePath: string; baseDir: string }) => boolean) | undefined
  /** 当前联网配置版本；变化时新会话会重新加载扩展以读取新配置 */
  getWebAccessConfigVersion?: () => string
  /** 注入给 Agent 的工作树上下文（每轮追加为隐藏的 custom message） */
  getWorktreeContext?: (sessionId: string) => string | Promise<string>
  /** Agent 通过 switch_worktree 请求切换；主进程负责创建/绑定并返回新根 */
  onWorktreeSwitch?: (
    sessionId: string,
    target: string,
    base?: string
  ) => Promise<{
    success: boolean
    root?: string
    branch?: string
    sharedWith?: number
    error?: string
  }>
  /** 切换在轮次边界生效后回调 */
  onSessionRootChanged?: (sessionId: string, root: string) => void
  /**
   * 追加扩展工厂，在内置扩展之后按序注册（G1）。
   * 宿主用它注入守卫 / 自定义工具；不要在这里重复内置扩展。
   */
  extensionFactories?: ExtensionFactory[]
  /** 按会话 ID 动态追加扩展工厂（例如云端各角色绑定独立 roleId 上下文，避免共享可变状态） */
  getSessionExtensionFactories?: (sessionId: string) => ExtensionFactory[]
  /** 内置扩展开关；缺省全开 */
  builtinExtensions?: AgentExtensionToggles
  /**
   * 工具白名单（G2）：与模式白名单取交集，缺省不裁剪。
   * 注意 SDK 语义——白名单会顶掉默认四件套，工单会话必须写全
   * （`read` / `ls` / `grep` / `find` / `edit` / `write` / `bash`）。
   */
  toolAllowlist?: string[]
  /** 按会话 ID 覆写工具白名单与 MCP 放行策略（未返回或返回 undefined 时回退全局 toolAllowlist / allowMcpTools） */
  resolveSessionToolPolicy?: (sessionId: string) => SessionToolPolicy | undefined
  /**
   * 一轮真正结束（`agent_settled`，排队已空）时回调。
   * 事件唤醒产生的轮次没有 `chat()` 调用，宿主要靠它复位「正在回复」。
   */
  onAgentSettled?: (sessionId: string) => void
  /** 压缩前钩子（P1 记忆抽取用；P0 只留接口，不消费） */
  onSessionBeforeCompact?: (sessionId: string, event: SessionBeforeCompactInfo) => void
  /** 静态 MCP 服务器列表（若同时提供 getMcpServers，则以 getMcpServers 返回值为准） */
  mcpServers?: McpServerConfig[]
  /** 动态加载 MCP 服务器列表 */
  getMcpServers?: () => McpServerConfig[] | Promise<McpServerConfig[]>
  /** 配置 toolAllowlist 时是否放行已连接的 MCP 工具（缺省：已发现 MCP 工具时为 true） */
  allowMcpTools?: boolean
  /** MCP stdio 子进程 PID 登记回调（接入主进程 child-registry，返回注销函数） */
  onMcpChildPid?: (pid: number, kill: () => void) => () => void
  /** MCP 工具文本输出脱敏钩子 */
  mcpOutputRedactor?: (text: string) => string
  /** MCP stdio 服务器未指定 cwd 时的默认工作目录（缺省为 workspaceDir） */
  mcpCwd?: string
  /** 可选自定义基础系统提示词（传入时替换 Pi SDK 默认编码助手基础提示词，供云端个人助理瘦身使用） */
  systemPrompt?: string
}

export interface SessionSummary {
  id: string
  title: string
  messageCount: number
  createdAt: number
  updatedAt: number
}

/** 模型能力提示（R-06）：容量来自用户设置，maxTokens 由档位与 catalog 收敛 */
export interface ModelCapabilityInfo {
  id: string
  available: boolean
  contextWindow: number
  maxTokens: number | null
  /** 生效值来源：catalog=目录真值，user=用户下调，clamped=被上下文/目录夹取 */
  maxTokensSource?: 'catalog' | 'user' | 'clamped'
  reasoning: boolean | null
  vision: boolean
  thinkingLevels: string[]
}

/** Pi 提示模板（R-13），通过 `/name` 在对话中展开 */
export interface PromptTemplateInfo {
  name: string
  description: string
  argumentHint?: string
  scope: 'user' | 'project' | 'temporary'
}

/** Pi 技能（R-13），通过 `/skill:name` 调用 */
export interface SkillInfo {
  name: string
  description: string
  scope: 'user' | 'project' | 'temporary'
  disableModelInvocation: boolean
}

export interface SessionOpenResult {
  success: boolean
  session?: SessionSummary
  history?: AgentMessage[]
  error?: string
}

/** 同一条用户消息下的可切换回复（R-03） */
export interface ConversationBranchOption {
  entryId: string
  preview: string
}

export interface ConversationBranchGroup {
  /** 该轮用户消息的时间戳，与历史消息的 timestamp 对应 */
  userTimestamp: number
  /** 该轮用户消息在 JSONL 中的持久化 entryId（优先匹配锚点，不受时钟漂移影响） */
  userEntryId?: string
  activeIndex: number
  branches: ConversationBranchOption[]
}

export interface AgentMessage {
  /** 对应 JSONL 会话记录中的持久化 entryId（用户消息为 user entryId，助手轮次为首条 assistant entryId） */
  entryId?: string
  role: 'user' | 'assistant'
  content: string
  parts?: AgentTracePart[]
  /** 历史/实时统一的轮次 token 与费用累计（从 JSONL assistant usage 聚合还原） */
  usage?: AgentUsage
  /** 用户消息附带的图片（R-08），用于历史恢复时展示 */
  images?: Array<{ data: string; mimeType: string }>
  /**
   * 用户消息随行的引用与附件（从会话记录里的上下文块解析而来）。
   * 老记录没有块，或者块来自 v1 格式且无法安全还原时缺省。
   */
  context?: MessageContext
  timestamp: number
}

/** 引用块：划词引用 / 选区快照（正文内联） */
export interface MessageContextQuote {
  /** 来源标题：「对话引用」或文件名 */
  label?: string
  /** 来源文件路径；对话引用没有路径 */
  path?: string
  startLine?: number
  endLine?: number
  content: string
}

/** 文件附件：只交路径与元信息，内容由 Agent 自己读 */
export interface MessageContextFile {
  path: string
  name?: string
  size?: number
  mime?: string
  mtime?: number
  /** 位于工作区之外 */
  external?: boolean
}

/** 一条用户消息随行的附件 / 引用 */
export interface MessageContext {
  quotes: MessageContextQuote[]
  files: MessageContextFile[]
}

export interface FileEdit {
  path: string
  oldContent: string
  newContent: string
  /** 触发该修改的工具调用；用于在工具步骤里打开对应 Diff */
  toolCallId?: string
}

/** 工具结果元数据（R-20）；完整内容按需从会话消息中读取 */
export interface ToolResultMeta {
  toolName: string
  /** text：可分段读取；image：仅含图片结果 */
  kind: 'text' | 'image'
  chars: number
  bytes: number
  lines: number
  imageCount: number
}

export interface AgentUsage {
  input: number
  output: number
  /** 本轮花在思考上的输出 token（output 的子集） */
  reasoning: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  /** 供应商回报的累计费用（可能为 0） */
  cost: number
}

export interface AgentChatResult {
  success: boolean
  response?: string
  error?: string
  /** 前置手动压缩失败导致本轮未发送即终止 */
  compactionFailed?: boolean
  /** 可本地化的错误码；渲染层优先用它生成文案，error 作为日志兑底 */
  errorCode?: 'output-truncated' | 'empty-response'
  /** 本轮生效的输出上限（errorCode 为截断类时提供） */
  outputLimit?: number
  /** Agent 在本轮对话中修改过的文件（用于 Diff 展示） */
  edits?: FileEdit[]
  /** 本轮模型调用的 token 用量 */
  usage?: AgentUsage
  /** 本轮 Plan 模式新提交的结构化计划（R-04） */
  plan?: StructuredPlan
}

export interface AgentChatOptions {
  /** 接收流式文本增量（兼容只关心文本的调用方） */
  onTextDelta?: (delta: string) => void
  /** 接收归一化的文本 / 思考 / 工具事件；与 onTextDelta 可同时使用 */
  onTrace?: (event: AgentTraceEvent) => void
  /** 图像附件（base64，不含 data: 前缀） */
  images?: Array<{ data: string; mimeType: string }>
}

