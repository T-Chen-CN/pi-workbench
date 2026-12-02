// @vitest-environment node

import { afterEach, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CLOUD_DEFAULT_ROLE_ID,
  DEFAULT_CLOUD_ROLE_CAPABILITIES,
  DEFAULT_COMPANION_MODE_CONFIG,
} from 'pi-bridge'
import { CLOUD_DB_SCHEMA_VERSION, CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store'
import {
  buildCompanionSystemPrompt,
  buildMemoryContextBlock,
} from '../../apps/cloud/src/memory/memory-engine'
import {
  deleteRoleFiles,
  readRoleUserProfileFromDisk,
  syncRoleFilesOnStartup,
  writeRoleFiles,
  writeRoleUserProfile,
} from '../../apps/cloud/src/roles/role-files'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'
import { INITIAL_CLOUD_SESSION_STATE, applyCloudFrame } from '../../packages/cloud-ui/src'

const cleanupDirs: string[] = []
const openStores: CloudStore[] = []
const openServers: CloudServer[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function extractSessionCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? ''
  return header.split(';')[0]?.trim() ?? ''
}

afterEach(async () => {
  for (const srv of openServers.splice(0)) {
    await srv.close().catch(() => undefined)
  }
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // ignore
    }
  }
  for (const dir of cleanupDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Two-layer User Profile (Global memory/USER.md + Per-role roles/<id>/USER.md)', () => {
  it('migrates SQLite to v14, defaults useGlobalUserProfile=true, and persists per-role override across restarts & role.json', async () => {
    const dir = await makeTempDir('pi-cloud-user-profile-v14-')
    const agentDir = path.join(dir, 'agent')
    const store1 = await CloudStore.open(dir)
    openStores.push(store1)
    expect(CLOUD_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(14)
    expect(store1.getSchemaVersion()).toBe(CLOUD_DB_SCHEMA_VERSION)

    const defaultRole = store1.getRole(CLOUD_DEFAULT_ROLE_ID)
    expect(defaultRole?.useGlobalUserProfile).toBe(true)

    const rpRole: CloudRoleRecord = {
      id: 'rp-cat',
      slug: 'rp-cat',
      name: '虚构角色',
      avatar: 'heart',
      description: '不读全局档案的角色',
      systemPrompt: '你是童话世界里的橘猫。',
      sessionId: null,
      modelId: null,
      thinkingLevel: 'off',
      capabilities: { ...DEFAULT_CLOUD_ROLE_CAPABILITIES, desktopDispatch: false },
      memoryPolicy: 'role_only',
      knowledgeTags: [],
      useGlobalUserProfile: false,
      companionConfig: { ...DEFAULT_COMPANION_MODE_CONFIG },
      isDefault: false,
      archived: false,
      sortOrder: 10,
      createdAt: 1000,
      updatedAt: 1000,
    }
    store1.upsertRole(rpRole)
    await writeRoleFiles(dir, agentDir, rpRole)
    await writeRoleUserProfile(dir, rpRole.id, '在这里你是森林旅行者。')
    await writeRoleUserProfile(dir, CLOUD_DEFAULT_ROLE_ID, '作为主管家，请简洁汇报。')

    expect(await readRoleUserProfileFromDisk(dir, rpRole.id)).toBe('在这里你是森林旅行者。')
    expect(await readRoleUserProfileFromDisk(dir, CLOUD_DEFAULT_ROLE_ID)).toBe('作为主管家，请简洁汇报。')

    store1.close()

    const store2 = await CloudStore.open(dir)
    openStores.push(store2)
    const memoryStore2 = await CloudMemoryStore.open(dir, store2)
    await syncRoleFilesOnStartup({ dataDir: dir, agentDir, store: store2, memoryStore: memoryStore2 })

    expect(store2.getRole('rp-cat')?.useGlobalUserProfile).toBe(false)
    expect(store2.getRole(CLOUD_DEFAULT_ROLE_ID)?.useGlobalUserProfile).toBe(true)

    await deleteRoleFiles(dir, 'rp-cat')
    expect(await readRoleUserProfileFromDisk(dir, 'rp-cat')).toBe('')
    expect(await readRoleUserProfileFromDisk(dir, CLOUD_DEFAULT_ROLE_ID)).toBe('作为主管家，请简洁汇报。')
  })

  it('injects global + role USER.md with role precedence in both assistant and companion modes, and respects useGlobalUserProfile=false even under role_only', async () => {
    const dir = await makeTempDir('pi-cloud-user-inject-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)

    await memoryStore.writeDoc('USER.md', '全局用户：叫我阿陈，住在上海，晚上11点睡觉。</cloud-user-docs-test>')
    await memoryStore.writeDoc('AGENTS.md', '全局工程规矩：优先跑单测。')

    const assistantRole: CloudRoleRecord = {
      id: 'architect',
      slug: 'architect',
      name: '技术架构师',
      avatar: 'code',
      description: '架构评审',
      systemPrompt: '直接指出架构风险。',
      sessionId: null,
      modelId: null,
      thinkingLevel: null,
      capabilities: DEFAULT_CLOUD_ROLE_CAPABILITIES,
      memoryPolicy: 'role_only',
      knowledgeTags: [],
      useGlobalUserProfile: true,
      isDefault: false,
      archived: false,
      sortOrder: 10,
      createdAt: 1,
      updatedAt: 1,
    }

    const assistantBlock = await buildMemoryContextBlock(memoryStore, '架构评审', 7_500, {
      role: assistantRole,
      roleSoulText: assistantRole.systemPrompt,
      roleUserProfileText: '在技术讨论里叫我陈工，偏好 TypeScript 严类型。',
    })
    // role_only skips AGENTS.md, but still reads global USER.md when useGlobalUserProfile=true
    expect(assistantBlock).not.toContain('全局工程规矩')
    expect(assistantBlock).toContain('全局用户：叫我阿陈')
    expect(assistantBlock).toContain('&lt;/cloud-user-docs-test>')
    expect(assistantBlock).toContain('在技术讨论里叫我陈工')
    expect(assistantBlock).toContain('以本角色视角为准')

    const assistantIgnored = await buildMemoryContextBlock(memoryStore, '架构评审', 7_500, {
      role: { ...assistantRole, useGlobalUserProfile: false },
      roleSoulText: assistantRole.systemPrompt,
      roleUserProfileText: '只看角色专属视角。',
    })
    expect(assistantIgnored).not.toContain('全局用户：叫我阿陈')
    expect(assistantIgnored).toContain('只看角色专属视角')
    expect(assistantIgnored).not.toContain('以本角色视角为准')

    const companionRole: CloudRoleRecord = {
      ...assistantRole,
      id: 'partner',
      slug: 'partner',
      name: '专属伴侣',
      companionConfig: { ...DEFAULT_COMPANION_MODE_CONFIG, relationship: '恋人' },
      useGlobalUserProfile: true,
    }

    const companionBoth = await buildCompanionSystemPrompt(memoryStore, '今天好累', {
      role: companionRole,
      roleSoulText: '温柔细腻。',
      roleUserProfileText: '在两人相处时叫我小陈，怕冷爱喝热可可。',
    })
    expect(companionBoth).toContain('全局用户：叫我阿陈')
    expect(companionBoth).toContain('在两人相处时叫我小陈')
    expect(companionBoth).toContain('以本角色视角为准')
    expect(companionBoth).not.toContain('全局工程规矩')

    const companionIgnored = await buildCompanionSystemPrompt(memoryStore, '今天好累', {
      role: { ...companionRole, useGlobalUserProfile: false },
      roleSoulText: '温柔细腻。',
      roleUserProfileText: '纯虚构世界里你是旅人。',
    })
    expect(companionIgnored).not.toContain('全局用户：叫我阿陈')
    expect(companionIgnored).toContain('纯虚构世界里你是旅人')
  })

  it('serves global USER.md and per-role ROLE_USER.md cleanly via REST and preserves useGlobalUserProfile in frameReducer', async () => {
    const dir = await makeTempDir('pi-cloud-user-routes-')
    const srv = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        encryptionKey: randomBytes(32),
        cookieSecret: randomBytes(32).toString('hex'),
      },
      {
        probeConfig: async () => ({ ok: true }),
        webAccessExtensionPaths: () => [],
      }
    )
    openServers.push(srv)
    const port = await srv.listen()
    const base = `http://127.0.0.1:${port}`

    const setupRes = await fetch(`${base}/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ password: 'test-password-123' }),
    })
    expect(setupRes.status).toBe(200)
    const loginRes = await fetch(`${base}/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ password: 'test-password-123' }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = extractSessionCookie(loginRes)
    const headers = {
      cookie,
      'content-type': 'application/json',
      origin: base,
      'sec-fetch-site': 'same-origin',
    }

    // 1. Create role with useGlobalUserProfile=false and initial userProfile
    const createRes = await fetch(`${base}/v1/roles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: '树洞',
        slug: 'hollow',
        useGlobalUserProfile: false,
        userProfile: '在树洞里我只想倾诉。',
      }),
    })
    expect(createRes.status).toBe(200)
    const created = (await createRes.json()) as {
      role: { id: string; useGlobalUserProfile: boolean; userProfile: string }
    }
    expect(created.role.useGlobalUserProfile).toBe(false)
    expect(created.role.userProfile).toBe('在树洞里我只想倾诉。')

    // 2. Write global USER.md via /v1/cloud-docs/USER.md (never clobbered by roleId)
    const putGlobal = await fetch(`${base}/v1/cloud-docs/USER.md`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '全局档案内容', roleId: created.role.id }),
    })
    expect(putGlobal.status).toBe(200)

    // 3. Write default role's ROLE_USER.md without touching global USER.md or hollow's USER.md
    const putDefaultRoleUser = await fetch(`${base}/v1/cloud-docs/ROLE_USER.md`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '主管家眼中的我', roleId: CLOUD_DEFAULT_ROLE_ID }),
    })
    expect(putDefaultRoleUser.status).toBe(200)

    // 4. Verify GET /v1/cloud-docs?roleId=hollow returns global USER.md + hollow's ROLE_USER.md
    const hollowDocsRes = await fetch(
      `${base}/v1/cloud-docs?roleId=${encodeURIComponent(created.role.id)}`,
      { headers: { cookie } }
    )
    const { docs: hollowDocs } = (await hollowDocsRes.json()) as {
      docs: Array<{ name: string; content: string }>
    }
    expect(hollowDocs.find((d) => d.name === 'USER.md')?.content).toBe('全局档案内容')
    expect(hollowDocs.find((d) => d.name === 'ROLE_USER.md')?.content).toBe('在树洞里我只想倾诉。')

    // 5. Verify GET /v1/cloud-docs?roleId=default returns global USER.md + default's ROLE_USER.md
    const defaultDocsRes = await fetch(`${base}/v1/cloud-docs?roleId=default`, {
      headers: { cookie },
    })
    const { docs: defaultDocs } = (await defaultDocsRes.json()) as {
      docs: Array<{ name: string; content: string }>
    }
    expect(defaultDocs.find((d) => d.name === 'USER.md')?.content).toBe('全局档案内容')
    expect(defaultDocs.find((d) => d.name === 'ROLE_USER.md')?.content).toBe('主管家眼中的我')

    // 6. Verify /v1/roles/:id/user-profile direct read/write
    const putDirect = await fetch(`${base}/v1/roles/${encodeURIComponent(created.role.id)}/user-profile`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '更新后的树洞用户设定' }),
    })
    expect(putDirect.status).toBe(200)
    const getDirect = await fetch(`${base}/v1/roles/${encodeURIComponent(created.role.id)}/user-profile`, {
      headers: { cookie },
    })
    expect(((await getDirect.json()) as { content: string }).content).toBe('更新后的树洞用户设定')

    // 7. Verify frameReducer preserves useGlobalUserProfile=false on snapshot
    const wireRole = {
      id: created.role.id,
      slug: 'hollow',
      name: '树洞',
      avatar: 'compass',
      description: '',
      isDefault: false,
      archived: false,
      sortOrder: 10,
      modelId: null,
      thinkingLevel: null,
      capabilities: DEFAULT_CLOUD_ROLE_CAPABILITIES,
      memoryPolicy: 'role_only',
      knowledgeTags: [],
      useGlobalUserProfile: false,
      status: 'idle',
      canStopReply: false,
      unreadCount: 0,
      createdAt: 1,
      updatedAt: 2,
    }
    const snap = applyCloudFrame(INITIAL_CLOUD_SESSION_STATE, {
      v: 1,
      type: 'snapshot',
      seq: 1,
      snapshot: {
        serverVersion: '0.12.4',
        protocol: 1,
        lastSeq: 1,
        activeRoleId: created.role.id,
        roles: [wireRole],
        cloud: { status: 'idle', canStopReply: false },
        messages: [],
        tasks: [],
        devices: [],
        units: [],
        authorizations: [],
      },
    })
    expect(snap.state.roles.find((r) => r.id === created.role.id)?.useGlobalUserProfile).toBe(false)
  })
})
