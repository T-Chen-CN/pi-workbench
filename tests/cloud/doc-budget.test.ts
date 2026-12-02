import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CLOUD_COMPANION_CONTEXT_MAX_TOKENS,
  CLOUD_DOC_BUDGETS,
  CLOUD_MEMORY_CONTEXT_MAX_TOKENS,
  clipTextToTokenBudget,
  estimateCloudPromptTokens,
  evaluateCloudDocBudget,
  normalizeCloudRoleCompanionConfig,
  resolveEffectiveContextTokenBudget,
} from 'pi-bridge'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store.js'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store.js'
import {
  buildCompanionSystemPrompt,
  buildMemoryContextBlock,
} from '../../apps/cloud/src/memory/memory-engine.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function makeRole(overrides: Partial<CloudRoleRecord> & { id: string; slug: string; name: string }): CloudRoleRecord {
  const now = Date.now()
  return {
    id: overrides.id,
    slug: overrides.slug,
    name: overrides.name,
    avatar: overrides.avatar ?? 'sparkles',
    description: overrides.description ?? '',
    systemPrompt: overrides.systemPrompt ?? '',
    sessionId: null,
    modelId: null,
    thinkingLevel: null,
    capabilities: {
      desktopDispatch: false,
      webSearch: true,
      memoryReadWrite: true,
      schedules: false,
      knowledgeRead: true,
      knowledgeWrite: false,
      subagents: false,
      allowAsSubagent: true,
      mcpMode: 'none',
    },
    memoryPolicy: overrides.memoryPolicy ?? 'global_plus_role',
    knowledgeTags: [],
    useGlobalUserProfile: overrides.useGlobalUserProfile ?? true,
    ...(overrides.companionConfig ? { companionConfig: overrides.companionConfig } : {}),
    isDefault: overrides.isDefault ?? false,
    archived: overrides.archived ?? false,
    sortOrder: 1,
    createdAt: now,
    updatedAt: now,
  }
}

