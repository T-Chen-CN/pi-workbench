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
    base.ssrf = {
      allowRanges: [],
      trustEnvProxy: false,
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

/** 解析 IPv4 点分十进制字面量为 4 个 0..255 字节；非合法 IPv4 返回 null */
function parseIpv4Octets(raw: string): [number, number, number, number] | null {
  const parts = raw.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    if (part.length > 1 && part.startsWith('0')) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }
  return [octets[0], octets[1], octets[2], octets[3]]
}

function isPublicIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets
  if (a === 0) return false // 0.0.0.0/8 当前网络
  if (a === 10) return false // 10.0.0.0/8 私网
  if (a === 100 && b >= 64 && b <= 127) return false // 100.64.0.0/10 CGNAT
  if (a === 127) return false // 127.0.0.0/8 回环
  if (a === 169 && b === 254) return false // 169.254.0.0/16 链路本地与云元数据
  if (a === 172 && b >= 16 && b <= 31) return false // 172.16.0.0/12 私网
  if (a === 192 && b === 0 && c === 0) return false // 192.0.0.0/24 IETF 保留
  if (a === 192 && b === 0 && c === 2) return false // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return false // 192.168.0.0/16 私网
  if (a === 198 && (b === 18 || b === 19)) return false // 198.18.0.0/15 基准测试保留
  if (a === 198 && b === 51 && c === 100) return false // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false // 224.0.0.0/4 组播与 240.0.0.0/4 保留/广播
  return true
}

/** 解析 IPv6 字面量（支持 `::` 压缩与末尾嵌入 IPv4）为 8 个 16-bit 组；非法返回 null */
function parseIpv6Groups(raw: string): number[] | null {
  let text = raw.trim().toLowerCase()
  if (text.startsWith('[') && text.endsWith(']')) {
    text = text.slice(1, -1)
  }
  const zoneIdx = text.indexOf('%')
  if (zoneIdx >= 0) text = text.slice(0, zoneIdx)
  if (!text || !text.includes(':')) return null

  const doubleColonParts = text.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return []
    const tokens = segment.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]
      if (!token) return null
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = parseIpv4Octets(token)
        if (!v4) return null
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0])
    return groups && groups.length === 8 ? groups : null
  }

  const head = parseSegment(doubleColonParts[0])
  const tail = parseSegment(doubleColonParts[1])
  if (!head || !tail) return null
  const missing = 8 - (head.length + tail.length)
  if (missing < 1) return null
  return [...head, ...new Array<number>(missing).fill(0), ...tail]
}

/**
 * 判断 IPv4 / IPv6 字面量是否为可路由的公网地址（纯逻辑，零 Node 依赖）。
 * 必须拒绝回环、RFC1918 私网、CGNAT、链路本地/云元数据、ULA、组播、IPv4 映射 IPv6 私网与保留段，
 * 否则云端联网或 Web Push 投递会被用于 SSRF 内网探测。
 */
export function isPublicIpAddress(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const cleaned = raw.trim().toLowerCase()
  if (!cleaned) return false

  const v4 = parseIpv4Octets(cleaned)
  if (v4) return isPublicIpv4Octets(v4)

  const g = parseIpv6Groups(cleaned)
  if (!g) return false

  const isAllZero = g.every((n) => n === 0)
  if (isAllZero) return false // :: 未指定地址
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return false // ::1 回环
  }
  // ::ffff:0:0/96（IPv4 映射 IPv6）：按内嵌 IPv4 地址校验公网属性
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPublicIpv4Octets([(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff])
  }
  // ::/96（旧版 IPv4 兼容 IPv6）
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return false
  }
  // 64:ff9b::/96 与 64:ff9b:1::/48（NAT64）
  if (g[0] === 0x0064 && g[1] === 0xff9b) return false
  // 100::/64 丢弃前缀
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false
  // 2001:db8::/32 文档示例地址 / 2001:0::/32 Teredo
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0x0000)) return false
  // 2002::/16 6to4：校验内嵌 IPv4
  if (g[0] === 0x2002) {
    return isPublicIpv4Octets([(g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff])
  }
  // fc00::/7 唯一本地地址（ULA）
  if ((g[0] & 0xfe00) === 0xfc00) return false
  // fe80::/10 链路本地地址 / fec0::/10 旧站点本地地址
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return false
  // ff00::/8 组播地址
  if ((g[0] & 0xff00) === 0xff00) return false
  return true
}

/**
 * 校验单个 URL 是否为允许云端读取的公开 HTTP(S) URL。
 * 拒绝本地文件路径、`file://`、`data:`、`javascript:`、空主机名、内嵌认证信息、控制字符、
 * 全部私网/回环/CGNAT/云元数据 IPv4 与 IPv6 字面量及尾部点 FQDN（如 `localhost.`）；
 * 与服务端 DNS 解析检验 / `pi-web-access` 内置 SSRF 拦截共同构成纵深防线。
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
  const rawHost = parsed.hostname.toLowerCase()
  const host = rawHost.replace(/\.+$/, '')
  if (!host) return false
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return false
  }
  // IP 字面量（IPv4 或带括号/冒号的 IPv6）必须通过公网段校验
  if (host.startsWith('[') || host.includes(':') || /^\d+(?:\.\d+){3}$/.test(host)) {
    return isPublicIpAddress(host)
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
