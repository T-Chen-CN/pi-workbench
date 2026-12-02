/**
 * 云端语音播放与 TTS 统一协调器（桌面端 + 云端 Web 共享）。
 *
 * 约束：
 * - 全局同一时刻至多只有一个活跃 `HTMLAudioElement`，播放新音频自动停止旧音频并通知全部订阅方；
 * - 有界 LRU Blob URL 缓存（默认最多 24 条），淘汰或清空时必须 `URL.revokeObjectURL` 防止内存泄漏；
 * - 卸载/并发点击时通过递增 token 取消过时加载，绝不在组件卸载后继续启动播放。
 */

export interface CloudAudioPlayerSnapshot {
  playingId: string | null
  loadingId: string | null
  errorId: string | null
  errorMessage: string | null
}

type AudioPlayerListener = (snapshot: CloudAudioPlayerSnapshot) => void

const MAX_CACHED_BLOB_URLS = 24

function isBlobUrl(url: string): boolean {
  return url.startsWith('blob:')
}

export class CloudAudioCoordinator {
  private audio: HTMLAudioElement | null = null
  private playingId: string | null = null
  private loadingId: string | null = null
  private errorId: string | null = null
  private errorMessage: string | null = null
  private playToken = 0
  private readonly urlCache = new Map<string, string>()
  private readonly listeners = new Set<AudioPlayerListener>()

  getSnapshot(): CloudAudioPlayerSnapshot {
    return {
      playingId: this.playingId,
      loadingId: this.loadingId,
      errorId: this.errorId,
      errorMessage: this.errorMessage,
    }
  }

  subscribe(listener: AudioPlayerListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    const snap = this.getSnapshot()
    for (const listener of this.listeners) {
      try {
        listener(snap)
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private stopCurrentAudio(): void {
    if (!this.audio) return
    const current = this.audio
    this.audio = null
    current.onended = null
    current.onerror = null
    current.onpause = null
    try {
      current.pause()
      current.currentTime = 0
    } catch {
      // ignore
    }
  }

  stop(id?: string): void {
    if (id !== undefined && this.playingId !== id && this.loadingId !== id) return
    this.playToken += 1
    this.stopCurrentAudio()
    this.playingId = null
    this.loadingId = null
    this.emit()
  }

  private getCachedUrl(cacheKey: string): string | undefined {
    const hit = this.urlCache.get(cacheKey)
    if (!hit) return undefined
    // 命中时移到队尾维持 LRU 顺序
    this.urlCache.delete(cacheKey)
    this.urlCache.set(cacheKey, hit)
    return hit
  }

  private putCachedUrl(cacheKey: string, url: string): void {
    const prev = this.urlCache.get(cacheKey)
    if (prev && prev !== url && isBlobUrl(prev)) {
      URL.revokeObjectURL(prev)
    }
    this.urlCache.delete(cacheKey)
    this.urlCache.set(cacheKey, url)
    while (this.urlCache.size > MAX_CACHED_BLOB_URLS) {
      const oldestKey = this.urlCache.keys().next().value
      if (!oldestKey) break
      const oldestUrl = this.urlCache.get(oldestKey)
      this.urlCache.delete(oldestKey)
      if (oldestUrl && isBlobUrl(oldestUrl)) {
        URL.revokeObjectURL(oldestUrl)
      }
    }
  }

  /** 清空指定前缀（如某角色配置变更后失效该角色全部 TTS 缓存）或全部缓存并释放 Blob URL */
  clearCache(prefix?: string): void {
    for (const [key, url] of [...this.urlCache.entries()]) {
      if (prefix && !key.startsWith(prefix)) continue
      this.urlCache.delete(key)
      if (isBlobUrl(url)) URL.revokeObjectURL(url)
    }
  }

  /** 将 Base64 音频解码为 Blob URL（比长 data: URL 更省内存且受统一 LRU 回收） */
  base64ToBlobUrl(base64: string, mimeType: string): string {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    const blob = new Blob([bytes], { type: mimeType || 'audio/mpeg' })
    return URL.createObjectURL(blob)
  }

  /**
   * 切换或启动播放：
   * - 若当前正在播放或加载同一个 `id`，则停止；
   * - 否则停止先前任意音频，按 `cacheKey` 复用或调用 `loadUrl()` 拉取后启动播放。
   */
  async togglePlay(
    id: string,
    loadUrl: () => Promise<string>,
    options?: { cacheKey?: string; forcePlay?: boolean }
  ): Promise<{ ok: boolean; error?: string }> {
    if (!options?.forcePlay && (this.playingId === id || this.loadingId === id)) {
      this.stop(id)
      return { ok: true }
    }
    const token = ++this.playToken
    this.stopCurrentAudio()
    this.playingId = null
    this.loadingId = id
    this.errorId = null
    this.errorMessage = null
    this.emit()

    try {
      const cacheKey = options?.cacheKey
      let url = cacheKey ? this.getCachedUrl(cacheKey) : undefined
      if (!url) {
        url = await loadUrl()
        if (token !== this.playToken) {
          if (isBlobUrl(url) && !cacheKey) URL.revokeObjectURL(url)
          return { ok: false }
        }
        if (cacheKey && url) {
          this.putCachedUrl(cacheKey, url)
        }
      }
      if (!url) {
        throw new Error('Audio source is unavailable')
      }
      const audio = new Audio(url)
      this.audio = audio
      audio.onended = () => {
        if (this.audio !== audio) return
        this.audio = null
        this.playingId = null
        this.emit()
      }
      audio.onerror = () => {
        if (this.audio !== audio) return
        this.audio = null
        this.playingId = null
        this.loadingId = null
        this.errorId = id
        this.errorMessage = 'Audio playback failed'
        this.emit()
      }
      await audio.play()
      if (token !== this.playToken) {
        this.stopCurrentAudio()
        return { ok: false }
      }
      this.loadingId = null
      this.playingId = id
      this.emit()
      return { ok: true }
    } catch (error) {
      if (token !== this.playToken) return { ok: false }
      const message = error instanceof Error ? error.message : String(error)
      this.stopCurrentAudio()
      this.loadingId = null
      this.playingId = null
      this.errorId = id
      this.errorMessage = message
      this.emit()
      return { ok: false, error: message }
    }
  }
}

export const cloudAudioPlayer = new CloudAudioCoordinator()
