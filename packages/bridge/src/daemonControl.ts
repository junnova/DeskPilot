import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir } from './config.js';
import { tr } from './i18n.js';

// Each daemon watches only its own random request path. Never signal a PID
// from a file: the OS may have reassigned it to an unrelated process.
function requestPath(instance: string): string {
  if (!/^[a-f0-9]{48}$/.test(instance)) {
    throw new Error(tr(
      'Cannot verify this daemon. Stop the older version manually before restarting.',
      '无法确认后台实例身份，请先手动停止旧版本再重启。',
    ));
  }
  return path.join(getConfigDir(), 'stop-' + instance);
}

export function listenForStop(onStop: () => void) {
  const instance = crypto.randomBytes(24).toString('hex');
  const file = requestPath(instance);
  const timer = setInterval(() => {
    if (!fs.existsSync(file)) return;
    clearInterval(timer);
    onStop();
  }, 250).unref();
  return { instance, dispose: () => clearInterval(timer) };
}

export async function requestDaemonStop(
  instance: string,
  hasExited: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const file = requestPath(instance);
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  try {
    const deadline = Date.now() + timeoutMs;
    while (!hasExited()) {
      if (Date.now() >= deadline) {
        throw new Error(tr(
          'Daemon did not confirm exit. No process was forcibly terminated.',
          '后台实例未确认退出，未强制终止任何进程。',
        ));
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    fs.rmSync(file, { force: true });
  }
}
