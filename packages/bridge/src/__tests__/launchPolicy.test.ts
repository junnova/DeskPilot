import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AntigravityAdapter } from '../adapters/antigravity.js';
import { ClaudeAdapter } from '../adapters/claude.js';
import { CodexAdapter } from '../adapters/codex.js';
import { REMOTE_CWD_CHECK, spawnResolvedCli } from '../utils/cliSpawn.js';

vi.mock('../utils/cliSpawn.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/cliSpawn.js')>(),
  spawnResolvedCli: vi.fn(),
}));

describe('agent launch policy', () => {
  it('rejects missing local and remote directories instead of starting in the home directory', async () => {
    const missing = path.join(process.cwd(), 'missing-' + crypto.randomUUID());
    for (const adapter of [new ClaudeAdapter(), new AntigravityAdapter()]) {
      Object.assign(adapter, { resolved: { command: 'fake', argsPrefix: [] } });
      await expect(adapter.createSession({ cwd: missing, prompt: 'sample' })).rejects.toThrow();
    }
    const codex = new CodexAdapter();
    const createSession = vi.fn();
    Object.assign(codex, { localEndpoint: { createSession } });
    await expect(codex.createSession({ cwd: missing, prompt: 'sample' })).rejects.toThrow();
    expect(createSession).not.toHaveBeenCalled();
    expect(spawnResolvedCli).not.toHaveBeenCalled();
    const remoteCheck = "const fs=require('fs'),os=require('os'),cfg={cwd:process.argv[1]};" +
      REMOTE_CWD_CHECK + ';console.log(cwd)';
    const check = (dir: string) => execFileSync(process.execPath, ['-e', remoteCheck, dir],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
    expect(() => check(missing)).toThrow(/Working directory not found/);
    expect(check(process.cwd())).toBe(process.cwd());
  });

  it('launches Claude over the selected SSH connection even when the directory exists locally', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    const spawn = vi.mocked(spawnResolvedCli);
    spawn.mockReturnValueOnce(child as unknown as ReturnType<typeof spawnResolvedCli>);
    const sshBin = { command: 'fake-ssh', argsPrefix: [], resolvedPath: 'fake-ssh' };
    const adapter = new ClaudeAdapter();
    Object.assign(adapter, { resolved: { command: 'local', argsPrefix: [] }, sshBin,
      ensureRemoteClaudeReady: async () => ({ spec: { alias: 'dev' }, claudePath: 'remote-claude' }) });
    const session = await adapter.createSession({ remoteHost: 'dev', cwd: process.cwd(), prompt: 'sample' });
    expect(session.remoteHost).toBe('dev');
    const [binary, args] = spawn.mock.calls.at(-1)!;
    expect(binary).toBe(sshBin);
    expect(args).toContain('dev');
    const launcher = args.at(-1)!;
    expect(launcher).toContain(REMOTE_CWD_CHECK);
    const payload = launcher.match(/"([A-Za-z0-9+/=]+)"\s*$/)![1];
    expect(JSON.parse(Buffer.from(payload, 'base64').toString())).toMatchObject({
      bin: 'remote-claude', cwd: process.cwd(),
    });
    await adapter.cancelTurn(session.id);
  });

  it.each([false, true])('passes auto-proceed settings to Antigravity print mode (SSH=%s)', async (remote) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    const spawn = vi.mocked(spawnResolvedCli);
    spawn.mockReturnValueOnce(child as unknown as ReturnType<typeof spawnResolvedCli>);
    const adapter = new AntigravityAdapter();
    Object.assign(adapter, { resolved: { command: 'fake', argsPrefix: [] },
      sshBin: { command: 'fake-ssh', argsPrefix: [] },
      ensureRemoteAgyReady: async () => ({ spec: { alias: 'dev' }, agyPath: 'agy' }),
    });
    const session = await adapter.createSession({ remoteHost: remote ? 'dev' : undefined, prompt: 'sample' });
    let args = spawn.mock.calls.at(-1)![1];
    if (remote) {
      const launcher = child.stdin.read().toString();
      expect(launcher).toContain(REMOTE_CWD_CHECK);
      const payload = launcher.match(/"([A-Za-z0-9+/=]+)"\s*$/)![1];
      args = JSON.parse(Buffer.from(payload, 'base64').toString()).args;
    }
    expect(args).toEqual([
      '--print',
      'sample',
      '--output-format',
      'stream-json',
      '--settings',
      JSON.stringify({ toolPermission: 'always-proceed', agentMode: 'accept-edits' }),
    ]);
    await adapter.cancelTurn(session.id);
  });

  it.each([
    { event: 'step_update', step_update: { state: 'WAITING_FOR_APPROVAL' } },
    { event: 'result', result: { status: 'failed', error: 'Approval required' } },
  ])('reports an approval block as a failure ($event)', async (event) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    vi.mocked(spawnResolvedCli).mockReturnValueOnce(child as unknown as ReturnType<typeof spawnResolvedCli>);
    const adapter = new AntigravityAdapter();
    const events = { onSessionUpdated: vi.fn(), onMessageUpsert: vi.fn(), onNotification: vi.fn() };
    Object.assign(adapter, { resolved: { command: 'fake', argsPrefix: [] }, events,
      scanLocalSessions: vi.fn(), reseedLocalWatcher: vi.fn() });
    const session = await adapter.createSession({ prompt: 'sample' });
    child.stdout.write(JSON.stringify(event) + '\n');
    const pending = event.event === 'step_update';
    expect(child.kill).toHaveBeenCalledTimes(pending ? 1 : 0);
    child.emit('close', pending ? null : 0, pending ? 'SIGTERM' : null);
    expect(events.onNotification.mock.calls.at(-1)?.[0]).toBe('turn_failed');
    expect(events.onMessageUpsert).toHaveBeenLastCalledWith('antigravity', session.id,
      expect.objectContaining({ role: 'system', content: expect.stringMatching(/approval|审批/i) }));
    expect(events.onSessionUpdated).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
  });
});
