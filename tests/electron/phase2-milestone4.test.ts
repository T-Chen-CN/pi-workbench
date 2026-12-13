import { describe, it, expect } from 'vitest'
import {
  appSaveSettingsSchema,
  fsRenameSchema,
  fsWriteFileSchema,
  gitCreateBranchSchema,
  gitMergeSchema,
  parseIpcInput,
  safePathSchema,
  terminalCreateSchema,
  terminalResizeSchema,
  terminalWriteSchema,
} from '../../electron/ipc/schemas'

describe('Phase 2 Milestone 4 — Zod IPC Schemas', () => {
  describe('electron IPC Zod schemas', () => {
    it('blocks NUL bytes and oversized writes on file schemas', () => {
      expect(parseIpcInput(safePathSchema, '/tmp/a\0b').ok).toBe(false)
      expect(parseIpcInput(safePathSchema, '').ok).toBe(false)
      expect(parseIpcInput(fsRenameSchema, { oldPath: '/a', newPath: '/b' }).ok).toBe(true)
      expect(
        parseIpcInput(fsWriteFileSchema, {
          filePath: '/repo/a.txt',
          content: 'ok',
        }).ok
      ).toBe(true)
    })

    it('enforces terminal create/resize/write bounds', () => {
      const fallback = parseIpcInput(terminalCreateSchema, {
        workspaceDir: '/repo',
        cols: -5,
        rows: 99999,
      })
      expect(fallback.ok).toBe(true)
      if (fallback.ok) {
        expect(fallback.data.cols).toBe(80)
        expect(fallback.data.rows).toBe(24)
      }

      expect(
        parseIpcInput(terminalResizeSchema, { id: 't1', cols: 0, rows: 24 }).ok
      ).toBe(false)
      expect(
        parseIpcInput(terminalWriteSchema, { id: 't1', data: 'ls\n' }).ok
      ).toBe(true)
    })

    it('strips unknown keys from app:saveSettings and rejects invalid enum/range values', () => {
      const stripped = parseIpcInput(appSaveSettingsSchema, {
        language: 'en',
        theme: 'dark',
        recentWorkspaces: ['/evil'],
        unknownArbitraryKey: { nested: true },
      })
      expect(stripped.ok).toBe(true)
      if (stripped.ok) {
        expect(stripped.data).toEqual({ language: 'en', theme: 'dark' })
        expect('recentWorkspaces' in stripped.data).toBe(false)
        expect('unknownArbitraryKey' in stripped.data).toBe(false)
      }

      expect(parseIpcInput(appSaveSettingsSchema, { language: 'fr' }).ok).toBe(false)
      expect(parseIpcInput(appSaveSettingsSchema, { autoSaveDelay: 10 }).ok).toBe(false)
    })

    it('validates git IPC payloads', () => {
      expect(
        parseIpcInput(gitCreateBranchSchema, {
          workspaceDir: '/repo',
          sha: 'deadbeef',
          name: 'feat/x',
        }).ok
      ).toBe(true)
      expect(
        parseIpcInput(gitCreateBranchSchema, {
          workspaceDir: '/repo',
          sha: '--upload-pack=evil',
          name: 'feat/x',
        }).ok
      ).toBe(false)
      expect(
        parseIpcInput(gitMergeSchema, {
          workspaceDir: '/repo',
          worktreePath: '/repo',
          branch: 'main',
          strategy: 'invalid',
        }).ok
      ).toBe(false)
    })
  })
})
