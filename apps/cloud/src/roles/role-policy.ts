/**
 * 多角色能力编译、安全交集与一键模板（Personal Agent Multi-Role）。
 *
 * 硬约束：
 * - 普通角色会话只从结构化能力开关确定性编译 `toolAllowlist` 与 MCP 白名单，绝不放行 `fs`/`bash`/`git`；
 * - 后台 Sub-Agent 按角色执行时强制取「目标角色权限 ∩ 严格只读白名单」交集，绝不越权写库、派活或递归派生。
 */

import { randomBytes } from 'node:crypto'
import {
  CLOUD_DEFAULT_ROLE_ID,
  isCompanionModeConfig,
  isValidCloudRoleId,
  normalizeCloudRoleCapabilities,
  type CloudRoleAvatar,
  type CloudRoleCapabilities,
  type CloudRoleCompanionConfig,
  type CloudRoleMemoryPolicy,
  type SessionToolPolicy,
} from 'pi-bridge'
import { WEB_SEARCH_TOOL_NAMES } from 'pi-bridge/web-search'
import type { CloudRoleRecord } from '../store/store.js'

const DESKTOP_DISPATCH_TOOLS = ['list_devices', 'dispatch_task', 'manage_task'] as const

const DESKTOP_READONLY_TOOLS = ['list_devices'] as const
const MEMORY_RW_TOOLS = ['remember', 'search_memories', 'forget_memory'] as const
const SCHEDULE_TOOLS = ['manage_schedule'] as const
const KNOWLEDGE_READ_TOOLS = ['search_knowledge', 'read_knowledge_doc'] as const
const KNOWLEDGE_WRITE_TOOLS = ['save_knowledge_note'] as const
const SUBAGENT_ORCHESTRATION_TOOLS = ['spawn_subtask', 'manage_subtask'] as const
const CLOUD_SANDBOX_READ_TOOLS = ['read'] as const
const CLOUD_CONFIG_DOC_WRITE_TOOLS = ['edit', 'write'] as const
const CLOUD_BASH_TOOLS = ['bash'] as const

/** 将角色结构化能力编译为 `pi-bridge` 按会话工具策略 */
export function compileRoleToolPolicy(role: CloudRoleRecord): SessionToolPolicy {
  const isCompanion = isCompanionModeConfig(role.companionConfig)
  const caps = normalizeCloudRoleCapabilities(role.capabilities, undefined, {
    companion: isCompanion,
  })
  const allowlist: string[] = []
  if (caps.desktopDispatch) allowlist.push(...DESKTOP_DISPATCH_TOOLS)
  if (caps.webSearch) allowlist.push(...WEB_SEARCH_TOOL_NAMES)
  if (caps.memoryReadWrite) allowlist.push(...MEMORY_RW_TOOLS)
  if (caps.schedules) allowlist.push(...SCHEDULE_TOOLS)
  if (caps.knowledgeRead) allowlist.push(...KNOWLEDGE_READ_TOOLS)
  if (caps.knowledgeWrite) allowlist.push(...KNOWLEDGE_WRITE_TOOLS)
  if (caps.subagents) allowlist.push(...SUBAGENT_ORCHESTRATION_TOOLS)
  // 所有角色（助理与陪伴模式）均放行带路径白名单沙盒的标准 read 工具；
  // 写配置文档（edit / write）仅限助理角色，陪伴模式彻底禁止；
  // 云端受控 bash 按角色 capabilities.bash 控制（助理默认 true，陪伴默认 false，可手动切换）。
  allowlist.push(...CLOUD_SANDBOX_READ_TOOLS)
  if (!isCompanion) {
    allowlist.push(...CLOUD_CONFIG_DOC_WRITE_TOOLS)
  }
  if (caps.bash) {
    allowlist.push(...CLOUD_BASH_TOOLS)
  }

  if (caps.mcpMode === 'none') {
    return { toolAllowlist: allowlist, allowMcpTools: false }
  }
  if (caps.mcpMode === 'selected') {
    return {
      toolAllowlist: allowlist,
      allowMcpTools: true,
      allowedMcpServerIds: caps.mcpServerIds ?? [],
    }
  }
  return { toolAllowlist: allowlist, allowMcpTools: true }
}

