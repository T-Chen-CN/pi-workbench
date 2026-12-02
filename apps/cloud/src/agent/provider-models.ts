/**
 * 云端供应商校验（F-13 / A-16 / D24）。
 *
 * 配置只接受 8 家白名单内的 provider，模型必须存在于 Pi 内置 catalog —— 这两步
 * 是纯本地判断，不发请求。`/models` 只用来做一次**轻量 Key 探测**：401/403 拒绝，
 * 连不上按可用处理（云端不该因为供应商抖动而拒绝一份有效 Key）。
 *
 * 为什么不再自己拉模型清单：catalog 才是模型的唯一真值，供应商的 `/models`
 * 经常和实际可用的 chat 模型对不上（多出 embedding / 别名），照它列会让用户选到
 * 一个跑不起来的 id。
 */

import {
  builtinCatalogModel,
  builtinCatalogModels,
  filterEffectiveCatalogModels,
  isApiKeyProviderId,
  isInvalidKeyProbeResponse,
  isPresetProviderId,
  isRemoteCatalogEffective,
  providerModelsHeaders,
  providerModelsProbeRequest,
  type TrackedModelsStore,
} from 'pi-bridge'

/** 供应商 `/models` 的鉴权头 */
export function modelsHeaders(providerId: string, apiKey: string): Record<string, string> {
  return providerModelsHeaders(providerId, apiKey)
}

export type CatalogModelSummary = {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  vision: boolean
}

type CatalogModelLike = {
  id: string
  name?: string
  baseUrl?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  input?: readonly string[]
}

function toSummary(model: CatalogModelLike): CatalogModelSummary {
  return {
    id: model.id,
    name: model.name ?? model.id,
    contextWindow: model.contextWindow ?? 0,
    maxTokens: model.maxTokens ?? 0,
    reasoning: model.reasoning === true,
    vision: Array.isArray(model.input) && model.input.includes('image'),
  }
}

/**
 * 合并内置快照与 `models-store.json` 远端刷新目录（D12 / D26）：
 * - 远端快照比内置更新且非空时，叠加远端新增模型并按远端 id 集合过滤上游已下架模型；
 * - 否则回落到内置快照，保证离线或首启时目录始终可用。
 */
async function effectiveProviderModels(
  providerId: string,
  modelsStore?: TrackedModelsStore
): Promise<{ models: CatalogModelLike[]; source: 'remote' | 'bundled' }> {
  if (!isPresetProviderId(providerId)) return { models: [], source: 'bundled' }
  const builtin = builtinCatalogModels(providerId) as readonly CatalogModelLike[]
  if (!modelsStore) return { models: [...builtin], source: 'bundled' }

  const entry = await modelsStore.read(providerId).catch(() => undefined)
  const remoteList = Array.isArray(entry?.models) ? (entry.models as readonly CatalogModelLike[]) : []
  if (remoteList.length === 0 || !isRemoteCatalogEffective(entry?.lastModified)) {
    return { models: [...builtin], source: 'bundled' }
  }

  const byId = new Map<string, CatalogModelLike>()
  for (const item of builtin) {
    if (item && typeof item.id === 'string' && item.id) byId.set(item.id, item)
  }
  const remoteIds: string[] = []
  for (const item of remoteList) {
    if (!item || typeof item.id !== 'string' || !item.id) continue
    remoteIds.push(item.id)
    const fallback = byId.get(item.id)
    byId.set(item.id, fallback ? { ...fallback, ...item } : item)
  }
  const filtered = filterEffectiveCatalogModels([...byId.values()], {
    lastModified: entry?.lastModified,
    ids: remoteIds,
  })
  return { models: filtered, source: 'remote' }
}

/** 该 provider 的内置 catalog 模型（同步版，保留兼容单测与纯离线调用） */
export function catalogModelList(providerId: string): CatalogModelSummary[] {
  return (builtinCatalogModels(providerId) as readonly CatalogModelLike[]).map(toSummary)
}

/** 该 provider 的生效 catalog 模型（叠加 `models-store.json` 远端增量，与桌面端保持同源） */
export async function resolveCatalogModels(
  providerId: string,
  modelsStore?: TrackedModelsStore
): Promise<{ models: CatalogModelSummary[]; source: 'remote' | 'bundled' }> {
  const { models, source } = await effectiveProviderModels(providerId, modelsStore)
  return { models: models.map(toSummary), source }
}

export function isCatalogModel(providerId: string, modelId: string): boolean {
  return builtinCatalogModel(providerId, modelId) !== undefined
}

export async function isEffectiveCatalogModel(
  providerId: string,
  modelId: string,
  modelsStore?: TrackedModelsStore
): Promise<boolean> {
  const { models } = await effectiveProviderModels(providerId, modelsStore)
  return models.some((model) => model.id === modelId)
}

