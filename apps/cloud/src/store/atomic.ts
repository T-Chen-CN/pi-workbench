/**
 * 原子 JSON 落盘（服务器版）：底层复用 `pi-bridge` 统一实现。
 */
import { readJsonAsyncWithBackup, writeJsonAtomicAsync } from 'pi-bridge/atomic-json'

export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: { backup?: boolean } = {}
): Promise<void> {
  await writeJsonAtomicAsync(filePath, value, {
    backup: options.backup ?? false,
    fsync: true,
  })
}

export async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  const result = await readJsonAsyncWithBackup<T>(filePath)
  return result.source !== undefined ? (result.data as T) : fallback
}
