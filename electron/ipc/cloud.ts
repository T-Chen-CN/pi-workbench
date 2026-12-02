/**
 * 云端连接 IPC（配对 / 解绑 / 状态 / 工作区刷新 / 桌面控制面代理）。
 *
 * 所有云端通道一律经 `handleTypedIpc` 注册，使 `IPC_INVOKE_SCHEMAS` 全部运行时 Zod 校验生效；
 * 全部代理 `fetch()` 强制 `redirect: 'error'` + `normalizeBaseUrl(link.baseUrl)` 二次校验并验证
 * `content-type: application/json`，防止反向代理重定向泄密或 HTML 200 误判成功。
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { shell } from 'electron'
import type { McpServerStatus, McpToolInfo } from 'pi-bridge'
import { handleTypedIpc } from './register.js'
import type {
  CloudAttachmentItemContract,
  CloudCatalogModel,
  CloudConfigResult,
  CloudDocItemContract,
  CloudDreamItemContract,
  CloudEmbeddingStatusContract,
  CloudKnowledgeDocItemContract,
  CloudKnowledgeSearchHitContract,
  CloudMemoryItemContract,
  CloudMessageReactionContract,
  CloudNotificationConfigContract,
  CloudNotificationPrefsContract,
  CloudNotificationTestResultContract,
  CloudPendingApprovalContract,
  CloudProactiveLogContract,
  CloudPushSubscriptionItemContract,
  CloudRoleDetailContract,
  CloudRoleDiaryContract,
  CloudRoleLivingStateContract,
  CloudRoleTemplateContract,
  CloudScheduleItemContract,
  CloudScheduleRunItemContract,
  CloudSessionStatusContract,
  CloudSkillDetail,
  CloudSkillRuntimeStatus,
  CloudSkillSummary,
  CloudSubagentRunItemContract,
  CloudToolApprovalPolicyItemContract,
  CloudVoiceConfigViewContract,
} from './contract.js'
import {
  cloudSkillIdInputSchema,
  cloudSkillRelPathInputSchema,
  mcpServerIdInputSchema,
  parseIpcInput,
} from './schemas.js'
import { getAppDir } from '../app-paths.js'
import { getCoordinator } from '../worktree-coordinator.js'
import {
  canonicalizePath,
  isPathInsideRoot,
  isTrustedWorkspacePath,
  normalizeForComparison,
} from '../workspace-trust.js'
import { activeProviderConfig } from '../providers-service.js'
import { resolveEffectiveMcpServers } from '../mcp-store.js'
import {
  currentWebSearchConfigVersion,
  webAccessExtensionPaths,
} from './web-search.js'
import {
  clearCloudLink,
  normalizeBaseUrl,
  readCloudLink,
  readCloudToken,
  saveCloudLink,
  toLinkView,
} from '../cloud/link-store.js'
import { clearWorkspaceInventoryCache, describeWorkspaces } from '../cloud/inventory.js'
import { DeviceAgent, type DeviceLinkState } from '../cloud/device-agent.js'
import { CloudClientBridge, type CloudClientState } from '../cloud/client-link.js'
import {
  MAX_ATTACHMENT_OPEN_BYTES,
  MAX_ATTACHMENT_THUMB_BYTES,
  createCloudHttpProxy,
  detectHighRiskAttachmentExt,
  extractInspectableTextPreview,
  isJsonContentType,
} from './cloud-http.js'

export interface CloudIpcContext {
  logger: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error: (...args: unknown[]) => void
  }
  /** 已登记的工作区路径（workspaceStore.list()） */
  listWorkspacePaths: () => string[]
  /** 状态变化推给渲染层（托盘 / 云端页角标） */
  onStateChange: (state: DeviceLinkState) => void
  /** 客户端通道的帧与状态推给云端页 */
  onClientFrame: (frame: unknown) => void
  onClientState: (state: CloudClientState) => void
}

let deviceAgent: DeviceAgent | null = null
let clientBridge: CloudClientBridge | null = null

/** 渲染层只能发这几种客户端帧；其余一律拒绝，避免把主进程当代理 */
const CLIENT_FRAME_TYPES = new Set([
  'say',
  'retry',
  'edit_resend',
  'confirm_plan',
  'stop_reply',
  'stop_task',
  'close_unit',
  'mark_read',
  'task_message',
  'approval_response',
  'cancel_subtask',
  'ack',
  'ping',
])

function ensureClientBridge(context: CloudIpcContext): CloudClientBridge {
  if (clientBridge) return clientBridge
  clientBridge = new CloudClientBridge({
    logger: context.logger,
    onFrame: (frame) => context.onClientFrame(frame),
    onState: (state) => context.onClientState(state),
  })
  return clientBridge
}

async function ensureAgent(context: CloudIpcContext): Promise<DeviceAgent> {
  if (deviceAgent) return deviceAgent
  deviceAgent = new DeviceAgent({
    logger: context.logger,
    dataDir: `${getAppDir()}/data/cloud`,
    getWorkspaces: async () => describeWorkspaces(context.listWorkspacePaths()),
    isAllowedWorkspace: async (workspacePath: string) => {
      if (isTrustedWorkspacePath(workspacePath)) return true
      const target = canonicalizePath(workspacePath)
      if (!target) return false
      const normalized = normalizeForComparison(target)
      const registered = context.listWorkspacePaths()
      if (
        registered.some((item) => {
          const canonical = canonicalizePath(item)
          return canonical !== null && normalizeForComparison(canonical) === normalized
        })
      ) {
        return true
      }
      // Monorepo 子目录工作区上报给云端的是其 Git toplevel；必须按同一解析结果核验，否则合法子目录仓库派活必拒
      const described = await describeWorkspaces(registered)
      return described.some((ws) => {
        if (!ws.isGit) return false
        const canonical = canonicalizePath(ws.path)
        return canonical !== null && normalizeForComparison(canonical) === normalized
      })
    },
    getApiConfig: async () => {
      // 设备端只上报 provider / 模型 / 指纹，从不把 Key 或片段发给云端（A5）
      const active = await activeProviderConfig()
      if (!active.ok) return null
      return {
        providerId: active.providerId,
        modelId: active.modelId,
        ...(active.overrides ? { overrides: active.overrides } : {}),
        fingerprint: active.fingerprint,
      }
    },
    getCoordinator: async (repoPath: string) => {
      const coordinator = await getCoordinator(repoPath)
      if (!coordinator) return null
      return {
        bind: (
          sessionId: string,
          target: string,
          base?: string,
          activeSessionId?: string | null,
          options?: { skipDepsInstall?: boolean }
        ) => coordinator.bind(sessionId, target, base, activeSessionId, options),
        getSessionBinding: (sessionId: string) => coordinator.getSessionBinding(sessionId),
        hasBinding: (sessionId: string) => coordinator.hasBinding(sessionId),
        release: (sessionId: string) => coordinator.release(sessionId),
      }
    },
    getMcpServers: (workspacePath: string, worktreePath: string) =>
      resolveEffectiveMcpServers(workspacePath, { cwdOverride: worktreePath }),
    getWebAccessConfig: () => ({
      extensionPaths: webAccessExtensionPaths(),
      version: currentWebSearchConfigVersion(),
    }),
    onStateChange: (state) => context.onStateChange(state),
  })
  return deviceAgent
}

/** 启动时若有配对记录就自动拉起设备通道与桌面控制面通道（失败只记日志，不影响应用启动） */
export async function startCloudDeviceAgentIfLinked(context: CloudIpcContext): Promise<void> {
  const link = readCloudLink()
  if (!link) return
  const agent = await ensureAgent(context)
  void agent.start().catch((error) => {
    context.logger.warn('[Cloud] device agent failed to start:', error)
  })
  // 同步打开桌面控制面 WS，确保用户尚未点开云端页时托盘角标与原生桌面通知仍能即时生效
  ensureClientBridge(context).open()
}