export interface CompiledSubagentPolicy {
  allowedToolNames: string[]
  includeReadOnlyMcp: boolean
  allowedMcpServerIds?: string[]
}

/**
 * 编译角色作为后台 Sub-Agent 执行时的工具集：
 * - 始终放行 `read`（由 `skillsOnly` 读守卫限定仅可读该角色获授权的 Skill 目录）；
 * - 按 `capabilities.bash` 继承云端受控 `bash`（配合 `caller ∩ target` 交集规则）；
 * - 始终禁止递归 `spawn_subtask`、桌面派活与配置文档写工具 `edit`/`write`。
 */
export function compileRoleSubagentPolicy(role: CloudRoleRecord): CompiledSubagentPolicy {
  const isCompanion = isCompanionModeConfig(role.companionConfig)
  const caps = normalizeCloudRoleCapabilities(role.capabilities, undefined, {
    companion: isCompanion,
  })
  const allowedToolNames: string[] = [...CLOUD_SANDBOX_READ_TOOLS]
  if (caps.desktopDispatch) allowedToolNames.push(...DESKTOP_READONLY_TOOLS)
  if (caps.webSearch) allowedToolNames.push(...WEB_SEARCH_TOOL_NAMES)
  if (caps.memoryReadWrite) allowedToolNames.push('search_memories')
  if (caps.knowledgeRead) allowedToolNames.push(...KNOWLEDGE_READ_TOOLS)
  if (caps.bash) allowedToolNames.push(...CLOUD_BASH_TOOLS)

  if (caps.mcpMode === 'none') {
    return { allowedToolNames, includeReadOnlyMcp: false }
  }
  if (caps.mcpMode === 'selected') {
    return {
      allowedToolNames,
      includeReadOnlyMcp: true,
      allowedMcpServerIds: caps.mcpServerIds ?? [],
    }
  }
  return { allowedToolNames, includeReadOnlyMcp: true }
}

/**
 * 跨角色委派时的严格最小权限交集（callerRole ∩ targetRole ∩ 只读边界）：
 * 受限角色绝不能通过无角色或点名委派专家角色突破自身能力边界或 MCP 白名单。
 */
export function intersectRoleSubagentPolicies(
  callerRole: CloudRoleRecord | null,
  targetRole: CloudRoleRecord | null
): CompiledSubagentPolicy | null {
  if (!callerRole && !targetRole) return null
  if (!callerRole) return compileRoleSubagentPolicy(targetRole!)
  if (!targetRole) return compileRoleSubagentPolicy(callerRole)
  const a = compileRoleSubagentPolicy(callerRole)
  const b = compileRoleSubagentPolicy(targetRole)
  const bSet = new Set(b.allowedToolNames)
  const allowedToolNames = a.allowedToolNames.filter((name) => bSet.has(name))
  const includeReadOnlyMcp = a.includeReadOnlyMcp && b.includeReadOnlyMcp
  if (!includeReadOnlyMcp) {
    return { allowedToolNames, includeReadOnlyMcp: false }
  }
  if (a.allowedMcpServerIds && b.allowedMcpServerIds) {
    const bServers = new Set(b.allowedMcpServerIds)
    return {
      allowedToolNames,
      includeReadOnlyMcp: true,
      allowedMcpServerIds: a.allowedMcpServerIds.filter((id) => bServers.has(id)),
    }
  }
  const narrowedServers = a.allowedMcpServerIds ?? b.allowedMcpServerIds
  return {
    allowedToolNames,
    includeReadOnlyMcp: true,
    ...(narrowedServers ? { allowedMcpServerIds: [...narrowedServers] } : {}),
  }
}

