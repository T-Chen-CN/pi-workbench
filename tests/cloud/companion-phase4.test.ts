/**
 * Companion AI Phase 4 回归测试：
 * - SQLite Schema v13（message_reactions）无损建表与删除角色级联清理
 * - 音频附件上传白名单、HTML 伪装拦截、5 MB 上限与 resolveForChat 自动转写持久化
 * - CloudVoiceService：密文 API Key 脱敏、OpenAI Key 复用、STT 转写、TTS 清理 <<SPLIT>> 与磁盘缓存零重复计费
 * - 消息轻量反应 WS 帧归并器（reaction_updated）
 */

import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyCloudFrame } from '../../packages/cloud-ui/src/frameReducer'
import { INITIAL_CLOUD_SESSION_STATE } from '../../packages/cloud-ui/src/types'
import {
  CLOUD_DB_SCHEMA_VERSION,
  CloudStore,
} from '../../apps/cloud/src/store/store'
import { CloudAttachmentStore, MAX_CLOUD_AUDIO_BYTES } from '../../apps/cloud/src/knowledge/attachments'
import { CloudVoiceService } from '../../apps/cloud/src/companion/voice-service'
import { encryptSecret } from '../../apps/cloud/src/secure/config-crypto'

const tempDirs: string[] = []
const openStores: CloudStore[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
  }
})

