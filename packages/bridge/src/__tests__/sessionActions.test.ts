import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ClientMessage } from '@deskpilot/protocol';
import { PromptRequests } from '../../../web/src/lib/promptRequests';
import {
  mergeHistoryWithPendingOptimistic,
  removeChatMessageById,
  upsertChatMessage,
} from '../../../web/src/lib/messageSync';
import { getSessionTarget } from '../../../web/src/lib/sessionTargets';
import { mergeAntigravityMemoryMessages } from '../adapters/antigravity.js';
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

describe('optimistic message sync & Antigravity memory retention', () => {
  const baseTs = 1_700_000_000_000;

  it('coalesces local-user optimistic bubbles with both bridge user-* and persisted Codex/transcript items', () => {
    const attsA = [
      { id: '1', kind: 'image' as const, name: 'b.png', path: '/uploads/b.png', mimeType: 'image/png' },
      { id: '2', kind: 'file' as const, name: 'a.txt', path: '/uploads/a.txt', mimeType: 'text/plain' },
    ];
    const attsB = [attsA[1], attsA[0]];

    const localMsg: ChatMessage = {
      id: 'local-user-prompt-1',
      sessionId: 's1',
      role: 'user',
      content: 'please inspect',
      createdAt: baseTs,
      attachments: attsA,
    };
    const bridgeMsg: ChatMessage = {
      id: 'user-uuid-1',
      sessionId: 's1',
      role: 'user',
      content: 'please inspect',
      createdAt: baseTs + 500,
      attachments: attsB,
    };
    const diskMsg: ChatMessage = {
      id: 'agy-u-5',
      sessionId: 's1',
      role: 'user',
      content: 'please inspect',
      createdAt: baseTs + 2000,
      attachments: attsB,
    };

    const step1 = upsertChatMessage([], localMsg);
    expect(step1).toHaveLength(1);
    const step2 = upsertChatMessage(step1, bridgeMsg);
    expect(step2).toHaveLength(1);
    expect(step2[0].id).toBe('user-uuid-1');
    const step3 = upsertChatMessage(step2, diskMsg);
    expect(step3).toHaveLength(1);
    expect(step3[0].id).toBe('agy-u-5');
  });

  it('preserves pending local-user bubbles across session.history refreshes until persisted', () => {
    const oldMsg: ChatMessage = {
      id: 'item-1',
      sessionId: 's1',
      role: 'assistant',
      content: 'ready',
      createdAt: baseTs - 10_000,
    };
    const pendingLocal: ChatMessage = {
      id: 'local-user-prompt-2',
      sessionId: 's1',
      role: 'user',
      content: 'run tests',
      createdAt: baseTs,
    };

    const mergedBeforePersist = mergeHistoryWithPendingOptimistic(
      [oldMsg],
      [oldMsg, pendingLocal],
      new Set(['local-user-prompt-2']),
      baseTs + 1000,
    );
    expect(mergedBeforePersist.map((m) => m.id)).toEqual(['item-1', 'local-user-prompt-2']);

    // Even after ack removes the id from pendingMessageIds, a fresh local-user-* stays protected for 15s
    const mergedDuringPostAckGrace = mergeHistoryWithPendingOptimistic(
      [oldMsg],
      [oldMsg, pendingLocal],
      new Set(),
      baseTs + 2000,
    );
    expect(mergedDuringPostAckGrace.map((m) => m.id)).toEqual(['item-1', 'local-user-prompt-2']);

    const mergedAfterGrace = mergeHistoryWithPendingOptimistic(
      [oldMsg],
      [oldMsg, pendingLocal],
      new Set(),
      baseTs + 20_000,
    );
    expect(mergedAfterGrace.map((m) => m.id)).toEqual(['item-1']);

    const persistedUser: ChatMessage = {
      id: 'item-2',
      sessionId: 's1',
      role: 'user',
      content: 'run tests',
      createdAt: baseTs + 1000,
    };
    const mergedAfterPersist = mergeHistoryWithPendingOptimistic(
      [oldMsg, persistedUser],
      [oldMsg, pendingLocal],
      new Set(['local-user-prompt-2']),
      baseTs + 1500,
    );
    expect(mergedAfterPersist.map((m) => m.id)).toEqual(['item-1', 'item-2']);
    expect(removeChatMessageById([oldMsg, pendingLocal], 'local-user-prompt-2')).toEqual([oldMsg]);
  });

  it('retains unpersisted Antigravity user/assistant memory messages after turn end and prunes once persisted', () => {
    const priorDisk: ChatMessage = {
      id: 'agy-u-0',
      sessionId: 's1',
      role: 'user',
      content: 'continue',
      createdAt: baseTs - 60_000,
    };
    const newMemUser: ChatMessage = {
      id: 'user-mem-1',
      sessionId: 's1',
      role: 'user',
      content: 'continue',
      createdAt: baseTs,
    };
    const newMemAsst: ChatMessage = {
      id: 'agy-asst-1',
      sessionId: 's1',
      role: 'assistant',
      content: 'partial reply',
      createdAt: baseTs + 2000,
    };

    // Identical repeated user prompt 60s later must NOT be falsely pruned against the older turn
    const beforeFlush = mergeAntigravityMemoryMessages([priorDisk], [newMemUser, newMemAsst], false);
    expect(beforeFlush.messages.map((m) => m.id)).toEqual(['agy-u-0', 'user-mem-1', 'agy-asst-1']);
    expect(beforeFlush.retainedMemory.map((m) => m.id)).toEqual(['user-mem-1', 'agy-asst-1']);

    const flushedUser: ChatMessage = {
      id: 'cont-agy-u-1',
      sessionId: 's1',
      role: 'user',
      content: 'continue',
      createdAt: baseTs + 500,
    };
    const flushedAsst: ChatMessage = {
      id: 'cont-agy-a-2',
      sessionId: 's1',
      role: 'assistant',
      content: 'partial reply',
      createdAt: baseTs + 2500,
    };
    const afterFlush = mergeAntigravityMemoryMessages(
      [priorDisk, flushedUser, flushedAsst],
      [newMemUser, newMemAsst],
      false,
    );
    expect(afterFlush.messages.map((m) => m.id)).toEqual(['agy-u-0', 'cont-agy-u-1', 'cont-agy-a-2']);
    expect(afterFlush.retainedMemory).toEqual([]);
  });
});
