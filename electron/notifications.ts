/**
 * 桌面通知路由（AF-06）
 *
 * 只在应用不在前台时通知；每个事件类型单独开关，缺省全部开启。
 * 退出过程一律不通知：退出时我们会主动 `abort()` 在跑的会话，那会走 ``error`` 分支 ——
 * 用户刚点了退出却收到一条「错误」系统通知属于自伤型误报，而且窗口已拆、点开无处可去。
 */

export type NotificationKind = 'approval' | 'complete' | 'error'

export interface NotificationPrefs {
  enabled: boolean
  approval: boolean
  complete: boolean
  error: boolean
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  enabled: true,
  approval: true,
  complete: true,
  error: true,
}

export function normalizeNotificationPrefs(input: unknown): NotificationPrefs {
  const source = (input ?? {}) as Record<string, unknown>
  const result = { ...DEFAULT_NOTIFICATION_PREFS }
  for (const key of ['enabled', 'approval', 'complete', 'error'] as const) {
    if (typeof source[key] === 'boolean') result[key] = source[key] as boolean
  }
  return result
}

export interface NotificationCopy {
  approval: string
  complete: string
  error: string
}

/**
 * 通知文案的唯一来源。
 */
export function notificationCopy(language: string | undefined): NotificationCopy {
  const zh = (language ?? 'zh') !== 'en'
  return zh
    ? {
        approval: '需要审批',
        complete: '会话已完成',
        error: '会话运行失败'
      }
    : {
        approval: 'Approval required',
        complete: 'Session finished',
        error: 'Session failed'
      }
}

/**
 * 通知里只放一行短摘要：完整命令可能带密钥，锁屏上不该出现全文。
 * 本地与云端共用，保证两边的截断长度一致。
 */
export function notificationSummary(text: string): string {
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length > 120 ? `${single.slice(0, 117)}…` : single
}

export interface SessionNotification {
  kind: NotificationKind
  /** 通知目标视图；缺省为本地工作区会话，`'cloud'` 点击后切到云端视图 */
  target?: 'cloud'
  /** 云端多角色目标角色 ID（点击通知后切换对应角色） */
  roleId?: string
  /** 本地工作区会话的目录 */
  workspaceDir: string | null
  sessionId: string
  title: string
  body: string
}

export interface CloudNotificationTrackers {
  taskStatuses: Map<string, string>
  subagentStatuses: Map<string, string>
  /** 角色 ID → 展示名称（仅缓存非默认角色用于原生通知标题 `[角色名]` 前缀） */
  roleNames?: Map<string, string>
  /** 最近一次由工单/子任务触发完成类通知的时间戳，避免紧随其后的主会话摘要重复弹通知 */
  lastStructuredCompleteAt?: number
}

function syncRoleNameCache(trackers: CloudNotificationTrackers, rawRoles: unknown): void {
  if (!Array.isArray(rawRoles)) return
  if (!trackers.roleNames) trackers.roleNames = new Map<string, string>()
  trackers.roleNames.clear()
  for (const item of rawRoles) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    const isDefault = Boolean(rec.isDefault) || id === 'default'
    if (id && name && !isDefault) {
      trackers.roleNames.set(id, name)
    }
  }
}

function roleTitlePrefix(trackers: CloudNotificationTrackers, roleId?: string): string {
  if (!roleId || roleId === 'default') return ''
  const name = trackers.roleNames?.get(roleId)
  return name ? `[${name}] ` : ''
}

/**
 * 从云端 `/client/ws` 下行帧中提取桌面原生系统通知（仅响应增量 `event` 帧，`snapshot` 仅同步基线不弹通知）。
 */
