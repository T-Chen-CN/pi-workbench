/* global self, URL */
/* Pi Cloud PWA Push Service Worker — 专注系统推送展示与点击唤醒，不拦截业务请求缓存以免污染鉴权或版本升级 */
function sanitizeNotificationPath(raw) {
  if (typeof raw !== 'string') return '/'
  const trimmed = raw.trim()
  // 必须为单斜杠开头的同源相对路径，拒绝协议相对 URL（//evil.com）或跨源跳转
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/'
  try {
    const parsed = new URL(trimmed, self.location.origin)
    if (parsed.origin !== self.location.origin) return '/'
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return '/'
  }
}

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Pi Cloud',
    body: '你有一条新的云端提醒',
    url: '/',
    tag: 'pi-cloud',
  }
  if (event.data) {
    try {
      const parsed = event.data.json()
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' && parsed.title ? parsed.title : payload.title,
          body: typeof parsed.body === 'string' ? parsed.body : payload.body,
          url: sanitizeNotificationPath(parsed.url),
          tag: typeof parsed.tag === 'string' && parsed.tag ? parsed.tag : payload.tag,
        }
      }
    } catch {
      const text = event.data.text()
      if (text) payload.body = text.slice(0, 120)
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: payload.tag,
      renotify: true,
      data: { url: payload.url },
    })
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const relativeUrl = sanitizeNotificationPath(
    event.notification.data && typeof event.notification.data.url === 'string'
      ? event.notification.data.url
      : '/'
  )
  const targetUrl = new URL(relativeUrl, self.location.origin).href

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        let sameOrigin = false
        try {
          sameOrigin = new URL(client.url).origin === self.location.origin
        } catch {
          sameOrigin = false
        }
        if (sameOrigin && 'focus' in client) {
          // 优先通过 postMessage 告知已打开页面切角色/切页签，避免整页刷新丢 WS 状态与输入草稿
          try {
            const parsed = new URL(targetUrl)
            const roleId = parsed.searchParams.get('role') || undefined
            const tab = parsed.searchParams.get('tab') || undefined
            client.postMessage({
              type: 'cloud:navigate',
              url: relativeUrl,
              roleId,
              tab,
            })
            return client.focus()
          } catch {
            if ('navigate' in client && client.url !== targetUrl) {
              return client
                .navigate(targetUrl)
                .then((navigated) => (navigated ? navigated.focus() : client.focus()))
                .catch(() => client.focus())
            }
            return client.focus()
          }
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl)
      }
      return undefined
    })
  )
})
