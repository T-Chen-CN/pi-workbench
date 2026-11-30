/**
 * 联网搜索的供应商目录（主进程侧，复导出 pi-bridge/web-search 唯一事实源）。
 *
 * `keyField` 是 pi-web-access 在 web-search.json 里读取的 Key 字段名；
 * `null` 表示该供应商不需要 Key。渲染层有一份展示用的同名目录，
 * 两者的 id / keyField 由 `tests/electron/web-search.test.ts` 保证一致。
 */

export {
  WEB_SEARCH_PROVIDER_IDS,
  WEB_SEARCH_PROVIDERS,
  getWebSearchProvider,
  isWebSearchProviderId,
  type WebSearchProviderId,
  type WebSearchProviderSpec,
} from 'pi-bridge/web-search'
