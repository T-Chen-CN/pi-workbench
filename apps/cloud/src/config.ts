/**
 * 运行时配置。
 *
 * 只从环境变量取（systemd 的 EnvironmentFile），不读仓库内文件：
 * 服务器上不做代码检出，配置与密钥都随部署写入 /etc/pi-cloud/env。
 */

import { readFileSync } from 'node:fs'
import * as path from 'path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

function readPackageMeta(filePath: string): { name?: string; version?: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as {
      name?: unknown
      version?: unknown
    }
    return {
      name: typeof parsed?.name === 'string' ? parsed.name : undefined,
      version: typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined,
    }
  } catch {
    return null
  }
}

/**
 * 解析当前云端运行包版本号：
 * 1. 自包含部署包（`dist/config.js` → `../package.json`，`name: pi-cloud-runtime`）直接带根版本号；
 * 2. 单仓开发/单测（`apps/cloud/{src,dist}` → `../../../package.json`，`name: pi-workbench`）同步主版本号；
 * 3. 兜底读 `apps/cloud/package.json`。
 */
export function resolveRuntimeVersion(): string {
  const localPkg = readPackageMeta(path.resolve(HERE, '..', 'package.json'))
  if (localPkg?.name === 'pi-cloud-runtime' && localPkg.version) {
    return localPkg.version
  }
  const rootPkg = readPackageMeta(path.resolve(HERE, '..', '..', '..', 'package.json'))
  if (rootPkg?.name === 'pi-workbench' && rootPkg.version) {
    return rootPkg.version
  }
  return localPkg?.version || '0.1.0'
}

export interface CloudConfig {
  /** 对外域名，仅用于日志与 Web 客户端提示 */
  domain: string
  /** 只监听回环地址（Caddy 反代） */
  host: string
  port: number
  /** /var/lib/pi-cloud：账号、设备、会话、工单、outbox */
  dataDir: string
  /** 云端 Agent 的 workspaceDir / agentDir（SDK 要求存在） */
  workspaceDir: string
  agentDir: string
  /** 包内内置云端 Skills 目录（可选，存在时自动纳入 Pi SDK 原生技能发现） */
  bundledSkillsDir?: string
  /** 用户扩展云端 Skills 目录（默认 ${dataDir}/skills，后续放入 <name>/SKILL.md 自动生效） */
  userSkillsDir?: string
  /** AES-256-GCM 主密钥（base64，32 字节）；用于加密云端模型配置 */
  encryptionKey: Buffer
  /** cookie 签名密钥 */
  cookieSecret: string
  /** 生产模式下 cookie 带 Secure（本机 http 调试时不带） */
  secureCookies: boolean
  /** 服务版本，进 /v1/health 与协议握手 */
  version: string
  /** Web 客户端静态目录；空表示用包内默认（apps/cloud/web-dist 或部署包内 web） */
  webDir: string
  /** 可选：首次初始化 `/v1/setup` 所需的启动令牌，公网部署建议设置防抢注 */
  setupToken?: string
  /** 可选：Web Push VAPID `sub` 标识（`https://...` 或 `mailto:...`），缺省由 `PI_CLOUD_DOMAIN` 推导 */
  vapidSubject?: string
  /** 干净工作树自动回收的空闲延迟（毫秒，默认 10 分钟，由 PI_CLOUD_WORKTREE_RECLAIM_DELAY_MS 控制） */
  worktreeReclaimDelayMs?: number
  /** `/client/ws` 并发客户端连接上限（默认 32，由 PI_CLOUD_MAX_CLIENT_CONNECTIONS 控制） */
  maxClientConnections?: number
}

function normalizeVapidSubject(raw: string | undefined, domain: string): string | undefined {
  const explicit = raw?.trim()
  if (explicit) {
    if (!/^https:\/\/[^\s]+$/i.test(explicit) && !/^mailto:[^\s@]+@[^\s@]+$/i.test(explicit)) {
      throw new Error('PI_CLOUD_VAPID_SUBJECT must start with https:// or mailto:')
    }
    return explicit
  }
  const cleanDomain = domain
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase()
  if (
    !cleanDomain ||
    cleanDomain === 'localhost' ||
    cleanDomain.endsWith('.localhost') ||
    cleanDomain.endsWith('.local') ||
    /^\d+(?:\.\d+){3}$/.test(cleanDomain) ||
    cleanDomain.includes(':')
  ) {
    return undefined
  }
  return `https://${cleanDomain}`
}

function required(name: string): string {
  const value = process.env[name]
  if (!value || !value.trim()) throw new Error(`Missing required env ${name}`)
  return value.trim()
}

