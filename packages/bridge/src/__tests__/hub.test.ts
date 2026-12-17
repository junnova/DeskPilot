import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, type ServerMessage } from '@deskpilot/protocol';
import { DemoAdapter } from '../adapters/demo.js';
import type { AgentAdapter } from '../adapters/types.js';
import { SessionHub, summarizeNotificationReply } from '../hub.js';
import { detectSystemLocale, getBridgeLocale, setBridgeLocale } from '../i18n.js';
import { startBridgeServer, type BridgeServerHandle } from '../server.js';

let serverHandle: BridgeServerHandle | null = null;
let hubHandle: SessionHub | null = null;

afterEach(async () => {
  if (serverHandle) {
    await serverHandle.close();
    serverHandle = null;
  }
  if (hubHandle) {
    await hubHandle.stop();
    hubHandle = null;
  }
});

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: ServerMessage) => boolean,
  timeoutMs = 5000,
): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMsg = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString('utf8')) as ServerMessage;
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });
}

describe('Bridge server & SessionHub E2E', () => {
  it('summarizes markdown AI replies cleanly for notifications', () => {
    const summary = summarizeNotificationReply(
      '### 修改完成\n\n已更新 [hub.ts](file:///d:/hub.ts) 并新增 **摘要**。\n\n```ts\nconst x = 1;\n```\n\n全部测试通过。',
    );
    expect(summary).toBe('修改完成\n已更新 hub.ts 并新增 摘要。\n全部测试通过。');
    expect(summarizeNotificationReply('```json\n{"ok":true}\n```')).toBe('{"ok":true}');
    expect(summarizeNotificationReply('   \n  ')).toBeUndefined();
    expect(summarizeNotificationReply('a'.repeat(50), 20)).toBe(`${'a'.repeat(19)}…`);
  });

  it('enforces token auth, streams responses, and completes approval workflow', async () => {
    const token = 'test-secret-token-12345';
    const port = 13890 + Math.floor(Math.random() * 500);
    hubHandle = new SessionHub({
      token,
      hostName: 'Test-PC',
      defaultCwd: process.cwd(),
      adapters: [new DemoAdapter()],
    });
    await hubHandle.start();

    serverHandle = await startBridgeServer({
      config: {
        token,
        hostName: 'Test-PC',
        port,
        defaultCwd: process.cwd(),
        createdAt: new Date().toISOString(),
      },
      network: { ip: '127.0.0.1', mode: 'localhost', allLanIps: [] },
      hub: hubHandle,
    });

    // 1. Unauthorized token is rejected
    const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => badWs.once('open', () => r()));
    badWs.send(JSON.stringify({ type: 'hello', token: 'wrong', protocolVersion: PROTOCOL_VERSION }));
    const errMsg = await waitForMessage(badWs, (m) => m.type === 'error');
    expect(errMsg.type === 'error' && errMsg.code).toBe('unauthorized');
    badWs.close();

    // 2. Valid token completes handshake & lists demo session
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => ws.once('open', () => r()));
    ws.send(JSON.stringify({ type: 'hello', token, protocolVersion: PROTOCOL_VERSION }));

    const welcome = await waitForMessage(ws, (m) => m.type === 'welcome');
    expect(welcome.type === 'welcome' && welcome.hostName).toBe('Test-PC');

    ws.send(JSON.stringify({ type: 'sessions.list', requestId: 'req-1' }));
    const listResp = await waitForMessage(ws, (m) => m.type === 'sessions.list.result');
    expect(listResp.type === 'sessions.list.result' && listResp.sessions.length).toBeGreaterThan(0);

    const sessionId =
      listResp.type === 'sessions.list.result' ? listResp.sessions[0].id : '';

    // 3. Subscribe & trigger interactive command approval
    ws.send(JSON.stringify({ type: 'session.subscribe', provider: 'demo', sessionId }));
    await waitForMessage(ws, (m) => m.type === 'session.history');

    const interactionPromise = waitForMessage(ws, (m) => m.type === 'interaction.requested');
    ws.send(
      JSON.stringify({
        type: 'prompt.send',
        provider: 'demo',
        sessionId,
        prompt: '请运行命令部署测试',
      }),
    );

    const reqMsg = await interactionPromise;
    expect(reqMsg.type).toBe('interaction.requested');
    const interactionId = reqMsg.type === 'interaction.requested' ? reqMsg.interaction.id : '';

    // 4. Approve interaction and verify streaming reply + completion notification
    const doneNotifPromise = waitForMessage(
      ws,
      (m) => m.type === 'notification' && m.kind === 'turn_completed',
    );
    ws.send(
      JSON.stringify({
        type: 'interaction.reply',
        reply: {
          interactionId,
          sessionId,
          provider: 'demo',
          decision: 'accept',
        },
      }),
    );

    const notif = await doneNotifPromise;
    expect(notif.type === 'notification' && notif.kind).toBe('turn_completed');
    if (notif.type === 'notification') {
      expect(notif.body).not.toBe('Sandbox assistant finished replying');
      expect(notif.body).not.toBe('模拟助手已完成回复');
      expect(notif.body.length).toBeGreaterThan(10);
    }
    ws.close();
  });

  it('calls watchSession on first subscribe and unwatchSession when last client unsubscribes', async () => {
    const watched: string[] = [];
    const unwatched: string[] = [];
    const demo: AgentAdapter = new DemoAdapter();
    demo.watchSession = (id) => watched.push(id);
    demo.unwatchSession = (id) => unwatched.push(id);

    const token = 'watch-test-token';
    const port = 14400 + Math.floor(Math.random() * 400);
    hubHandle = new SessionHub({
      token,
      hostName: 'WatchPC',
      defaultCwd: process.cwd(),
      adapters: [demo],
    });
    await hubHandle.start();
    serverHandle = await startBridgeServer({
      config: {
        token,
        hostName: 'WatchPC',
        port,
        defaultCwd: process.cwd(),
        createdAt: new Date().toISOString(),
      },
      network: { ip: '127.0.0.1', mode: 'localhost', allLanIps: [] },
      hub: hubHandle,
    });

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => ws.once('open', () => r()));
    ws.send(JSON.stringify({ type: 'hello', token, protocolVersion: PROTOCOL_VERSION }));
    await waitForMessage(ws, (m) => m.type === 'welcome');

    ws.send(
      JSON.stringify({
        type: 'session.subscribe',
        provider: 'demo',
        sessionId: 'demo-welcome-session',
      }),
    );
    await waitForMessage(ws, (m) => m.type === 'session.history');
    expect(watched).toEqual(['demo-welcome-session']);

    ws.send(
      JSON.stringify({
        type: 'session.unsubscribe',
        provider: 'demo',
        sessionId: 'demo-welcome-session',
      }),
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(unwatched).toEqual(['demo-welcome-session']);
    ws.close();
  });

  it('auto-broadcasts session list changes in background and handles session.fork & structured error codes', async () => {
    const demo: AgentAdapter = new DemoAdapter();
    let sessionsSnapshot = await demo.listSessions();
    let hideSession = false;
    const origList = demo.listSessions.bind(demo);
    demo.listSessions = async (limit) => {
      const list = await origList(limit);
      sessionsSnapshot = hideSession ? [] : list;
      return sessionsSnapshot;
    };
    demo.forkSession = async (sessionId) => ({
      id: `forked-${sessionId}`,
      provider: 'demo',
      title: 'Forked Demo',
      cwd: process.cwd(),
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pendingInteractionCount: 0,
    });
    demo.sendPrompt = async () => {
      const err = new Error('locked') as Error & { code?: string };
      err.code = 'codex_writer_locked';
      throw err;
    };

    const token = 'sync-fork-test-token';
    const port = 14900 + Math.floor(Math.random() * 400);
    hubHandle = new SessionHub({
      token,
      hostName: 'SyncPC',
      defaultCwd: process.cwd(),
      adapters: [demo],
      sessionSyncIntervalMs: 40,
    });
    await hubHandle.start();
    serverHandle = await startBridgeServer({
      config: {
        token,
        hostName: 'SyncPC',
        port,
        defaultCwd: process.cwd(),
        createdAt: new Date().toISOString(),
      },
      network: { ip: '127.0.0.1', mode: 'localhost', allLanIps: [] },
      hub: hubHandle,
    });

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => ws.once('open', () => r()));
    ws.send(JSON.stringify({ type: 'hello', token, protocolVersion: PROTOCOL_VERSION }));
    await waitForMessage(ws, (m) => m.type === 'welcome');

    // Initial list seeds fingerprint
    ws.send(JSON.stringify({ type: 'sessions.list' }));
    const initialList = await waitForMessage(ws, (m) => m.type === 'sessions.list.result');
    expect(initialList.type === 'sessions.list.result' && initialList.sessions.length).toBe(1);

    // Simulate desktop archiving -> background sync auto-broadcasts updated empty list
    const autoSyncPromise = waitForMessage(
      ws,
      (m) => m.type === 'sessions.list.result' && m.sessions.length === 0,
    );
    hideSession = true;
    const synced = await autoSyncPromise;
    expect(synced.type === 'sessions.list.result' && synced.sessions).toEqual([]);

    // Structured error code + provider/sessionId propagated on writer lock
    const errPromise = waitForMessage(ws, (m) => m.type === 'error');
    ws.send(
      JSON.stringify({
        type: 'prompt.send',
        provider: 'demo',
        sessionId: 'demo-welcome-session',
        prompt: 'hello',
      }),
    );
    const err = await errPromise;
    expect(err.type === 'error' && err.code).toBe('codex_writer_locked');
    expect(err.type === 'error' && err.provider).toBe('demo');
    expect(err.type === 'error' && err.sessionId).toBe('demo-welcome-session');

    // session.fork creates forked session and notifies client
    const forkPromise = waitForMessage(ws, (m) => m.type === 'session.created');
    ws.send(
      JSON.stringify({
        type: 'session.fork',
        provider: 'demo',
        sessionId: 'demo-welcome-session',
        prompt: 'hello',
      }),
    );
    const created = await forkPromise;
    expect(created.type === 'session.created' && created.session.id).toBe(
      'forked-demo-welcome-session',
    );

    // provider.reconnect delegates to adapter.reconnect and broadcasts providers.updated
    let reconnectedHost: string | undefined;
    demo.reconnect = async (remoteHost?: string) => {
      reconnectedHost = remoteHost;
    };
    const ackPromise = waitForMessage(ws, (m) => m.type === 'ack' && m.requestId === 'reconn-1');
    ws.send(
      JSON.stringify({
        type: 'provider.reconnect',
        requestId: 'reconn-1',
        provider: 'demo',
        remoteHost: 'gpu-box',
      }),
    );
    const ack = await ackPromise;
    expect(ack.type === 'ack' && ack.ok).toBe(true);
    expect(reconnectedHost).toBe('gpu-box');

    // client.locale updates bridge locale cleanly
    const prevLocale = getBridgeLocale();
    try {
      ws.send(JSON.stringify({ type: 'client.locale', locale: 'en' }));
      await new Promise((r) => setTimeout(r, 40));
      expect(getBridgeLocale()).toBe('en');
    } finally {
      setBridgeLocale(prevLocale || detectSystemLocale());
    }

    ws.close();
  });
});
