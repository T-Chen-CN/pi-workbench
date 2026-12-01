/**
 * 云端联网搜索运行时管理：加密配置存取、`web-search.json` 生成、环境变量注入与纵深 URL 守卫。
 *
 * 约束：
 * 1. 明文 API Key 永不落盘：`cloud.db` 只存 AES-256-GCM 密文，`${agentDir}/web-search.json`
 *    只写 `$PI_WORKBENCH_WEB_SEARCH_KEY_<PROVIDER>` 引用。
 * 2. `pi-web-access/utils.ts` 首次加载时会缓存 `process.env.PI_CODING_AGENT_DIR`，
 *    因此 `applyCloudWebSearchRuntime` 必须在 `AgentManager.initialize()` 首次加载扩展前调用。
 * 3. `createCloudWebGuardExtension()` 在 `tool_call` 层二次阻断非 `http(s)`、本地路径与本机/云元数据
 *    目标，与 `pi-web-access` 内置 `ssrf-protection.ts` 形成双重防线。
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { writeJsonAtomicAsync } from 'pi-bridge/atomic-json'
import {
  WEB_SEARCH_PROVIDER_IDS,
  WEB_SEARCH_TOOL_NAMES,
  buildAgentWebSearchConfig,
  emptyWebSearchConfig,
  extractFetchContentTargets,
  getWebSearchProvider,
  isAllowedCloudFetchUrl,
  isWebSearchProviderId,
  normalizeWebSearchEndpoint,
  normalizeWebSearchKeys,
  providerRequiresKey,
  toWebSearchConfigView,
  webSearchKeyEnv,
  type WebSearchConfig,
  type WebSearchConfigView,
  type WebSearchProviderId,
} from 'pi-bridge/web-search'
import { decryptSecret, encryptSecret } from '../secure/config-crypto.js'
import type { CloudStore, CloudWebSearchRecord } from '../store/store.js'

const requireFromCloud = createRequire(import.meta.url)

export interface CloudWebSearchLogger {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
}

export interface SaveCloudWebSearchInput {
  provider?: unknown
  endpoint?: unknown
  keys?: unknown
  clearKeys?: unknown
}

export type SaveCloudWebSearchResult =
  | { ok: true; config: WebSearchConfig; view: WebSearchConfigView }
  | { ok: false; error: string }

/** 读取并解密云端联网搜索配置；解密失败的单个 Key 会安全跳过而不阻塞其他供应商 */
export function loadCloudWebSearchConfig(
  store: CloudStore,
  encryptionKey: Buffer,
  logger?: CloudWebSearchLogger
): WebSearchConfig {
  const stored = store.getWebSearchConfig()
  if (!stored) return emptyWebSearchConfig()
  const provider = isWebSearchProviderId(stored.provider) ? stored.provider : null
  const endpoint = normalizeWebSearchEndpoint(stored.endpoint)
  const keys: Partial<Record<WebSearchProviderId, string>> = {}
  const ciphers = stored.keyCiphers ?? {}
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    const cipher = ciphers[id]
    if (typeof cipher !== 'string' || !cipher) continue
    try {
      const decrypted = decryptSecret(cipher, encryptionKey).trim()
      if (decrypted) keys[id] = decrypted
    } catch {
      logger?.warn(`[cloud] failed to decrypt web search key for provider "${id}"`)
    }
  }
  return { provider, endpoint, keys }
}

/** 校验、合并并加密落盘云端联网搜索配置 */
export async function saveCloudWebSearchConfig(
  store: CloudStore,
  encryptionKey: Buffer,
  input: SaveCloudWebSearchInput,
  logger?: CloudWebSearchLogger
): Promise<SaveCloudWebSearchResult> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Invalid web search configuration' }
  }
  const provider =
    input.provider === null || input.provider === undefined || input.provider === ''
      ? null
      : isWebSearchProviderId(input.provider)
        ? input.provider
        : undefined
  if (provider === undefined) {
    return { ok: false, error: 'Unknown web search provider' }
  }

  const existing = loadCloudWebSearchConfig(store, encryptionKey, logger)
  const incomingKeys = normalizeWebSearchKeys(input.keys)
  const clearSet = new Set<WebSearchProviderId>()
  if (Array.isArray(input.clearKeys)) {
    for (const item of input.clearKeys) {
      if (isWebSearchProviderId(item)) clearSet.add(item)
    }
  }

  const mergedKeys: Partial<Record<WebSearchProviderId, string>> = { ...existing.keys }
  for (const id of clearSet) {
    delete mergedKeys[id]
  }
  for (const [id, value] of Object.entries(incomingKeys) as Array<[WebSearchProviderId, string]>) {
    mergedKeys[id] = value
  }

  const config: WebSearchConfig = {
    provider,
    endpoint:
      input.endpoint === undefined
        ? existing.endpoint
        : normalizeWebSearchEndpoint(input.endpoint),
    keys: mergedKeys,
  }

  if (provider) {
    const spec = getWebSearchProvider(provider)
    if (providerRequiresKey(spec) && !config.keys[provider]) {
      return { ok: false, error: 'API key is required for this provider' }
    }
  }

  const keyCiphers: Partial<Record<WebSearchProviderId, string>> = {}
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    const value = config.keys[id]
    if (value) keyCiphers[id] = encryptSecret(value, encryptionKey)
  }

  const record: CloudWebSearchRecord = {
    provider: config.provider,
    endpoint: config.endpoint,
    keyCiphers,
    updatedAt: Date.now(),
  }
  await store.saveWebSearchConfig(record)

  return { ok: true, config, view: toWebSearchConfigView(config) }
}

