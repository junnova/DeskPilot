import { describe, expect, it, vi } from 'vitest';
import type { ClientMessage } from '@deskpilot/protocol';
import { PromptRequests } from '../../../web/src/lib/promptRequests';
import { getSessionTarget } from '../../../web/src/lib/sessionTargets';
import { CodexAdapter } from '../adapters/codex.js';
import { DemoAdapter } from '../adapters/demo.js';
import { SessionHub } from '../hub.js';

describe('prompt delivery', () => {
  const accept = (_message: ClientMessage) => true;
  function prompt(msg: ClientMessage) {
    if (msg.type !== 'prompt.send') throw new Error('Expected a prompt');
    return msg;
  }
  const session = { id: 'a', provider: 'codex', cwd: '/project' } as const;
  const draft = { prompt: 'first', attachments: [
    { id: '1', kind: 'file' as const, name: 'test.txt', path: '/tmp/test.txt', mimeType: 'text/plain' },
  ] };
  const failure = { type: 'error', provider: 'codex', sessionId: 'a',
    message: 'locked', code: 'codex_writer_locked' } as const;

  it.each(['codex', 'claude'] as const)('never replays a successful %s prompt on ordinary fork', (provider) => {
    const target = { ...session, provider };
    const queue = new PromptRequests();
    const send = vi.fn(accept);
    queue.send(target, draft, send);
    queue.settle({ type: 'ack', ok: true, requestId: prompt(send.mock.calls[0][0]).requestId });
    queue.fork(target, send);
    expect(send.mock.calls[1][0]).toEqual({ type: 'session.fork', provider, sessionId: 'a' });
    expect(queue.fork(target, send, true)).toBe(false);
  });

  it('only forwards the locked payload once, explicitly, on its original host and session', () => {
    const queue = new PromptRequests();
    const send = vi.fn(accept);
    queue.send(session, draft, send);
    const requestId = prompt(send.mock.calls[0][0]).requestId;
    expect(queue.settle({ ...failure, requestId: 'other' })).toBeUndefined();
    expect(queue.settle({ ...failure, requestId })).toBe('codex:a');
    expect(queue.fork({ ...session, id: 'b' }, send, true)).toBe(false);
    expect(new PromptRequests().fork(session, send, true)).toBe(false);
    queue.fork(session, send);
    expect(send.mock.calls[1][0]).not.toHaveProperty('prompt');
    expect(queue.fork(session, () => false, true)).toBe(false);
    expect(queue.fork(session, send, true)).toBe(true);
    expect(send.mock.calls[2][0]).toMatchObject({ type: 'session.fork', ...draft });
    expect(queue.fork(session, send, true)).toBe(false);
  });

  it('ignores stale failures and consumes a retry after acknowledgement', () => {
    const queue = new PromptRequests();
    const send = vi.fn(accept);
    queue.send(session, draft, send);
    queue.send(session, { prompt: 'second' }, send);
    queue.settle({ ...failure, requestId: prompt(send.mock.calls[0][0]).requestId });
    expect(queue.retry(session, send)).toBe(false);
    queue.settle({ ...failure, requestId: prompt(send.mock.calls[1][0]).requestId });
    expect(queue.retry(session, send)).toBe(true);
    expect(prompt(send.mock.calls[2][0]).prompt).toBe('second');
    queue.settle({ type: 'ack', ok: true, requestId: prompt(send.mock.calls[2][0]).requestId });
    expect(queue.retry(session, send)).toBe(false);
  });

  it('does not clear the active session lock when a previous session is acknowledged', () => {
    const queue = new PromptRequests();
    const send = vi.fn(accept);
    queue.send({ ...session, id: 'other' }, draft, send);
    queue.send(session, { prompt: 'current' }, send);
    queue.settle({ ...failure, requestId: prompt(send.mock.calls[1][0]).requestId });
    queue.settle({ type: 'ack', ok: true, requestId: prompt(send.mock.calls[0][0]).requestId });
    expect(queue.fork(session, send, true)).toBe(true);
    expect(send.mock.calls[2][0]).toEqual({
      type: 'session.fork', sessionId: 'a', provider: 'codex', prompt: 'current',
    });
  });
});

describe('execution target', () => {
  it('preserves the selected Claude SSH host and rejects unsupported targets at both ends', async () => {
    const demo = new DemoAdapter();
    const status = { ...demo.getStatus(), id: 'claude' as const,
      capabilities: { ...demo.getStatus().capabilities, createLocalSession: false },
      sshHosts: [
        { alias: 'remote', displayName: 'R', connected: true, writable: true },
        { alias: 'read', displayName: 'RO', connected: true, writable: false },
        { alias: 'down', displayName: 'D', connected: false, writable: true },
      ],
    };
    const createSession = vi.fn(async () => ({ id: 'new', provider: 'claude', remoteHost: 'remote' }));
    const hub = new SessionHub({ token: 'test', defaultCwd: '/local', hostName: 'test',
      adapters: [Object.assign(demo, { id: 'claude', getStatus: () => status, createSession })] });
    const client = { id: 'test', authenticated: true, subscriptions: new Set<string>(), send: vi.fn(), close: vi.fn() };
    for (const host of [undefined, '', 'read', 'down', 'unknown']) {
      expect(getSessionTarget(status, host, '/work')).toBeUndefined();
      await hub.handleClientMessage(client, { type: 'session.create', provider: 'claude', remoteHost: host });
      expect(client.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error' }));
    }
    expect(createSession).not.toHaveBeenCalled();
    const target = getSessionTarget(status, 'remote', '/work')!;
    await hub.handleClientMessage(client, { type: 'session.create', ...target });
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ remoteHost: 'remote', cwd: '/work' }));
  });

  it('never routes a local request to the first SSH endpoint', async () => {
    const adapter = new CodexAdapter();
    const createSession = vi.fn();
    Object.assign(adapter, { sshEndpoints: new Map([['first', { createSession }], ['second', { createSession }]]) });
    await expect(adapter.createSession({ cwd: '/work' })).rejects.toThrow();
    expect(createSession).not.toHaveBeenCalled();
    await adapter.createSession({ cwd: '/work', remoteHost: 'second' });
    expect(createSession).toHaveBeenCalledTimes(1);
  });
});
