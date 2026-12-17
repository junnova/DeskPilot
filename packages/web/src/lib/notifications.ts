export function canUseBrowserNotifications(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function registerServiceWorker(): void {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  const isSecure =
    window.isSecureContext ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1';
  if (!isSecure) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Ignore SW registration errors on restricted browsers
    });
  });
}

export async function requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (!canUseBrowserNotifications()) return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function fireBrowserNotification(
  title: string,
  body: string,
  onClick?: () => void,
  options?: { sessionKey?: string; tag?: string },
): void {
  if (!canUseBrowserNotifications() || Notification.permission !== 'granted') return;

  const sessionKey = options?.sessionKey;
  const url = sessionKey ? `/?session=${encodeURIComponent(sessionKey)}` : '/';

  // Prefer ServiceWorkerRegistration.showNotification so Android Chrome & installed PWAs work reliably
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready
      .then((reg) => {
        if (typeof reg.showNotification === 'function') {
          return reg.showNotification(title, {
            body,
            icon: '/icon.svg',
            badge: '/icon.svg',
            tag: options?.tag || sessionKey || 'deskpilot',
            data: { sessionKey, url },
          });
        }
        throw new Error('showNotification unavailable');
      })
      .catch(() => {
        fallbackWindowNotification(title, body, onClick);
      });
    return;
  }

  fallbackWindowNotification(title, body, onClick);
}

function fallbackWindowNotification(title: string, body: string, onClick?: () => void): void {
  try {
    const n = new Notification(title, {
      body,
      icon: '/icon.svg',
      silent: false,
    });
    if (onClick) {
      n.onclick = () => {
        window.focus();
        onClick();
        n.close();
      };
    }
  } catch {
    // ignore mobile browsers restricting Notification constructor
  }
}
