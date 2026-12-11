import { afterEach, describe, expect, it } from 'vitest';
import {
  buildClaudeApprovalInteraction,
  buildClaudeControlResponse,
  decodeClaudeSessionId,
  encodeClaudeSessionId,
  parseClaudeJsonlContent,
  synthesizeClaudeEditDiff,
} from '../adapters/claude.js';
import { detectSystemLocale, setBridgeLocale } from '../i18n.js';

afterEach(() => {
  setBridgeLocale(detectSystemLocale());
});

describe('Claude adapter SSH session ID encoding', () => {
  it('round-trips local and SSH session IDs', () => {
    expect(encodeClaudeSessionId(undefined, 'abc-123')).toBe('abc-123');
    expect(decodeClaudeSessionId('abc-123')).toEqual({ rawSessionId: 'abc-123' });

    const remoteId = encodeClaudeSessionId('gpu-box', 'abc-123');
    expect(remoteId).toBe('ssh::gpu-box::abc-123');
    expect(decodeClaudeSessionId(remoteId)).toEqual({
      remoteHost: 'gpu-box',
      rawSessionId: 'abc-123',
    });
  });
});

describe('Claude bidirectional control_request / control_response', () => {
  it('maps Bash tool permission request to command_approval and builds allow/deny/session responses', () => {
    setBridgeLocale('en');
    const pending = buildClaudeApprovalInteraction({
      controlRequestId: 'req-bash-1',
      sessionId: 'ssh::dev-box::sess-1',
      remoteHost: 'dev-box',
      cwd: '/srv/app',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'pnpm test', description: 'Run unit tests' },
        permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }] }],
      },
    });

    expect(pending.interaction.kind).toBe('command_approval');
    expect(pending.interaction.title).toContain('dev-box');
    expect(pending.interaction.command).toBe('pnpm test');
    expect(pending.interaction.description).toBe('Run unit tests');

    const acceptResp = buildClaudeControlResponse(pending, {
      interactionId: pending.interaction.id,
      sessionId: pending.sessionId,
      provider: 'claude',
      decision: 'accept',
    });
    expect(acceptResp).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-bash-1',
        response: {
          behavior: 'allow',
          updatedInput: { command: 'pnpm test', description: 'Run unit tests' },
        },
      },
    });

    const sessionResp = buildClaudeControlResponse(pending, {
      interactionId: pending.interaction.id,
      sessionId: pending.sessionId,
      provider: 'claude',
      decision: 'acceptForSession',
    });
    expect(sessionResp).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-bash-1',
        response: {
          behavior: 'allow',
          updatedInput: { command: 'pnpm test', description: 'Run unit tests' },
          updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }] }],
        },
      },
    });

    const cancelResp = buildClaudeControlResponse(pending, {
      interactionId: pending.interaction.id,
      sessionId: pending.sessionId,
      provider: 'claude',
      decision: 'cancel',
    });
    expect(
      (cancelResp.response as { response: { behavior: string; interrupt: boolean } }).response,
    ).toMatchObject({
      behavior: 'deny',
      interrupt: true,
    });
  });

  it('maps Edit tool request to file_approval with synthesized unified diff', () => {
    setBridgeLocale('en');
    const pending = buildClaudeApprovalInteraction({
      controlRequestId: 'req-edit-1',
      sessionId: 'sess-local',
      cwd: '/repo',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Edit',
        input: {
          file_path: 'src/app.ts',
          old_string: 'const x = 1;',
          new_string: 'const x = 2;',
        },
      },
    });

    expect(pending.interaction.kind).toBe('file_approval');
    expect(pending.interaction.files).toHaveLength(1);
    expect(pending.interaction.files?.[0].path).toBe('src/app.ts');
    expect(pending.interaction.files?.[0].diff).toContain('-const x = 1;');
    expect(pending.interaction.files?.[0].diff).toContain('+const x = 2;');
  });

  it('maps AskUserQuestion to user_input and encodes answers by question text', () => {
    setBridgeLocale('zh');
    const pending = buildClaudeApprovalInteraction({
      controlRequestId: 'req-ask-1',
      sessionId: 'sess-local',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: {
          questions: [
            {
              header: '数据库选型',
              question: '优先使用哪种数据库？',
              options: [
                { label: 'SQLite', description: '零配置本地文件' },
                { label: 'PostgreSQL', description: '生产级关系数据库' },
              ],
            },
          ],
        },
      },
    });

    expect(pending.interaction.kind).toBe('user_input');
    expect(pending.interaction.questions).toHaveLength(1);
    expect(pending.interaction.questions?.[0].id).toBe('q-1');
    expect(pending.interaction.questions?.[0].options?.map((o) => o.label)).toEqual([
      'SQLite',
      'PostgreSQL',
    ]);

    const resp = buildClaudeControlResponse(pending, {
      interactionId: pending.interaction.id,
      sessionId: 'sess-local',
      provider: 'claude',
      answers: { 'q-1': ['SQLite'] },
    });
    expect(resp).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-ask-1',
        response: {
          behavior: 'allow',
          updatedInput: {
            questions: pending.originalInput.questions,
            answers: {
              '优先使用哪种数据库？': 'SQLite',
            },
          },
        },
      },
    });
  });

  it('synthesizes clean unified diff for Edit previews', () => {
    const diff = synthesizeClaudeEditDiff('foo.ts', 'a\nb', 'a\nc');
    expect(diff).toContain('--- a/foo.ts');
    expect(diff).toContain('+++ b/foo.ts');
    expect(diff).toContain('-b');
    expect(diff).toContain('+c');
  });

  it('attaches tool_result outputs and error state to matching tool_use messages in JSONL', () => {
    const jsonl = [
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-12-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        timestamp: '2026-12-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'README.md', is_error: false }],
        },
      }),
    ].join('\n');

    const msgs = parseClaudeJsonlContent(jsonl, 'sess-1');
    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe('tool');
    expect(msgs[0].tool?.status).toBe('completed');
    expect(msgs[0].tool?.output).toBe('README.md');
  });
});
