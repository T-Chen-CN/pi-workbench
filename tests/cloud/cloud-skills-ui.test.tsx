/**
 * Shared `@pi-workbench/cloud-ui` Skills Manager & Role Editor UI tests:
 * - CloudSkillsManager: dirty banner + explicit "重启 Agent 运行时" button, 409 busy warning,
 *   online SKILL.md create/save, companion file save, and delete danger confirmation
 * - CloudRoleEditorModal: default-all skill exclusion list (disabledSkillIds) with select/deselect-all,
 *   and companion mode automatically defaulting bash=false (while remaining manually toggleable)
 */

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CloudRoleEditorModal,
  CloudSkillsManager,
  type CloudRoleSaveInput,
  type CloudSkillDetail,
  type CloudSkillSummary,
} from '@pi-workbench/cloud-ui'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const sampleSkills: CloudSkillSummary[] = [
  {
    id: 'builtin-guide',
    name: 'Builtin Guide',
    description: 'Read-only bundled guide',
    source: 'bundled',
    editable: false,
    fileCount: 1,
    totalBytes: 256,
    assignedRoleCount: 2,
    totalRoleCount: 2,
    updatedAt: 1700000000000,
  },
  {
    id: 'daily-brief',
    name: 'Daily Brief',
    description: 'Morning report skill',
    source: 'user',
    editable: true,
    fileCount: 2,
    totalBytes: 512,
    assignedRoleCount: 2,
    totalRoleCount: 2,
    updatedAt: 1700000001000,
  },
]

const sampleDetail: CloudSkillDetail = {
  ...sampleSkills[1]!,
  content: '---\nname: daily-brief\ndescription: Morning report skill\n---\nBody\n',
  files: [
    { path: 'SKILL.md', sizeBytes: 120, editable: true },
    { path: 'scripts/run.py', sizeBytes: 64, editable: true },
  ],
}

describe('CloudSkillsManager UI', () => {
  it('renders dirty restart banner, invokes explicit restart, and surfaces busy warning cleanly', async () => {
    const onRefresh = vi.fn(async () => undefined)
    const onRestartRuntime = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, busy: true, error: 'Agent busy' })
      .mockResolvedValueOnce({
        ok: true,
        reloaded: true,
        runtime: {
          agentReady: true,
          busy: false,
          activeSubagents: 0,
          skillsDirty: false,
          skillsRevision: 2,
          appliedSkillsRevision: 2,
        },
      })

    render(
      <CloudSkillsManager
        language="zh"
        skills={sampleSkills}
        runtime={{
          agentReady: true,
          busy: false,
          activeSubagents: 0,
          skillsDirty: true,
          skillsRevision: 2,
          appliedSkillsRevision: 1,
        }}
        onRefresh={onRefresh}
        onGetSkill={vi.fn(async () => ({ ok: true, skill: sampleDetail }))}
        onSaveSkill={vi.fn(async () => ({ ok: true }))}
        onDeleteSkill={vi.fn(async () => ({ ok: true }))}
        onReadFile={vi.fn(async () => ({ ok: true, path: 'scripts/run.py', content: 'print(1)', editable: true }))}
        onSaveFile={vi.fn(async () => ({ ok: true, skill: sampleDetail }))}
        onDeleteFile={vi.fn(async () => ({ ok: true, skill: sampleDetail }))}
        onImportZip={vi.fn(async () => ({ ok: true }))}
        onRestartRuntime={onRestartRuntime}
      />
    )

    // Shows dirty warning banner & both skills (bundled read-only vs custom editable)
    expect(screen.getByText(/检测到技能文件已更新/)).toBeTruthy()
    expect(screen.getByText('Builtin Guide')).toBeTruthy()
    expect(screen.getByText('Daily Brief')).toBeTruthy()
    expect(screen.getByText('只读')).toBeTruthy()

    // First restart returns busy (409) -> displays busy warning
    const restartBtn = screen.getByRole('button', { name: /重启 Agent 运行时/ })
    fireEvent.click(restartBtn)
    await waitFor(() => {
      expect(screen.getByText(/当前有角色正在回复或后台子任务在运行/)).toBeTruthy()
    })

    // Second restart succeeds -> displays success notice and calls onRefresh
    fireEvent.click(restartBtn)
    await waitFor(() => {
      expect(screen.getByText(/云端 Agent 运行时已重启并重新加载技能/)).toBeTruthy()
    })
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('supports creating a skill, editing companion files, and confirming delete', async () => {
    const onRefresh = vi.fn(async () => undefined)
    const onSaveSkill = vi.fn(async () => ({ ok: true }))
    const onDeleteSkill = vi.fn(async () => ({ ok: true }))
    const onSaveFile = vi.fn(async () => ({ ok: true, skill: sampleDetail }))

    render(
      <CloudSkillsManager
        language="zh"
        skills={sampleSkills}
        runtime={{
          agentReady: true,
          busy: false,
          activeSubagents: 0,
          skillsDirty: false,
          skillsRevision: 1,
          appliedSkillsRevision: 1,
        }}
        onRefresh={onRefresh}
        onGetSkill={vi.fn(async () => ({ ok: true, skill: sampleDetail }))}
        onSaveSkill={onSaveSkill}
        onDeleteSkill={onDeleteSkill}
        onReadFile={vi.fn(async () => ({ ok: true, path: 'scripts/run.py', content: 'print(1)', editable: true }))}
        onSaveFile={onSaveFile}
        onDeleteFile={vi.fn(async () => ({ ok: true, skill: sampleDetail }))}
        onImportZip={vi.fn(async () => ({ ok: true }))}
        onRestartRuntime={vi.fn(async () => ({ ok: true }))}
      />
    )

    // 1. Create new skill
    fireEvent.click(screen.getByRole('button', { name: /新建技能/ }))
    const idInput = screen.getByLabelText(/技能 ID/)
    fireEvent.change(idInput, { target: { value: 'weekly-digest' } })
    fireEvent.click(screen.getByRole('button', { name: '保存技能' }))

    await waitFor(() => {
      expect(onSaveSkill).toHaveBeenCalledWith('weekly-digest', expect.stringContaining('---'))
    })

    // 2. Open companion files modal for daily-brief and save a file
    const filesButtons = screen.getAllByRole('button', { name: '附属文件' })
    fireEvent.click(filesButtons[1]!)
    await waitFor(() => {
      expect(screen.getByText('scripts/run.py')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /新增文件/ }))
    fireEvent.change(screen.getByLabelText('相对路径'), { target: { value: 'references/guide.md' } })
    fireEvent.change(screen.getByLabelText('文件内容'), { target: { value: '# Notes' } })
    fireEvent.click(screen.getByRole('button', { name: '保存文件' }))

    await waitFor(() => {
      expect(onSaveFile).toHaveBeenCalledWith('daily-brief', 'references/guide.md', '# Notes')
    })

    // Close files modal and delete custom skill via danger confirm modal
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    const deleteIconBtn = screen.getByRole('button', { name: '删除' })
    fireEvent.click(deleteIconBtn)
    await waitFor(() => {
      expect(screen.getByText(/确认删除技能/)).toBeTruthy()
    })
    const confirmDeleteBtns = screen.getAllByRole('button', { name: '删除' })
    fireEvent.click(confirmDeleteBtns[confirmDeleteBtns.length - 1]!)
    await waitFor(() => {
      expect(onDeleteSkill).toHaveBeenCalledWith('daily-brief')
    })
  })
})

