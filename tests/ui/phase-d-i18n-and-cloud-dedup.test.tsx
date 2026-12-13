// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createWorkbenchI18n,
  i18n,
  localizeErrorMessage,
  translate,
  translations,
} from '@pi-workbench/i18n'
import { HostDocumentProvider, Modal } from '@pi-workbench/ui'
import { useI18nStore } from '../../src/store/i18nStore'

function walkFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    return statSync(full).isDirectory() ? walkFiles(full) : [full]
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useI18nStore.getState().setLanguage('zh')
})

describe('Phase D · @pi-workbench/i18n typed i18next contract', () => {
  it('keeps strict zh/en key parity and single-brace {param} interpolation', () => {
    const zhKeys = Object.keys(translations.zh).sort()
    const enKeys = Object.keys(translations.en).sort()
    expect(enKeys).toEqual(zhKeys)

    for (const lang of ['zh', 'en'] as const) {
      for (const [key, value] of Object.entries(translations[lang])) {
        expect(value, `${lang}.${key}`).not.toMatch(/\{\{|\}\}/)
      }
    }

    const custom = createWorkbenchI18n('en')
    expect(custom.t('welcomeProjectCount', { replace: { count: 7 } })).toBe('7 projects')
    expect(translate('zh', 'welcomeProjectCount', { count: 7 })).toBe('共 7 个项目')
    expect(translate('zh', 'trayShowWindow')).toBe('显示主窗口')
    expect(translate('en', 'trayShowWindow')).toBe('Show Main Window')
  })

  it('localizes structured error codes, legacy strings, prefixes, and preserves unknown messages', () => {
    const zhT = (key: keyof typeof translations.zh, params?: Record<string, string | number>) =>
      translate('zh', key, params)
    const enT = (key: keyof typeof translations.zh, params?: Record<string, string | number>) =>
      translate('en', key, params)

    expect(localizeErrorMessage('ERR_PATH_OUTSIDE_WORKSPACE', zhT)).toBe('路径不在当前工作区内')
    expect(localizeErrorMessage('ERR_PATH_OUTSIDE_WORKSPACE', enT)).toBe(
      'Path is outside the open workspace'
    )
    expect(localizeErrorMessage('ERR_UPDATE_RATE_LIMIT', zhT)).toBe('更新检查过于频繁，请稍后再试')
    expect(localizeErrorMessage('File already exists', zhT)).toBe('文件已存在')
    expect(localizeErrorMessage('Failed to initialize agent: bad key', enT)).toBe(
      'Failed to initialize agent: bad key'
    )
    expect(localizeErrorMessage('Failed to initialize agent: bad key', zhT)).toBe(
      'Agent 初始化失败：bad key'
    )
    expect(localizeErrorMessage('Custom unmapped error', zhT)).toBe('Custom unmapped error')
    expect(localizeErrorMessage(null, zhT)).toBe('')
  })

  it('synchronizes desktop useI18nStore with the shared @pi-workbench/i18n singleton', () => {
    useI18nStore.getState().setLanguage('en')
    expect(i18n.language).toBe('en')
    expect(useI18nStore.getState().t('trayShowWindow')).toBe('Show Main Window')

    useI18nStore.getState().setLanguage('zh')
    expect(i18n.language).toBe('zh')
    expect(useI18nStore.getState().t('trayShowWindow')).toBe('显示主窗口')
  })
})

describe('Phase D · @pi-workbench/ui deduplication boundaries', () => {
  it('has zero desktop store / electron / src TS imports in packages/ui', () => {
    const dirs = [resolve(__dirname, '../../packages/ui/src')]
    for (const dir of dirs) {
      const files = walkFiles(dir).filter((file) => /\.(ts|tsx)$/.test(file))
      expect(files.length).toBeGreaterThan(0)
      for (const file of files) {
        const content = readFileSync(file, 'utf-8')
        expect(content, `${file} must not import zustand`).not.toMatch(/\bfrom\s+['"]zustand['"]/)
        expect(content, `${file} must not import electron`).not.toMatch(/\bfrom\s+['"]electron['"]/)
        expect(content, `${file} must not import TS/TSX modules from ../../../src/`).not.toMatch(
          /\bfrom\s+['"][^'"]*\/src\/(?!index\.css)/
        )
      }
    }

    // Verify Paper & Ink invariants in packages/ui/src/patterns.tsx directly
    const patternsSrc = readFileSync(resolve(__dirname, '../../packages/ui/src/patterns.tsx'), 'utf-8')
    expect(patternsSrc).toContain('border border-rule-hairline bg-raised')
    expect(patternsSrc).not.toContain('shadow-print')
    expect(patternsSrc).toContain('border-b border-rule-divide')
    expect(patternsSrc.slice(patternsSrc.indexOf('data-tab-aux=""'))).toContain('h-6 w-6')
  })

  it('renders @pi-workbench/ui Modal with default document and custom HostDocumentProvider', () => {
    const { rerender } = render(
      <Modal open={true} onClose={() => {}} title="Standalone Modal">
        <p>Body content</p>
      </Modal>
    )
    expect(screen.getByRole('dialog', { name: 'Standalone Modal' })).toBeTruthy()

    const auxDoc = document.implementation.createHTMLDocument('aux')
    rerender(
      <HostDocumentProvider value={auxDoc}>
        <Modal open={true} onClose={() => {}} title="Aux Modal">
          <p>Inside aux</p>
        </Modal>
      </HostDocumentProvider>
    )
    expect(auxDoc.body.textContent).toContain('Aux Modal')
  })
})
