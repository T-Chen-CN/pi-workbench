import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => os.tmpdir(),
    getAppPath: () => process.cwd(),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
  },
}))

import {
  WEB_SEARCH_TOOL_NAMES,
  buildAgentWebSearchConfig,
  extractFetchContentTargets,
  isAllowedCloudFetchUrl,
  webSearchKeyEnv,
} from 'pi-bridge/web-search'
import { CloudStore } from '../../apps/cloud/src/store/store.js'
import {
  applyCloudWebSearchRuntime,
  createCloudWebGuardExtension,
  loadCloudWebSearchConfig,
  saveCloudWebSearchConfig,
} from '../../apps/cloud/src/agent/web-search.js'
import { createCloudServer } from '../../apps/cloud/src/main.js'
import { TASK_TOOL_ALLOWLIST } from '../../electron/cloud/task-runner.js'

const tempDirs: string[] = []
const savedEnv = new Map<string, string | undefined>()

function rememberEnv(key: string) {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Cloud Web Search (M1)', () => {
  it('builds hardened cloud web-search.json without plaintext keys', () => {
    const cfg = buildAgentWebSearchConfig(
      {
        provider: 'tavily',
        endpoint: 'china',
        keys: { tavily: 'tvly-secret-123' },
      },
      { profile: 'cloud' }
    )
    expect(cfg.provider).toBe('tavily')
    expect(cfg.tavilyApiKey).toBe(`$${webSearchKeyEnv('tavily')}`)
    expect(JSON.stringify(cfg)).not.toContain('tvly-secret-123')
    expect(cfg.autoOpenBrowser).toBe(false)
    expect(cfg.allowBrowserCookies).toBe(false)
    expect(cfg.githubClone).toEqual({ enabled: false })
    expect(cfg.youtube).toEqual({ enabled: false })
    expect(cfg.video).toEqual({ enabled: false })
    expect(cfg.commands).toEqual({
      websearch: { enabled: false },
      curator: { enabled: false },
      search: { enabled: false },
      'google-account': { enabled: false },
    })
    expect(cfg.fetch).toEqual({
      defaultMode: 'readable',
      allowedModes: ['readable', 'raw', 'answer'],
    })
  })

  it('validates cloud fetch URLs and blocks local paths, non-HTTP schemes, and metadata hosts', () => {
    expect(isAllowedCloudFetchUrl('https://docs.python.org/3/')).toBe(true)
    expect(isAllowedCloudFetchUrl('http://example.com/path?q=1')).toBe(true)

    expect(isAllowedCloudFetchUrl('/etc/passwd')).toBe(false)
    expect(isAllowedCloudFetchUrl('C:\\Windows\\win.ini')).toBe(false)
    expect(isAllowedCloudFetchUrl('file:///etc/passwd')).toBe(false)
    expect(isAllowedCloudFetchUrl('data:text/html,hello')).toBe(false)
    expect(isAllowedCloudFetchUrl('http://localhost:8787/v1/health')).toBe(false)
    expect(isAllowedCloudFetchUrl('http://sub.localhost/secret')).toBe(false)
    expect(isAllowedCloudFetchUrl('http://169.254.169.254/latest/meta-data/')).toBe(false)
    expect(isAllowedCloudFetchUrl('http://metadata.google.internal/computeMetadata/v1/')).toBe(false)
    expect(isAllowedCloudFetchUrl('https://user:pass@example.com/')).toBe(false)

    expect(
      extractFetchContentTargets({
        url: 'https://a.example',
        urls: JSON.stringify(['https://b.example', '/etc/hosts']),
      })
    ).toEqual(['https://a.example', 'https://b.example', '/etc/hosts'])
  })

  it('blocks unsafe fetch_content targets in tool_call guard while allowing public https URLs', async () => {
    let handler: ((event: any) => Promise<any>) | null = null
    const ext = createCloudWebGuardExtension()
    ext({
      on(name: string, fn: (event: any) => Promise<any>) {
        if (name === 'tool_call') handler = fn
      },
    } as any)
    expect(handler).not.toBeNull()

    const allowed = await handler!({
      toolName: 'fetch_content',
      input: { urls: ['https://example.com/article'] },
    })
    expect(allowed).toBeUndefined()

    const blockedLocal = await handler!({
      toolName: 'fetch_content',
      input: { url: '/var/lib/pi-cloud/cloud.db' },
    })
    expect(blockedLocal?.block).toBe(true)

    const blockedMetadata = await handler!({
      toolName: 'fetch_content',
      input: { urls: ['https://example.com', 'http://169.254.169.254/latest/meta-data'] },
    })
    expect(blockedMetadata?.block).toBe(true)

    const otherTool = await handler!({
      toolName: 'web_search',
      input: { query: 'pi workbench' },
    })
    expect(otherTool).toBeUndefined()
  })

  it('encrypts web search keys in CloudStore, preserves keys on switch, and writes safe runtime config', async () => {
    const dir = await makeTempDir('pi-cloud-ws-')
    const agentDir = path.join(dir, 'agent')
    await fs.mkdir(agentDir, { recursive: true })
    const key = randomBytes(32)
    const store = await CloudStore.open(dir)

    rememberEnv('PI_CODING_AGENT_DIR')
    rememberEnv(webSearchKeyEnv('tavily'))
    rememberEnv(webSearchKeyEnv('bocha'))

    try {
      // Missing required key should fail
      const missing = await saveCloudWebSearchConfig(store, key, {
        provider: 'tavily',
        endpoint: 'china',
      })
      expect(missing.ok).toBe(false)

      // Save Tavily with key
      const saved = await saveCloudWebSearchConfig(store, key, {
        provider: 'tavily',
        endpoint: 'china',
        keys: { tavily: 'tvly-live-xyz' },
      })
      expect(saved.ok).toBe(true)
      if (!saved.ok) return
      expect(saved.view).toEqual({
        provider: 'tavily',
        endpoint: 'china',
        configuredKeys: { tavily: true },
      })

      // Stored record in SQLite contains ciphertext only
      const rawStored = store.getWebSearchConfig()
      expect(rawStored?.keyCiphers.tavily).toBeTruthy()
      expect(rawStored?.keyCiphers.tavily).not.toContain('tvly-live-xyz')

      // Switching to Exa (key optional) preserves Tavily key
      const switched = await saveCloudWebSearchConfig(store, key, {
        provider: 'exa',
        endpoint: 'global',
      })
      expect(switched.ok).toBe(true)
      if (!switched.ok) return
      expect(switched.view.configuredKeys.tavily).toBe(true)

      // Clearing Tavily key removes it cleanly
      const cleared = await saveCloudWebSearchConfig(store, key, {
        provider: 'exa',
        endpoint: 'global',
        clearKeys: ['tavily'],
      })
      expect(cleared.ok).toBe(true)
      if (!cleared.ok) return
      expect(cleared.view.configuredKeys.tavily).toBeUndefined()

      // Save Bocha and apply runtime config
      const bocha = await saveCloudWebSearchConfig(store, key, {
        provider: 'bocha',
        endpoint: 'china',
        keys: { bocha: 'bocha-key-888' },
      })
      expect(bocha.ok).toBe(true)
      const loaded = loadCloudWebSearchConfig(store, key)
      expect(loaded.keys.bocha).toBe('bocha-key-888')

      const filePath = await applyCloudWebSearchRuntime(agentDir, loaded)
      expect(process.env.PI_CODING_AGENT_DIR).toBe(agentDir)
      expect(process.env[webSearchKeyEnv('bocha')]).toBe('bocha-key-888')
      const diskText = await fs.readFile(filePath, 'utf-8')
      expect(diskText).not.toContain('bocha-key-888')
      expect(JSON.parse(diskText)).toMatchObject({
        provider: 'bocha',
        bochaApiKey: `$${webSearchKeyEnv('bocha')}`,
        autoOpenBrowser: false,
        githubClone: { enabled: false },
      })
    } finally {
      store.close()
    }
  })

  it('exposes read-only web search tools to desktop delegated cloud tasks (Option B)', () => {
    for (const toolName of WEB_SEARCH_TOOL_NAMES) {
      expect(TASK_TOOL_ALLOWLIST).toContain(toolName)
    }
  })

  it('serves GET and PUT /v1/web-search with masked responses and writes agent web-search.json', async () => {
    const dir = await makeTempDir('pi-cloud-ws-http-')
    rememberEnv('PI_CODING_AGENT_DIR')
    rememberEnv(webSearchKeyEnv('tavily'))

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
      const setup = await fetch(`${base}/v1/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ password: 'Password123!' }),
      })
      expect(setup.status).toBe(200)
      const login = await fetch(`${base}/v1/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ password: 'Password123!' }),
      })
      expect(login.status).toBe(200)
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

      const unauth = await fetch(`${base}/v1/web-search`)
      expect(unauth.status).toBe(401)

      const initial = await fetch(`${base}/v1/web-search`, {
        headers: { cookie },
      })
      expect(initial.status).toBe(200)
      expect(await initial.json()).toEqual({
        config: { provider: null, endpoint: 'china', configuredKeys: {} },
      })

      const saved = await fetch(`${base}/v1/web-search`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie, origin: base },
        body: JSON.stringify({
          provider: 'tavily',
          endpoint: 'global',
          keys: { tavily: 'tvly-http-secret' },
        }),
      })
      expect(saved.status).toBe(200)
      const savedBody = await saved.json()
      expect(savedBody).toEqual({
        ok: true,
        config: { provider: 'tavily', endpoint: 'global', configuredKeys: { tavily: true } },
      })
      expect(JSON.stringify(savedBody)).not.toContain('tvly-http-secret')

      const diskConfig = JSON.parse(
        await fs.readFile(path.join(server.config.agentDir, 'web-search.json'), 'utf-8')
      )
      expect(diskConfig.provider).toBe('tavily')
      expect(diskConfig.tavilyApiKey).toBe(`$${webSearchKeyEnv('tavily')}`)
      expect(diskConfig.autoOpenBrowser).toBe(false)
    } finally {
      await server.close()
    }
  })
})