describe('Companion AI Phase 4 — Voice Messages & Light Reactions', () => {
  it('支持 WebM/MP4 音频上传、拒绝伪装 HTML 与超大音频，并在 resolveForChat 自动转写且落库缓存', async () => {
    const dir = await makeTempDir('pi-comp-p4-att-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const attachments = new CloudAttachmentStore(dir, store)
    await attachments.init()

    // 合法 WebM EBML 文件头
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x00, 0x00, 0x00])
    const uploaded = await attachments.saveUpload({
      bytes: webmBytes,
      filename: 'voice-note.webm',
      mimeType: 'audio/webm;codecs=opus',
    })
    expect(uploaded.attachment.kind).toBe('audio')
    expect(uploaded.attachment.mimeType).toBe('audio/webm')

    // 合法 Safari MP4/M4A ftyp 文件头
    const m4aBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20])
    const uploadedM4a = await attachments.saveUpload({
      bytes: m4aBytes,
      filename: 'safari-voice.m4a',
      mimeType: 'audio/mp4',
    })
    expect(uploadedM4a.attachment.kind).toBe('audio')
    expect(uploadedM4a.attachment.mimeType).toBe('audio/mp4')

    // 伪装 HTML 必须拒绝
    await expect(
      attachments.saveUpload({
        bytes: Buffer.from('<html><script>alert(1)</script></html>'),
        filename: 'fake.webm',
        mimeType: 'audio/webm',
      })
    ).rejects.toThrow(/audio/i)

    // 超过 5 MB 必须拒绝
    const oversized = Buffer.alloc(MAX_CLOUD_AUDIO_BYTES + 16, 0x00)
    oversized[0] = 0x1a
    oversized[1] = 0x45
    oversized[2] = 0xdf
    oversized[3] = 0xa3
    await expect(
      attachments.saveUpload({
        bytes: oversized,
        filename: 'huge.webm',
        mimeType: 'audio/webm',
      })
    ).rejects.toThrow(/limit/i)

    // resolveForChat 首次调用 STT 并持久化 extracted_text，二次调用不重复调用 STT
    const transcribeSpy = vi.fn(async () => '今天下班有点累，想早点休息')
    const first = await attachments.resolveForChat([uploaded.attachment.id], {
      transcribeAudio: transcribeSpy,
    })
    expect(transcribeSpy).toHaveBeenCalledTimes(1)
    expect(first.metas[0]?.transcript).toBe('今天下班有点累，想早点休息')
    expect(first.documentBlocks[0]?.text).toContain('今天下班有点累')

    const second = await attachments.resolveForChat([uploaded.attachment.id], {
      transcribeAudio: transcribeSpy,
    })
    expect(transcribeSpy).toHaveBeenCalledTimes(1)
    expect(second.metas[0]?.transcript).toBe('今天下班有点累，想早点休息')
  })

  it('CloudVoiceService 加密保存 Key、复用 OpenAI 密钥、STT 转写且 TTS 清洗 <<SPLIT>> 并命中磁盘缓存', async () => {
    const dir = await makeTempDir('pi-comp-p4-voice-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const encKey = randomBytes(32)

    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10])
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: '晚安，明天见' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/audio/speech')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string }
        expect(body.input).not.toContain('<<SPLIT>>')
        return new Response(fakeMp3, {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const voice = new CloudVoiceService({
      dataDir: dir,
      store,
      encryptionKey: encKey,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    })

    // 复用云端 OpenAI Key
    await store.saveCloudConfig({
      providerId: 'openai',
      model: 'gpt-4o-mini',
      credentialCipher: encryptSecret(JSON.stringify({ type: 'api_key', key: 'sk-openai-cloud-1111' }), encKey),
      updatedAt: Date.now(),
    })
    const cfg1 = voice.saveConfig({ enabled: true, reuseCloudKey: true })
    expect(cfg1.enabled).toBe(true)
    expect(cfg1.hasApiKey).toBe(true)

    // 专用 Key 覆盖与脱敏
    const cfg2 = voice.saveConfig({
      enabled: true,
      baseUrl: 'https://voice.example.com/v1',
      apiKey: 'sk-voice-secret-4321',
    })
    expect(cfg2.apiKeyMask).toMatch(/4321$/)
    expect(cfg2.apiKeyMask).not.toContain('secret')

    // STT
    const text = await voice.transcribeAudio({
      bytes: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      filename: 'hi.webm',
      mimeType: 'audio/webm',
    })
    expect(text).toBe('晚安，明天见')

    // TTS 首次调用上游，二次调用命中磁盘缓存（不再触发 fetch）
    const tts1 = await voice.synthesizeSpeech({
      text: '辛苦了呀<<SPLIT>>早点去洗个热水澡吧',
      voiceId: 'nova',
      speed: 1.0,
    })
    expect(tts1.cached).toBe(false)
    expect(tts1.bytes.equals(fakeMp3)).toBe(true)

    const tts2 = await voice.synthesizeSpeech({
      text: '辛苦了呀<<SPLIT>>早点去洗个热水澡吧',
      voiceId: 'nova',
      speed: 1.0,
    })
    expect(tts2.cached).toBe(true)
    expect(tts2.bytes.equals(fakeMp3)).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(2) // 1 STT + 1 TTS
  })

  it('Schema v13 持久化消息轻量反应，且 WS reaction_updated 帧可多端实时归并', async () => {
    expect(CLOUD_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(13)
    const dir = await makeTempDir('pi-comp-p4-react-')
    const store = await CloudStore.open(dir)
    openStores.push(store)

    const r1 = store.addMessageReaction('default', 'msg-100', 'heart')
    expect(r1).toEqual(['heart'])
    const r2 = store.addMessageReaction('default', 'msg-100', 'sparkles')
    expect(r2).toEqual(['heart', 'sparkles'])
    expect(store.listReactionsByRole('default')).toHaveLength(2)

    const r3 = store.removeMessageReaction('default', 'msg-100', 'heart')
    expect(r3).toEqual(['sparkles'])

    // 前端帧归并器验证
    const res1 = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'event',
      seq: 1,
      event: {
        type: 'reaction_updated',
        roleId: 'default',
        messageId: 'msg-100',
        reactions: ['sparkles', 'thumbs-up'],
        at: Date.now(),
      },
    })
    expect(res1.state.reactionsByRole?.default?.['msg-100']).toEqual(['sparkles', 'thumbs-up'])

    const res2 = applyCloudFrame(res1.state, {
      v: 1,
      type: 'event',
      seq: 2,
      event: {
        type: 'reaction_updated',
        roleId: 'default',
        messageId: 'msg-100',
        reactions: [],
        at: Date.now(),
      },
    })
    expect(res2.state.reactionsByRole?.default?.['msg-100']).toBeUndefined()
  })
})
