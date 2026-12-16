import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCurrentDaemonPidIfSelf, getDaemonConfigPath, getDaemonPidPath, readPidInfo,
  redactDaemonLog, runDaemonCommand, saveDaemonConfig, splitDaemonArgs, writeCurrentDaemonPid,
} from '../daemon.js';
import { listenForStop, requestDaemonStop } from '../daemonControl.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFileSync: vi.fn(),
}));

let home: string;
const secret = 'private /+?value';
const instance = 'a'.repeat(48);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'deskpilot-daemon-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  expect(getDaemonPidPath()).toBe(path.join(home, '.deskpilot', 'daemon.pid'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('daemon credentials', () => {
  it('filters both token syntaxes and one-shot reset flags out of launch and PID metadata', () => {
    for (const args of [['--token', secret], ['--token=' + secret]]) {
      const input = ['--port', '4050', ...args, '--reset-token'];
      expect(splitDaemonArgs(input)).toEqual({ token: secret, resetToken: true, args: ['--port', '4050'] });
      expect(saveDaemonConfig(input, home).args).toEqual(['--port', '4050']);
      writeCurrentDaemonPid(4050, input, instance);
      expect(readPidInfo()?.args).toEqual(['--port', '4050']);
    }
    expect(() => splitDaemonArgs(['--token'])).toThrow();
  });

  it('hides historical QR codes, CLI flags, URLs and tokens in both locales', () => {
    const lines = ['ready', '访问令牌 : ' + secret, 'Token    : ' + secret,
      'Pair URL: https://bridge.invalid/?token=' + encodeURIComponent(secret),
      '--token=' + secret, '--token ' + secret, '▀█▄', '\x1b[47m  \x1b[0m', 'end'];
    const result = redactDaemonLog(lines.join('\n'));
    expect(result).toContain('ready');
    expect(result).toContain('end');
    expect(result).not.toMatch(/private|value|[▀█▄]|\x1b/);
  });

  it('never reveals a pairing URL in status, even with legacy saved arguments', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    saveDaemonConfig([], home);
    fs.writeFileSync(getDaemonConfigPath(), JSON.stringify({ args: ['--tunnel', '--token', secret] }));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      pairUrl: 'https://bridge.invalid/?token=' + encodeURIComponent(secret), networkMode: 'LAN',
    })));
    await runDaemonCommand(['status']);
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain('--tunnel');
    expect(output).not.toMatch(/private|value|token=/);
  });

  it('refuses redirected pairing output before requesting credentials', async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
      await expect(runDaemonCommand(['pair'])).rejects.toThrow(/terminal|终端/);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
      else Reflect.deleteProperty(process.stdout, 'isTTY');
    }
  });
});

describe('instance-specific shutdown', () => {
  it('accepts only the current instance and preserves a replacement PID record', async () => {
    const onStop = vi.fn();
    const listener = listenForStop(onStop);
    try {
      writeCurrentDaemonPid(3890, [], listener.instance);
      clearCurrentDaemonPidIfSelf(instance);
      expect(readPidInfo()?.instance).toBe(listener.instance);
      await expect(requestDaemonStop(instance, () => false, 300)).rejects.toThrow();
      expect(onStop).not.toHaveBeenCalled();
      await requestDaemonStop(listener.instance, () => onStop.mock.calls.length > 0, 2000);
      expect(onStop).toHaveBeenCalledTimes(1);
      clearCurrentDaemonPidIfSelf(listener.instance);
      expect(readPidInfo()).toBeNull();
    } finally {
      listener.dispose();
    }
  });

  it.each(['reused', 'EPERM', 'EACCES', 'legacy'])('does not kill or forget a %s PID', async (scenario) => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      if (scenario === 'EPERM' || scenario === 'EACCES') throw Object.assign(new Error(), { code: scenario });
      return true;
    });
    writeCurrentDaemonPid(3890, [], scenario === 'legacy' ? '' : instance);
    const failed = expect(runDaemonCommand(['stop'])).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(11_000);
    await failed;
    expect(probe).toHaveBeenCalled();
    expect(probe.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    expect(readPidInfo()?.pid).toBe(process.pid);
    expect(log).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.dirname(getDaemonPidPath()))).toEqual(['daemon.pid']);
  });

  it('confirms exit only after the owner removes its record and the process exits', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let alive = true;
    vi.spyOn(process, 'kill').mockImplementation(() => {
      if (!alive) throw Object.assign(new Error(), { code: 'ESRCH' });
      return true;
    });
    const listener = listenForStop(() => clearCurrentDaemonPidIfSelf(listener.instance));
    writeCurrentDaemonPid(3890, [], listener.instance);
    const stopped = runDaemonCommand(['stop']);
    await vi.advanceTimersByTimeAsync(500);
    expect(readPidInfo()).toBeNull();
    expect(log).not.toHaveBeenCalled();
    alive = false;
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    expect(log).toHaveBeenCalledTimes(1);
  });
});
