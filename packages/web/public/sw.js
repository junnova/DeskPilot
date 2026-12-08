self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const sessionKey = typeof data.sessionKey === 'string' ? data.sessionKey : '';
  const targetUrl =
    typeof data.url === 'string' && data.url
      ? data.url
      : sessionKey
        ? `/?session=${encodeURIComponent(sessionKey)}`
        : '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if (sessionKey) {
            client.postMessage({ type: 'deskpilot:open-session', sessionKey });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
