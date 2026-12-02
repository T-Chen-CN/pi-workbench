// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  CloudAudioCoordinator,
  CloudEmbeddingSettings,
  CloudProactivePanel,
  CloudRoleEditorModal,
  CloudVoiceSettings,
  INITIAL_CLOUD_SESSION_STATE,
  applyCloudFrame,
  formatCloudLocalDateKey,
  hydrateCloudRoleHistory,
  hydrateCloudRoleReactions,
  parseCloudTagsInput,
  setCloudMessageReactions,
  type CloudRoleDetailRow,
} from '@pi-workbench/cloud-ui'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Phase 5 — Cloud UI reducer, audio coordinator & new panels', () => {
  it('keeps state.roles referentially stable on text_delta, preserves duplicate history messages, handles missing message_start and prunes rewound reactions', () => {
    const initial = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'snapshot',
      seq: 10,
      roles: [
        {
          id: 'default',
          slug: 'default',
          name: '默认',
          avatar: 'sparkles',
          description: '',
          isDefault: true,
          archived: false,
          sortOrder: 0,
          unreadCount: 0,
          agentStatus: 'replying',
          canStopReply: true,
          memoryPolicy: 'global_plus_role',
          knowledgeTags: [],
          capabilities: {
            webSearch: true,
            knowledgeRead: true,
            knowledgeWrite: true,
            memoryReadWrite: true,
            schedules: true,
            desktopDispatch: true,
            subagents: true,
            bash: true,
            mcpMode: 'all',
            disabledSkillIds: [],
            allowAsSubagent: true,
          },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      messages: [
        { id: 'm1', role: 'assistant', text: 'Hi', at: 100, streaming: true, traces: [] },
      ],
    }).state

    const afterDelta = applyCloudFrame(initial, {
      v: 1,
      type: 'event',
      seq: 11,
      event: { type: 'text_delta', roleId: 'default', messageId: 'm1', delta: ' there', at: 101 },
    }).state
    expect(afterDelta.roles).toBe(initial.roles)

    const afterM1End = applyCloudFrame(afterDelta, {
      v: 1,
      type: 'event',
      seq: 12,
      event: { type: 'message_end', roleId: 'default', messageId: 'm1', text: 'Hi there', at: 102 },
    }).state

    // Missing message_start: message_end creates the completed assistant row directly when no streaming row exists
    const afterMissingStart = applyCloudFrame(afterM1End, {
      v: 1,
      type: 'event',
      seq: 13,
      event: { type: 'message_end', roleId: 'default', messageId: 'm2', text: 'Direct reply', at: 103 },
    }).state
    expect(afterMissingStart.messages.some((m) => m.id === 'm2' && m.text === 'Direct reply')).toBe(true)

    // Duplicate short messages: when history has 1 "好的" and live already received 2 user "好的",
    // occurrence-counting buckets consume only 1 duplicate and preserve the 2nd live message.
    let baseWithLive = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'event',
      seq: 20,
      event: { type: 'message_start', roleId: 'r2', messageId: 'u-1', role: 'user', at: 100 },
    }).state
    baseWithLive = applyCloudFrame(baseWithLive, {
      v: 1,
      type: 'event',
      seq: 21,
      event: { type: 'message_end', roleId: 'r2', messageId: 'u-1', text: '好的', at: 101 },
    }).state
    baseWithLive = applyCloudFrame(baseWithLive, {
      v: 1,
      type: 'event',
      seq: 22,
      event: { type: 'message_start', roleId: 'r2', messageId: 'u-2', role: 'user', at: 200 },
    }).state
    baseWithLive = applyCloudFrame(baseWithLive, {
      v: 1,
      type: 'event',
      seq: 23,
      event: { type: 'message_end', roleId: 'r2', messageId: 'u-2', text: '好的', at: 201 },
    }).state
    const hydrated = hydrateCloudRoleHistory(baseWithLive, 'r2', [
      { id: 'h-0', role: 'user', text: '好的', at: 100, traces: [] },
    ])
    const r2Messages = hydrated.roleChats['r2']?.messages ?? []
    expect(r2Messages.filter((m) => m.role === 'user' && m.text === '好的').length).toBe(2)

    // Reactions hydration + role_rewound pruning
    let withReactions = hydrateCloudRoleReactions(afterMissingStart, 'default', [
      { messageId: 'm1', reactionKey: 'heart' },
      { messageId: 'm2', reactionKey: 'bookmark' },
    ])
    withReactions = setCloudMessageReactions(withReactions, 'default', 'm2', ['bookmark', 'sparkles'])
    expect(withReactions.reactionsByRole?.default?.m2).toEqual(['bookmark', 'sparkles'])

    const rewound = applyCloudFrame(withReactions, {
      v: 1,
      type: 'event',
      seq: 13,
      event: {
        type: 'role_rewound',
        roleId: 'default',
        messages: [{ id: 'm1', role: 'assistant', text: 'Hi there', at: 100, traces: [] }],
        at: 103,
      },
    }).state
    expect(rewound.reactionsByRole?.default?.m1).toEqual(['heart'])
    expect(rewound.reactionsByRole?.default?.m2).toBeUndefined()
  })

  it('enforces single active audio playback and revokes evicted/cleared Blob URLs', async () => {
    const paused: string[] = []
    class FakeAudio {
      src: string
      currentTime = 0
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      onpause: (() => void) | null = null
      constructor(src: string) {
        this.src = src
      }
      play = vi.fn(async () => undefined)
      pause = vi.fn(() => {
        paused.push(this.src)
      })
    }
    vi.stubGlobal('Audio', FakeAudio)

    let blobSeq = 0
    const revoked: string[] = []
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = vi.fn(() => `blob:test-${++blobSeq}`)
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u)
    })

    try {
      const player = new CloudAudioCoordinator()
      const resA = await player.togglePlay('a', async () => 'blob:a', { cacheKey: 'tts:r1:a' })
      expect(resA.ok).toBe(true)
      expect(player.getSnapshot().playingId).toBe('a')

      const resB = await player.togglePlay('b', async () => 'blob:b', { cacheKey: 'tts:r2:b' })
      expect(resB.ok).toBe(true)
      expect(player.getSnapshot().playingId).toBe('b')
      expect(paused).toContain('blob:a')

      player.clearCache('tts:r1:')
      expect(revoked).toContain('blob:a')
      expect(revoked).not.toContain('blob:b')

      player.clearCache()
      expect(revoked).toContain('blob:b')
      player.stop()
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      vi.unstubAllGlobals()
    }
  })

  it('renders CloudProactivePanel logs and invokes onCheckNow', async () => {
    const onLoadLogs = vi.fn(async () => [
      {
        id: 'log-1',
        roleId: 'comp-1',
        at: Date.now(),
        status: 'sent',
        trigger: 'open_thread',
        reason: 'Following up on interview',
        preview: '面试顺利吗？',
      },
    ])
    const onCheckNow = vi.fn(async () => ({ ok: true }))

    render(
      <CloudProactivePanel
        roleId="comp-1"
        language="en"
        onLoadLogs={onLoadLogs}
        onCheckNow={onCheckNow}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('Following up on interview')).toBeTruthy()
      expect(screen.getByText('面试顺利吗？')).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: /Check now/i }))
    await waitFor(() => {
      expect(onCheckNow).toHaveBeenCalledWith('comp-1')
      expect(onLoadLogs).toHaveBeenCalledTimes(2)
    })
  })

  it('exposes clear API key actions in CloudVoiceSettings and CloudEmbeddingSettings', async () => {
    const onSaveVoice = vi.fn(async () => ({ ok: true }))
    const onSaveEmbed = vi.fn(async () => ({ ok: true }))

    render(
      <>
        <CloudVoiceSettings
          language="en"
          config={{
            enabled: true,
            baseUrl: null,
            sttModel: 'whisper-1',
            ttsModel: 'tts-1',
            defaultVoice: 'alloy',
            hasApiKey: true,
            apiKeyMask: 'sk-***',
            reuseCloudKey: false,
          }}
          onRefresh={vi.fn()}
          onSave={onSaveVoice}
        />
        <CloudEmbeddingSettings
          language="en"
          config={{
            provider: 'remote',
            localModel: 'Xenova/bge-small-zh-v1.5',
            remoteBaseUrl: 'https://api.example.com/v1',
            remoteModel: 'text-embedding-3-small',
            hasRemoteKey: true,
            remoteKeyMask: 'sk-***',
            status: 'ready',
            indexedCount: 5,
            totalMemories: 5,
          }}
          onRefresh={vi.fn()}
          onSave={onSaveEmbed}
          onWarmup={vi.fn(async () => ({ ok: true }))}
          onUnload={vi.fn(async () => ({ ok: true }))}
        />
      </>
    )

    fireEvent.click(screen.getByRole('button', { name: /Clear saved key/i }))
    await waitFor(() => {
      expect(onSaveVoice).toHaveBeenCalledWith(expect.objectContaining({ clearApiKey: true }))
    })

    fireEvent.click(screen.getByRole('button', { name: /Clear saved remote key/i }))
    await waitFor(() => {
      expect(onSaveEmbed).toHaveBeenCalledWith(expect.objectContaining({ clearRemoteApiKey: true }))
    })
  })

  it('edits per-role voice override in CloudRoleEditorModal and saves companionConfig.voice', async () => {
    const role: CloudRoleDetailRow = {
      id: 'r-voice',
      slug: 'r-voice',
      name: '小暖',
      avatar: 'heart',
      description: '陪伴角色',
      systemPrompt: '你是小暖',
      isDefault: false,
      archived: false,
      sortOrder: 1,
      unreadCount: 0,
      modelId: null,
      thinkingLevel: null,
      status: 'idle',
      canStopReply: false,
      memoryPolicy: 'role_only',
      knowledgeTags: [],
      capabilities: {
        webSearch: false,
        knowledgeRead: true,
        knowledgeWrite: false,
        memoryReadWrite: true,
        schedules: true,
        desktopDispatch: false,
        subagents: false,
        bash: false,
        mcpMode: 'none',
        disabledSkillIds: [],
        allowAsSubagent: true,
      },
      companionConfig: {
        mode: 'companion',
        antiSlop: true,
        replyLength: 'short',
        burstCoalesceMs: 2000,
        splitReplies: true,
        proactive: { level: 'gentle', maxPerDay: 2, minGapHours: 6 },
      },
      createdAt: 1,
      updatedAt: 2,
    }

    const onSave = vi.fn(async () => ({ ok: true }))
    render(
      <CloudRoleEditorModal
        open
        role={role}
        language="en"
        onClose={vi.fn()}
        onSave={onSave}
        onWizardTurn={vi.fn()}
      />
    )

    // Should open directly on form (not wizard) when editing an existing role
    const voiceToggle = screen.getByLabelText(/Enable voice replies for this role/i)
    fireEvent.click(voiceToggle)
    fireEvent.change(screen.getByLabelText(/Voice ID/i), { target: { value: 'nova' } })
    fireEvent.click(screen.getByLabelText(/Auto-play new replies/i))
    fireEvent.click(screen.getByRole('button', { name: /Save role/i }))

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          companionConfig: expect.objectContaining({
            voice: expect.objectContaining({
              enabled: true,
              voiceId: 'nova',
              autoPlay: true,
            }),
          }),
        }),
        'r-voice'
      )
    })
  })

  it('deduplicates tags case-insensitively and formats local date key', () => {
    expect(parseCloudTagsInput('Work, work, WORK, Personal, personal')).toEqual([
      'Work',
      'Personal',
    ])
    expect(formatCloudLocalDateKey(new Date(2026, 4, 9, 23, 55).getTime())).toBe('2026-05-09')
  })
})