export function extractCloudFrameNotification(
  frame: unknown,
  trackers: CloudNotificationTrackers,
  language: string | undefined,
  now = Date.now()
): SessionNotification | null {
  if (!frame || typeof frame !== 'object') return null
  const record = frame as Record<string, unknown>
  const zh = (language ?? 'zh') !== 'en'

  if (record.type === 'snapshot' && record.snapshot && typeof record.snapshot === 'object') {
    const snap = record.snapshot as Record<string, unknown>
    trackers.taskStatuses.clear()
    trackers.subagentStatuses.clear()
    syncRoleNameCache(trackers, snap.roles)
    if (Array.isArray(snap.tasks)) {
      for (const item of snap.tasks) {
        if (item && typeof item === 'object') {
          const id = String((item as Record<string, unknown>).id ?? '')
          const status = String((item as Record<string, unknown>).status ?? '')
          if (id && status) trackers.taskStatuses.set(id, status)
        }
      }
    }
    if (Array.isArray(snap.subagentRuns)) {
      for (const item of snap.subagentRuns) {
        if (item && typeof item === 'object') {
          const id = String((item as Record<string, unknown>).id ?? '')
          const status = String((item as Record<string, unknown>).status ?? '')
          if (id && status) trackers.subagentStatuses.set(id, status)
        }
      }
    }
    return null
  }

  if (record.type !== 'event' || !record.event || typeof record.event !== 'object') {
    return null
  }
  const event = record.event as Record<string, unknown>

  if (event.type === 'roles_updated') {
    syncRoleNameCache(trackers, event.roles)
    return null
  }

  if (event.type === 'approval_request' && event.approval && typeof event.approval === 'object') {
    const req = event.approval as Record<string, unknown>
    const serverName = typeof req.serverName === 'string' ? req.serverName.trim() : ''
    const tool =
      (typeof req.rawToolName === 'string' && req.rawToolName.trim()) ||
      (typeof req.toolName === 'string' ? req.toolName.trim() : '')
    const summary = typeof req.summary === 'string' ? req.summary.trim() : ''
    const roleId = typeof req.roleId === 'string' && req.roleId.trim() ? req.roleId.trim() : undefined
    const rolePrefix = roleTitlePrefix(trackers, roleId)
    const prefix = serverName ? `${serverName} · ${tool}` : tool
    const body = summary ? `${prefix}：${summary}` : prefix || (zh ? '需要你的确认' : 'Action requires confirmation')
    return {
      kind: 'approval',
      target: 'cloud',
      ...(roleId ? { roleId } : {}),
      workspaceDir: null,
      sessionId: 'cloud',
      title: zh ? `Pi Cloud · ${rolePrefix}需要确认操作` : `Pi Cloud · ${rolePrefix}Approval required`,
      body: notificationSummary(body),
    }
  }

  if (event.type === 'subagent_run' && event.run && typeof event.run === 'object') {
    const run = event.run as Record<string, unknown>
    const id = String(run.id ?? '')
    const status = String(run.status ?? '')
    if (!id || !status) return null
    const prev = trackers.subagentStatuses.get(id)
    trackers.subagentStatuses.set(id, status)
    if (trackers.subagentStatuses.size > 200) {
      const firstKey = trackers.subagentStatuses.keys().next().value
      if (firstKey) trackers.subagentStatuses.delete(firstKey)
    }
    if (prev === status || (status !== 'completed' && status !== 'failed')) return null
    const roleId =
      (typeof run.callerRoleId === 'string' && run.callerRoleId.trim()) ||
      (typeof run.targetRoleId === 'string' && run.targetRoleId.trim()) ||
      undefined
    const targetName = typeof run.targetRoleName === 'string' && run.targetRoleName.trim()
      ? `[${run.targetRoleName.trim()}] `
      : roleTitlePrefix(trackers, roleId)
    const titleText = String(run.title ?? id)
    const detail =
      status === 'completed'
        ? (typeof run.summary === 'string' && run.summary.trim()) || titleText
        : (typeof run.error === 'string' && run.error.trim()) || titleText
    if (status === 'completed') trackers.lastStructuredCompleteAt = now
    return {
      kind: status === 'completed' ? 'complete' : 'error',
      target: 'cloud',
      ...(roleId ? { roleId } : {}),
      workspaceDir: null,
      sessionId: 'cloud:subtasks',
      title:
        status === 'completed'
          ? zh
            ? `Pi Cloud · ${targetName}后台调研已完成`
            : `Pi Cloud · ${targetName}Background research finished`
          : zh
            ? `Pi Cloud · ${targetName}后台调研未完成`
            : `Pi Cloud · ${targetName}Background research failed`,
      body: notificationSummary(`${titleText} · ${detail}`),
    }
  }

  if (event.type === 'task' && event.task && typeof event.task === 'object') {
    const task = event.task as Record<string, unknown>
    const id = String(task.id ?? '')
    const status = String(task.status ?? '')
    if (!id || !status) return null
    const prev = trackers.taskStatuses.get(id)
    trackers.taskStatuses.set(id, status)
    if (trackers.taskStatuses.size > 200) {
      const firstKey = trackers.taskStatuses.keys().next().value
      if (firstKey) trackers.taskStatuses.delete(firstKey)
    }
    if (prev === status) return null
    if (status !== 'waiting_human' && status !== 'done' && status !== 'failed') return null
    const roleId =
      typeof task.roleId === 'string' && task.roleId.trim() ? task.roleId.trim() : undefined
    const rolePrefix = roleTitlePrefix(trackers, roleId)
    const spec = task.spec && typeof task.spec === 'object' ? (task.spec as Record<string, unknown>) : {}
    const taskTitle = String(spec.title ?? id)
    if (status === 'done') trackers.lastStructuredCompleteAt = now
    return {
      kind: status === 'waiting_human' ? 'approval' : status === 'done' ? 'complete' : 'error',
      target: 'cloud',
      ...(roleId ? { roleId } : {}),
      workspaceDir: null,
      sessionId: 'cloud',
      title:
        status === 'waiting_human'
          ? zh
            ? `Pi Cloud · ${rolePrefix}工单等待你的决定`
            : `Pi Cloud · ${rolePrefix}Task awaiting decision`
          : status === 'done'
            ? zh
              ? `Pi Cloud · ${rolePrefix}工单已完成`
              : `Pi Cloud · ${rolePrefix}Task completed`
            : zh
              ? `Pi Cloud · ${rolePrefix}工单执行失败`
              : `Pi Cloud · ${rolePrefix}Task failed`,
      body: notificationSummary(`${id} · ${taskTitle}`),
    }
  }

  if (event.type === 'message_end') {
    const messageId = String(event.messageId ?? '')
    const text = String(event.text ?? '').trim()
    if (!text || messageId.startsWith('u-')) return null
    // 刚由子任务或工单发出过完成通知后的 10 秒内跳过紧随的汇总回复，避免连弹两次系统通知
    if (trackers.lastStructuredCompleteAt && now - trackers.lastStructuredCompleteAt < 10_000) {
      return null
    }
    const roleId =
      typeof event.roleId === 'string' && event.roleId.trim() ? event.roleId.trim() : undefined
    const rolePrefix = roleTitlePrefix(trackers, roleId)
    return {
      kind: 'complete',
      target: 'cloud',
      ...(roleId ? { roleId } : {}),
      workspaceDir: null,
      sessionId: 'cloud',
      title: zh ? `Pi Cloud · ${rolePrefix}收到新回复` : `Pi Cloud · ${rolePrefix}New reply`,
      body: notificationSummary(text),
    }
  }

  return null
}

