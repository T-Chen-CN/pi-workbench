/**
 * 云端文本归一化与中英文分词工具：
 * 供记忆去重、记忆相关性检索与知识/工具检索共用，避免重复实现并保证口吻一致。
 */

/** 归一化用于记忆去重的紧凑键（去空白、去常见中英文标点、统一小写） */
export function normalizeMemoryDedupKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s"'`.,，。!！?？:：;；\-—_/\\()（）[\]【】]+/g, '')
    .trim()
}

/** 提取中英文检索词元，并为 3 字及以上中文词组补齐 2-gram 以提升召回率 */
export function tokenizeSearchText(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const match of lower.matchAll(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]{2,}/g)) {
    const word = match[0]
    tokens.add(word)
    if (/^[\u4e00-\u9fff]{3,}$/.test(word)) {
      for (let i = 0; i < word.length - 1; i += 1) {
        tokens.add(word.slice(i, i + 2))
      }
    }
  }
  return tokens
}