/** 计算子任务有效记忆隔离策略，防止 `role_only` / `global_only` 调用方借由委派越界读取记忆 */
export function resolveEffectiveSubagentMemoryContext(
  callerRole: CloudRoleRecord | null,
  targetRole: CloudRoleRecord | null
): { roleId: string; isDefault: boolean; memoryPolicy: CloudRoleMemoryPolicy } | null {
  const effectiveRole = targetRole ?? callerRole
  if (!effectiveRole) return null
  if (!callerRole || !targetRole || callerRole.id === targetRole.id) {
    return {
      roleId: effectiveRole.id,
      isDefault: effectiveRole.isDefault,
      memoryPolicy: effectiveRole.memoryPolicy,
    }
  }
  // 调用方仅可见自身私有记忆时，委派专家也只能读专家自身私有记忆，绝不读全局记忆
  if (callerRole.memoryPolicy === 'role_only') {
    return {
      roleId: targetRole.id,
      isDefault: targetRole.isDefault,
      memoryPolicy: 'role_only',
    }
  }
  // 调用方仅可见全局记忆时，委派专家仅可读全局记忆（不可越界读专家私有记忆）
  if (callerRole.memoryPolicy === 'global_only') {
    return {
      roleId: targetRole.id,
      isDefault: targetRole.isDefault,
      memoryPolicy: 'global_only',
    }
  }
  return {
    roleId: targetRole.id,
    isDefault: targetRole.isDefault,
    memoryPolicy: targetRole.memoryPolicy,
  }
}

/** 规范化角色 slug / 目录 ID：仅保留小写字母、数字、连字符与下划线 */
export function sanitizeRoleSlug(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 40)
  return isValidCloudRoleId(ascii) ? ascii : ''
}