/** 系统代理开关变更后热重连已建立的云端 WS 连接 */
export function reconnectCloudForProxyChange(): void {
  if (!readCloudLink()) return
  if (deviceAgent) {
    void deviceAgent.reconnect().catch(() => undefined)
  }
  clientBridge?.reconnectForProxyChange()
}

/** 退出前并行把在跑的工单标 interrupted + flush 队列并中止在途执行器，最后关闭连接 */
export async function shutdownCloudDeviceAgent(): Promise<void> {
  clientBridge?.close()
  clientBridge = null
  if (!deviceAgent) return
  const agent = deviceAgent
  deviceAgent = null
  await agent.shutdown(1_000).catch(() => undefined)
}

export function registerCloudIpc(context: CloudIpcContext): void {
  const {
    cloudRequest,
    cloudBinaryUpload,
    fetchCloudAttachmentBinary,
    getAttachmentThumb,
    setAttachmentThumb,
    deleteAttachmentThumb,
    clearAttachmentThumbCache,
  } = createCloudHttpProxy()

  handleTypedIpc('cloud:linkStatus', async () => {
    const link = readCloudLink()
    const state = deviceAgent?.getState()
    return {
      success: true,
      link: toLinkView(link),
      state: state ?? { status: link ? 'offline' : 'unlinked', pending: 0 },
      dataDir: `${getAppDir()}/data/cloud`,
    }
  })

  /** 配对前连通性探测（F-05）：校验地址协议后拉取 `/v1/health` 返回版本与延迟 */
  handleTypedIpc('cloud:testConnection', async (_event, rawBaseUrl) => {
    const baseUrl = normalizeBaseUrl(String(rawBaseUrl ?? ''))
    if (!baseUrl) {
      return { success: false, error: 'Cloud address must start with http:// or https://' }
    }
    const startedAt = Date.now()
    try {
      const response = await fetch(`${baseUrl}/v1/health`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      })
      const latencyMs = Math.max(1, Date.now() - startedAt)
      if (!response.ok) {
        return { success: false, error: `HTTP ${response.status}` }
      }
      if (!isJsonContentType(response)) {
        return { success: false, error: 'Target URL did not return Pi Cloud JSON health response' }
      }
      const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null
      if (!parsed || parsed.ok !== true) {
        return { success: false, error: 'Target URL is not a valid Pi Cloud server' }
      }
      return {
        success: true,
        version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
        ready: Boolean(parsed.ready),
        latencyMs,
      }
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? `Cannot reach ${baseUrl}: ${error.message}` : 'Cannot reach cloud',
      }
    }
  })

  /** 配对：云端返回 deviceId + token，本机加密落盘后立刻连接 */
  handleTypedIpc('cloud:pair', async (_event, input) => {
    const baseUrl = normalizeBaseUrl(input.baseUrl)
    const code = input.code.trim()
    const deviceName = input.deviceName?.trim() || 'Pi Workbench'
    if (!baseUrl) return { success: false, error: 'Cloud address is required' }
    if (!/^\d{6}$/.test(code)) return { success: false, error: 'The pairing code is 6 digits' }

    try {
      const workspaces = await describeWorkspaces(context.listWorkspacePaths())
      let response: Response
      try {
        response = await fetch(`${baseUrl}/v1/pair`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            code,
            deviceName,
            platform: process.platform,
            workspaces,
          }),
          signal: AbortSignal.timeout(10_000),
        })
      } catch (error) {
        return {
          success: false,
          error:
            error instanceof Error
              ? `Cannot reach ${baseUrl}: ${error.message}`
              : 'Cannot reach the cloud',
        }
      }
      if (!response.ok) {
        // 云端刻意不区分「码错 / 过期 / 被用过」
        return {
          success: false,
          error:
            response.status === 429
              ? 'Too many attempts. Wait a few minutes and try again.'
              : 'The pairing code is invalid or expired.',
        }
      }
      if (!isJsonContentType(response)) {
        return { success: false, error: 'The cloud returned a non-JSON pairing response' }
      }
      const payload = (await response.json().catch(() => null)) as {
        deviceId?: string
        token?: string
        clientToken?: string
      } | null
      if (!payload || !payload.deviceId || !payload.token) {
        return { success: false, error: 'The cloud returned an unexpected pairing response' }
      }

      await saveCloudLink({
        baseUrl,
        deviceId: payload.deviceId,
        deviceName,
        token: payload.token,
        ...(payload.clientToken ? { clientToken: payload.clientToken } : {}),
      })
      clearAttachmentThumbCache()
      // 重新配对时先停掉旧实例并清空句柄，避免旧 WS 泄漏或旧执行器向新云端继续回传事件
      if (deviceAgent) {
        const previous = deviceAgent
        deviceAgent = null
        await previous.stop().catch(() => undefined)
      }
      const agent = await ensureAgent(context)
      await agent.start()
      // 换了 token：客户端通道必须重连并用新凭据打开
      clientBridge?.close()
      clientBridge = null
      ensureClientBridge(context).open()
      return { success: true, link: toLinkView(readCloudLink()), state: agent.getState() }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })

  handleTypedIpc('cloud:unlink', async () => {
    clientBridge?.close()
    clientBridge = null
    clearAttachmentThumbCache()
    const link = readCloudLink()
    const agent = deviceAgent
    // 必须置空并无条件停止 deviceAgent：即使磁盘凭据已损毁也不能留下仍在运行的旧执行器或 WS
    deviceAgent = null
    if (agent) await agent.unlink().catch(() => undefined)
    await clearCloudLink()
    // 尽力通知云端吊销（服务端已支持设备用自身 Bearer Token 自吊销并踢线）
    if (link) {
      try {
        const baseUrl = normalizeBaseUrl(link.baseUrl)
        const token = readCloudToken(link)
        if (baseUrl && token) {
          const response = await fetch(
            `${baseUrl}/v1/devices/${encodeURIComponent(link.deviceId)}`,
            {
              method: 'DELETE',
              redirect: 'error',
              headers: { authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(8_000),
            }
          )
          if (!response.ok) {
            context.logger.warn(`[Cloud] revoke returned HTTP ${response.status}`)
          }
        }
      } catch (error) {
        context.logger.warn('[Cloud] failed to revoke the device on the cloud:', error)
      }
    }
    return { success: true }
  })

  handleTypedIpc('cloud:reconnect', async () => {
    if (!readCloudLink()) return { success: false, error: 'This device is not paired' }
    const agent = await ensureAgent(context)
    await agent.reconnect()
    return { success: true, state: agent.getState() }
  })

  handleTypedIpc('cloud:refreshWorkspaces', async () => {
    if (!deviceAgent) return { success: false, error: 'Not linked' }
    // 先清 10s 盘点缓存，refreshWorkspaces() 触发单次 git 扫描并回填缓存，随后 describeWorkspaces() 直接命中缓存不再重复起 git
    clearWorkspaceInventoryCache()
    await deviceAgent.refreshWorkspaces()
    return { success: true, workspaces: await describeWorkspaces(context.listWorkspacePaths()) }
  })

  /** 云端页：打开客户端通道（未配对时返回失败，由页面引导去配对） */
  handleTypedIpc('cloud:clientOpen', async () => {
    const bridge = ensureClientBridge(context)
    return { success: true, state: bridge.open() }
  })

  handleTypedIpc('cloud:clientClose', async () => {
    clientBridge?.close()
    return { success: true }
  })

  handleTypedIpc('cloud:clientSend', async (_event, frame) => {
    const bridge = ensureClientBridge(context)
    const type = String(frame?.type ?? '')
    if (!CLIENT_FRAME_TYPES.has(type)) {
      return { success: false, error: `Unsupported frame type: ${type}` }
    }
    return bridge.send(frame as never)
  })

  /** 云端配置：桌面端通过主进程代理（渲染层不直接打云端，避免 CORS 与凭据外泄） */
  handleTypedIpc('cloud:getConfig', async () => {
    const res = await cloudRequest('GET', '/v1/cloud-config', undefined, 10_000)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, config: res.data as unknown as CloudConfigResult['config'] }
  })

  handleTypedIpc('cloud:saveConfig', async (_event, config) => {
    const res = await cloudRequest('PUT', '/v1/cloud-config', config ?? {}, 15_000)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      result: res.data as {
        ok?: boolean
        apiKeyMasked?: string
        reusedCredential?: boolean
        takesEffect?: string
        warning?: string
      },
    }
  })

  handleTypedIpc('cloud:authorizations:revoke', async (_event, id) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('DELETE', `/v1/authorizations/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  /** 云端页：代拉供应商模型清单（走云端 /v1/cloud-config/catalog） */
  handleTypedIpc('cloud:fetchModels', async (_event, input) => {
    const providerId =
      input && typeof input === 'object' && typeof input.providerId === 'string'
        ? input.providerId.trim()
        : ''
    if (!providerId) return { success: false, error: 'providerId is required', models: [], catalog: [] }
    const res = await cloudRequest(
      'GET',
      `/v1/cloud-config/catalog?providerId=${encodeURIComponent(providerId)}`,
      undefined,
      20_000
    )
    if (!res.ok) return { success: false, error: res.error, models: [], catalog: [] }
    const rawModels = res.data.models as
      | Array<
          | string
          | {
              id?: string
              name?: string
              contextWindow?: number
              maxTokens?: number
              reasoning?: boolean
              vision?: boolean
            }
        >
      | undefined
    const catalog: CloudCatalogModel[] = Array.isArray(rawModels)
      ? rawModels
          .map((entry) =>
            typeof entry === 'string'
              ? { id: entry }
              : {
                  id: String(entry?.id ?? ''),
                  name: typeof entry?.name === 'string' ? entry.name : undefined,
                  contextWindow: typeof entry?.contextWindow === 'number' ? entry.contextWindow : undefined,
                  maxTokens: typeof entry?.maxTokens === 'number' ? entry.maxTokens : undefined,
                  reasoning: typeof entry?.reasoning === 'boolean' ? entry.reasoning : undefined,
                  vision: typeof entry?.vision === 'boolean' ? entry.vision : undefined,
                }
          )
          .filter((entry) => Boolean(entry.id))
      : []
    return { success: true, models: catalog.map((entry) => entry.id), catalog }
  })

  handleTypedIpc('cloud:clientState', async () => ({
    success: true,
    state: clientBridge?.getState() ?? { status: 'closed' },
  }))

  handleTypedIpc('cloud:listWorkspaces', async () => ({
    success: true,
    workspaces: await describeWorkspaces(context.listWorkspacePaths()),
  }))

  // ------------------------------ 云端记忆、留存文档与梦境代理（F-39 / F-41 / C-03a） ------------------------------

  handleTypedIpc('cloud:getMemoryData', async (_event, roleId) => {
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : ''
    const docsPath = cleanRoleId
      ? `/v1/cloud-docs?roleId=${encodeURIComponent(cleanRoleId)}`
      : '/v1/cloud-docs'
    const [memRes, docRes, dreamRes] = await Promise.all([
      cloudRequest('GET', '/v1/memories'),
      cloudRequest('GET', docsPath),
      cloudRequest('GET', '/v1/dreams'),
    ])
    if (!memRes.ok) return { success: false, error: memRes.error }
    if (!docRes.ok) return { success: false, error: docRes.error }
    if (!dreamRes.ok) return { success: false, error: dreamRes.error }
    return {
      success: true,
      memories: Array.isArray(memRes.data.memories)
        ? (memRes.data.memories as CloudMemoryItemContract[])
        : [],
      docs: Array.isArray(docRes.data.docs) ? (docRes.data.docs as CloudDocItemContract[]) : [],
      dreams: Array.isArray(dreamRes.data.dreams)
        ? (dreamRes.data.dreams as CloudDreamItemContract[])
        : [],
    }
  })

  handleTypedIpc('cloud:addMemory', async (_event, input) => {
    const res = await cloudRequest('POST', '/v1/memories', input)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, memory: res.data.memory as CloudMemoryItemContract | undefined }
  })

  handleTypedIpc('cloud:updateMemory', async (_event, input) => {
    const id = String(input?.id ?? '').trim()
    if (!id) return { success: false, error: 'id is required' }
    const payload: Record<string, unknown> = {}
    if (input.kind !== undefined) payload.kind = input.kind
    if (input.content !== undefined) payload.content = input.content
    if (input.tags !== undefined) payload.tags = input.tags
    if (input.pinned !== undefined) payload.pinned = input.pinned
    if (input.roleId !== undefined) payload.roleId = input.roleId
    if (input.eventAt !== undefined) payload.eventAt = input.eventAt
    if (input.expiresAt !== undefined) payload.expiresAt = input.expiresAt
    if (input.salience !== undefined) payload.salience = input.salience
    const res = await cloudRequest('PATCH', `/v1/memories/${encodeURIComponent(id)}`, payload)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, memory: res.data.memory as CloudMemoryItemContract | undefined }
  })

  handleTypedIpc('cloud:deleteMemory', async (_event, id) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('DELETE', `/v1/memories/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:saveDoc', async (_event, input) => {
    const name = String(input?.name ?? '').trim()
    if (
      name !== 'AGENTS.md' &&
      name !== 'SOUL.md' &&
      name !== 'USER.md' &&
      name !== 'ROLE_USER.md' &&
      name !== 'EXAMPLES.md'
    ) {
      return { success: false, error: 'Unsupported document name' }
    }
    const cleanRoleId =
      typeof input?.roleId === 'string' && input.roleId.trim() ? input.roleId.trim() : undefined
    const res = await cloudRequest('PUT', `/v1/cloud-docs/${encodeURIComponent(name)}`, {
      content: typeof input?.content === 'string' ? input.content : '',
      ...(cleanRoleId ? { roleId: cleanRoleId } : {}),
    })
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, doc: res.data.doc as CloudDocItemContract | undefined }
  })

  handleTypedIpc('cloud:runDream', async (_event, roleId) => {
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : undefined
    const body = roleId === null ? { roleId: null } : cleanRoleId ? { roleId: cleanRoleId } : {}
    const res = await cloudRequest('POST', '/v1/dreams/run', body)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, dream: (res.data.dream as CloudDreamItemContract | null) ?? null }
  })

  // ------------------------------ 云端 MCP 服务器管理代理（Phase F · Step F3） ------------------------------

  const deriveCloudMcpId = (name: string): string => {
    const slug = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .replace(/-+$/g, '')
      .slice(0, 56)
    return slug && mcpServerIdInputSchema.safeParse(slug).success
      ? slug
      : `mcp-${Date.now().toString(36)}`
  }

  handleTypedIpc('cloud:mcp:list', async () => {
    const res = await cloudRequest('GET', '/v1/mcp')
    if (!res.ok) return { success: false, servers: [], error: res.error }
    return {
      success: true,
      servers: Array.isArray(res.data.servers) ? (res.data.servers as McpServerStatus[]) : [],
    }
  })

  handleTypedIpc('cloud:mcp:save', async (_event, input) => {
    const candidateId =
      typeof input?.id === 'string' && input.id.trim().length > 0
        ? input.id.trim()
        : deriveCloudMcpId(String(input?.name ?? ''))
    const idCheck = parseIpcInput(mcpServerIdInputSchema, candidateId)
    if (!idCheck.ok) return { success: false, error: idCheck.error }
    const res = await cloudRequest(
      'PUT',
      `/v1/mcp/${encodeURIComponent(idCheck.data)}`,
      { ...input, id: idCheck.data }
    )
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      ...(res.data.server ? { server: res.data.server as McpServerStatus } : {}),
    }
  })

  handleTypedIpc('cloud:mcp:delete', async (_event, id) => {
    const parsed = parseIpcInput(mcpServerIdInputSchema, id)
    if (!parsed.ok) return { success: false, error: parsed.error }
    const res = await cloudRequest('DELETE', `/v1/mcp/${encodeURIComponent(parsed.data)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:mcp:test', async (_event, payload) => {
    const requestedTimeout =
      typeof payload?.config?.timeoutMs === 'number' && Number.isFinite(payload.config.timeoutMs)
        ? Math.min(130_000, Math.max(30_000, payload.config.timeoutMs + 10_000))
        : 45_000
    const res = await cloudRequest('POST', '/v1/mcp/test', payload ?? {}, requestedTimeout)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      result: {
        ok: Boolean(res.data.ok),
        tools: Array.isArray(res.data.tools) ? (res.data.tools as McpToolInfo[]) : [],
        latencyMs: typeof res.data.latencyMs === 'number' ? res.data.latencyMs : 0,
        ...(typeof res.data.error === 'string' ? { error: res.data.error } : {}),
      },
    }
  })

  // ------------------------------ 云端 Skills 管理与显式运行时重启代理 ------------------------------

  handleTypedIpc('cloud:skills:list', async () => {
    const res = await cloudRequest('GET', '/v1/skills')
    if (!res.ok) return { success: false, skills: [], error: res.error }
    return {
      success: true,
      skills: Array.isArray(res.data.skills) ? (res.data.skills as CloudSkillSummary[]) : [],
      ...(res.data.runtime ? { runtime: res.data.runtime as CloudSkillRuntimeStatus } : {}),
    }
  })

  handleTypedIpc('cloud:skills:get', async (_event, id) => {
    const parsed = parseIpcInput(cloudSkillIdInputSchema, id)
    if (!parsed.ok) return { success: false, error: parsed.error }
    const res = await cloudRequest('GET', `/v1/skills/${encodeURIComponent(parsed.data)}`)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      ...(res.data.skill ? { skill: res.data.skill as CloudSkillDetail } : {}),
      ...(res.data.runtime ? { runtime: res.data.runtime as CloudSkillRuntimeStatus } : {}),
    }
  })

  handleTypedIpc('cloud:skills:save', async (_event, input) => {
    const parsedId = parseIpcInput(cloudSkillIdInputSchema, input?.id)
    if (!parsedId.ok) return { success: false, error: parsedId.error }
    const res = await cloudRequest('PUT', `/v1/skills/${encodeURIComponent(parsedId.data)}`, {
      content: typeof input?.content === 'string' ? input.content : '',
    })
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      ...(res.data.skill ? { skill: res.data.skill as CloudSkillDetail } : {}),
      ...(res.data.runtime ? { runtime: res.data.runtime as CloudSkillRuntimeStatus } : {}),
    }
  })

  handleTypedIpc('cloud:skills:readFile', async (_event, input) => {
    const parsedId = parseIpcInput(cloudSkillIdInputSchema, input?.id)
    if (!parsedId.ok) return { success: false, error: parsedId.error }
    const parsedPath = parseIpcInput(cloudSkillRelPathInputSchema, input?.path)
    if (!parsedPath.ok) return { success: false, error: parsedPath.error }
    const res = await cloudRequest(
      'GET',
      `/v1/skills/${encodeURIComponent(parsedId.data)}/file?path=${encodeURIComponent(parsedPath.data)}`
    )
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      path: typeof res.data.path === 'string' ? res.data.path : parsedPath.data,
      content: typeof res.data.content === 'string' ? res.data.content : '',
      editable: Boolean(res.data.editable),
    }
  })

  handleTypedIpc('cloud:skills:saveFile', async (_event, input) => {
    const parsedId = parseIpcInput(cloudSkillIdInputSchema, input?.id)
    if (!parsedId.ok) return { success: false, error: parsedId.error }
    const parsedPath = parseIpcInput(cloudSkillRelPathInputSchema, input?.path)
    if (!parsedPath.ok) return { success: false, error: parsedPath.error }
    const res = await cloudRequest('PUT', `/v1/skills/${encodeURIComponent(parsedId.data)}/file`, {
      path: parsedPath.data,
      content: typeof input?.content === 'string' ? input.content : '',
    })
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      ...(res.data.skill ? { skill: res.data.skill as CloudSkillDetail } : {}),
      path: typeof res.data.path === 'string' ? res.data.path : parsedPath.data,
      ...(res.data.runtime ? { runtime: res.data.runtime as CloudSkillRuntimeStatus } : {}),
    }
  })

  handleTypedIpc('cloud:skills:deleteFile', async (_event, input) => {
    const parsedId = parseIpcInput(cloudSkillIdInputSchema, input?.id)
    if (!parsedId.ok) return { success: false, error: parsedId.error }
    const parsedPath = parseIpcInput(cloudSkillRelPathInputSchema, input?.path)
    if (!parsedPath.ok) return { success: false, error: parsedPath.error }
    const res = await cloudRequest(
      'DELETE',
      `/v1/skills/${encodeURIComponent(parsedId.data)}/file?path=${encodeURIComponent(parsedPath.data)}`
    )
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      ...(res.data.skill ? { skill: res.data.skill as CloudSkillDetail } : {}),
      ...(res.data.runtime ? { runtime: res.data.runtime as CloudSkillRuntimeStatus } : {}),
    }
  })

  handleTypedIpc('cloud:skills:importZip', async (_event, input) => {
    if (input?.skillId !== undefined) {
      const parsedId = parseIpcInput(cloudSkillIdInputSchema, input.skillId)
      if (!parsedId.ok) return { success: false, error: parsedId.error }
    }
    const rawBase64 = typeof input?.base64 === 'string' ? input.base64.trim() : ''
    const cleanedBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, '')
    const zipBytes = Buffer.from(cleanedBase64, 'base64')
    if (zipBytes.length === 0) {
      return { success: false, conflict: false, error: 'ZIP payload is empty' }
    }
    const params = new URLSearchParams()
    if (input?.skillId?.trim()) params.set('skillId', input.skillId.trim())
    if (input?.overwrite === true) params.set('overwrite', '1')
    const qs = params.toString()
    const res = await cloudBinaryUpload(
      `/v1/skills/import${qs ? `?${qs}` : ''}`,
      zipBytes,
      { 'content-type': 'application/zip' },
      30_000
    )
    if (!res.ok) {
      return {
        success: false,
        conflict: res.status === 409,
        error: res.error,
      }
    }
    return {
      success: true,
      ...(res.data.skill ? { skill: res.data.skill as CloudSkillDetail } : {}),
      importedFiles: Array.isArray(res.data.importedFiles)
        ? (res.data.importedFiles as string[])
        : [],
      skippedFiles: Array.isArray(res.data.skippedFiles) ? (res.data.skippedFiles as string[]) : [],
      overwritten: Boolean(res.data.overwritten),
      ...(res.data.runtime ? { runtime: res.data.runtime as CloudSkillRuntimeStatus } : {}),
    }
  })

  handleTypedIpc('cloud:skills:delete', async (_event, id) => {
    const parsed = parseIpcInput(cloudSkillIdInputSchema, id)
    if (!parsed.ok) return { success: false, error: parsed.error }
    const res = await cloudRequest('DELETE', `/v1/skills/${encodeURIComponent(parsed.data)}`)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      ...(res.data.runtime ? { runtime: res.data.runtime as CloudSkillRuntimeStatus } : {}),
    }
  })

  handleTypedIpc('cloud:runtime:restart', async () => {
    const res = await cloudRequest('POST', '/v1/runtime/restart', {}, 45_000)
    if (!res.ok) {
      return {
        success: false,
        busy: res.status === 409,
        error: res.error,
      }
    }
    return {
      success: true,
      reloaded: Boolean(res.data.reloaded),
      ...(typeof res.data.message === 'string' ? { message: res.data.message } : {}),
      ...(res.data.runtime ? { runtime: res.data.runtime as CloudSkillRuntimeStatus } : {}),
    }
  })

  // ------------------------------ 云端联网搜索代理（Personal Agent M1） ------------------------------

  handleTypedIpc('cloud:webSearch:get', async () => {
    const res = await cloudRequest('GET', '/v1/web-search')
    if (!res.ok) return { success: false, error: res.error }
    const config = res.data.config as
      | {
          provider?: string | null
          endpoint?: 'global' | 'china'
          configuredKeys?: Record<string, boolean>
        }
      | undefined
    return {
      success: true,
      config: {
        provider: typeof config?.provider === 'string' ? config.provider : null,
        endpoint: config?.endpoint === 'global' ? 'global' : 'china',
        configuredKeys:
          config?.configuredKeys && typeof config.configuredKeys === 'object'
            ? config.configuredKeys
            : {},
      },
    }
  })

  handleTypedIpc('cloud:webSearch:save', async (_event, input) => {
    const res = await cloudRequest('PUT', '/v1/web-search', input ?? {})
    if (!res.ok) return { success: false, error: res.error }
    const config = res.data.config as
      | {
          provider?: string | null
          endpoint?: 'global' | 'china'
          configuredKeys?: Record<string, boolean>
        }
      | undefined
    return {
      success: true,
      ...(config
        ? {
            config: {
              provider: typeof config.provider === 'string' ? config.provider : null,
              endpoint: config.endpoint === 'global' ? 'global' : 'china',
              configuredKeys:
                config.configuredKeys && typeof config.configuredKeys === 'object'
                  ? config.configuredKeys
                  : {},
            },
          }
        : {}),
    }
  })

  // ------------------------------ 云端定时任务与提醒代理（Personal Agent M2a） ------------------------------

  handleTypedIpc('cloud:schedules:list', async () => {
    const [listRes, runsRes] = await Promise.all([
      cloudRequest('GET', '/v1/schedules'),
      cloudRequest('GET', '/v1/reminders?limit=30'),
    ])
    if (!listRes.ok) return { success: false, schedules: [], error: listRes.error }
    return {
      success: true,
      schedules: Array.isArray(listRes.data.schedules)
        ? (listRes.data.schedules as CloudScheduleItemContract[])
        : [],
      runs:
        runsRes.ok && Array.isArray(runsRes.data.runs)
          ? (runsRes.data.runs as CloudScheduleRunItemContract[])
          : [],
    }
  })

  handleTypedIpc('cloud:schedules:create', async (_event, input) => {
    const res = await cloudRequest('POST', '/v1/schedules', input ?? {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, schedule: res.data.schedule as CloudScheduleItemContract | undefined }
  })

  handleTypedIpc('cloud:schedules:update', async (_event, input) => {
    const id = String(input?.id ?? '').trim()
    if (!id) return { success: false, error: 'id is required' }
    const { id: _ignored, ...patch } = input
    const res = await cloudRequest('PATCH', `/v1/schedules/${encodeURIComponent(id)}`, patch)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, schedule: res.data.schedule as CloudScheduleItemContract | undefined }
  })

  handleTypedIpc('cloud:schedules:delete', async (_event, id) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('DELETE', `/v1/schedules/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:schedules:runNow', async (_event, id) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('POST', `/v1/schedules/${encodeURIComponent(clean)}/run`, {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, run: res.data.run as CloudScheduleRunItemContract | undefined }
  })

  handleTypedIpc('cloud:schedules:runs', async (_event, scheduleId) => {
    const clean = typeof scheduleId === 'string' ? scheduleId.trim() : ''
    const urlPath = clean
      ? `/v1/schedules/${encodeURIComponent(clean)}/runs`
      : '/v1/reminders?limit=50'
    const res = await cloudRequest('GET', urlPath)
    if (!res.ok) return { success: false, runs: [], error: res.error }
    return {
      success: true,
      runs: Array.isArray(res.data.runs) ? (res.data.runs as CloudScheduleRunItemContract[]) : [],
    }
  })

  // ------------------------------ 多模态附件与个人知识库代理（Personal Agent M3） ------------------------------

  handleTypedIpc('cloud:attachments:upload', async (_event, input) => {
    const rawBase64 = typeof input?.contentBase64 === 'string' ? input.contentBase64.trim() : ''
    const bytes = Buffer.from(rawBase64, 'base64')
    if (bytes.length === 0) return { success: false, error: 'Attachment payload is empty' }
    const headers: Record<string, string> = {
      'x-filename': encodeURIComponent(String(input?.filename ?? 'attachment')),
    }
    if (typeof input?.mimeType === 'string' && input.mimeType.trim()) {
      headers['x-mime-type'] = encodeURIComponent(input.mimeType.trim())
    }
    if (typeof input?.roleId === 'string' && input.roleId.trim()) {
      headers['x-role-id'] = encodeURIComponent(input.roleId.trim())
    }
    const res = await cloudBinaryUpload('/v1/attachments', bytes, headers, 30_000)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      attachment: res.data.attachment as CloudAttachmentItemContract | undefined,
    }
  })

  handleTypedIpc('cloud:attachments:delete', async (_event, id) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    deleteAttachmentThumb(clean)
    const res = await cloudRequest('DELETE', `/v1/attachments/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  /** 带 clientToken 代理下载附件至 `{appDir}/cache/cloud-attachments/`；高危可执行/脚本默认拦截并交由用户/Agent 复核 */
  handleTypedIpc('cloud:attachments:open', async (_event, input) => {
    const cleanId = String(input?.id ?? '').trim()
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
      return { success: false, error: 'Invalid attachment id' }
    }
    const fetched = await fetchCloudAttachmentBinary(cleanId, MAX_ATTACHMENT_OPEN_BYTES)
    if (!fetched.ok) return { success: false, error: fetched.error }
    const rawName = path.basename(String(input?.filename ?? cleanId).trim() || cleanId)
    const safeName = rawName.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 120) || cleanId
    const cacheDir = path.join(getAppDir(), 'cache', 'cloud-attachments')
    await fs.mkdir(cacheDir, { recursive: true })
    const filePath = path.join(cacheDir, `${cleanId}-${safeName}`)
    await fs.writeFile(filePath, fetched.bytes)
    const riskExt = detectHighRiskAttachmentExt(safeName)
    if (riskExt && input?.allowDangerous !== true) {
      const sha256 = createHash('sha256').update(fetched.bytes).digest('hex')
      const inspectableText = extractInspectableTextPreview(fetched.bytes)
      return {
        success: true,
        blocked: true,
        riskReason: `Executable or script file (${riskExt})`,
        path: filePath,
        filename: safeName,
        sizeBytes: fetched.bytes.length,
        sha256,
        ...(inspectableText !== undefined ? { inspectableText } : {}),
      }
    }
    const openError = await shell.openPath(filePath)
    if (openError) return { success: false, error: openError }
    return { success: true, path: filePath }
  })

  /** 仅允许在 `{appDir}/cache/cloud-attachments/` 内定位文件，防止渲染层探测系统任意路径 */
  handleTypedIpc('cloud:attachments:reveal', async (_event, targetPath) => {
    const cacheRoot = canonicalizePath(path.join(getAppDir(), 'cache', 'cloud-attachments'))
    const canonicalTarget = canonicalizePath(String(targetPath ?? '').trim())
    if (!cacheRoot || !canonicalTarget || !isPathInsideRoot(cacheRoot, canonicalTarget)) {
      return { success: false, error: 'File path is outside the cloud attachments cache' }
    }
    shell.showItemInFolder(canonicalTarget)
    return { success: true }
  })

  /** 仅限图片附件的轻量缩略图代理（带 clientToken，返回受控 DataURL 供桌面聊天气泡/输入框预览） */
  handleTypedIpc('cloud:attachments:thumbnail', async (_event, id) => {
    const cleanId = String(id ?? '').trim()
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
      return { success: false, error: 'Invalid attachment id' }
    }
    const cached = getAttachmentThumb(cleanId)
    if (cached) return { success: true, dataUrl: cached }
    const fetched = await fetchCloudAttachmentBinary(cleanId, MAX_ATTACHMENT_THUMB_BYTES)
    if (!fetched.ok) return { success: false, error: fetched.error }
    if (!/^image\/(png|jpeg|webp|gif)$/.test(fetched.contentType)) {
      return { success: false, error: 'Attachment is not a previewable image' }
    }
    const dataUrl = `data:${fetched.contentType};base64,${fetched.bytes.toString('base64')}`
    setAttachmentThumb(cleanId, dataUrl)
    return { success: true, dataUrl }
  })

  handleTypedIpc('cloud:attachments:audioUrl', async (_event, id) => {
    const cleanId = String(id ?? '').trim()
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
      return { success: false, error: 'Invalid attachment id' }
    }
    const fetched = await fetchCloudAttachmentBinary(cleanId, 5 * 1024 * 1024)
    if (!fetched.ok) return { success: false, error: fetched.error }
    const baseMime = fetched.contentType.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!/^audio\/(webm|mp4|x-m4a|m4a|mpeg|mp3|ogg|wav|x-wav)$/.test(baseMime)) {
      return { success: false, error: 'Attachment is not a playable audio file' }
    }
    return {
      success: true,
      dataUrl: `data:${baseMime};base64,${fetched.bytes.toString('base64')}`,
    }
  })

  handleTypedIpc('cloud:knowledge:list', async () => {
    const res = await cloudRequest('GET', '/v1/knowledge')
    if (!res.ok) return { success: false, docs: [], error: res.error }
    return {
      success: true,
      docs: Array.isArray(res.data.docs)
        ? (res.data.docs as CloudKnowledgeDocItemContract[])
        : [],
    }
  })

  handleTypedIpc('cloud:knowledge:read', async (_event, id) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('GET', `/v1/knowledge/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      doc: res.data.doc as CloudKnowledgeDocItemContract | undefined,
      content: typeof res.data.content === 'string' ? res.data.content : '',
    }
  })

  handleTypedIpc('cloud:knowledge:update', async (_event, input) => {
    const clean = String(input?.id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const payload: Record<string, unknown> = {}
    if (input.title !== undefined) payload.title = input.title
    if (input.tags !== undefined) payload.tags = input.tags
    if (input.content !== undefined) payload.content = input.content
    const res = await cloudRequest('PUT', `/v1/knowledge/${encodeURIComponent(clean)}`, payload)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, doc: res.data.doc as CloudKnowledgeDocItemContract | undefined }
  })

  handleTypedIpc('cloud:knowledge:addNote', async (_event, input) => {
    const res = await cloudRequest('POST', '/v1/knowledge', { mode: 'note', ...(input ?? {}) })
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      doc: res.data.doc as CloudKnowledgeDocItemContract | undefined,
      deduplicated: Boolean(res.data.deduplicated),
    }
  })

  handleTypedIpc('cloud:knowledge:upload', async (_event, input) => {
    const rawBase64 = typeof input?.contentBase64 === 'string' ? input.contentBase64.trim() : ''
    const bytes = Buffer.from(rawBase64, 'base64')
    if (bytes.length === 0) return { success: false, error: 'Knowledge file payload is empty' }
    const headers: Record<string, string> = {
      'x-filename': encodeURIComponent(String(input?.filename ?? 'document.txt')),
    }
    if (typeof input?.mimeType === 'string' && input.mimeType.trim()) {
      headers['x-mime-type'] = encodeURIComponent(input.mimeType.trim())
    }
    if (typeof input?.title === 'string' && input.title.trim()) {
      headers['x-title'] = encodeURIComponent(input.title.trim())
    }
    if (Array.isArray(input?.tags) && input.tags.length > 0) {
      headers['x-tags'] = encodeURIComponent(input.tags.join(','))
    }
    const res = await cloudBinaryUpload('/v1/knowledge', bytes, headers, 45_000)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      doc: res.data.doc as CloudKnowledgeDocItemContract | undefined,
      deduplicated: Boolean(res.data.deduplicated),
    }
  })

  handleTypedIpc('cloud:knowledge:delete', async (_event, id) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('DELETE', `/v1/knowledge/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:knowledge:search', async (_event, input) => {
    const params = new URLSearchParams()
    params.set('q', String(input?.query ?? ''))
    if (input?.tag) params.set('tag', input.tag)
    if (typeof input?.limit === 'number' && Number.isFinite(input.limit)) {
      params.set('limit', String(input.limit))
    }
    const res = await cloudRequest('GET', `/v1/knowledge/search?${params.toString()}`)
    if (!res.ok) return { success: false, hits: [], error: res.error }
    return {
      success: true,
      hits: Array.isArray(res.data.hits)
        ? (res.data.hits as CloudKnowledgeSearchHitContract[])
        : [],
    }
  })

  // ------------------------------ 云端分级审批与后台 Sub-Agent 代理（Personal Agent P0） ------------------------------

  handleTypedIpc('cloud:approvals:list', async () => {
    const res = await cloudRequest('GET', '/v1/approvals')
    if (!res.ok) return { success: false, pending: [], policies: [], error: res.error }
    return {
      success: true,
      pending: Array.isArray(res.data.pending)
        ? (res.data.pending as CloudPendingApprovalContract[])
        : [],
      policies: Array.isArray(res.data.policies)
        ? (res.data.policies as CloudToolApprovalPolicyItemContract[])
        : [],
    }
  })

  handleTypedIpc('cloud:approvals:respond', async (_event, input) => {
    const id = String(input?.requestId ?? '').trim()
    if (!id) return { success: false, error: 'requestId is required' }
    const res = await cloudRequest('POST', `/v1/approvals/${encodeURIComponent(id)}/respond`, {
      action: input.action,
      ...(input.reason ? { reason: input.reason } : {}),
    })
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:approvals:setPolicy', async (_event, input) => {
    const res = await cloudRequest('PUT', '/v1/approvals/policies', input ?? {})
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      policy: res.data.policy as CloudToolApprovalPolicyItemContract | undefined,
    }
  })

  handleTypedIpc('cloud:approvals:deletePolicy', async (_event, toolName) => {
    const clean = String(toolName ?? '').trim()
    if (!clean) return { success: false, error: 'toolName is required' }
    const res = await cloudRequest(
      'DELETE',
      `/v1/approvals/policies/${encodeURIComponent(clean)}`
    )
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:subtasks:list', async (_event, limit) => {
    const suffix =
      typeof limit === 'number' && Number.isFinite(limit)
        ? `?limit=${Math.min(100, Math.max(1, Math.floor(limit)))}`
        : ''
    const res = await cloudRequest('GET', `/v1/subtasks${suffix}`)
    if (!res.ok) return { success: false, runs: [], error: res.error }
    return {
      success: true,
      runs: Array.isArray(res.data.runs) ? (res.data.runs as CloudSubagentRunItemContract[]) : [],
    }
  })

  handleTypedIpc('cloud:subtasks:get', async (_event, runId) => {
    const clean = String(runId ?? '').trim()
    if (!clean) return { success: false, error: 'runId is required' }
    const res = await cloudRequest('GET', `/v1/subtasks/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, run: res.data.run as CloudSubagentRunItemContract | undefined }
  })

  handleTypedIpc('cloud:subtasks:cancel', async (_event, runId) => {
    const clean = String(runId ?? '').trim()
    if (!clean) return { success: false, error: 'runId is required' }
    const res = await cloudRequest('POST', `/v1/subtasks/${encodeURIComponent(clean)}/cancel`, {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  // ------------------------------ 云端多角色会话控制（Phase 2 + Multi-Role） ------------------------------

  handleTypedIpc('cloud:session:status', async (_event, roleId) => {
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : ''
    const qs = cleanRoleId ? `?roleId=${encodeURIComponent(cleanRoleId)}` : ''
    const res = await cloudRequest('GET', `/v1/session/status${qs}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, status: res.data as unknown as CloudSessionStatusContract }
  })

  handleTypedIpc('cloud:session:history', async (_event, input) => {
    const params = new URLSearchParams()
    if (typeof input?.roleId === 'string' && input.roleId.trim()) {
      params.set('roleId', input.roleId.trim())
    }
    if (typeof input?.before === 'number' && Number.isFinite(input.before)) {
      params.set('before', String(Math.max(0, Math.floor(input.before))))
    }
    if (typeof input?.limit === 'number' && Number.isFinite(input.limit)) {
      params.set('limit', String(Math.min(200, Math.max(1, Math.floor(input.limit)))))
    }
    if (typeof input?.query === 'string' && input.query.trim()) {
      params.set('q', input.query.trim())
    }
    const qs = params.toString()
    const res = await cloudRequest('GET', `/v1/session/history${qs ? `?${qs}` : ''}`, undefined, 30_000)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      page: {
        total: typeof res.data.total === 'number' ? res.data.total : 0,
        messages: Array.isArray(res.data.messages) ? res.data.messages : [],
        hasMore: Boolean(res.data.hasMore),
        nextBefore: typeof res.data.nextBefore === 'number' ? res.data.nextBefore : null,
        ...(typeof res.data.query === 'string' ? { query: res.data.query } : {}),
      },
    }
  })

  handleTypedIpc('cloud:session:compact', async (_event, roleId) => {
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : undefined
    const res = await cloudRequest(
      'POST',
      '/v1/session/compact',
      cleanRoleId ? { roleId: cleanRoleId } : {},
      60_000
    )
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      tokensBefore:
        typeof res.data.tokensBefore === 'number' ? res.data.tokensBefore : undefined,
      estimatedTokensAfter:
        typeof res.data.estimatedTokensAfter === 'number'
          ? res.data.estimatedTokensAfter
          : undefined,
    }
  })

  handleTypedIpc('cloud:session:setThinking', async (_event, level, roleId) => {
    const clean = String(level ?? '').trim()
    if (!clean) return { success: false, error: 'level is required' }
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : undefined
    const res = await cloudRequest('PUT', '/v1/session/thinking', {
      level: clean,
      ...(cleanRoleId ? { roleId: cleanRoleId } : {}),
    })
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      thinkingLevel: typeof res.data.thinkingLevel === 'string' ? res.data.thinkingLevel : clean,
    }
  })

  handleTypedIpc('cloud:session:export', async (_event, language, roleId) => {
    const lang = language === 'en' ? 'en' : 'zh'
    const params = new URLSearchParams({ lang })
    if (typeof roleId === 'string' && roleId.trim()) {
      params.set('roleId', roleId.trim())
    }
    const res = await cloudRequest(
      'GET',
      `/v1/session/export?${params.toString()}`,
      undefined,
      30_000
    )
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      title: typeof res.data.title === 'string' ? res.data.title : undefined,
      filename: typeof res.data.filename === 'string' ? res.data.filename : undefined,
      content: typeof res.data.content === 'string' ? res.data.content : '',
    }
  })

  // ------------------------------ 云端多角色管理代理（Multi-Role Personal Agent） ------------------------------

  handleTypedIpc('cloud:roles:list', async (_event, options) => {
    const qs = options?.includeArchived ? '?includeArchived=1' : ''
    const res = await cloudRequest('GET', `/v1/roles${qs}`)
    if (!res.ok) return { success: false, roles: [], templates: [], error: res.error }
    return {
      success: true,
      roles: Array.isArray(res.data.roles) ? (res.data.roles as CloudRoleDetailContract[]) : [],
      templates: Array.isArray(res.data.templates)
        ? (res.data.templates as CloudRoleTemplateContract[])
        : [],
    }
  })

  handleTypedIpc('cloud:roles:create', async (_event, input) => {
    const res = await cloudRequest('POST', '/v1/roles', input ?? {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, role: res.data.role as CloudRoleDetailContract | undefined }
  })

  handleTypedIpc('cloud:roles:update', async (_event, input) => {
    const id = String(input?.id ?? '').trim()
    if (!id) return { success: false, error: 'id is required' }
    const { id: _ignored, ...payload } = input
    const res = await cloudRequest('PUT', `/v1/roles/${encodeURIComponent(id)}`, payload)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, role: res.data.role as CloudRoleDetailContract | undefined }
  })

  handleTypedIpc('cloud:roles:delete', async (_event, input) => {
    const id = String(input?.id ?? '').trim()
    if (!id) return { success: false, error: 'id is required' }
    const qs = input?.deleteMemories ? '?deleteMemories=1' : ''
    const res = await cloudRequest('DELETE', `/v1/roles/${encodeURIComponent(id)}${qs}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:roles:wizard:turn', async (_event, input) => {
    const message = String(input?.message ?? '').trim()
    if (!message) return { success: false, error: 'message is required' }
    const res = await cloudRequest(
      'POST',
      '/v1/roles/wizard/turn',
      {
        ...(input?.wizardId ? { wizardId: input.wizardId } : {}),
        message,
        ...(input?.currentDraft ? { currentDraft: input.currentDraft } : {}),
        ...(input?.language ? { language: input.language } : {}),
      },
      75_000
    )
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      wizardId: typeof res.data.wizardId === 'string' ? res.data.wizardId : undefined,
      reply: typeof res.data.reply === 'string' ? res.data.reply : '',
      draft:
        res.data.draft && typeof res.data.draft === 'object'
          ? (res.data.draft as Record<string, unknown>)
          : {},
      draftUpdated: Boolean(res.data.draftUpdated),
      turnCount: typeof res.data.turnCount === 'number' ? res.data.turnCount : 0,
      hasGlobalUserProfile: Boolean(res.data.hasGlobalUserProfile),
    }
  })

  handleTypedIpc('cloud:roles:wizard:reset', async (_event, wizardId) => {
    const clean = String(wizardId ?? '').trim()
    if (!clean) return { success: true }
    const res = await cloudRequest('DELETE', `/v1/roles/wizard/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:roles:livingState:get', async (_event, roleId) => {
    const id = String(roleId ?? '').trim()
    if (!id) return { success: false, error: 'roleId is required' }
    const res = await cloudRequest('GET', `/v1/roles/${encodeURIComponent(id)}/living-state`)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      livingState: (res.data.livingState as CloudRoleLivingStateContract | null) ?? null,
    }
  })

  handleTypedIpc('cloud:roles:livingState:save', async (_event, input) => {
    const id = String(input?.roleId ?? '').trim()
    if (!id) return { success: false, error: 'roleId is required' }
    const res = await cloudRequest('PUT', `/v1/roles/${encodeURIComponent(id)}/living-state`, {
      summary: input.summary,
      moodHint: input.moodHint,
      openThreads: input.openThreads,
    })
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      livingState: (res.data.livingState as CloudRoleLivingStateContract | null) ?? null,
    }
  })

  handleTypedIpc('cloud:roles:diary:list', async (_event, roleId, limit) => {
    const id = String(roleId ?? '').trim()
    if (!id) return { success: false, entries: [], error: 'roleId is required' }
    const qs = typeof limit === 'number' && Number.isFinite(limit) ? `?limit=${Math.floor(limit)}` : ''
    const res = await cloudRequest('GET', `/v1/roles/${encodeURIComponent(id)}/diary${qs}`)
    if (!res.ok) return { success: false, entries: [], error: res.error }
    return {
      success: true,
      entries: Array.isArray(res.data.entries)
        ? (res.data.entries as CloudRoleDiaryContract[])
        : [],
    }
  })

  handleTypedIpc('cloud:roles:diary:save', async (_event, input) => {
    const id = String(input?.roleId ?? '').trim()
    if (!id) return { success: false, error: 'roleId is required' }
    const res = await cloudRequest('PUT', `/v1/roles/${encodeURIComponent(id)}/diary`, {
      dateKey: input.dateKey,
      content: input.content,
      mood: input.mood ?? null,
    })
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, entry: res.data.entry as CloudRoleDiaryContract | undefined }
  })

  handleTypedIpc('cloud:roles:diary:delete', async (_event, input) => {
    const id = String(input?.roleId ?? '').trim()
    const entryId = String(input?.entryId ?? '').trim()
    if (!id || !entryId) return { success: false, error: 'roleId and entryId are required' }
    const res = await cloudRequest(
      'DELETE',
      `/v1/roles/${encodeURIComponent(id)}/diary/${encodeURIComponent(entryId)}`
    )
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:roles:proactiveLogs', async (_event, roleId, limit) => {
    const id = String(roleId ?? '').trim()
    if (!id) return { success: false, logs: [], error: 'roleId is required' }
    const qs = typeof limit === 'number' && Number.isFinite(limit) ? `?limit=${Math.floor(limit)}` : ''
    const res = await cloudRequest('GET', `/v1/roles/${encodeURIComponent(id)}/proactive-logs${qs}`)
    if (!res.ok) return { success: false, logs: [], error: res.error }
    return {
      success: true,
      logs: Array.isArray(res.data.logs) ? (res.data.logs as CloudProactiveLogContract[]) : [],
    }
  })

  handleTypedIpc('cloud:roles:proactiveCheck', async (_event, roleId) => {
    const id = String(roleId ?? '').trim()
    if (!id) return { success: false, error: 'roleId is required' }
    const res = await cloudRequest(
      'POST',
      `/v1/roles/${encodeURIComponent(id)}/proactive-check`,
      {},
      60_000
    )
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, result: res.data.result }
  })

  handleTypedIpc('cloud:embedding:get', async () => {
    const res = await cloudRequest('GET', '/v1/embedding-config')
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, config: res.data.config as CloudEmbeddingStatusContract | undefined }
  })

  handleTypedIpc('cloud:embedding:save', async (_event, input) => {
    const res = await cloudRequest('PUT', '/v1/embedding-config', input ?? {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, config: res.data.config as CloudEmbeddingStatusContract | undefined }
  })

  handleTypedIpc('cloud:embedding:warmup', async () => {
    const res = await cloudRequest('POST', '/v1/embedding/warmup', {}, 120_000)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: Boolean(res.data.ok !== false),
      status: res.data.status as CloudEmbeddingStatusContract | undefined,
      indexed: typeof res.data.indexed === 'number' ? res.data.indexed : 0,
      ...(typeof res.data.error === 'string' ? { error: res.data.error } : {}),
    }
  })

  handleTypedIpc('cloud:embedding:unload', async () => {
    const res = await cloudRequest('POST', '/v1/embedding/unload', {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, config: res.data.config as CloudEmbeddingStatusContract | undefined }
  })

  handleTypedIpc('cloud:voice:get', async () => {
    const res = await cloudRequest('GET', '/v1/voice-config')
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, config: res.data.config as CloudVoiceConfigViewContract | undefined }
  })

  handleTypedIpc('cloud:voice:save', async (_event, input) => {
    const res = await cloudRequest('PUT', '/v1/voice-config', input ?? {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, config: res.data.config as CloudVoiceConfigViewContract | undefined }
  })

  handleTypedIpc('cloud:voice:transcribe', async (_event, attachmentId, force) => {
    const clean = String(attachmentId ?? '').trim()
    if (!clean) return { success: false, error: 'attachmentId is required' }
    const res = await cloudRequest(
      'POST',
      '/v1/voice/transcribe',
      { attachmentId: clean, ...(force === true ? { force: true } : {}) },
      45_000
    )
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      transcript: typeof res.data.transcript === 'string' ? res.data.transcript : '',
    }
  })

  handleTypedIpc('cloud:voice:tts', async (_event, input) => {
    const res = await cloudRequest('POST', '/v1/voice/tts', input ?? {}, 45_000)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      audioBase64: typeof res.data.audioBase64 === 'string' ? res.data.audioBase64 : undefined,
      mimeType: typeof res.data.mimeType === 'string' ? res.data.mimeType : 'audio/mpeg',
      cached: Boolean(res.data.cached),
    }
  })

  handleTypedIpc('cloud:roles:reactions:list', async (_event, roleId) => {
    const id = String(roleId ?? '').trim()
    if (!id) return { success: false, reactions: [], error: 'roleId is required' }
    const res = await cloudRequest('GET', `/v1/roles/${encodeURIComponent(id)}/reactions`)
    if (!res.ok) return { success: false, reactions: [], error: res.error }
    return {
      success: true,
      reactions: Array.isArray(res.data.reactions)
        ? (res.data.reactions as CloudMessageReactionContract[])
        : [],
    }
  })

  handleTypedIpc('cloud:roles:reactions:toggle', async (_event, input) => {
    const id = String(input?.roleId ?? '').trim()
    if (!id) return { success: false, error: 'roleId is required' }
    const res = await cloudRequest('POST', `/v1/roles/${encodeURIComponent(id)}/reactions`, {
      messageId: input.messageId,
      reactionKey: input.reactionKey,
      action: 'toggle',
    })
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      reactions: Array.isArray(res.data.reactions) ? (res.data.reactions as string[]) : [],
    }
  })

  // ------------------------------ 云端通知配置与测试推送（Phase 1） ------------------------------

  handleTypedIpc('cloud:notifications:get', async () => {
    const res = await cloudRequest('GET', '/v1/notifications/config')
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      config: {
        prefs: res.data.prefs as CloudNotificationPrefsContract,
        vapidPublicKey: typeof res.data.vapidPublicKey === 'string' ? res.data.vapidPublicKey : '',
        subscriptions: Array.isArray(res.data.subscriptions)
          ? (res.data.subscriptions as CloudPushSubscriptionItemContract[])
          : [],
      } as CloudNotificationConfigContract,
    }
  })

  handleTypedIpc('cloud:notifications:save', async (_event, prefs) => {
    const res = await cloudRequest('PUT', '/v1/notifications/config', prefs ?? {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, prefs: res.data.prefs as CloudNotificationPrefsContract | undefined }
  })

  handleTypedIpc('cloud:notifications:deleteSub', async (_event, id) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest(
      'DELETE',
      `/v1/notifications/subscriptions/${encodeURIComponent(clean)}`
    )
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleTypedIpc('cloud:notifications:test', async (_event, subscriptionId) => {
    const res = await cloudRequest(
      'POST',
      '/v1/notifications/test',
      subscriptionId ? { subscriptionId } : {},
      20_000
    )
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      result: res.data.result as CloudNotificationTestResultContract | undefined,
    }
  })
}

/** 工作区清单变化：让设备代理立刻重报（离线时进 outbox，重连后补） */
export function notifyCloudWorkspacesChanged(): void {
  void deviceAgent?.refreshWorkspaces().catch((error) => {
    console.warn('[Cloud] failed to refresh workspaces:', error)
  })
}

export function getCloudDeviceAgent(): DeviceAgent | null {
  return deviceAgent
}
