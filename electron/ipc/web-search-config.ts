/**
 * 联网搜索配置的纯逻辑（复用 pi-bridge/web-search，补充主进程子进程环境清理）。
 */

import { sanitizeChildEnv } from '../env-sanitize.js'

export {
  WEB_SEARCH_KEY_ENV_PREFIX,
  buildAgentWebSearchConfig,
  providerRequiresKey,
  webSearchConfigVersion,
  webSearchKeyEnv,
  type BuildAgentWebSearchOptions,
  type WebSearchConfig,
  type WebSearchConfigView,
  type WebSearchEndpoint,
  type WebSearchRuntimeProfile,
} from 'pi-bridge/web-search'

/** 子进程环境清理：复用统一 env-sanitize 剥离供应商/联网/云端密钥，避免 git hook 与外部工具读取主进程秘密 */
export function sanitizedChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return sanitizeChildEnv(base)
}
