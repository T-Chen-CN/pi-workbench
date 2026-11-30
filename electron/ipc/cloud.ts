/**
 * 云端连接 IPC（配对 / 解绑 / 状态 / 工作区刷新）。
 *
 * 只有「这台机器连哪台云端」走 IPC；工单内容和云端会话都不经过桌面端——
 * 那是 Web 客户端与云端之间的通道（F-34）。
 */

import type { McpServerInput, McpServerStatus, McpToolInfo } from 'pi-bridge'
import { handleIpc } from './register.js'
import {
  cloudPairSchema,
  cloudSaveConfigSchema,
  mcpServerIdInputSchema,
  parseIpcInput,
} from './schemas.js'
import { getAppDir } from '../app-paths.js'
import { getCoordinator } from '../worktree-coordinator.js'
import { canonicalizePath, isTrustedWorkspacePath, normalizeForComparison } from '../workspace-trust.js'
import { activeProviderConfig } from '../providers-service.js'
import { resolveEffectiveMcpServers } from '../mcp-store.js'
import {
  currentWebSearchConfigVersion,
  webAccessExtensionPaths,
} from './web-search.js'
import {
  clearCloudLink,
  normalizeBaseUrl,
  readCloudClientToken,
  readCloudLink,
  readCloudToken,
  saveCloudLink,
  toLinkView,
} from '../cloud/link-store.js'
import { describeWorkspaces } from '../cloud/inventory.js'
import { DeviceAgent, type DeviceLinkState } from '../cloud/device-agent.js'
import { CloudClientBridge, type CloudClientState } from '../cloud/client-link.js'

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
    isAllowedWorkspace: (workspacePath: string) => {
      if (isTrustedWorkspacePath(workspacePath)) return true
      const target = canonicalizePath(workspacePath)
      if (!target) return false
      const normalized = normalizeForComparison(target)
      return context.listWorkspacePaths().some((item) => {
        const canonical = canonicalizePath(item)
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
        bind: (sessionId: string, target: string, base?: string) =>
          coordinator.bind(sessionId, target, base),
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

/** 启动时若有配对记录就自动连上（失败只记日志，不影响应用启动） */
export async function startCloudDeviceAgentIfLinked(context: CloudIpcContext): Promise<void> {
  const link = readCloudLink()
  if (!link) return
  const agent = await ensureAgent(context)
  void agent.start().catch((error) => {
    context.logger.warn('[Cloud] device agent failed to start:', error)
  })
}

/** 退出前把在跑的工单标 interrupted 并尽量送出队列 */
export async function shutdownCloudDeviceAgent(): Promise<void> {
  clientBridge?.close()
  clientBridge = null
  if (!deviceAgent) return
  const agent = deviceAgent
  deviceAgent = null
  await agent.interruptRunning().catch(() => undefined)
  await agent.stop().catch(() => undefined)
}

export function registerCloudIpc(context: CloudIpcContext): void {
  handleIpc('cloud:linkStatus', async () => {
    const link = readCloudLink()
    const state = deviceAgent?.getState()
    return {
      success: true,
      link: toLinkView(link),
      state: state ?? { status: readCloudLink() ? 'offline' : 'unlinked', pending: 0 },
      dataDir: `${getAppDir()}/data/cloud`,
    }
  })

  /** 配对：云端返回 deviceId + token，本机加密落盘后立刻连接 */
  handleIpc(
    'cloud:pair',
    async (
      _event,
      input: { baseUrl?: string; code?: string; deviceName?: string }
    ) => {
      const parsed = parseIpcInput(cloudPairSchema, input)
      if (!parsed.ok) return { success: false, error: parsed.error }
      const baseUrl = normalizeBaseUrl(parsed.data.baseUrl)
      const code = parsed.data.code.trim()
      if (!baseUrl) return { success: false, error: 'Cloud address is required' }
      if (!/^\d{6}$/.test(code)) return { success: false, error: 'The pairing code is 6 digits' }

      const workspaces = await describeWorkspaces(context.listWorkspacePaths())
      let response: Response
      try {
        response = await fetch(`${baseUrl}/v1/pair`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            code,
            deviceName: input?.deviceName || 'Pi Workbench',
            platform: process.platform,
            workspaces,
          }),
          signal: AbortSignal.timeout(10_000),
        })
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? `Cannot reach ${baseUrl}: ${error.message}` : 'Cannot reach the cloud',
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
      const payload = (await response.json()) as {
        deviceId?: string
        token?: string
        clientToken?: string
      }
      if (!payload.deviceId || !payload.token) {
        return { success: false, error: 'The cloud returned an unexpected pairing response' }
      }

      await saveCloudLink({
        baseUrl,
        deviceId: payload.deviceId,
        deviceName: input?.deviceName || 'Pi Workbench',
        token: payload.token,
        ...(payload.clientToken ? { clientToken: payload.clientToken } : {}),
      })
      // 重新配对时先停掉旧实例并清空句柄，避免旧 WS 泄漏或旧执行器向新云端继续回传事件
      if (deviceAgent) {
        const previous = deviceAgent
        deviceAgent = null
        await previous.stop().catch(() => undefined)
      }
      const agent = await ensureAgent(context)
      await agent.start()
      // 换了 token：客户端通道必须重连，否则还在用旧凭据
      clientBridge?.close()
      clientBridge = null
      return { success: true, link: toLinkView(readCloudLink()), state: agent.getState() }
    }
  )

  handleIpc('cloud:unlink', async () => {
    clientBridge?.close()
    clientBridge = null
    const link = readCloudLink()
    const agent = deviceAgent
    // 必须置空 deviceAgent：unlink 会把内部 runner.disposed 置 true，否则同进程重新配对会永久丢单
    deviceAgent = null
    if (link && agent) await agent.unlink()
    await clearCloudLink()
    // 尽力通知云端吊销（服务端已支持设备用自身 Bearer Token 自吊销并踢线）
    if (link) {
      try {
        const token = readCloudToken(link)
        if (token) {
          const response = await fetch(`${link.baseUrl}/v1/devices/${encodeURIComponent(link.deviceId)}`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(8_000),
          })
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

  handleIpc('cloud:reconnect', async () => {
    if (!readCloudLink()) return { success: false, error: 'This device is not paired' }
    const agent = await ensureAgent(context)
    await agent.reconnect()
    return { success: true, state: agent.getState() }
  })

  handleIpc('cloud:refreshWorkspaces', async () => {
    if (!deviceAgent) return { success: false, error: 'Not linked' }
    await deviceAgent.refreshWorkspaces()
    return { success: true, workspaces: await describeWorkspaces(context.listWorkspacePaths()) }
  })

  /** 云端页：打开客户端通道（未配对时返回失败，由页面引导去配对） */
  handleIpc('cloud:clientOpen', async () => {
    const bridge = ensureClientBridge(context)
    return { success: true, state: bridge.open() }
  })

  handleIpc('cloud:clientClose', async () => {
    clientBridge?.close()
    return { success: true }
  })

  handleIpc('cloud:clientSend', async (_event, frame: { type?: string }) => {
    const bridge = ensureClientBridge(context)
    const type = String(frame?.type ?? '')
    if (!CLIENT_FRAME_TYPES.has(type)) {
      return { success: false, error: `Unsupported frame type: ${type}` }
    }
    return bridge.send(frame as never)
  })

  /** 云端配置：桌面端通过主进程代理（渲染层不直接打云端，避免 CORS 与凭据外泄） */
  handleIpc('cloud:getConfig', async () => {
    const link = readCloudLink()
    if (!link) return { success: false, error: 'This device is not paired' }
    const token = readCloudClientToken(link)
    if (!token) return { success: false, error: 'Saved token cannot be decrypted; pair again.' }
    try {
      const response = await fetch(`${link.baseUrl}/v1/cloud-config`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) return { success: false, error: `HTTP ${response.status}` }
      return { success: true, config: await response.json() }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  handleIpc('cloud:saveConfig', async (_event, config: unknown) => {
    const parsed = parseIpcInput(cloudSaveConfigSchema, config ?? {})
    if (!parsed.ok) return { success: false, error: parsed.error }
    const link = readCloudLink()
    if (!link) return { success: false, error: 'This device is not paired' }
    const token = readCloudClientToken(link)
    if (!token) return { success: false, error: 'Saved token cannot be decrypted; pair again.' }
    try {
      const response = await fetch(`${link.baseUrl}/v1/cloud-config`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.timeout(15_000),
      })
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) {
        return {
          success: false,
          error: String(payload.error ?? `HTTP ${response.status}`),
        }
      }
      return { success: true, result: payload }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  /** 云端页：代拉供应商模型清单（走云端 /v1/cloud-config/catalog） */
  handleIpc('cloud:fetchModels', async (_event, input: unknown) => {
    const link = readCloudLink()
    if (!link) return { success: false, error: 'This device is not paired', models: [], catalog: [] }
    const token = readCloudClientToken(link)
    if (!token) {
      return {
        success: false,
        error: 'Saved token cannot be decrypted; pair again.',
        models: [],
        catalog: [],
      }
    }
    const providerId =
      input && typeof input === 'object' && typeof (input as { providerId?: unknown }).providerId === 'string'
        ? (input as { providerId: string }).providerId.trim()
        : ''
    if (!providerId) return { success: false, error: 'providerId is required', models: [], catalog: [] }
    try {
      const url = `${link.baseUrl}/v1/cloud-config/catalog?providerId=${encodeURIComponent(providerId)}`
      const response = await fetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
      })
      const payload = (await response.json().catch(() => ({}))) as {
        models?: Array<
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
        error?: string
      }
      if (!response.ok) {
        return {
          success: false,
          error: String(payload.error ?? `HTTP ${response.status}`),
          models: [],
          catalog: [],
        }
      }
      const catalog = Array.isArray(payload.models)
        ? payload.models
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
      const models = catalog.map((entry) => entry.id)
      return { success: true, models, catalog }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        models: [],
        catalog: [],
      }
    }
  })

  handleIpc('cloud:clientState', async () => ({
    success: true,
    state: clientBridge?.getState() ?? { status: 'closed' },
  }))

  handleIpc('cloud:listWorkspaces', async () => ({
    success: true,
    workspaces: await describeWorkspaces(context.listWorkspacePaths()),
  }))

  // ------------------------------ 云端记忆、留存文档与梦境代理（F-39 / F-41 / C-03a） ------------------------------

  const cloudRequest = async (
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    apiPath: string,
    body?: unknown,
    timeoutMs = 25_000
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> => {
    const link = readCloudLink()
    if (!link) return { ok: false, error: 'This device is not paired' }
    const token = readCloudClientToken(link)
    if (!token) return { ok: false, error: 'Saved token cannot be decrypted; pair again.' }
    try {
      const response = await fetch(`${link.baseUrl}${apiPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) {
        return { ok: false, error: String(payload.error ?? `HTTP ${response.status}`) }
      }
      return { ok: true, data: payload }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  handleIpc('cloud:getMemoryData', async () => {
    const [memRes, docRes, dreamRes] = await Promise.all([
      cloudRequest('GET', '/v1/memories'),
      cloudRequest('GET', '/v1/cloud-docs'),
      cloudRequest('GET', '/v1/dreams'),
    ])
    if (!memRes.ok) return { success: false, error: memRes.error }
    if (!docRes.ok) return { success: false, error: docRes.error }
    if (!dreamRes.ok) return { success: false, error: dreamRes.error }
    return {
      success: true,
      memories: Array.isArray(memRes.data.memories) ? memRes.data.memories : [],
      docs: Array.isArray(docRes.data.docs) ? docRes.data.docs : [],
      dreams: Array.isArray(dreamRes.data.dreams) ? dreamRes.data.dreams : [],
    }
  })

  handleIpc(
    'cloud:addMemory',
    async (
      _event,
      input: {
        kind?: string
        content: string
        tags?: string[]
        pinned?: boolean
        roleId?: string | null
      }
    ) => {
      const res = await cloudRequest('POST', '/v1/memories', input)
      if (!res.ok) return { success: false, error: res.error }
      return { success: true, memory: res.data.memory }
    }
  )

  handleIpc(
    'cloud:updateMemory',
    async (
      _event,
      input: { id: string; kind?: string; content?: string; tags?: string[]; pinned?: boolean }
    ) => {
      const id = String(input?.id ?? '').trim()
      if (!id) return { success: false, error: 'id is required' }
      const res = await cloudRequest('PATCH', `/v1/memories/${encodeURIComponent(id)}`, {
        kind: input.kind,
        content: input.content,
        tags: input.tags,
        pinned: input.pinned,
      })
      if (!res.ok) return { success: false, error: res.error }
      return { success: true, memory: res.data.memory }
    }
  )

  handleIpc('cloud:deleteMemory', async (_event, id: string) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('DELETE', `/v1/memories/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleIpc('cloud:saveDoc', async (_event, input: { name: string; content: string }) => {
    const name = String(input?.name ?? '').trim()
    if (name !== 'AGENTS.md' && name !== 'SOUL.md') {
      return { success: false, error: 'Unsupported document name' }
    }
    const res = await cloudRequest('PUT', `/v1/cloud-docs/${encodeURIComponent(name)}`, {
      content: typeof input?.content === 'string' ? input.content : '',
    })
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, doc: res.data.doc }
  })

  handleIpc('cloud:runDream', async (_event, roleId?: string) => {
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : undefined
    const res = await cloudRequest(
      'POST',
      '/v1/dreams/run',
      cleanRoleId ? { roleId: cleanRoleId } : {}
    )
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, dream: res.data.dream ?? null }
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

  handleIpc('cloud:mcp:list', async () => {
    const res = await cloudRequest('GET', '/v1/mcp')
    if (!res.ok) return { success: false, servers: [], error: res.error }
    return {
      success: true,
      servers: Array.isArray(res.data.servers) ? (res.data.servers as McpServerStatus[]) : [],
    }
  })

  handleIpc('cloud:mcp:save', async (_event, input: McpServerInput) => {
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

  handleIpc('cloud:mcp:delete', async (_event, id: string) => {
    const parsed = parseIpcInput(mcpServerIdInputSchema, id)
    if (!parsed.ok) return { success: false, error: parsed.error }
    const res = await cloudRequest('DELETE', `/v1/mcp/${encodeURIComponent(parsed.data)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleIpc(
    'cloud:mcp:test',
    async (_event, payload: { id?: string; config?: McpServerInput }) => {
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
    }
  )

  // ------------------------------ 云端联网搜索代理（Personal Agent M1） ------------------------------

  handleIpc('cloud:webSearch:get', async () => {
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

  handleIpc(
    'cloud:webSearch:save',
    async (
      _event,
      input: {
        provider: string | null
        endpoint: 'global' | 'china'
        keys?: Record<string, string>
        clearKeys?: string[]
      }
    ) => {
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
    }
  )

  // ------------------------------ 云端定时任务与提醒代理（Personal Agent M2a） ------------------------------

  handleIpc('cloud:schedules:list', async () => {
    const [listRes, runsRes] = await Promise.all([
      cloudRequest('GET', '/v1/schedules'),
      cloudRequest('GET', '/v1/reminders?limit=30'),
    ])
    if (!listRes.ok) return { success: false, schedules: [], error: listRes.error }
    return {
      success: true,
      schedules: Array.isArray(listRes.data.schedules) ? listRes.data.schedules : [],
      runs: runsRes.ok && Array.isArray(runsRes.data.runs) ? runsRes.data.runs : [],
    }
  })

  handleIpc('cloud:schedules:create', async (_event, input) => {
    const res = await cloudRequest('POST', '/v1/schedules', input ?? {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, schedule: res.data.schedule }
  })

  handleIpc(
    'cloud:schedules:update',
    async (_event, input: Record<string, unknown> & { id?: string }) => {
      const id = String(input?.id ?? '').trim()
      if (!id) return { success: false, error: 'id is required' }
      const { id: _ignored, ...patch } = input
      const res = await cloudRequest('PATCH', `/v1/schedules/${encodeURIComponent(id)}`, patch)
      if (!res.ok) return { success: false, error: res.error }
      return { success: true, schedule: res.data.schedule }
    }
  )

  handleIpc('cloud:schedules:delete', async (_event, id: string) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('DELETE', `/v1/schedules/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleIpc('cloud:schedules:runNow', async (_event, id: string) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('POST', `/v1/schedules/${encodeURIComponent(clean)}/run`, {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, run: res.data.run }
  })

  handleIpc('cloud:schedules:runs', async (_event, scheduleId?: string) => {
    const clean = typeof scheduleId === 'string' ? scheduleId.trim() : ''
    const urlPath = clean
      ? `/v1/schedules/${encodeURIComponent(clean)}/runs`
      : '/v1/reminders?limit=50'
    const res = await cloudRequest('GET', urlPath)
    if (!res.ok) return { success: false, runs: [], error: res.error }
    return { success: true, runs: Array.isArray(res.data.runs) ? res.data.runs : [] }
  })

  // ------------------------------ 多模态附件与个人知识库代理（Personal Agent M3） ------------------------------

  handleIpc(
    'cloud:attachments:upload',
    async (_event, input: { filename: string; mimeType?: string; contentBase64: string }) => {
      const res = await cloudRequest('POST', '/v1/attachments', input ?? {}, 30_000)
      if (!res.ok) return { success: false, error: res.error }
      return { success: true, attachment: res.data.attachment }
    }
  )

  handleIpc('cloud:knowledge:list', async () => {
    const res = await cloudRequest('GET', '/v1/knowledge')
    if (!res.ok) return { success: false, docs: [], error: res.error }
    return { success: true, docs: Array.isArray(res.data.docs) ? res.data.docs : [] }
  })

  handleIpc('cloud:knowledge:read', async (_event, id: string) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('GET', `/v1/knowledge/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      doc: res.data.doc,
      content: typeof res.data.content === 'string' ? res.data.content : '',
    }
  })

  handleIpc(
    'cloud:knowledge:update',
    async (_event, input: { id: string; title?: string; tags?: string[]; content?: string }) => {
      const clean = String(input?.id ?? '').trim()
      if (!clean) return { success: false, error: 'id is required' }
      const payload: Record<string, unknown> = {}
      if (input.title !== undefined) payload.title = input.title
      if (input.tags !== undefined) payload.tags = input.tags
      if (input.content !== undefined) payload.content = input.content
      const res = await cloudRequest('PUT', `/v1/knowledge/${encodeURIComponent(clean)}`, payload)
      if (!res.ok) return { success: false, error: res.error }
      return { success: true, doc: res.data.doc }
    }
  )

  handleIpc(
    'cloud:knowledge:addNote',
    async (_event, input: { title: string; content: string; tags?: string[] }) => {
      const res = await cloudRequest('POST', '/v1/knowledge', { mode: 'note', ...(input ?? {}) })
      if (!res.ok) return { success: false, error: res.error }
      return {
        success: true,
        doc: res.data.doc,
        deduplicated: Boolean(res.data.deduplicated),
      }
    }
  )

  handleIpc(
    'cloud:knowledge:upload',
    async (
      _event,
      input: {
        filename: string
        mimeType?: string
        contentBase64: string
        title?: string
        tags?: string[]
      }
    ) => {
      const res = await cloudRequest('POST', '/v1/knowledge', input ?? {}, 45_000)
      if (!res.ok) return { success: false, error: res.error }
      return {
        success: true,
        doc: res.data.doc,
        deduplicated: Boolean(res.data.deduplicated),
      }
    }
  )

  handleIpc('cloud:knowledge:delete', async (_event, id: string) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest('DELETE', `/v1/knowledge/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleIpc(
    'cloud:knowledge:search',
    async (_event, input: { query: string; tag?: string; limit?: number }) => {
      const params = new URLSearchParams()
      params.set('q', String(input?.query ?? ''))
      if (input?.tag) params.set('tag', input.tag)
      if (typeof input?.limit === 'number' && Number.isFinite(input.limit)) {
        params.set('limit', String(input.limit))
      }
      const res = await cloudRequest('GET', `/v1/knowledge/search?${params.toString()}`)
      if (!res.ok) return { success: false, hits: [], error: res.error }
      return { success: true, hits: Array.isArray(res.data.hits) ? res.data.hits : [] }
    }
  )

  // ------------------------------ 云端分级审批与后台 Sub-Agent 代理（Personal Agent P0） ------------------------------

  handleIpc('cloud:approvals:list', async () => {
    const res = await cloudRequest('GET', '/v1/approvals')
    if (!res.ok) return { success: false, pending: [], policies: [], error: res.error }
    return {
      success: true,
      pending: Array.isArray(res.data.pending) ? res.data.pending : [],
      policies: Array.isArray(res.data.policies) ? res.data.policies : [],
    }
  })

  handleIpc(
    'cloud:approvals:respond',
    async (
      _event,
      input: { requestId: string; action: 'allow-once' | 'allow-tool' | 'deny'; reason?: string }
    ) => {
      const id = String(input?.requestId ?? '').trim()
      if (!id) return { success: false, error: 'requestId is required' }
      const res = await cloudRequest('POST', `/v1/approvals/${encodeURIComponent(id)}/respond`, {
        action: input.action,
        ...(input.reason ? { reason: input.reason } : {}),
      })
      if (!res.ok) return { success: false, error: res.error }
      return { success: true }
    }
  )

  handleIpc(
    'cloud:approvals:setPolicy',
    async (_event, input: { toolName: string; policy: 'allow' | 'ask' | 'deny' }) => {
      const res = await cloudRequest('PUT', '/v1/approvals/policies', input ?? {})
      if (!res.ok) return { success: false, error: res.error }
      return { success: true, policy: res.data.policy }
    }
  )

  handleIpc('cloud:approvals:deletePolicy', async (_event, toolName: string) => {
    const clean = String(toolName ?? '').trim()
    if (!clean) return { success: false, error: 'toolName is required' }
    const res = await cloudRequest(
      'DELETE',
      `/v1/approvals/policies/${encodeURIComponent(clean)}`
    )
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleIpc('cloud:subtasks:list', async (_event, limit?: number) => {
    const suffix =
      typeof limit === 'number' && Number.isFinite(limit)
        ? `?limit=${Math.min(100, Math.max(1, Math.floor(limit)))}`
        : ''
    const res = await cloudRequest('GET', `/v1/subtasks${suffix}`)
    if (!res.ok) return { success: false, runs: [], error: res.error }
    return { success: true, runs: Array.isArray(res.data.runs) ? res.data.runs : [] }
  })

  handleIpc('cloud:subtasks:get', async (_event, runId: string) => {
    const clean = String(runId ?? '').trim()
    if (!clean) return { success: false, error: 'runId is required' }
    const res = await cloudRequest('GET', `/v1/subtasks/${encodeURIComponent(clean)}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, run: res.data.run }
  })

  handleIpc('cloud:subtasks:cancel', async (_event, runId: string) => {
    const clean = String(runId ?? '').trim()
    if (!clean) return { success: false, error: 'runId is required' }
    const res = await cloudRequest('POST', `/v1/subtasks/${encodeURIComponent(clean)}/cancel`, {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  // ------------------------------ 云端多角色会话控制（Phase 2 + Multi-Role） ------------------------------

  handleIpc('cloud:session:status', async (_event, roleId?: string) => {
    const cleanRoleId = typeof roleId === 'string' && roleId.trim() ? roleId.trim() : ''
    const qs = cleanRoleId ? `?roleId=${encodeURIComponent(cleanRoleId)}` : ''
    const res = await cloudRequest('GET', `/v1/session/status${qs}`)
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, status: res.data }
  })

  handleIpc(
    'cloud:session:history',
    async (
      _event,
      input?: { roleId?: string; before?: number; limit?: number; query?: string }
    ) => {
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
    }
  )

  handleIpc('cloud:session:compact', async (_event, roleId?: string) => {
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

  handleIpc('cloud:session:setThinking', async (_event, level: string, roleId?: string) => {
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

  handleIpc(
    'cloud:session:export',
    async (_event, language?: 'zh' | 'en', roleId?: string) => {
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
    }
  )

  // ------------------------------ 云端多角色管理代理（Multi-Role Personal Agent） ------------------------------

  handleIpc('cloud:roles:list', async (_event, options?: { includeArchived?: boolean }) => {
    const qs = options?.includeArchived ? '?includeArchived=1' : ''
    const res = await cloudRequest('GET', `/v1/roles${qs}`)
    if (!res.ok) return { success: false, roles: [], templates: [], error: res.error }
    return {
      success: true,
      roles: Array.isArray(res.data.roles) ? res.data.roles : [],
      templates: Array.isArray(res.data.templates) ? res.data.templates : [],
    }
  })

  handleIpc('cloud:roles:create', async (_event, input) => {
    const res = await cloudRequest('POST', '/v1/roles', input ?? {})
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, role: res.data.role }
  })

  handleIpc(
    'cloud:roles:update',
    async (_event, input: Record<string, unknown> & { id?: string }) => {
      const id = String(input?.id ?? '').trim()
      if (!id) return { success: false, error: 'id is required' }
      const { id: _ignored, ...payload } = input
      const res = await cloudRequest('PUT', `/v1/roles/${encodeURIComponent(id)}`, payload)
      if (!res.ok) return { success: false, error: res.error }
      return { success: true, role: res.data.role }
    }
  )

  handleIpc(
    'cloud:roles:delete',
    async (_event, input: { id: string; deleteMemories?: boolean }) => {
      const id = String(input?.id ?? '').trim()
      if (!id) return { success: false, error: 'id is required' }
      const qs = input?.deleteMemories ? '?deleteMemories=1' : ''
      const res = await cloudRequest('DELETE', `/v1/roles/${encodeURIComponent(id)}${qs}`)
      if (!res.ok) return { success: false, error: res.error }
      return { success: true }
    }
  )

  // ------------------------------ 云端通知配置与测试推送（Phase 1） ------------------------------

  handleIpc('cloud:notifications:get', async () => {
    const res = await cloudRequest('GET', '/v1/notifications/config')
    if (!res.ok) return { success: false, error: res.error }
    return {
      success: true,
      config: {
        prefs: res.data.prefs,
        vapidPublicKey: typeof res.data.vapidPublicKey === 'string' ? res.data.vapidPublicKey : '',
        subscriptions: Array.isArray(res.data.subscriptions) ? res.data.subscriptions : [],
      },
    }
  })

  handleIpc(
    'cloud:notifications:save',
    async (_event, prefs: Record<string, unknown>) => {
      const res = await cloudRequest('PUT', '/v1/notifications/config', prefs ?? {})
      if (!res.ok) return { success: false, error: res.error }
      return { success: true, prefs: res.data.prefs }
    }
  )

  handleIpc('cloud:notifications:deleteSub', async (_event, id: string) => {
    const clean = String(id ?? '').trim()
    if (!clean) return { success: false, error: 'id is required' }
    const res = await cloudRequest(
      'DELETE',
      `/v1/notifications/subscriptions/${encodeURIComponent(clean)}`
    )
    if (!res.ok) return { success: false, error: res.error }
    return { success: true }
  })

  handleIpc('cloud:notifications:test', async (_event, subscriptionId?: string) => {
    const res = await cloudRequest(
      'POST',
      '/v1/notifications/test',
      subscriptionId ? { subscriptionId } : {},
      20_000
    )
    if (!res.ok) return { success: false, error: res.error }
    return { success: true, result: res.data.result }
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
