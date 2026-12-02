import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import {
  buildPreloadEventApi,
  buildPreloadInvokeApi,
  IPC_SEND_CHANNELS,
  type AgentStreamPayload,
  type CloudAttachmentUploadInputContract,
  type CloudClientOutgoingFrame,
  type CloudClientState,
  type CloudConfigInput,
  type CloudDeviceState,
  type CloudDocNameContract,
  type CloudEmbeddingSaveInputContract,
  type CloudKnowledgeAddNoteInputContract,
  type CloudKnowledgeUpdateInputContract,
  type CloudKnowledgeUploadInputContract,
  type CloudMcpTestInput,
  type CloudNotificationPrefsInputContract,
  type CloudPairInput,
  type CloudRoleOpenThreadContract,
  type CloudRoleSaveInputContract,
  type CloudRoleWizardTurnInputContract,
  type CloudScheduleCreateInputContract,
  type CloudScheduleUpdateInputContract,
  type CloudSessionHistoryInputContract,
  type CloudSkillsDeleteFileInput,
  type CloudSkillsImportZipInput,
  type CloudSkillsReadFileInput,
  type CloudSkillsSaveFileInput,
  type CloudSkillsSaveInput,
  type CloudToolApprovalActionContract,
  type CloudToolApprovalPolicyContract,
  type CloudVoiceSaveInputContract,
  type CloudWebSearchSaveInput,
  type ElectronAPIContract,
  type IpcInvokeChannel,
  type IpcInvokeContract,
  type McpServerSaveInput,
} from './ipc/contract.js'

function invoke<K extends IpcInvokeChannel>(
  channel: K,
  ...args: IpcInvokeContract[K]['args']
): Promise<IpcInvokeContract[K]['result']> {
  return ipcRenderer.invoke(channel, ...args) as Promise<IpcInvokeContract[K]['result']>
}

const invokeApi = buildPreloadInvokeApi((channel, ...args) => ipcRenderer.invoke(channel, ...args))
const eventApi = buildPreloadEventApi((channel, listener) => {
  const wrapped = (event: IpcRendererEvent, payload: unknown) => listener(event, payload)
  ipcRenderer.on(channel, wrapped)
  return () => {
    ipcRenderer.removeListener(channel, wrapped)
  }
})

/** 直连 Agent utilityProcess 的 MessagePort 接口（preload tsconfig 不含 DOM lib，独立声明最小形状） */
interface PreloadStreamPort {
  onmessage: ((event: { data: unknown }) => void) | null
  start?: () => void
  close?: () => void
}

const agentStreamCallbacks = new Set<(payload: AgentStreamPayload) => void>()
const agentStreamPorts = new Map<string, PreloadStreamPort>()

// 接收主进程转交的 Agent utilityProcess 直连流端口，高频 token 不再经主进程逐条中转
ipcRenderer.on('agent:stream-port', (event: IpcRendererEvent, meta: unknown) => {
  const ports = (event as IpcRendererEvent & { ports?: readonly PreloadStreamPort[] }).ports
  const port = ports?.[0]
  if (!port) return
  const record =
    meta && typeof meta === 'object' ? (meta as { workspaceDir?: unknown; portId?: unknown }) : {}
  const key =
    typeof record.workspaceDir === 'string' && record.workspaceDir
      ? record.workspaceDir
      : typeof record.portId === 'string' && record.portId
        ? record.portId
        : `port-${agentStreamPorts.size + 1}`

  const previous = agentStreamPorts.get(key)
  if (previous && previous !== port) {
    previous.onmessage = null
    try {
      previous.close?.()
    } catch {
      // 忽略陈旧端口关闭异常
    }
  }

  agentStreamPorts.set(key, port)
  port.onmessage = (msgEvent: { data: unknown }) => {
    const payload = msgEvent.data as AgentStreamPayload
    for (const callback of [...agentStreamCallbacks]) {
      try {
        callback(payload)
      } catch (error) {
        console.error('[Preload] Agent stream listener failed:', error)
      }
    }
  }
  port.start?.()
})