/**
 * 把云端联网配置写入 `${agentDir}/web-search.json`（profile: 'cloud'）并同步环境变量。
 * 必须在首次加载 `pi-web-access` 之前调用，确保 `PI_CODING_AGENT_DIR` 指向云端 `agentDir`。
 */
export async function applyCloudWebSearchRuntime(
  agentDir: string,
  config: WebSearchConfig
): Promise<string> {
  process.env.PI_CODING_AGENT_DIR = agentDir
  const filePath = path.join(agentDir, 'web-search.json')
  await writeJsonAtomicAsync(filePath, buildAgentWebSearchConfig(config, { profile: 'cloud' }), {
    backup: false,
  })
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    const envName = webSearchKeyEnv(id)
    const key = config.keys[id]
    if (key) {
      process.env[envName] = key
    } else {
      delete process.env[envName]
    }
  }
  return filePath
}

/** 解析已随运行包分发的 `pi-web-access` 扩展根目录；缺失时降级为空数组 */
export function resolveCloudWebAccessExtensionPaths(logger?: CloudWebSearchLogger): string[] {
  try {
    const pkgPath = requireFromCloud.resolve('pi-web-access/package.json')
    const root = path.dirname(pkgPath)
    const entry = path.join(root, 'dist', 'index.js')
    if (!existsSync(entry)) {
      logger?.warn(`[cloud] pi-web-access entry missing: ${entry}`)
      return []
    }
    return [root]
  } catch (error) {
    logger?.warn('[cloud] pi-web-access is unavailable:', error)
    return []
  }
}

const CLOUD_WEB_GUARD_TOOLS = new Set<string>(WEB_SEARCH_TOOL_NAMES)

function hasDisallowedProxyParam(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const record = input as Record<string, unknown>
  if (!('proxy' in record)) return false
  const value = record.proxy
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  return true
}

/**
 * 云端联网工具纵深守卫（fail-closed）：
 * - 覆盖全部 `WEB_SEARCH_TOOL_NAMES`（`web_search` / `fetch_content` / `get_search_content` / `source_check`），
 *   禁止通过 `proxy` 入参覆盖代理地址，否则 `pi-web-access` 会跳过 SSRF 检查直连内网并污染全局 fetch；
 * - 校验 `fetch_content` / `source_check` 目标 URL 仅为公开 `http(s)`，拒绝本地路径与私网/元数据地址；
 * - 任何解析异常一律阻断，绝不把异常抛给 Pi SDK 分发循环。
 */
export function createCloudWebGuardExtension(logger?: CloudWebSearchLogger): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', async (event) => {
      try {
        if (!CLOUD_WEB_GUARD_TOOLS.has(event.toolName)) return undefined
        if (hasDisallowedProxyParam(event.input)) {
          logger?.warn(`[cloud] blocked ${event.toolName} call with custom proxy parameter`)
          return {
            block: true,
            reason: `Blocked ${event.toolName}: custom "proxy" parameter is not allowed on cloud.`,
          }
        }
        if (event.toolName === 'fetch_content' || event.toolName === 'source_check') {
          const targets = extractFetchContentTargets(event.input)
          for (const target of targets) {
            if (!isAllowedCloudFetchUrl(target)) {
              logger?.warn(`[cloud] blocked ${event.toolName} target: ${target.slice(0, 160)}`)
              return {
                block: true,
                reason: `Blocked ${event.toolName} target "${target}": only public http:// and https:// URLs are allowed on cloud.`,
              }
            }
          }
        }
        return undefined
      } catch (error) {
        logger?.warn(`[cloud] web guard failed, blocking ${event.toolName}:`, error)
        return {
          block: true,
          reason: `Cloud web guard could not validate this ${event.toolName} request, so it was blocked.`,
        }
      }
    })
  }
}