export function isKnownProvider(providerId: string): boolean {
  return isPresetProviderId(providerId)
}

export function isApiKeySupportedProvider(providerId: string): boolean {
  return isApiKeyProviderId(providerId)
}

export type KeyProbeResult = { ok: true; warning?: string } | { ok: false; reason: string }

/** 从非 2xx 响应体提取简短可读错误信息与原始片段（绝不回显原始 Key） */
async function readProbeErrorDetail(
  response: Response,
  apiKey: string
): Promise<{ detail: string; rawText: string }> {
  try {
    const raw = (await response.text()).slice(0, 4096)
    let detail = ''
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown }
      if (typeof parsed?.error === 'string') detail = parsed.error
      else if (parsed?.error && typeof parsed.error.message === 'string') detail = parsed.error.message
      else if (typeof parsed?.message === 'string') detail = parsed.message
    } catch {
      // 非 JSON 响应体：忽略 HTML 整页，只取简短纯文本
      if (raw && !/^\s*</.test(raw)) detail = raw
    }
    const clean = (apiKey ? detail.split(apiKey).join('***') : detail)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160)
    return { detail: clean, rawText: raw }
  } catch {
    return { detail: '', rawText: '' }
  }
}

/**
 * 一次性 Key 探测：拿 catalog 里的 baseUrl 请求 `/models`。
 *
 * 判据：
 * - 非法 Header 字符（换行 / 非 ASCII）或纯 OAuth 供应商直接拒绝；
 * - 复用 `isInvalidKeyProbeResponse` 判定真无效 Key（放行 Google 地区受限 400 并记告警）；
 * - 供应商不提供清单（404/405/501）、上游限流/故障（429/5xx）或网络抖动按可用放行并记告警。
 */
export async function probeProviderKey(
  input: { providerId: string; apiKey: string; modelsStore?: TrackedModelsStore },
  timeoutMs = 6_000
): Promise<KeyProbeResult> {
  if (!isApiKeyProviderId(input.providerId)) {
    return {
      ok: false,
      reason: `${input.providerId} 仅支持 OAuth 登录，云端暂不支持 API Key 配置`,
    }
  }
  // 含非法 HTTP Header 字符（如换行 / 非 ASCII）在 fetch 会抛 TypeError，必须判无效而非网络抖动
  if (/[^\t\x20-\x7e]/.test(input.apiKey)) {
    return { ok: false, reason: 'API Key 包含非法字符，请检查是否误粘贴了空格或换行' }
  }

  // 仅信任内置白名单目录的 baseUrl（防止可变 models-store.json 篡改探测目标导致 API Key 外泄）
  const builtin = builtinCatalogModels(input.providerId)
  const model = builtin.find((item) => typeof item.baseUrl === 'string' && item.baseUrl)
  const baseUrl = model?.baseUrl?.replace(/\/+$/, '')
  if (!baseUrl) return { ok: true, warning: 'catalog 里没有 baseUrl，跳过探测' }

  const request = providerModelsProbeRequest(input.providerId, baseUrl, input.apiKey)
  let response: Response
  try {
    response = await fetch(request.url, {
      headers: request.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: true, warning: `探测未完成（${message.slice(0, 120)}），按可用处理` }
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined)
    return { ok: true, warning: `探测收到重定向（HTTP ${response.status}），已拒绝跟随以保护凭据` }
  }

  if (response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return { ok: true }
  }
  if ([404, 405, 501].includes(response.status)) {
    await response.body?.cancel().catch(() => undefined)
    return { ok: true, warning: `供应商不提供模型清单（HTTP ${response.status}）` }
  }

  const { detail, rawText } = await readProbeErrorDetail(response, input.apiKey)
  if (response.status === 429 || response.status >= 500) {
    return {
      ok: true,
      warning: detail
        ? `供应商暂时受限或服务抖动（HTTP ${response.status}：${detail}），按可用处理`
        : `供应商暂时受限或服务抖动（HTTP ${response.status}），按可用处理`,
    }
  }
  if (isInvalidKeyProbeResponse(input.providerId, response.status, rawText)) {
    return {
      ok: false,
      reason: detail
        ? `供应商拒绝了这把 Key（HTTP ${response.status}）：${detail}`
        : `供应商拒绝了这把 Key（HTTP ${response.status}）`,
    }
  }
  if (response.status === 400 && rawText.toLowerCase().includes('location is not supported')) {
    return {
      ok: true,
      warning: detail
        ? `供应商提示地区受限（HTTP 400：${detail}），按可用处理`
        : '供应商提示地区受限（HTTP 400），按可用处理',
    }
  }
  return {
    ok: false,
    reason: detail ? `供应商返回 HTTP ${response.status}：${detail}` : `供应商返回 HTTP ${response.status}`,
  }
}
