/**
 * 进程无关的系统代理 `fetch` 包装层（零静态 `electron` 导入，纯 Node / Vitest 可直接引入）。
 *
 * - 主进程由 `electron/system-proxy.ts` 复用 `createSystemProxyFetch`，将 `http(s)` 请求路由到隔离的
 *   `session.fromPartition('pi-system-proxy')` / `electron.net.fetch`；
 * - Agent 与插件独立 `utilityProcess`（`agent-host-worker.ts` / `plugin-host-worker.ts`）通过
 *   `installUtilitySystemProxy()` 在真实 Electron 运行时按需加载 `electron.net.fetch`（Chromium NetworkService，
 *   跟随操作系统 HTTP / HTTPS / SOCKS5 / PAC 代理），默认 `credentials: 'omit'` 以避免读取或污染渲染层 Cookie；
 * - 回环地址（`localhost` / `127.0.0.1` / `::1`）始终直连原始 `fetch`，防止本机服务被系统代理劫持。
 */

import { createRequire } from 'module'

export type FetchInput = string | URL | Request

export type FetchLike = (input: FetchInput, init?: RequestInit) => Promise<Response>

export type NetFetchInit = RequestInit & {
  bypassCustomProtocolHandlers?: boolean
}

export type NetFetchLike = (input: string | Request, init?: NetFetchInit) => Promise<Response>

export interface SystemProxyFetchDeps {
  isEnabled: () => boolean
  isAppReady: () => boolean
  baseFetch: FetchLike
  netFetch: NetFetchLike | null
}

/** 回环地址直连不走系统代理，防止本机 Vite / OAuth 回调 / 局部测试服务被代理劫持 */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase()
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      hostname.endsWith('.localhost')
    )
  } catch {
    return false
  }
}

/** 提取 http(s) URL；非 http(s)（如 file:/data:/blob: 或非法地址）返回 null，交回原始 fetch */
export function extractHttpUrl(input: FetchInput): string | null {
  let raw: string | null = null
  if (typeof input === 'string') {
    raw = input
  } else if (input instanceof URL) {
    raw = input.href
  } else if (typeof input === 'object' && input !== null && 'url' in input && typeof input.url === 'string') {
    raw = input.url
  }
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

/**
 * 构造可热切换的全局 fetch 包装器。
 * 保持单一函数身份：即便第三方 SDK 在初始化时缓存了 `globalThis.fetch`，开关切换仍能即时生效。
 */
export function createSystemProxyFetch(deps: SystemProxyFetchDeps): FetchLike {
  return (input: FetchInput, init?: RequestInit): Promise<Response> => {
    if (!deps.isEnabled() || !deps.netFetch || !deps.isAppReady()) {
      return deps.baseFetch(input, init)
    }
    const httpUrl = extractHttpUrl(input)
    if (!httpUrl || isLoopbackUrl(httpUrl)) {
      return deps.baseFetch(input, init)
    }
    const target: string | Request = input instanceof URL ? input.toString() : input
    const nextInit: NetFetchInit = init
      ? { ...init, bypassCustomProtocolHandlers: true }
      : { bypassCustomProtocolHandlers: true }
    return deps.netFetch(target, nextInit)
  }
}

const requireFromHere = createRequire(import.meta.url)

/**
 * 仅在真实 Electron utilityProcess 运行时按需加载 `electron.net.fetch`。
 * 纯 Node / Vitest 环境下 `process.versions.electron` 为空，直接返回 null 避免加载 electron 占位包。
 * 默认附带 `credentials: 'omit'`，避免子进程出站请求读取或写入渲染层 defaultSession 的 Cookie。
 */
export function resolveUtilityNetFetch(): NetFetchLike | null {
  if (!process.versions.electron) return null
  try {
    const mod = requireFromHere('electron') as {
      net?: { fetch?: NetFetchLike }
    }
    const rawFetch = mod?.net?.fetch
    if (typeof rawFetch !== 'function') return null
    const bound = rawFetch.bind(mod.net)
    return (input, init) =>
      bound(input, {
        ...init,
        credentials: init?.credentials ?? 'omit',
      })
  } catch {
    return null
  }
}

export interface UtilityProxyLogger {
  info?: (...args: unknown[]) => void
  log?: (...args: unknown[]) => void
}

export interface UtilitySystemProxyOptions {
  getEnabled: () => boolean
  /** 测试可显式注入替身；未传时自动探测 Electron utilityProcess 的 `electron.net.fetch` */
  netFetch?: NetFetchLike | null
  logger?: UtilityProxyLogger
  label?: string
  /** 是否在挂载瞬间立即记录一次开关状态（默认 false，待首帧同步到真实设置后再记录） */
  logOnInstall?: boolean
}

export interface UtilitySystemProxyHandle {
  refresh: () => void
  uninstall: () => void
  isInstalled: () => boolean
}

/**
 * 在 Electron `utilityProcess` 中挂载可热切换的系统代理 `globalThis.fetch` 包装器。
 * 必须在顶层导入（如 `pi-bridge` / `pi-coding-agent`）完成之后、发起任何网络请求之前调用，
 * 以便第三方 `http-dispatcher` 检测到用户已主动接管 `globalThis.fetch` 并保留该包装器。
 */
export function installUtilitySystemProxy(
  options: UtilitySystemProxyOptions
): UtilitySystemProxyHandle {
  const resolvedNetFetch =
    options.netFetch !== undefined ? options.netFetch : resolveUtilityNetFetch()
  if (!resolvedNetFetch || typeof globalThis.fetch !== 'function') {
    return {
      refresh: () => undefined,
      uninstall: () => undefined,
      isInstalled: () => false,
    }
  }

  const originalFetch = globalThis.fetch
  const baseFetch: FetchLike = originalFetch.bind(globalThis)
  const wrapped = createSystemProxyFetch({
    isEnabled: () => Boolean(options.getEnabled()),
    isAppReady: () => true,
    baseFetch,
    netFetch: resolvedNetFetch,
  })
  globalThis.fetch = wrapped as typeof globalThis.fetch

  let active = true
  let lastLoggedEnabled: boolean | null = null
  const label = options.label ?? '[UtilityProcess]'

  const logIfChanged = (): void => {
    if (!active) return
    const enabled = Boolean(options.getEnabled())
    if (enabled === lastLoggedEnabled) return
    lastLoggedEnabled = enabled
    const message = `${label} System proxy ${enabled ? 'enabled' : 'disabled'}`
    if (typeof options.logger?.info === 'function') {
      options.logger.info(message)
    } else if (typeof options.logger?.log === 'function') {
      options.logger.log(message)
    }
  }

  if (options.logOnInstall) {
    logIfChanged()
  }

  return {
    refresh: logIfChanged,
    uninstall: () => {
      if (!active) return
      active = false
      if (globalThis.fetch === (wrapped as typeof globalThis.fetch)) {
        globalThis.fetch = originalFetch
      }
      lastLoggedEnabled = null
    },
    isInstalled: () => active,
  }
}
