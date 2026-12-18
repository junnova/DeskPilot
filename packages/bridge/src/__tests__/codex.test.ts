import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { InteractionRequest } from '@deskpilot/protocol';
import {
  CodexEndpoint,
  parseCodexTokenUsage,
  readCodexRolloutTokenUsage,
} from '../adapters/codex.js';

interface FakeServerBehavior {
  unloadOnUnsubscribe?: boolean;
  failTurnStart?: boolean;
}

class FakeAppServer extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly loadedThreads = new Set<string>();
  readonly methodsCalled: string[] = [];
  readonly listParams: Array<Record<string, unknown>> = [];
  activeListThreads: Array<{ id: string; name?: string; cwd?: string; updatedAt?: number }> = [];
  readThreadState: Record<
    string,
    {
      id: string;
      name?: string;
      cwd?: string;
      turns?: Array<{
        id: string;
        status?: string;
        items?: Array<Record<string, unknown>>;
      }>;
    }
  > = {};
  stdinEnded = false;
  killed = false;

  constructor(private readonly behavior: FakeServerBehavior = {}) {
    super();

    let buf = '';
    this.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          this.handleMessage(JSON.parse(line) as Record<string, unknown>);
        }
        nl = buf.indexOf('\n');
      }
    });

    this.stdin.on('end', () => {
      this.stdinEnded = true;
      this.loadedThreads.clear();
      setImmediate(() => this.emit('exit', 0));
    });
  }

  kill(): boolean {
    this.killed = true;
    this.loadedThreads.clear();
    setImmediate(() => this.emit('exit', 0));
    return true;
  }

  sendNotification(method: string, params: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ method, params })}\n`);
  }

  private reply(id: unknown, result: unknown): void {
    this.stdout.write(`${JSON.stringify({ id, result })}\n`);
  }

  private replyError(id: unknown, message: string): void {
    this.stdout.write(`${JSON.stringify({ id, error: { code: -32000, message } })}\n`);
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const method = String(msg.method || '');
    const id = msg.id;
    const params = (msg.params || {}) as Record<string, unknown>;
    if (method) this.methodsCalled.push(method);

    if (id === undefined || id === null) return;

    switch (method) {
      case 'initialize':
        this.reply(id, { userAgent: 'fake-codex' });
        break;
      case 'model/list':
        this.reply(id, { data: [{ id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5', isDefault: true }] });
        break;
      case 'thread/start': {
        const threadId = 'thr-new-1';
        this.loadedThreads.add(threadId);
        this.reply(id, { thread: { id: threadId, cwd: '/tmp', preview: '' } });
        break;
      }
      case 'thread/resume': {
        const threadId = String(params.threadId || '');
        this.loadedThreads.add(threadId);
        this.reply(id, { thread: { id: threadId, cwd: '/tmp' } });
        break;
      }
      case 'turn/start': {
        if (this.behavior.failTurnStart) {
          this.replyError(id, 'simulated turn failure');
          break;
        }
        const turnId = `turn-${this.methodsCalled.length}`;
        this.reply(id, { turn: { id: turnId, status: 'inProgress' } });
        break;
      }
      case 'thread/unsubscribe': {
        const threadId = String(params.threadId || '');
        if (this.behavior.unloadOnUnsubscribe) {
          this.loadedThreads.delete(threadId);
        }
        this.reply(id, { status: 'unsubscribed' });
        break;
      }
      case 'thread/loaded/list':
        this.reply(id, { data: Array.from(this.loadedThreads), nextCursor: null });
        break;
      case 'thread/list':
        this.listParams.push(params);
        this.reply(id, { data: this.activeListThreads });
        break;
      case 'thread/read': {
        const tid = String(params.threadId || '');
        const thread = this.readThreadState[tid] || { id: tid, cwd: '/tmp', turns: [] };
        this.reply(id, { thread });
        break;
      }
      case 'thread/fork': {
        const forkedId = `forked-${String(params.threadId || 'x')}`;
        this.loadedThreads.add(forkedId);
        this.reply(id, {
          thread: { id: forkedId, name: 'Forked Chat', cwd: '/tmp' },
          model: 'gpt-5',
          reasoningEffort: 'high',
        });
        break;
      }
      default:
        this.reply(id, {});
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Codex approval isolation', () => {
  function setup() {
    const processes: FakeAppServer[] = [];
    const requests: InteractionRequest[] = [];
    const resolved: string[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory() {
        const server = new FakeAppServer();
        processes.push(server);
        return server as unknown as ChildProcess;
      },
      events: {
        onInteractionRequested: (req) => requests.push(req),
        onInteractionResolved: (_provider, _session, id) => resolved.push(id),
        onNotification() {}, onStatusChange() {}, onSessionUpdated() {},
        onMessageDelta() {}, onMessageUpsert() {},
      },
    });
    function request(threadId: string, server = processes.at(-1)!) {
      server.stdout.write(JSON.stringify({
        id: 41, method: 'item/fileChange/requestApproval',
        params: { threadId, turnId: 'new', itemId: 'edit' },
      }) + '\n');
    }
    return { endpoint, processes, requests, resolved, request };
  }

  it.each(['reconnect', 'exit'])('invalidates old requests and turns on %s', async (mode) => {
    const { endpoint, processes, requests, resolved, request } = setup();
    try {
      await endpoint.ensureStarted();
      processes[0].sendNotification('turn/started', { threadId: 'a', turn: { id: 'new' } });
      request('a');
      const old = requests[0].id;
      if (mode === 'exit') {
        processes[0].emit('exit', 1);
        await endpoint.ensureStarted();
      } else await endpoint.forceReconnect();
      expect(resolved).toEqual([old]);
      expect(endpoint.hasInteraction(old)).toBe(false);
      expect((await endpoint.getHistory('a')).session.activeTurnId).toBeUndefined();
      request('late', processes[0]);
      request('b');
      expect(requests).toHaveLength(2);
      const current = requests[1].id;
      expect(current).not.toBe(old);
      const replies: unknown[] = [];
      processes[1].stdin.on('data', (chunk) => replies.push(JSON.parse(chunk.toString())));
      const reply = { provider: 'codex', sessionId: 'a', interactionId: old, decision: 'decline' } as const;
      await expect(endpoint.respondInteraction(reply)).rejects.toThrow();
      await expect(endpoint.respondInteraction({ ...reply, interactionId: current })).rejects.toThrow();
      expect(replies).toEqual([]);
      await endpoint.respondInteraction({ ...reply, sessionId: 'b', interactionId: current });
      expect(replies).toEqual([{ id: 41, result: { decision: 'decline' } }]);
    } finally {
      await endpoint.dispose();
    }
  });

  it('shows only matching diffs, including when the item arrives after the approval', async () => {
    const { endpoint, processes, requests, resolved, request } = setup();
    try {
      await endpoint.ensureStarted();
      const change = (threadId: string, turnId: string, id: string, path: string) =>
        processes[0].sendNotification('item/started', {
          threadId, turnId, item: { id, type: 'fileChange', changes: [{ path, diff: '+test' }] },
        });
      change('a', 'old', 'edit', 'old.md');
      change('b', 'new', 'edit', 'other.md');
      change('a', 'new', 'different', 'wrong.md');
      request('a');
      expect(requests[0].files).toBeUndefined();
      change('a', 'new', 'edit', 'correct.md');
      expect(requests[1]).toMatchObject({ id: requests[0].id, files: [{ path: 'correct.md' }] });
      processes[0].sendNotification('serverRequest/resolved', { requestId: 41 });
      expect(resolved).toEqual([requests[0].id]);
      request('b');
      expect(requests[2].files?.[0].path).toBe('other.md');
      expect(requests[2].id).not.toBe(requests[0].id);
    } finally {
      await endpoint.dispose();
    }
  });

  it('retires approvals on turn completion even if the next request reuses the RPC ID', async () => {
    const { endpoint, processes, requests, resolved, request } = setup();
    try {
      await endpoint.ensureStarted();
      request('a');
      processes[0].sendNotification('turn/completed', {
        threadId: 'a', turn: { id: 'new', status: 'completed' },
      });
      expect(resolved).toEqual([requests[0].id]);
      request('a');
      await expect(endpoint.respondInteraction({
        provider: 'codex', sessionId: 'a', interactionId: requests[0].id, decision: 'accept',
      })).rejects.toThrow();
      expect(endpoint.hasInteraction(requests[1].id)).toBe(true);
    } finally {
      await endpoint.dispose();
    }
  });
});

describe('CodexEndpoint writer-lock release', () => {
  it('recycles idle app-server process when thread/unsubscribe leaves thread loaded', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer({ unloadOnUnsubscribe: false });
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
      releaseLockDelayMs: 30,
      recycleDelayMs: 20,
    });

    try {
      await endpoint.ensureStarted();
      expect(spawned).toHaveLength(1);

      await endpoint.sendPrompt('thr-1', 'hello');
      expect(spawned[0].loadedThreads.has('thr-1')).toBe(true);

      // Simulate turn completion from Codex
      spawned[0].sendNotification('turn/completed', {
        threadId: 'thr-1',
        turn: { id: 'turn-1', status: 'completed' },
      });

      // Old app-server should gracefully close via stdin EOF and respawn a clean process
      await waitFor(() => spawned.length === 2 && spawned[0].stdinEnded);
      await waitFor(() => endpoint.isConnected && spawned[1].methodsCalled.includes('initialize'));

      expect(spawned[0].methodsCalled).toContain('thread/unsubscribe');
      expect(spawned[0].methodsCalled).toContain('thread/loaded/list');
      expect(spawned[0].loadedThreads.size).toBe(0);
      expect(spawned[1].loadedThreads.size).toBe(0);
      expect(endpoint.errorReason).toBeUndefined();

      // Next prompt transparently resumes on the clean standby server
      await endpoint.sendPrompt('thr-1', 'follow up');
      expect(spawned[1].methodsCalled).toContain('thread/resume');
      expect(spawned[1].methodsCalled).toContain('turn/start');
    } finally {
      await endpoint.dispose();
    }
  });

  it('skips process recycle if Codex immediately unloads on thread/unsubscribe', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer({ unloadOnUnsubscribe: true });
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
      releaseLockDelayMs: 30,
      recycleDelayMs: 20,
    });

    try {
      await endpoint.ensureStarted();
      await endpoint.sendPrompt('thr-2', 'hi');

      spawned[0].sendNotification('turn/completed', {
        threadId: 'thr-2',
        turn: { id: 'turn-1', status: 'completed' },
      });

      await waitFor(() => spawned[0].methodsCalled.includes('thread/loaded/list'));
      await new Promise((r) => setTimeout(r, 120));

      expect(spawned).toHaveLength(1);
      expect(spawned[0].stdinEnded).toBe(false);
    } finally {
      await endpoint.dispose();
    }
  });

  it('waits until all concurrent turns finish before recycling', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer({ unloadOnUnsubscribe: false });
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
      releaseLockDelayMs: 30,
      recycleDelayMs: 20,
    });

    try {
      await endpoint.ensureStarted();
      await endpoint.sendPrompt('thr-a', 'task A');
      await endpoint.sendPrompt('thr-b', 'task B');

      // Finish A while B is still active
      spawned[0].sendNotification('turn/completed', {
        threadId: 'thr-a',
        turn: { id: 'turn-a', status: 'completed' },
      });

      await waitFor(() => spawned[0].methodsCalled.includes('thread/unsubscribe'));
      await new Promise((r) => setTimeout(r, 100));
      // Must NOT recycle while thr-b is running
      expect(spawned).toHaveLength(1);
      expect(spawned[0].stdinEnded).toBe(false);

      // Now finish B -> recycle should release both
      spawned[0].sendNotification('turn/completed', {
        threadId: 'thr-b',
        turn: { id: 'turn-b', status: 'completed' },
      });

      await waitFor(() => spawned.length === 2 && spawned[0].stdinEnded);
      expect(spawned[0].loadedThreads.size).toBe(0);
    } finally {
      await endpoint.dispose();
    }
  });

  it('releases writer lock even when turn/start fails after thread/resume', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer({ unloadOnUnsubscribe: false, failTurnStart: true });
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
      releaseLockDelayMs: 30,
      recycleDelayMs: 20,
    });

    try {
      await endpoint.ensureStarted();
      await expect(endpoint.sendPrompt('thr-err', 'boom')).rejects.toThrow('simulated turn failure');

      await waitFor(() => spawned.length === 2 && spawned[0].stdinEnded);
      expect(spawned[0].loadedThreads.size).toBe(0);
    } finally {
      await endpoint.dispose();
    }
  });

  it('requests non-archived threads and prunes archived sessions on listSessions', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer();
        srv.activeListThreads = [
          { id: 'thr-keep', name: 'Active', cwd: '/repo', updatedAt: 1000 },
          { id: 'thr-arch', name: 'To Archive', cwd: '/repo', updatedAt: 900 },
        ];
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
    });

    try {
      const first = await endpoint.listSessions(50);
      expect(first.map((s) => s.id)).toEqual(['thr-keep', 'thr-arch']);
      expect(spawned[0].listParams[0]?.archived).toBe(false);

      // Simulate archiving thr-arch in Codex Desktop
      spawned[0].activeListThreads = [
        { id: 'thr-keep', name: 'Active', cwd: '/repo', updatedAt: 1000 },
      ];
      const second = await endpoint.listSessions(50);
      expect(second.map((s) => s.id)).toEqual(['thr-keep']);
    } finally {
      await endpoint.dispose();
    }
  });

  it('keeps polling when an external desktop turn is inProgress and syncs completion, title rename, and message revert', async () => {
    let srv!: FakeAppServer;
    const sessionUpdates: Array<{ status: string; title: string }> = [];
    const upsertedContents: string[] = [];
    let historyReplacedCount = 0;

    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        srv = new FakeAppServer();
        srv.readThreadState['thr-ext'] = {
          id: 'thr-ext',
          name: 'Initial Title',
          cwd: '/repo',
          turns: [
            {
              id: 'turn-0',
              status: 'completed',
              items: [{ id: 'm0', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
            },
          ],
        };
        return srv as unknown as ChildProcess;
      },
      events: {
        onStatusChange() {},
        onSessionUpdated(s) {
          sessionUpdates.push({ status: s.status, title: s.title });
        },
        onHistoryReplaced() {
          historyReplacedCount += 1;
        },
        onMessageUpsert(_p, _sid, m) {
          upsertedContents.push(m.content);
        },
        onMessageDelta() {},
        onInteractionRequested() {},
        onInteractionResolved() {},
        onNotification() {},
      },
      pollIntervalMs: 30,
    });

    try {
      await endpoint.ensureStarted();
      endpoint.watchThread('thr-ext');
      // Wait for initial seed poll
      await waitFor(() => srv.methodsCalled.filter((m) => m === 'thread/read').length >= 1);

      // 1. Desktop starts an inProgress turn -> must report running WITHOUT stopping future polls!
      srv.readThreadState['thr-ext'] = {
        id: 'thr-ext',
        name: 'Renamed On Desktop',
        cwd: '/repo',
        turns: [
          {
            id: 'turn-0',
            status: 'completed',
            items: [{ id: 'm0', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
          },
          {
            id: 'turn-ext-1',
            status: 'inProgress',
            items: [{ id: 'm1', type: 'userMessage', content: [{ type: 'text', text: 'desktop q' }] }],
          },
        ],
      };

      await waitFor(
        () =>
          sessionUpdates.some((u) => u.status === 'running' && u.title === 'Renamed On Desktop') &&
          upsertedContents.includes('desktop q'),
      );

      // 2. Desktop completes the turn -> polling must still be alive and transition back to idle!
      srv.readThreadState['thr-ext'] = {
        id: 'thr-ext',
        name: 'Renamed On Desktop',
        cwd: '/repo',
        turns: [
          {
            id: 'turn-0',
            status: 'completed',
            items: [{ id: 'm0', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
          },
          {
            id: 'turn-ext-1',
            status: 'completed',
            items: [
              { id: 'm1', type: 'userMessage', content: [{ type: 'text', text: 'desktop q' }] },
              { id: 'm2', type: 'agentMessage', text: 'desktop answer' },
            ],
          },
        ],
      };

      await waitFor(
        () =>
          upsertedContents.includes('desktop answer') &&
          sessionUpdates[sessionUpdates.length - 1]?.status === 'idle',
      );

      // 3. Desktop reverts turn-ext-1 -> triggers full history replacement
      srv.readThreadState['thr-ext'] = {
        id: 'thr-ext',
        name: 'Renamed On Desktop',
        cwd: '/repo',
        turns: [
          {
            id: 'turn-0',
            status: 'completed',
            items: [{ id: 'm0', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
          },
        ],
      };

      await waitFor(() => historyReplacedCount >= 1);
    } finally {
      await endpoint.dispose();
    }
  });

  it('forks a thread via thread/fork and sends the queued prompt on the forked thread', async () => {
    let srv!: FakeAppServer;
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        srv = new FakeAppServer();
        return srv as unknown as ChildProcess;
      },
      events: null,
    });

    try {
      await endpoint.ensureStarted();
      const forked = await endpoint.forkSession('thr-locked', { prompt: 'continue from fork' });
      expect(forked.id).toBe('forked-thr-locked');
      expect(srv.methodsCalled).toContain('thread/fork');
      expect(srv.methodsCalled).toContain('turn/start');
      expect(forked.status).toBe('running');
    } finally {
      await endpoint.dispose();
    }
  });

  it('tracks context token usage, live turn start, turn duration, and forceReconnect', async () => {
    expect(
      parseCodexTokenUsage({
        last: { totalTokens: 84_000 },
        total: { totalTokens: 120_000 },
        modelContextWindow: 200_000,
      }),
    ).toEqual({
      usedTokens: 84_000,
      contextWindow: 200_000,
      totalTokens: 120_000,
      percent: 42,
    });

    // Verify reading latest token_count from a local Codex rollout JSONL file
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskpilot-codex-usage-'));
    try {
      const rolloutPath = path.join(tmpDir, 'rollout.jsonl');
      fs.writeFileSync(
        rolloutPath,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'thr-1' } }),
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: { total_tokens: 51_680 },
                total_token_usage: { total_tokens: 446_487 },
                model_context_window: 258_400,
              },
            },
          }),
        ].join('\n'),
        'utf8',
      );
      expect(readCodexRolloutTokenUsage(rolloutPath)).toEqual({
        usedTokens: 51_680,
        contextWindow: 258_400,
        totalTokens: 446_487,
        percent: 20,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    let spawnCount = 0;
    let srv!: FakeAppServer;
    const updates: Array<{
      percent?: number;
      activeTurnStartedAt?: number;
      lastTurnDurationMs?: number;
    }> = [];

    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        spawnCount += 1;
        srv = new FakeAppServer();
        return srv as unknown as ChildProcess;
      },
      events: {
        onStatusChange() {},
        onSessionUpdated(s) {
          updates.push({
            percent: s.contextUsage?.percent,
            activeTurnStartedAt: s.activeTurnStartedAt,
            lastTurnDurationMs: s.lastTurnDurationMs,
          });
        },
        onMessageUpsert() {},
        onMessageDelta() {},
        onInteractionRequested() {},
        onInteractionResolved() {},
        onNotification() {},
      },
    });

    try {
      await endpoint.ensureStarted();
      await endpoint.listSessions(10);

      // Simulate thread/started + turn/started + thread/tokenUsage/updated + turn/completed
      srv.stdout.write(
        `${JSON.stringify({
          method: 'thread/started',
          params: { thread: { id: 'thr-metrics', name: 'Metrics Thread', cwd: '/repo' } },
        })}\n`,
      );
      srv.stdout.write(
        `${JSON.stringify({
          method: 'turn/started',
          params: {
            threadId: 'thr-metrics',
            turn: { id: 't-1', status: 'inProgress', startedAt: 1_700_000_000 },
          },
        })}\n`,
      );
      srv.stdout.write(
        `${JSON.stringify({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr-metrics',
            turnId: 't-1',
            tokenUsage: {
              last: { totalTokens: 160_000 },
              total: { totalTokens: 180_000 },
              modelContextWindow: 200_000,
            },
          },
        })}\n`,
      );
      srv.stdout.write(
        `${JSON.stringify({
          method: 'turn/completed',
          params: {
            threadId: 'thr-metrics',
            turn: { id: 't-1', status: 'completed', durationMs: 14_500 },
          },
        })}\n`,
      );

      await waitFor(
        () =>
          updates.some((u) => u.percent === 80) &&
          updates.some((u) => u.lastTurnDurationMs === 14_500),
      );
      expect(updates.some((u) => u.activeTurnStartedAt === 1_700_000_000_000)).toBe(true);

      // forceReconnect restarts the underlying process cleanly
      const beforeSpawns = spawnCount;
      await endpoint.forceReconnect();
      expect(spawnCount).toBe(beforeSpawns + 1);
      expect(endpoint.isConnected).toBe(true);
    } finally {
      await endpoint.dispose();
    }
  });

  it('emits and persists failed turn errors in chat history without duplicating across error + turn/completed', async () => {
    const srv = new FakeAppServer();
    const upserts: Array<{ id: string; role: string; content: string }> = [];
    const notifications: Array<{ kind: string; body: string }> = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => srv as unknown as ChildProcess,
      events: {
        onStatusChange() {},
        onSessionUpdated() {},
        onMessageUpsert(_p, _s, msg) {
          upserts.push({ id: msg.id, role: msg.role, content: msg.content });
        },
        onMessageDelta() {},
        onInteractionRequested() {},
        onInteractionResolved() {},
        onNotification(kind, _p, _s, _t, body) {
          notifications.push({ kind, body });
        },
      },
    });

    try {
      await endpoint.ensureStarted();
      srv.sendNotification('turn/started', {
        threadId: 'thr-err',
        turn: { id: 't-fail-1', status: 'inProgress' },
      });
      // Omit turnId on error notification to verify fallback to activeTurns
      srv.sendNotification('error', {
        threadId: 'thr-err',
        willRetry: false,
        error: {
          message: 'Your subscription does not include gpt-6.3-astra',
          additionalDetails: 'Please switch to an available model.',
        },
      });
      srv.sendNotification('turn/completed', {
        threadId: 'thr-err',
        turn: {
          id: 't-fail-1',
          status: 'failed',
          error: null,
        },
      });

      await waitFor(() => upserts.length >= 2 && notifications.length >= 1);
      expect(upserts[0].id).toBe('codex-err-t-fail-1');
      expect(upserts[1].id).toBe('codex-err-t-fail-1');
      expect(upserts[1].role).toBe('system');
      expect(upserts[1].content).toContain('Your subscription does not include gpt-6.3-astra');
      expect(upserts[1].content).toContain('Please switch to an available model.');
      expect(notifications[0].kind).toBe('turn_failed');
      expect(notifications[0].body).toContain('Your subscription does not include gpt-6.3-astra');

      // Even if thread/read omits turn.error on reload, getHistory still surfaces the error persistently
      srv.readThreadState['thr-err'] = {
        id: 'thr-err',
        cwd: '/repo',
        turns: [
          {
            id: 't-fail-1',
            status: 'failed',
            items: [{ id: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'which model?' }] }],
          },
        ],
      };
      const history = await endpoint.getHistory('thr-err');
      expect(history.messages.map((m) => m.id)).toEqual(['u-1', 'codex-err-t-fail-1']);
      expect(history.messages[1].content).toContain('Your subscription does not include gpt-6.3-astra');
    } finally {
      await endpoint.dispose();
    }
  });
});