export class NotificationRouter {
  constructor(
    private readonly deliver: (payload: {
      title: string
      body: string
      target?: 'cloud'
      roleId?: string
      workspaceDir: string | null
      sessionId: string
    }) => void,
    private readonly getPrefs: () => unknown,
    private readonly isAppFocused: () => boolean,
    private readonly log?: {
      info: (message: string) => void
      warn: (message: string) => void
    },
    /** 退出中探测：关闭流程一启动就不再投递任何系统通知 */
    private readonly isQuitting?: () => boolean
  ) {}

  /** 前台不打扰；退出中不打扰；按事件类型开关过滤。返回是否真的发出了通知 */
  notify(event: SessionNotification): boolean {
    // 先判退出：退出时我们会 abort 在跑的会话，不拦就会把自伤 abort 弹成「错误」通知
    if (this.isQuitting?.()) {
      this.log?.info(`[Notifications] skipped "${event.kind}": app is quitting`)
      return false
    }
    if (this.isAppFocused()) {
      this.log?.info(`[Notifications] skipped "${event.kind}": app is focused`)
      return false
    }
    const prefs = normalizeNotificationPrefs(this.getPrefs())
    if (!prefs.enabled) {
      this.log?.info(`[Notifications] skipped "${event.kind}": notifications disabled`)
      return false
    }
    if (!prefs[event.kind]) {
      this.log?.info(`[Notifications] skipped "${event.kind}": event type disabled`)
      return false
    }
    try {
      this.deliver({
        title: event.title,
        body: event.body,
        ...(event.target ? { target: event.target } : {}),
        ...(event.roleId ? { roleId: event.roleId } : {}),
        workspaceDir: event.workspaceDir,
        sessionId: event.sessionId
      })
      this.log?.info(`[Notifications] delivered "${event.kind}"`)
      return true
    } catch (error) {
      this.log?.warn(`[Notifications] failed to show "${event.kind}": ${String(error)}`)
      return false
    }
  }
}