describe('Cloud Markdown Doc Token Budget & Truncation (Option A)', () => {
  it('estimates tokens fairly across English and Chinese and evaluates ok / advisory / truncated tiers', () => {
    expect(estimateCloudPromptTokens('')).toBe(0)
    // 4,000 ASCII chars ≈ 1,000 tokens; 1,000 CJK chars ≈ 1,000 tokens
    expect(estimateCloudPromptTokens('a'.repeat(4_000))).toBe(1_000)
    expect(estimateCloudPromptTokens('汉'.repeat(1_000))).toBe(1_000)

    const okEval = evaluateCloudDocBudget('USER.md', '称呼：阿明，所在时区 Asia/Shanghai。')
    expect(okEval.status).toBe('ok')
    expect(okEval.recommendedTokens).toBe(CLOUD_DOC_BUDGETS['USER.md'].recommendedTokens)
    expect(okEval.maxTokens).toBe(CLOUD_DOC_BUDGETS['USER.md'].maxTokens)

    // 1,000 CJK chars > 800 recommendedTokens, <= 2,500 maxTokens -> advisory
    const advisoryEval = evaluateCloudDocBudget('USER.md', '测'.repeat(1_000))
    expect(advisoryEval.status).toBe('advisory')

    // 3,000 CJK chars > 2,500 maxTokens -> truncated
    const truncatedEval = evaluateCloudDocBudget('USER.md', '测'.repeat(3_000))
    expect(truncatedEval.status).toBe('truncated')
  })

  it('preserves head and tail (end-of-doc redlines) without splitting UTF-16 surrogate pairs when over cap', () => {
    const headMarker = '# OPENING PERSONA HEADER'
    const tailMarker = '## CRITICAL NEVER RULES AT BOTTOM'
    const middle = Array.from({ length: 120 }, (_, i) => `Line ${i}: ${'😀'.repeat(5)} filler text for middle section.`).join('\n')
    const full = `${headMarker}\n${middle}\n${tailMarker}`

    const clipped = clipTextToTokenBudget(full, 400)
    expect(clipped.truncated).toBe(true)
    expect(clipped.text).toContain(headMarker)
    expect(clipped.text).toContain(tailMarker)
    expect(clipped.text).toContain('...[truncated: omitted middle section')
    expect(clipped.keptTokens).toBeLessThanOrEqual(410)
    // 无孤立代理码元
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(clipped.text)).toBe(
      false
    )
  })

  it('scales total injection budget for small context windows while keeping full budget on 128K+ models', () => {
    expect(resolveEffectiveContextTokenBudget(CLOUD_MEMORY_CONTEXT_MAX_TOKENS, 128_000)).toBe(
      CLOUD_MEMORY_CONTEXT_MAX_TOKENS
    )
    expect(resolveEffectiveContextTokenBudget(CLOUD_COMPANION_CONTEXT_MAX_TOKENS, 200_000)).toBe(
      CLOUD_COMPANION_CONTEXT_MAX_TOKENS
    )
    expect(resolveEffectiveContextTokenBudget(CLOUD_MEMORY_CONTEXT_MAX_TOKENS, 32_000)).toBe(8_000)
    expect(resolveEffectiveContextTokenBudget(CLOUD_MEMORY_CONTEXT_MAX_TOKENS, 16_000)).toBe(4_000)
    expect(resolveEffectiveContextTokenBudget(CLOUD_MEMORY_CONTEXT_MAX_TOKENS, 4_000)).toBe(2_000)
  })

  it('injects long English docs (~8,000 chars) in full and preserves tail rules when exceeding per-doc token cap', async () => {
    const dir = await makeTempDir('pi-cloud-doc-budget-')
    const store = await CloudStore.open(dir)
    const memoryStore = await CloudMemoryStore.open(dir, store)

    // 8,000 ASCII chars ≈ 2,000 tokens (well inside SOUL.md 4,000-token cap; old 2,000-char cap would have lost 75%)
    const englishSoul = [
      '# English Architect Persona',
      ...Array.from(
        { length: 90 },
        (_, i) => `- Guideline ${i + 1}: Evaluate latency, consistency, failure modes, and operational cost explicitly.`
      ),
      'FINAL_ENGLISH_SOUL_SENTINEL',
    ].join('\n')
    expect(englishSoul.length).toBeGreaterThan(7_500)

    // Over-cap AGENTS.md (~22,000 ASCII chars ≈ 5,500 tokens > 4,000-token cap)
    const hugeAgents = [
      '# GLOBAL_AGENTS_START',
      ...Array.from(
        { length: 240 },
        (_, i) => `- Operational clause ${i + 1}: Keep diffs minimal, run targeted tests, and verify error paths thoroughly.`
      ),
      'GLOBAL_AGENTS_TAIL_REDLINE',
    ].join('\n')

    await memoryStore.writeDoc('AGENTS.md', hugeAgents)
    await memoryStore.writeDoc('USER.md', 'Name: Alex\nTimezone: UTC+8\nPrefers concise bullet lists.')

    const assistantRole = makeRole({
      id: 'role-en-arch',
      slug: 'en-arch',
      name: 'English Architect',
      systemPrompt: englishSoul,
    })
    const block = await buildMemoryContextBlock(memoryStore, 'architecture review', undefined, {
      role: assistantRole,
      roleSoulText: englishSoul,
      contextWindowTokens: 128_000,
    })

    // 8,000-char English SOUL.md injected completely without truncation!
    expect(block).toContain('# English Architect Persona')
    expect(block).toContain('FINAL_ENGLISH_SOUL_SENTINEL')

    // Over-cap AGENTS.md keeps BOTH head and tail redlines!
    expect(block).toContain('# GLOBAL_AGENTS_START')
    expect(block).toContain('GLOBAL_AGENTS_TAIL_REDLINE')
    expect(block).toContain('...[truncated: omitted middle section')

    // Companion mode: long English EXAMPLES.md (~10,000 chars ≈ 2,500 tokens <= 3,500-token cap) injected in full
    const companionRole = makeRole({
      id: 'role-en-comp',
      slug: 'en-comp',
      name: 'Sam',
      companionConfig: normalizeCloudRoleCompanionConfig({ mode: 'companion' }),
    })
    const englishExamples = [
      'User: Rough day at work.',
      ...Array.from(
        { length: 110 },
        (_, i) => `Assistant (${i}): Take a breather first, grab some water, and tell me what happened.`
      ),
      'FINAL_COMPANION_EXAMPLE_ANCHOR',
    ].join('\n')
    expect(englishExamples.length).toBeGreaterThan(8_500)

    const companionPrompt = await buildCompanionSystemPrompt(memoryStore, 'rough day', {
      role: companionRole,
      roleSoulText: 'Warm, grounded, casual friend.',
      roleExamplesText: englishExamples,
      contextWindowTokens: 128_000,
    })
    expect(companionPrompt).toContain('FINAL_COMPANION_EXAMPLE_ANCHOR')

    // Tight token budget skips oversized memory item and still packs short fit note
    await memoryStore.writeDoc('AGENTS.md', '')
    await memoryStore.addMemory({
      kind: 'fact',
      content: '汉'.repeat(400),
      source: 'manual',
      pinned: true,
    })
    await memoryStore.addMemory({
      kind: 'fact',
      content: 'Tiny vital note',
      source: 'manual',
      pinned: false,
    })
    const tightBlock = await buildMemoryContextBlock(memoryStore, 'Tiny', 220, {
      role: makeRole({
        id: 'role-tight',
        slug: 'tight',
        name: 'Tight',
        memoryPolicy: 'global_only',
        useGlobalUserProfile: false,
      }),
      roleSoulText: 'Short persona',
    })
    expect(tightBlock).toContain('Tiny vital note')
    expect(tightBlock).not.toContain('汉'.repeat(400))

    store.close()
  })
})
