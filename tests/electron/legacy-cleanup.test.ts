import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CLOUD_AGENT_REMOVED,
  CLOUD_AGENT_V2_REMOVED,
  runLegacyCleanups,
} from '../../electron/legacy-cleanup'

let appDir: string
const silent = { info: vi.fn(), warn: vi.fn() }

/** 造出旧版用户盘上会有的两代云端残留 */
function seedLeftovers() {
  fs.mkdirSync(path.join(appDir, 'data', 'cloud-agent'), { recursive: true })
  fs.writeFileSync(path.join(appDir, 'data', 'cloud-agent', 'connection.json'), '{}')
  fs.writeFileSync(path.join(appDir, 'data', 'cloud-agent', 'audit.jsonl'), '')
  fs.mkdirSync(path.join(appDir, 'data', 'agent'), { recursive: true })
  fs.writeFileSync(path.join(appDir, 'data', 'agent', 'dispatch.json'), '{}')
  fs.writeFileSync(path.join(appDir, 'data', 'agent', 'dispatch-ledger.json'), '[]')
  fs.mkdirSync(path.join(appDir, 'cache', 'dispatch-traces'), { recursive: true })
  fs.writeFileSync(path.join(appDir, 'cache', 'dispatch-traces', 't1.json'), '{}')

  fs.writeFileSync(path.join(appDir, 'config', 'cloud-link.json'), '{}')
  fs.writeFileSync(path.join(appDir, 'config', 'cloud-link.json.bak'), '{}')
  fs.mkdirSync(path.join(appDir, 'data', 'cloud', 'agent'), { recursive: true })
  fs.writeFileSync(path.join(appDir, 'data', 'cloud', 'units.json'), '{}')
  fs.mkdirSync(path.join(appDir, 'cache', 'cloud-attachments'), { recursive: true })
  fs.writeFileSync(path.join(appDir, 'cache', 'cloud-attachments', 'a.png'), 'x')
}

const markerPath = () => path.join(appDir, 'config', 'migrations.json')

beforeEach(() => {
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-legacy-cleanup-'))
  fs.mkdirSync(path.join(appDir, 'config'), { recursive: true })
  silent.info.mockClear()
  silent.warn.mockClear()
})

afterEach(() => {
  fs.rmSync(appDir, { recursive: true, force: true })
})

describe('legacy cleanup: cloud-agent migrations', () => {
  it('deletes every leftover path and writes markers for both migrations', () => {
    seedLeftovers()

    const executed = runLegacyCleanups(appDir, silent)

    expect(executed).toEqual([CLOUD_AGENT_REMOVED, CLOUD_AGENT_V2_REMOVED])
    expect(fs.existsSync(path.join(appDir, 'data', 'cloud-agent'))).toBe(false)
    expect(fs.existsSync(path.join(appDir, 'data', 'agent', 'dispatch.json'))).toBe(false)
    expect(fs.existsSync(path.join(appDir, 'data', 'agent', 'dispatch-ledger.json'))).toBe(false)
    expect(fs.existsSync(path.join(appDir, 'cache', 'dispatch-traces'))).toBe(false)
    expect(fs.existsSync(path.join(appDir, 'config', 'cloud-link.json'))).toBe(false)
    expect(fs.existsSync(path.join(appDir, 'config', 'cloud-link.json.bak'))).toBe(false)
    expect(fs.existsSync(path.join(appDir, 'data', 'cloud'))).toBe(false)
    expect(fs.existsSync(path.join(appDir, 'cache', 'cloud-attachments'))).toBe(false)

    const state = JSON.parse(fs.readFileSync(markerPath(), 'utf-8'))
    expect(typeof state.applied[CLOUD_AGENT_REMOVED]).toBe('number')
    expect(typeof state.applied[CLOUD_AGENT_V2_REMOVED]).toBe('number')
  })

  it('keeps unrelated data files untouched', () => {
    seedLeftovers()
    fs.writeFileSync(path.join(appDir, 'data', 'agent', 'models.json'), '{"keep":true}')
    fs.writeFileSync(path.join(appDir, 'data', 'workspaces.db'), 'keep')

    runLegacyCleanups(appDir, silent)

    expect(fs.readFileSync(path.join(appDir, 'data', 'agent', 'models.json'), 'utf-8')).toContain(
      'keep'
    )
    expect(fs.existsSync(path.join(appDir, 'data', 'workspaces.db'))).toBe(true)
  })

  it('is idempotent: the second launch does nothing', () => {
    seedLeftovers()
    runLegacyCleanups(appDir, silent)

    // 用户之后又手动放回来一份（例如从备份恢复），已执行过的迁移不再动它
    fs.mkdirSync(path.join(appDir, 'data', 'cloud-agent'), { recursive: true })
    fs.mkdirSync(path.join(appDir, 'data', 'cloud'), { recursive: true })
    const second = runLegacyCleanups(appDir, silent)

    expect(second).toEqual([])
    expect(fs.existsSync(path.join(appDir, 'data', 'cloud-agent'))).toBe(true)
    expect(fs.existsSync(path.join(appDir, 'data', 'cloud'))).toBe(true)
  })

  it('does not throw when nothing is there', () => {
    expect(() => runLegacyCleanups(appDir, silent)).not.toThrow()
    expect(runLegacyCleanups(appDir, silent)).toEqual([])
  })

  it('stays retryable when the marker cannot be written', () => {
    seedLeftovers()
    // 用一个目录占据标记文件的位置：写入必然失败
    fs.mkdirSync(markerPath(), { recursive: true })
    // 读取时 atomic-json 会把 EISDIR 打到 console，属于预期噪音
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(runLegacyCleanups(appDir, silent)).toEqual([])
    expect(silent.warn).toHaveBeenCalled()

    // 障碍去掉后下一次启动会补上（此时已经没东西可删，只补标记）
    fs.rmdirSync(markerPath())
    expect(runLegacyCleanups(appDir, silent)).toEqual([
      CLOUD_AGENT_REMOVED,
      CLOUD_AGENT_V2_REMOVED,
    ])
    expect(fs.existsSync(markerPath())).toBe(true)
    quiet.mockRestore()
  })
})
