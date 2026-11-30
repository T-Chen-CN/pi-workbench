/**
 * 联网搜索的跨端纯逻辑与供应商目录（桌面端、云端服务与前端 UI 共用单一事实源）。
 *
 * 约定：
 * - 只包含类型、常量与纯函数，零 Node / Electron 运行时依赖，浏览器端可安全引入。
 * - `keyField` 是 pi-web-access 在 `web-search.json` 里读取的 Key 字段名；`null` 表示免 Key。
 * - 下发给扩展的配置绝不写明文 Key，只写 `$PI_WORKBENCH_WEB_SEARCH_KEY_<PROVIDER>` 引用。
 */

export const WEB_SEARCH_PROVIDER_IDS = [
  'tavily',
  'exa',
  'brave',
  'firecrawl',
  'perplexity',
  'parallel',
  'jina',
  'bocha',
  'zai',
  'duckduckgo',
] as const

export type WebSearchProviderId = (typeof WEB_SEARCH_PROVIDER_IDS)[number]

/** pi-web-access 暴露的只读联网工具名（与 tool-policy.ts READ_ONLY_TOOLS 一致） */
export const WEB_SEARCH_TOOL_NAMES = [
  'web_search',
  'fetch_content',
  'get_search_content',
  'source_check',
] as const

export type WebSearchToolName = (typeof WEB_SEARCH_TOOL_NAMES)[number]

export interface WebSearchProviderSpec {
  id: WebSearchProviderId
  /** web-search.json 中的 Key 字段名；null 表示免 Key */
  keyField: string | null
  /** 是否支持 global / china 端点切换（目前只有智谱） */
  endpoint?: boolean
}

export const WEB_SEARCH_PROVIDERS: readonly WebSearchProviderSpec[] = [
  { id: 'tavily', keyField: 'tavilyApiKey' },
  { id: 'exa', keyField: 'exaApiKey' },
  { id: 'brave', keyField: 'braveApiKey' },
  { id: 'firecrawl', keyField: 'firecrawlApiKey' },
  { id: 'perplexity', keyField: 'perplexityApiKey' },
  { id: 'parallel', keyField: 'parallelApiKey' },
  { id: 'jina', keyField: 'jinaApiKey' },
  { id: 'bocha', keyField: 'bochaApiKey' },
  { id: 'zai', keyField: 'zaiApiKey', endpoint: true },
  { id: 'duckduckgo', keyField: null },
]

export function isWebSearchProviderId(value: unknown): value is WebSearchProviderId {
  return (
    typeof value === 'string' &&
    (WEB_SEARCH_PROVIDER_IDS as readonly string[]).includes(value)
  )
}

export function getWebSearchProvider(
  id: WebSearchProviderId
): WebSearchProviderSpec | undefined {
  return WEB_SEARCH_PROVIDERS.find((provider) => provider.id === id)
}

/** 环境变量名前缀：按供应商分别注入，切换来源不会覆盖旧会话正在使用的 Key */
export const WEB_SEARCH_KEY_ENV_PREFIX = 'PI_WORKBENCH_WEB_SEARCH_KEY'

export function webSearchKeyEnv(provider: WebSearchProviderId): string {
  return `${WEB_SEARCH_KEY_ENV_PREFIX}_${provider.toUpperCase()}`
}

export type WebSearchEndpoint = 'global' | 'china'

export interface WebSearchConfig {
  /** null 表示尚未选择来源，交给扩展的默认路由 */
  provider: WebSearchProviderId | null
  endpoint: WebSearchEndpoint
  /** 明文 Key（只在服务端/主进程内存中存在；磁盘上为密文，绝不回传前端） */
  keys: Partial<Record<WebSearchProviderId, string>>
}

/** 前端可见的脱敏配置视图：绝不含明文 Key，仅告知哪些供应商已配置 */
export interface WebSearchConfigView {
  provider: WebSearchProviderId | null
  endpoint: WebSearchEndpoint
  configuredKeys: Partial<Record<WebSearchProviderId, boolean>>
}

export const WEB_SEARCH_MAX_KEY_LENGTH = 4096

export function emptyWebSearchConfig(): WebSearchConfig {
  return { provider: null, endpoint: 'china', keys: {} }
}

export function normalizeWebSearchEndpoint(value: unknown): WebSearchEndpoint {
  return value === 'global' ? 'global' : 'china'
}

