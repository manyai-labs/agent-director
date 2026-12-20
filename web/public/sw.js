// Chief of Staff Service Worker — handles RFC 8291/8292 VAPID Web Push approval & routine alerts.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Chief of Staff', body: event.data ? event.data.text() : 'New update from your AI team.' };
  }

  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : 'Chief of Staff';
  const body = typeof data.body === 'string' ? data.body : '';
  const url = typeof data.url === 'string' ? data.url : '/';
  const tag = typeof data.approvalId === 'string' && data.approvalId ? `approval:${data.approvalId}` : 'bothq-alert';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/favicon.svg',
      badge: '/favicon.svg',
      tag,
      renotify: true,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const defaultTargetUrl = new URL('/', self.location.origin).href;
  let targetUrl = defaultTargetUrl;
  try {
    const raw = event.notification.data && typeof event.notification.data.url === 'string' ? event.notification.data.url : '/';
    const parsed = new URL(raw, self.location.origin);
    // Strict same-origin guard: never let a push payload redirect outside this Chief of Staff origin.
    if (parsed.origin === self.location.origin) {
      targetUrl = parsed.href;
    }
  } catch {
    targetUrl = defaultTargetUrl;
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windowClients) => {
      for (const client of windowClients) {
        if (client.url === targetUrl && 'focus' in client) {
          return client.focus();
        }
      }
      for (const client of windowClients) {
        try {
          if (new URL(client.url).origin === self.location.origin) {
            if ('navigate' in client) await client.navigate(targetUrl);
            if ('focus' in client) return client.focus();
          }
        } catch { /* fallback to openWindow */ }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