describe('CloudRoleEditorModal Skills exclusion & mode-aware Bash default', () => {
  it('defaults all skills enabled, submits disabledSkillIds when unchecked, and toggles bash off when switching to companion mode', async () => {
    const submitted: CloudRoleSaveInput[] = []
    const onSave = vi.fn(async (input: CloudRoleSaveInput) => {
      submitted.push(input)
      return { ok: true }
    })

    render(
      <CloudRoleEditorModal
        open
        role={null}
        skills={sampleSkills}
        language="zh"
        onClose={vi.fn()}
        onSave={onSave}
      />
    )

    // Fill name
    fireEvent.change(screen.getByLabelText('角色名称'), { target: { value: '测试伴侣' } })

    // In default assistant mode, bash checkbox is checked and both skills are checked
    const bashCheckbox = screen.getByLabelText(/执行云端命令行脚本/) as HTMLInputElement
    expect(bashCheckbox.checked).toBe(true)

    const builtinCheckbox = screen.getByLabelText(/Builtin Guide/) as HTMLInputElement
    const briefCheckbox = screen.getByLabelText(/Daily Brief/) as HTMLInputElement
    expect(builtinCheckbox.checked).toBe(true)
    expect(briefCheckbox.checked).toBe(true)

    // Switch role mode to companion -> bash defaults to unchecked automatically
    fireEvent.click(screen.getByRole('button', { name: /陪伴模式/ }))
    expect(bashCheckbox.checked).toBe(false)

    // Uncheck one skill -> excluded via disabledSkillIds
    fireEvent.click(builtinCheckbox)
    expect(builtinCheckbox.checked).toBe(false)
    expect(briefCheckbox.checked).toBe(true)

    // Submit form
    fireEvent.click(screen.getByRole('button', { name: '创建角色' }))

    await waitFor(() => {
      expect(submitted).toHaveLength(1)
    })
    expect(submitted[0]?.companionConfig?.mode).toBe('companion')
    expect(submitted[0]?.capabilities?.bash).toBe(false)
    expect(submitted[0]?.capabilities?.disabledSkillIds).toEqual(['builtin-guide'])
  })
})