export function normalizeWebSearchKeys(
  value: unknown
): Partial<Record<WebSearchProviderId, string>> {
  const keys: Partial<Record<WebSearchProviderId, string>> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return keys
  for (const [provider, key] of Object.entries(value as Record<string, unknown>)) {
    if (!isWebSearchProviderId(provider)) continue
    if (typeof key !== 'string') continue
    const trimmed = key.trim()
    if (trimmed.length === 0) continue
    keys[provider] = trimmed.slice(0, WEB_SEARCH_MAX_KEY_LENGTH)
  }
  return keys
}

export function toWebSearchConfigView(config: WebSearchConfig): WebSearchConfigView {
  const configuredKeys: Partial<Record<WebSearchProviderId, boolean>> = {}
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    if (config.keys[id]) configuredKeys[id] = true
  }
  return {
    provider: config.provider,
    endpoint: config.endpoint,
    configuredKeys,
  }
}

/** 需要 Key 才能工作的供应商；Exa 允许留空走免 Key 的 MCP 通道 */
export function providerRequiresKey(spec: WebSearchProviderSpec | undefined): boolean {
  if (!spec || !spec.keyField) return false
  return spec.id !== 'exa'
}

export type WebSearchRuntimeProfile = 'desktop' | 'cloud'

export interface BuildAgentWebSearchOptions {
  profile?: WebSearchRuntimeProfile
}

/**
 * 生成下发给 pi-web-access 扩展的配置（`web-search.json`）。
 *
 * - `toolActivation: 'eager'` / `toolExposure: 'direct'`：工具常驻声明，由应用白名单决定可用性。
 * - `profile: 'cloud'` 额外关闭所有宿主机/桌面特性（浏览器打开、浏览器 Cookie、本地视频、
 *   YouTube 抽取、GitHub 磁盘克隆、TUI 斜杠命令），限定 `fetch.allowedModes` 仅使用安全模式。
 */
export function buildAgentWebSearchConfig(
  config: WebSearchConfig,
  options?: BuildAgentWebSearchOptions
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    toolActivation: 'eager',
    toolExposure: 'direct',
  }
  if (options?.profile === 'cloud') {
    base.autoOpenBrowser = false
    base.allowBrowserCookies = false
    base.githubClone = { enabled: false }
    base.youtube = { enabled: false }
    base.video = { enabled: false }
    base.commands = {
      websearch: { enabled: false },
      curator: { enabled: false },
      search: { enabled: false },
      'google-account': { enabled: false },
    }
    base.fetch = {
      defaultMode: 'readable',
      allowedModes: ['readable', 'raw', 'answer'],
    }
  }
  if (!config.provider) return base
  const spec = getWebSearchProvider(config.provider)
  const result: Record<string, unknown> = {
    provider: config.provider,
    ...base,
  }
  if (spec?.endpoint) result.zaiEndpoint = config.endpoint
  if (spec?.keyField && config.keys[config.provider]) {
    result[spec.keyField] = `$${webSearchKeyEnv(config.provider)}`
  }
  return result
}

/** 配置版本：用于判断新会话或云端运行时是否需要重新加载扩展以读取新配置 */
export function webSearchConfigVersion(
  config: WebSearchConfig,
  options?: BuildAgentWebSearchOptions
): string {
  return JSON.stringify(buildAgentWebSearchConfig(config, options))
}

/**
 * 校验单个 URL 是否为允许云端读取的公开 HTTP(S) URL。
 * 拒绝本地文件路径、`file://`、`data:`、`javascript:`、空主机名、内嵌认证信息与控制字符；
 * 与 pi-web-access 内置 `ssrf-protection.ts` 的 DNS / 私网 IP / 重定向拦截共同构成双重防线。
 */
export function isAllowedCloudFetchUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4096) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!parsed.hostname) return false
  if (parsed.username || parsed.password) return false
  const host = parsed.hostname.toLowerCase()
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host === '169.254.169.254' ||
    host === '[::1]' ||
    host === '::1'
  ) {
    return false
  }
  return true
}

/** 从 `fetch_content` 工具入参提取所有待访问的目标（支持 `url` 与 `urls` 字段） */
export function extractFetchContentTargets(args: unknown): string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return []
  const record = args as Record<string, unknown>
  const targets: string[] = []
  if (typeof record.url === 'string' && record.url.trim()) {
    targets.push(record.url.trim())
  }
  if (Array.isArray(record.urls)) {
    for (const item of record.urls) {
      if (typeof item === 'string' && item.trim()) {
        targets.push(item.trim())
      }
    }
  } else if (typeof record.urls === 'string' && record.urls.trim()) {
    // pi-web-access 容错解析 JSON 数组字符串
    try {
      const parsed = JSON.parse(record.urls)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) targets.push(item.trim())
        }
      } else {
        targets.push(record.urls.trim())
      }
    } catch {
      targets.push(record.urls.trim())
    }
  }
  return targets
}