function decodeKey(raw: string): Buffer {
  const key = Buffer.from(raw, 'base64')
  if (key.length !== 32) {
    throw new Error('PI_CLOUD_ENC_KEY must be 32 bytes, base64 encoded')
  }
  return key
}

export function loadConfig(overrides: Partial<CloudConfig> = {}): CloudConfig {
  const dataDir = overrides.dataDir || process.env.PI_CLOUD_DATA_DIR || '/var/lib/pi-cloud'
  const envSetupToken = process.env.PI_CLOUD_SETUP_TOKEN?.trim()
  const envVapidSubject = process.env.PI_CLOUD_VAPID_SUBJECT?.trim()
  const rawReclaimDelay = process.env.PI_CLOUD_WORKTREE_RECLAIM_DELAY_MS
  const envReclaimDelay =
    rawReclaimDelay !== undefined && rawReclaimDelay.trim() !== ''
      ? Number(rawReclaimDelay)
      : undefined
  if (envReclaimDelay !== undefined && (!Number.isFinite(envReclaimDelay) || envReclaimDelay < 0)) {
    throw new Error(`Invalid PI_CLOUD_WORKTREE_RECLAIM_DELAY_MS: ${rawReclaimDelay}`)
  }
  const rawMaxClients = process.env.PI_CLOUD_MAX_CLIENT_CONNECTIONS
  const envMaxClients =
    rawMaxClients !== undefined && rawMaxClients.trim() !== '' ? Number(rawMaxClients) : undefined
  if (envMaxClients !== undefined && (!Number.isInteger(envMaxClients) || envMaxClients < 1)) {
    throw new Error(`Invalid PI_CLOUD_MAX_CLIENT_CONNECTIONS: ${rawMaxClients}`)
  }
  const config: CloudConfig = {
    domain: process.env.PI_CLOUD_DOMAIN || 'cloud.example.com',
    host: process.env.PI_CLOUD_HOST || '127.0.0.1',
    port: Number(process.env.PI_CLOUD_PORT || 8787),
    dataDir,
    workspaceDir: process.env.PI_CLOUD_WORKSPACE_DIR || path.join(dataDir, 'workspace'),
    agentDir: process.env.PI_CLOUD_AGENT_DIR || path.join(dataDir, 'agent'),
    bundledSkillsDir: path.resolve(HERE, '..', 'skills'),
    userSkillsDir: process.env.PI_CLOUD_SKILLS_DIR || path.join(dataDir, 'skills'),
    // 测试/嵌入调用方可以直接给 key 与 secret，不必先造环境变量
    encryptionKey: overrides.encryptionKey ?? decodeKey(required('PI_CLOUD_ENC_KEY')),
    cookieSecret: overrides.cookieSecret ?? required('PI_CLOUD_COOKIE_SECRET'),
    secureCookies: process.env.NODE_ENV === 'production',
    version: process.env.PI_CLOUD_VERSION?.trim() || resolveRuntimeVersion(),
    webDir: process.env.PI_CLOUD_WEB_DIR || '',
    ...(envSetupToken ? { setupToken: envSetupToken } : {}),
    ...(envReclaimDelay !== undefined ? { worktreeReclaimDelayMs: envReclaimDelay } : {}),
    ...(envMaxClients !== undefined ? { maxClientConnections: envMaxClients } : {}),
    ...overrides,
  }
  const resolvedVapidSubject = normalizeVapidSubject(
    overrides.vapidSubject ?? envVapidSubject,
    config.domain
  )
  if (resolvedVapidSubject) {
    config.vapidSubject = resolvedVapidSubject
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error(`Invalid PI_CLOUD_PORT: ${String(config.port)}`)
  }
  if (!Buffer.isBuffer(config.encryptionKey) || config.encryptionKey.length !== 32) {
    throw new Error('encryptionKey must be a 32-byte Buffer')
  }
  if (typeof config.cookieSecret !== 'string' || !config.cookieSecret.trim()) {
    throw new Error('cookieSecret must be a non-empty string')
  }
  if (config.secureCookies && config.cookieSecret.trim().length < 16) {
    throw new Error('PI_CLOUD_COOKIE_SECRET must be at least 16 characters in production')
  }
  if (
    config.worktreeReclaimDelayMs !== undefined &&
    (!Number.isFinite(config.worktreeReclaimDelayMs) || config.worktreeReclaimDelayMs < 0)
  ) {
    throw new Error(`Invalid worktreeReclaimDelayMs: ${String(config.worktreeReclaimDelayMs)}`)
  }
  if (
    config.maxClientConnections !== undefined &&
    (!Number.isInteger(config.maxClientConnections) || config.maxClientConnections < 1)
  ) {
    throw new Error(`Invalid maxClientConnections: ${String(config.maxClientConnections)}`)
  }
  return config
}