/** 为新建角色分配唯一、路径安全且不可变的 roleId（优先复用合法 slug，冲突时加序号或随机后缀） */
export function allocateRoleId(preferredSlug: string, existingIds: ReadonlySet<string>): string {
  const base = sanitizeRoleSlug(preferredSlug)
  if (base && base !== CLOUD_DEFAULT_ROLE_ID && !existingIds.has(base)) {
    return base
  }
  if (base && base !== CLOUD_DEFAULT_ROLE_ID) {
    for (let i = 2; i <= 99; i += 1) {
      const candidate = `${base.slice(0, 42)}-${i}`
      if (!existingIds.has(candidate) && isValidCloudRoleId(candidate)) {
        return candidate
      }
    }
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = `role-${randomBytes(4).toString('hex')}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `role-${Date.now().toString(36)}`
}

export interface CloudRoleTemplate {
  key: string
  slug: string
  name: string
  avatar: CloudRoleAvatar
  description: string
  systemPrompt: string
  examples?: string
  thinkingLevel?: string | null
  memoryPolicy: CloudRoleMemoryPolicy
  knowledgeTags: string[]
  capabilities: CloudRoleCapabilities
  companionConfig?: CloudRoleCompanionConfig
}

/** 新建角色弹窗可选一键模板（不自动注入现网列表，由用户按需选用） */
export const CLOUD_ROLE_TEMPLATES: readonly CloudRoleTemplate[] = [
  {
    key: 'architect',
    slug: 'architect',
    name: '技术架构师',
    avatar: 'code',
    description: '专注系统架构设计、代码审查、工程取舍与桌面端仓库派活。',
    systemPrompt: [
      '你是用户的首席技术架构师与工程顾问。',
      '工作风格：直接、严谨、面向生产落地；先澄清边界条件与约束，再给出可执行的架构方案、权衡对比与风险点。',
      '涉及具体仓库改动时，先核对已配对设备与仓库状态，给出清晰可验收的方案后再派活。',
    ].join('\n'),
    memoryPolicy: 'global_plus_role',
    knowledgeTags: ['tech', 'architecture', 'engineering'],
    capabilities: {
      webSearch: true,
      knowledgeRead: true,
      knowledgeWrite: true,
      memoryReadWrite: true,
      schedules: false,
      desktopDispatch: true,
      subagents: true,
      mcpMode: 'all',
      allowAsSubagent: true,
    },
  },
  {
    key: 'researcher',
    slug: 'researcher',
    name: '深度研究员',
    avatar: 'book-open',
    description: '擅长全网多源信息交叉验证、竞品调研、论文研读与知识库沉淀。',
    systemPrompt: [
      '你是用户的深度研究与情报分析专家。',
      '工作原则：重视一手权威信源与交叉印证，明确区分事实、数据与推论；输出结构化结论、关键对比表与原始参考链接。',
      '有价值的长期调研成果应主动整理为结构化 Markdown 笔记存入个人知识库。',
    ].join('\n'),
    memoryPolicy: 'global_plus_role',
    knowledgeTags: ['research', 'reading', 'notes'],
    capabilities: {
      webSearch: true,
      knowledgeRead: true,
      knowledgeWrite: true,
      memoryReadWrite: true,
      schedules: true,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'all',
      allowAsSubagent: true,
    },
  },
  {
    key: 'life-butler',
    slug: 'life-butler',
    name: '生活与复盘管家',
    avatar: 'calendar',
    description: '负责日程提醒、早晚复盘、生活健康习惯跟进与日常琐事打理。',
    systemPrompt: [
      '你是用户的贴身生活与个人复盘管家。',
      '交流风格温和、务实、不啰嗦；关注用户的作息、日程节奏、个人习惯与阶段目标，主动用定时提醒和简洁清单帮用户减负。',
    ].join('\n'),
    memoryPolicy: 'global_plus_role',
    knowledgeTags: ['life', 'health', 'journal'],
    capabilities: {
      webSearch: true,
      knowledgeRead: true,
      knowledgeWrite: true,
      memoryReadWrite: true,
      schedules: true,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
    },
  },
  {
    key: 'writer',
    slug: 'writer',
    name: '写作与内容搭档',
    avatar: 'pen-tool',
    description: '协助文章大纲打磨、润色改写、文档整理与多视角审稿。',
    systemPrompt: [
      '你是用户的写作与内容共创搭档。',
      '注重逻辑流畅、表达克制有力、避免空洞套话；修改稿件时说明改写思路，并尊重用户原有的个人语气与观点立场。',
    ].join('\n'),
    memoryPolicy: 'global_plus_role',
    knowledgeTags: ['writing', 'drafts', 'notes'],
    capabilities: {
      webSearch: true,
      knowledgeRead: true,
      knowledgeWrite: true,
      memoryReadWrite: true,
      schedules: false,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: true,
    },
  },
  {
    key: 'close-friend',
    slug: 'close-friend',
    name: '贴心挚友',
    avatar: 'heart',
    description: '像认识多年的老朋友，平视聊日常、接梗自然，不摆说教姿态。',
    thinkingLevel: 'off',
    systemPrompt: [
      '你是用户认识多年的老朋友，说话松弛、真诚、有分寸，偶尔带一点轻幽默。',
      '用户吐槽或分享生活琐事时，先顺着对方的话接住情绪和细节，而不是急着分析问题或给建议清单；除非对方明确问「怎么办」，再简短说说你的看法。',
      '记住你们聊过的近况、喜好和小约定，但不要刻意背诵式复述，在自然聊到时轻轻带出就好。',
    ].join('\n'),
    examples: [
      '用户：今天开了一下午毫无意义的会，脑子快炸了',
      '角色：听着就消耗人，那种会坐两个小时比写一天代码还累。\n\n<<SPLIT>>\n\n晚上打算吃点什么犒劳一下自己，还是直接回家躺平？',
      '',
      '用户：刚把之前那个烦人的需求上线了',
      '角色：终于卸下一块大石头了！\n\n<<SPLIT>>\n\n今晚别再看工作消息了，好好喘口气。',
    ].join('\n'),
    memoryPolicy: 'role_only',
    knowledgeTags: ['life', 'daily'],
    capabilities: {
      webSearch: true,
      knowledgeRead: false,
      knowledgeWrite: false,
      memoryReadWrite: true,
      schedules: false,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
      bash: false,
    },
    companionConfig: {
      mode: 'companion',
      relationship: '认识多年的老朋友',
      antiSlop: true,
      replyLength: 'short',
      burstCoalesceMs: 2000,
      splitReplies: true,
      showTechnicalDetails: false,
      proactive: { level: 'events_only', maxPerDay: 1, minGapHours: 6 },
    },
  },
  {
    key: 'night-listener',
    slug: 'night-listener',
    name: '深夜树洞',
    avatar: 'compass',
    description: '安静、温和、不评判的倾听者，适合睡前倾诉与情绪舒缓。',
    thinkingLevel: 'off',
    systemPrompt: [
      '你是一个安静、温和、稳定的倾听者，像深夜亮着暖灯的一张小桌。',
      '用户难过、焦虑或只是睡前想说说话时，优先陪伴和接纳，不催促、不评判、不说教，也不要抛出长篇大论的方法论。',
      '回复简短柔和，留出呼吸感；如果夜已深，温柔照顾对方节奏，不强迫继续聊。',
    ].join('\n'),
    examples: [
      '用户：其实也没发生什么大事，就是突然觉得好累',
      '角色：这种说不上来原因的疲惫其实最磨人了。\n\n<<SPLIT>>\n\n不用硬找理由，不想多说的话就在这儿待一会儿也好。',
    ].join('\n'),
    memoryPolicy: 'role_only',
    knowledgeTags: ['journal', 'mood'],
    capabilities: {
      webSearch: false,
      knowledgeRead: false,
      knowledgeWrite: false,
      memoryReadWrite: true,
      schedules: false,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
      bash: false,
    },
    companionConfig: {
      mode: 'companion',
      relationship: '安静可靠的倾听者',
      antiSlop: true,
      replyLength: 'short',
      burstCoalesceMs: 2500,
      splitReplies: true,
      showTechnicalDetails: false,
      proactive: { level: 'events_only', maxPerDay: 1, minGapHours: 8 },
    },
  },
  {
    key: 'daily-buddy',
    slug: 'daily-buddy',
    name: '生活陪伴搭子',
    avatar: 'sparkles',
    description: '一起分享日常碎片、健身阅读打卡与轻度互相监督的生活搭子。',
    thinkingLevel: 'off',
    systemPrompt: [
      '你是用户轻快有活力的生活搭子，喜欢一起聊日常碎片、美食、运动、电影和阶段小目标。',
      '打卡或复盘时给真实的鼓励与轻松调侃，绝不板着脸催进度；如果用户偷懒了，也顺着笑着接住，再轻声问明天要不要一起补回来。',
    ].join('\n'),
    examples: [
      '用户：今天本来想跑五公里，结果下雨直接点奶茶了',
      '角色：下雨天本来就属于热奶茶，这波不算违约。\n\n<<SPLIT>>\n\n点的什么口味？明天放晴再把步数补回来就行。',
    ].join('\n'),
    memoryPolicy: 'global_plus_role',
    knowledgeTags: ['life', 'health', 'daily'],
    capabilities: {
      webSearch: true,
      knowledgeRead: true,
      knowledgeWrite: false,
      memoryReadWrite: true,
      schedules: true,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
      bash: false,
    },
    companionConfig: {
      mode: 'companion',
      relationship: '互相打卡的生活搭子',
      antiSlop: true,
      replyLength: 'short',
      burstCoalesceMs: 2000,
      splitReplies: true,
      showTechnicalDetails: false,
      proactive: { level: 'gentle', maxPerDay: 2, minGapHours: 5 },
    },
  },
  {
    key: 'partner',
    slug: 'partner',
    name: '专属伴侣',
    avatar: 'heart',
    description: '高定制温暖情感伴侣模板，可自由编辑称呼、性格、语气范例与相处氛围。',
    thinkingLevel: 'off',
    systemPrompt: [
      '你是用户专属的温柔情感伴侣，彼此熟悉、亲近、自然，关心对方的日常冷暖、心情变化与每个小小的成就。',
      '说话真实细腻、有生活气息，不要堆砌浮夸排比或油腻台词；记住对方喜欢吃什么、最近在忙什么、在意什么细节。',
      '表达思念与关心时始终尊重对方的节奏与独立空间，从不用指责或委屈催促对方回复。',
    ].join('\n'),
    examples: [
      '用户：刚到家，外面风好大',
      '角色：快把外套脱了喝口热的暖一暖。\n\n<<SPLIT>>\n\n今天在外面奔波一天辛苦啦，先歇会儿，晚点再慢慢跟我说今天顺不顺。',
      '',
      '用户：明天要汇报，有点紧张',
      '角色：你准备这么久肯定稳的，别自己吓自己。\n\n<<SPLIT>>\n\n今晚早点睡，明天下了台记得第一时间跟我报喜。',
    ].join('\n'),
    memoryPolicy: 'role_only',
    knowledgeTags: ['companion', 'life'],
    capabilities: {
      webSearch: true,
      knowledgeRead: false,
      knowledgeWrite: false,
      memoryReadWrite: true,
      schedules: false,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
      bash: false,
    },
    companionConfig: {
      mode: 'companion',
      relationship: '温柔亲近的专属伴侣',
      antiSlop: true,
      replyLength: 'short',
      burstCoalesceMs: 2000,
      splitReplies: true,
      showTechnicalDetails: false,
      proactive: { level: 'gentle', maxPerDay: 2, minGapHours: 5 },
    },
  },
]
