import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'
import { CloudStore } from '../../apps/cloud/src/store/store.js'
import {
  DEFAULT_HARD_MAX_CHUNK_CHARS,
  chunkDocumentText,
} from '../../apps/cloud/src/knowledge/chunker.js'
import { CloudKnowledgeService } from '../../apps/cloud/src/knowledge/knowledge-service.js'
import { createCloudKnowledgeToolsExtension } from '../../apps/cloud/src/agent/tools.js'
import { createCloudServer } from '../../apps/cloud/src/main.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function buildMinimalDocx(paragraphText: string): Buffer {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>${paragraphText}</w:t></w:r></w:p>
  </w:body>
</w:document>`
  return Buffer.from(zipSync({ 'word/document.xml': strToU8(docXml) }))
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Cloud Personal Knowledge Base (SQLite FTS5, M3)', () => {
  it('chunks markdown text by headings and paragraphs with bounded sizes', () => {
    const text = [
      '# 第一章 差旅报销',
      '员工出差机票需提前三天预订，酒店上限每晚 600 元。',
      '',
      '## 发票要求',
      '电子发票需保存 PDF 原件并在月底前提交审批。',
    ].join('\n')

    const chunks = chunkDocumentText(text, { maxChunkChars: 200, overlapChars: 30 })
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks[0].heading).toBe('第一章 差旅报销')
    expect(chunks[1].heading).toBe('发票要求')
  })

  it('chunks by estimated tokens for English/Chinese parity, aligns English overlap on word boundaries, and caps pathological ASCII runs', () => {
    // ~2,000 ASCII chars ≈ 500 tokens: stays in 1 coherent chunk under default 600-token mode
    // (old 1,000-char limit would have fragmented this into 2-3 tiny chunks)
    const englishParagraph =
      'Distributed consensus protocols balance availability and consistency across failure domains. '.repeat(22)
    expect(englishParagraph.length).toBeGreaterThan(1_800)
    const enSingle = chunkDocumentText(englishParagraph)
    expect(enSingle).toHaveLength(1)

    // Longer English paragraph (> 600 tokens) splits cleanly and keeps overlap on word boundaries
    const longEnglish = Array.from(
      { length: 45 },
      (_, idx) =>
        `Sentence${idx} explains architecture reliability and observability patterns across production clusters.`
    ).join(' ')
    const enMulti = chunkDocumentText(longEnglish)
    expect(enMulti.length).toBeGreaterThanOrEqual(2)
    // Overlap start must begin with a whole word (never sliced mid-word like "tecture" or "ence12")
    for (let i = 1; i < enMulti.length; i += 1) {
      const firstWord = enMulti[i].content.split(/\s+/)[0] ?? ''
      expect(longEnglish.includes(` ${firstWord}`) || longEnglish.startsWith(firstWord)).toBe(true)
    }

    // ~1,500 Chinese chars ≈ 1,500 tokens: splits into 3 balanced chunks
    const longChinese = '系统架构设计需要在性能、可靠性与可维护性之间做出清晰务实的权衡。'.repeat(50)
    const zhMulti = chunkDocumentText(longChinese)
    expect(zhMulti.length).toBeGreaterThanOrEqual(3)

    // Pathological no-space ASCII string still respects hard char safety cap
    const giantToken = 'A'.repeat(DEFAULT_HARD_MAX_CHUNK_CHARS * 2 + 500)
    const capped = chunkDocumentText(giantToken)
    expect(capped.length).toBeGreaterThanOrEqual(3)
    expect(capped.every((c) => c.charCount <= DEFAULT_HARD_MAX_CHUNK_CHARS)).toBe(true)
  })

  it('indexes Chinese/English docs with FTS5 trigram, falls back to LIKE for <3-char queries, deduplicates, and powers Agent tools', async () => {
    const dir = await makeTempDir('pi-cloud-kb-')
    const store = await CloudStore.open(dir)
    const kb = new CloudKnowledgeService(store)

    try {
      const note = kb.addNote({
        title: '2026 个人财务与报销备忘',
        content: [
          '# 报销规则',
          '新加坡出差住宿标准上限为 280 SGD / 晚，交通可使用公司卡。',
          '',
          '# Tax & Investment',
          'Quarterly index ETF rebalancing happens on the first Monday of January and July.',
        ].join('\n'),
        tags: ['财务', 'finance'],
      })
      expect(note.deduplicated).toBe(false)
      expect(note.doc.chunkCount).toBeGreaterThanOrEqual(2)

      // Deduplicating identical content updates existing doc instead of duplicating
      const dup = kb.addNote({
        title: '2026 个人财务与报销备忘（更新）',
        content: [
          '# 报销规则',
          '新加坡出差住宿标准上限为 280 SGD / 晚，交通可使用公司卡。',
          '',
          '# Tax & Investment',
          'Quarterly index ETF rebalancing happens on the first Monday of January and July.',
        ].join('\n'),
        tags: ['财务'],
      })
      expect(dup.deduplicated).toBe(true)
      expect(dup.doc.id).toBe(note.doc.id)
      expect(kb.list()).toHaveLength(1)

      // Upload a .docx file
      const uploaded = await kb.addFromBuffer({
        bytes: buildMinimalDocx('家庭服务器备份策略：每周日凌晨三点同步到异地 NAS。'),
        filename: 'homelab.docx',
        tags: ['ops'],
      })
      expect(uploaded.doc.filename).toBe('homelab.docx')
      expect(kb.list()).toHaveLength(2)

      // FTS5 trigram Chinese search (>= 3 chars)
      const zhHits = kb.search('新加坡出差')
      expect(zhHits.length).toBeGreaterThan(0)
      expect(zhHits[0].docId).toBe(note.doc.id)

      // FTS5 trigram English search
      const enHits = kb.search('rebalancing')
      expect(enHits.length).toBeGreaterThan(0)
      expect(enHits[0].docId).toBe(note.doc.id)

      // Short 2-char Chinese query (< 3 chars -> LIKE fallback!)
      const shortHits = kb.search('报销')
      expect(shortHits.length).toBeGreaterThan(0)
      expect(shortHits[0].docId).toBe(note.doc.id)

      // Tag filtering
      const opsHits = kb.search('备份策略', { tag: 'ops' })
      expect(opsHits).toHaveLength(1)
      expect(opsHits[0].docId).toBe(uploaded.doc.id)
      expect(kb.search('备份策略', { tag: '财务' })).toHaveLength(0)

      // Agent tools: search_knowledge + read_knowledge_doc
      const tools = new Map<string, { execute: (id: string, params: any) => Promise<any> }>()
      createCloudKnowledgeToolsExtension(kb)({
        registerTool(def: any) {
          tools.set(def.name, def)
        },
      } as any)

      const toolSearch = await tools.get('search_knowledge')!.execute('k1', { query: '异地 NAS' })
      expect(toolSearch.isError).toBe(false)
      expect(toolSearch.content[0].text).toContain(uploaded.doc.id)

      const toolRead = await tools.get('read_knowledge_doc')!.execute('k2', {
        docId: uploaded.doc.id,
        chunkStart: 0,
        chunkCount: 2,
      })
      expect(toolRead.isError).toBe(false)
      expect(toolRead.content[0].text).toContain('家庭服务器备份策略')

      // Delete removes document AND FTS5 index
      expect(kb.delete(uploaded.doc.id)).toBe(true)
      expect(kb.search('异地 NAS')).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('serves /v1/knowledge CRUD and /v1/knowledge/search over HTTP', async () => {
    const dir = await makeTempDir('pi-cloud-kb-http-')
    const server = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        cookieSecret: 'test-cookie-secret-32-chars-minimum!!',
        encryptionKey: randomBytes(32),
      },
      { webAccessExtensionPaths: () => [] }
    )
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`

    try {
      await fetch(`${base}/v1/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ password: 'Password123!' }),
      })
      const login = await fetch(`${base}/v1/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ password: 'Password123!' }),
      })
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

      const created = await fetch(`${base}/v1/knowledge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, origin: base },
        body: JSON.stringify({
          mode: 'note',
          title: '护照与签证信息',
          content: '日本五年多次签证有效期至 2029 年 8 月。',
          tags: ['travel'],
        }),
      })
      expect(created.status).toBe(200)
      const { doc } = (await created.json()) as { doc: { id: string } }
      expect(doc.id).toMatch(/^kb-/)

      const search = await fetch(
        `${base}/v1/knowledge/search?q=${encodeURIComponent('五年多次签证')}`,
        { headers: { cookie } }
      )
      expect(search.status).toBe(200)
      const { hits } = (await search.json()) as { hits: Array<{ docId: string }> }
      expect(hits).toHaveLength(1)
      expect(hits[0].docId).toBe(doc.id)

      const removed = await fetch(`${base}/v1/knowledge/${doc.id}`, {
        method: 'DELETE',
        headers: { cookie, origin: base },
      })
      expect(removed.status).toBe(200)
    } finally {
      await server.close()
    }
  })
})
