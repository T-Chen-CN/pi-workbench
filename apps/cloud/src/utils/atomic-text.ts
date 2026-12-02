/**
 * 云端服务端通用文本文件原子写工具：带每路径并发锁 + 临时文件 + fsync + 原子 rename，
 * 避免并发写入导致 `SOUL.md`、`SKILL.md` 等文本文件半截落盘或损坏。
 */

import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { withCloudFileLock } from '../memory/memory-store.js'

export async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  await withCloudFileLock(filePath, async () => {
    const dir = path.dirname(filePath)
    await fs.mkdir(dir, { recursive: true })
    const tmp = path.join(
      dir,
      `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    )
    const handle = await fs.open(tmp, 'w')
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await fs.unlink(tmp).catch(() => undefined)
      throw error
    }
    await handle.close()
    try {
      await fs.rename(tmp, filePath)
    } catch (error) {
      await fs.unlink(tmp).catch(() => undefined)
      throw error
    }
  })
}