const electronAPI: ElectronAPIContract = {
  platform: process.platform,
  /** Windows / Linux 主窗口与辅助窗口启用原生 titleBarOverlay，渲染层不再重复绘制窗口按钮 */
  nativeTitleBarOverlay: process.platform !== 'darwin',

  ...invokeApi,
  ...eventApi,

  // 同时订阅直连 MessagePort 与主进程 agent:stream 兜底通道（测试与非端口回退路径继续可用）
  onAgentStream: (callback: (payload: AgentStreamPayload) => void) => {
    agentStreamCallbacks.add(callback)
    const offFallback = eventApi.onAgentStream(callback)
    return () => {
      agentStreamCallbacks.delete(callback)
      offFallback()
    }
  },

  // 剪贴板：pw-app:// 不是浏览器认可的可信来源，navigator.clipboard.writeText 会被拒绝。
  // sandbox preload 里没有 clipboard 模块，转给主进程写系统剪贴板并规范为字符串。
  writeClipboardText: (text: string) => invoke('clipboard:writeText', String(text ?? '')),

  // 强制收敛为布尔值，防止渲染层传入非布尔值触发协议歧义
  providersRefresh: (force?: boolean) => invoke('providers:refresh', force === true),

  // Electron 原生拖拽文件真实路径解析（仅 preload webUtils 可访问）
  getPathForFile: (file: File) => webUtils.getPathForFile(file),

  // 启动闸门：渲染层数据就绪后单向通知主进程放大窗口
  appBootReady: () => {
    ipcRenderer.send(IPC_SEND_CHANNELS.appBootReady)
  },

  // 云端通道显式契约绑定（与 IPC_INVOKE_CHANNELS / IPC_EVENT_CHANNELS 强对齐，
  // 同时满足静态预加载连线检查）
  cloudLinkStatus: () => invoke('cloud:linkStatus'),
  cloudTestConnection: (baseUrl: string) => invoke('cloud:testConnection', baseUrl),
  cloudPair: (input: CloudPairInput) => invoke('cloud:pair', input),
  cloudUnlink: () => invoke('cloud:unlink'),
  cloudReconnect: () => invoke('cloud:reconnect'),
  cloudRefreshWorkspaces: () => invoke('cloud:refreshWorkspaces'),
  cloudListWorkspaces: () => invoke('cloud:listWorkspaces'),
  cloudClientOpen: () => invoke('cloud:clientOpen'),
  cloudClientClose: () => invoke('cloud:clientClose'),
  cloudClientSend: (frame: CloudClientOutgoingFrame) => invoke('cloud:clientSend', frame),
  cloudClientState: () => invoke('cloud:clientState'),
  cloudGetConfig: () => invoke('cloud:getConfig'),
  cloudSaveConfig: (config: CloudConfigInput) => invoke('cloud:saveConfig', config),
  cloudFetchModels: (input: { providerId: string }) => invoke('cloud:fetchModels', input),
  cloudAuthorizationsRevoke: (id: string) => invoke('cloud:authorizations:revoke', id),
  cloudGetMemoryData: (roleId?: string) => invoke('cloud:getMemoryData', roleId),
  cloudAddMemory: (input: {
    kind?: string
    content: string
    tags?: string[]
    pinned?: boolean
    roleId?: string | null
    eventAt?: number | null
    expiresAt?: number | null
    salience?: number
  }) => invoke('cloud:addMemory', input),
  cloudUpdateMemory: (input: {
    id: string
    kind?: string
    content?: string
    tags?: string[]
    pinned?: boolean
    roleId?: string | null
    eventAt?: number | null
    expiresAt?: number | null
    salience?: number
  }) => invoke('cloud:updateMemory', input),
  cloudDeleteMemory: (id: string) => invoke('cloud:deleteMemory', id),
  cloudSaveDoc: (input: { name: CloudDocNameContract; content: string; roleId?: string }) =>
    invoke('cloud:saveDoc', input),
  cloudRunDream: (roleId?: string | null) => invoke('cloud:runDream', roleId),
  cloudMcpList: () => invoke('cloud:mcp:list'),
  cloudMcpSave: (input: McpServerSaveInput) => invoke('cloud:mcp:save', input),
  cloudMcpDelete: (id: string) => invoke('cloud:mcp:delete', id),
  cloudMcpTest: (payload: CloudMcpTestInput) => invoke('cloud:mcp:test', payload),
  cloudSkillsList: () => invoke('cloud:skills:list'),
  cloudSkillsGet: (id: string) => invoke('cloud:skills:get', id),
  cloudSkillsSave: (input: CloudSkillsSaveInput) => invoke('cloud:skills:save', input),
  cloudSkillsReadFile: (input: CloudSkillsReadFileInput) => invoke('cloud:skills:readFile', input),
  cloudSkillsSaveFile: (input: CloudSkillsSaveFileInput) => invoke('cloud:skills:saveFile', input),
  cloudSkillsDeleteFile: (input: CloudSkillsDeleteFileInput) =>
    invoke('cloud:skills:deleteFile', input),
  cloudSkillsImportZip: (input: CloudSkillsImportZipInput) =>
    invoke('cloud:skills:importZip', input),
  cloudSkillsDelete: (id: string) => invoke('cloud:skills:delete', id),
  cloudRuntimeRestart: () => invoke('cloud:runtime:restart'),
  cloudWebSearchGet: () => invoke('cloud:webSearch:get'),
  cloudWebSearchSave: (input: CloudWebSearchSaveInput) => invoke('cloud:webSearch:save', input),
  cloudSchedulesList: () => invoke('cloud:schedules:list'),
  cloudSchedulesCreate: (input: CloudScheduleCreateInputContract) =>
    invoke('cloud:schedules:create', input),
  cloudSchedulesUpdate: (input: CloudScheduleUpdateInputContract) =>
    invoke('cloud:schedules:update', input),
  cloudSchedulesDelete: (id: string) => invoke('cloud:schedules:delete', id),
  cloudSchedulesRunNow: (id: string) => invoke('cloud:schedules:runNow', id),
  cloudSchedulesRuns: (scheduleId?: string) => invoke('cloud:schedules:runs', scheduleId),
  cloudAttachmentsUpload: (input: CloudAttachmentUploadInputContract) =>
    invoke('cloud:attachments:upload', input),
  cloudAttachmentsDelete: (id: string) => invoke('cloud:attachments:delete', id),
  cloudAttachmentsOpen: (input: { id: string; filename?: string; allowDangerous?: boolean }) =>
    invoke('cloud:attachments:open', input),
  cloudAttachmentsReveal: (filePath: string) => invoke('cloud:attachments:reveal', filePath),
  cloudAttachmentsThumbnail: (id: string) => invoke('cloud:attachments:thumbnail', id),
  cloudKnowledgeList: () => invoke('cloud:knowledge:list'),
  cloudKnowledgeRead: (id: string) => invoke('cloud:knowledge:read', id),
  cloudKnowledgeUpdate: (input: CloudKnowledgeUpdateInputContract) =>
    invoke('cloud:knowledge:update', input),
  cloudKnowledgeAddNote: (input: CloudKnowledgeAddNoteInputContract) =>
    invoke('cloud:knowledge:addNote', input),
  cloudKnowledgeUpload: (input: CloudKnowledgeUploadInputContract) =>
    invoke('cloud:knowledge:upload', input),
  cloudKnowledgeDelete: (id: string) => invoke('cloud:knowledge:delete', id),
  cloudKnowledgeSearch: (input: { query: string; tag?: string; limit?: number }) =>
    invoke('cloud:knowledge:search', input),
  cloudApprovalsList: () => invoke('cloud:approvals:list'),
  cloudApprovalsRespond: (input: {
    requestId: string
    action: CloudToolApprovalActionContract
    reason?: string
  }) => invoke('cloud:approvals:respond', input),
  cloudApprovalsSetPolicy: (input: {
    toolName: string
    policy: CloudToolApprovalPolicyContract
  }) => invoke('cloud:approvals:setPolicy', input),
  cloudApprovalsDeletePolicy: (toolName: string) =>
    invoke('cloud:approvals:deletePolicy', toolName),
  cloudSubtasksList: (limit?: number) => invoke('cloud:subtasks:list', limit),
  cloudSubtasksGet: (runId: string) => invoke('cloud:subtasks:get', runId),
  cloudSubtasksCancel: (runId: string) => invoke('cloud:subtasks:cancel', runId),
  cloudSessionStatus: (roleId?: string) => invoke('cloud:session:status', roleId),
  cloudSessionHistory: (input?: CloudSessionHistoryInputContract) =>
    invoke('cloud:session:history', input),
  cloudSessionCompact: (roleId?: string) => invoke('cloud:session:compact', roleId),
  cloudSessionSetThinking: (level: string, roleId?: string) =>
    invoke('cloud:session:setThinking', level, roleId),
  cloudSessionExport: (language?: 'zh' | 'en', roleId?: string) =>
    invoke('cloud:session:export', language, roleId),
  cloudNotificationsGet: () => invoke('cloud:notifications:get'),
  cloudNotificationsSave: (prefs: CloudNotificationPrefsInputContract) =>
    invoke('cloud:notifications:save', prefs),
  cloudNotificationsDeleteSub: (id: string) => invoke('cloud:notifications:deleteSub', id),
  cloudNotificationsTest: (subscriptionId?: string) =>
    invoke('cloud:notifications:test', subscriptionId),
  cloudRolesList: (options?: { includeArchived?: boolean }) =>
    invoke('cloud:roles:list', options),
  cloudRolesCreate: (input: CloudRoleSaveInputContract) => invoke('cloud:roles:create', input),
  cloudRolesUpdate: (input: Partial<CloudRoleSaveInputContract> & { id: string }) =>
    invoke('cloud:roles:update', input),
  cloudRolesDelete: (input: { id: string; deleteMemories?: boolean }) =>
    invoke('cloud:roles:delete', input),
  cloudRolesWizardTurn: (input: CloudRoleWizardTurnInputContract) =>
    invoke('cloud:roles:wizard:turn', input),
  cloudRolesWizardReset: (wizardId: string) => invoke('cloud:roles:wizard:reset', wizardId),
  cloudRolesLivingStateGet: (roleId: string) => invoke('cloud:roles:livingState:get', roleId),
  cloudRolesLivingStateSave: (input: {
    roleId: string
    summary: string
    moodHint: string
    openThreads: CloudRoleOpenThreadContract[]
  }) => invoke('cloud:roles:livingState:save', input),
  cloudRolesDiaryList: (roleId: string, limit?: number) =>
    invoke('cloud:roles:diary:list', roleId, limit),
  cloudRolesDiarySave: (input: {
    roleId: string
    dateKey: string
    content: string
    mood?: string | null
  }) => invoke('cloud:roles:diary:save', input),
  cloudRolesDiaryDelete: (input: { roleId: string; entryId: string }) =>
    invoke('cloud:roles:diary:delete', input),
  cloudRolesProactiveLogs: (roleId: string, limit?: number) =>
    invoke('cloud:roles:proactiveLogs', roleId, limit),
  cloudRolesProactiveCheck: (roleId: string) => invoke('cloud:roles:proactiveCheck', roleId),
  cloudEmbeddingGet: () => invoke('cloud:embedding:get'),
  cloudEmbeddingSave: (input: CloudEmbeddingSaveInputContract) =>
    invoke('cloud:embedding:save', input),
  cloudEmbeddingWarmup: () => invoke('cloud:embedding:warmup'),
  cloudEmbeddingUnload: () => invoke('cloud:embedding:unload'),
  cloudVoiceGet: () => invoke('cloud:voice:get'),
  cloudVoiceSave: (input: CloudVoiceSaveInputContract) => invoke('cloud:voice:save', input),
  cloudVoiceTranscribe: (attachmentId: string, force?: boolean) =>
    invoke('cloud:voice:transcribe', attachmentId, force),
  cloudVoiceTts: (input: { text: string; roleId?: string; voiceId?: string; speed?: number }) =>
    invoke('cloud:voice:tts', input),
  cloudAttachmentsAudioUrl: (id: string) => invoke('cloud:attachments:audioUrl', id),
  cloudRolesReactionsList: (roleId: string) => invoke('cloud:roles:reactions:list', roleId),
  cloudRolesReactionsToggle: (input: {
    roleId: string
    messageId: string
    reactionKey: string
  }) => invoke('cloud:roles:reactions:toggle', input),
  onCloudState: (callback: (state: CloudDeviceState) => void) => {
    const listener = (_event: IpcRendererEvent, state: CloudDeviceState) => callback(state)
    ipcRenderer.on('cloud:state', listener)
    return () => {
      ipcRenderer.removeListener('cloud:state', listener)
    }
  },
  onCloudClientFrame: (callback: (frame: unknown) => void) => {
    const listener = (_event: IpcRendererEvent, frame: unknown) => callback(frame)
    ipcRenderer.on('cloud:client-frame', listener)
    return () => {
      ipcRenderer.removeListener('cloud:client-frame', listener)
    }
  },
  onCloudClientState: (callback: (state: CloudClientState) => void) => {
    const listener = (_event: IpcRendererEvent, state: CloudClientState) => callback(state)
    ipcRenderer.on('cloud:client-state', listener)
    return () => {
      ipcRenderer.removeListener('cloud:client-state', listener)
    }
  },
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)
