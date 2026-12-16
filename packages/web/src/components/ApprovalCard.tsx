import React, { useState } from 'react';
import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  FileEdit,
  HelpCircle,
  ShieldAlert,
  Terminal,
  X,
} from 'lucide-react';
import type {
  ApprovalDecision,
  InteractionReply,
  InteractionRequest,
  ToolFileChange,
} from '@deskpilot/protocol';
import { useI18n } from '../lib/i18n';
import { DiffView, summarizeDiff } from './DiffView';

interface ApprovalCardProps {
  interaction: InteractionRequest;
  onReply: (reply: InteractionReply) => void;
}

const ApprovalFileRow: React.FC<{
  file: ToolFileChange;
  defaultOpen: boolean;
}> = ({ file, defaultOpen }) => {
  const hasDiff = Boolean(file.diff && file.diff.trim());
  const [open, setOpen] = useState(defaultOpen && hasDiff);
  const stats = hasDiff ? summarizeDiff(file.diff) : null;

  return (
    <div className="approval-file-item">
      {hasDiff ? (
        <button
          type="button"
          className="approval-file-head clickable"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className={`file-kind kind-${(file.kind || 'edit').toLowerCase()}`}>
            {file.kind || 'edit'}
          </span>
          <code className="approval-file-path" title={file.path}>
            {file.path}
          </code>
          {stats && (stats.additions > 0 || stats.deletions > 0) && (
            <span className="diff-stat-pair">
              {stats.additions > 0 && <span className="diff-stat-add">+{stats.additions}</span>}
              {stats.deletions > 0 && <span className="diff-stat-del">-{stats.deletions}</span>}
            </span>
          )}
        </button>
      ) : (
        <div className="approval-file-head">
          <span className={`file-kind kind-${(file.kind || 'edit').toLowerCase()}`}>
            {file.kind || 'edit'}
          </span>
          <code className="approval-file-path" title={file.path}>
            {file.path}
          </code>
        </div>
      )}
      {open && file.diff && <DiffView diff={file.diff} compact />}
    </div>
  );
};

export const ApprovalCard: React.FC<ApprovalCardProps> = ({ interaction, onReply }) => {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});

  const sendDecision = (decision: ApprovalDecision) => {
    if (submitting) return;
    setSubmitting(true);
    onReply({
      interactionId: interaction.id,
      sessionId: interaction.sessionId,
      provider: interaction.provider,
      decision,
    });
  };

  const handleSubmitAnswers = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    const formatted: Record<string, string[]> = {};
    for (const q of interaction.questions || []) {
      const val = answers[q.id]?.trim();
      formatted[q.id] = val ? [val] : [];
    }
    onReply({
      interactionId: interaction.id,
      sessionId: interaction.sessionId,
      provider: interaction.provider,
      answers: formatted,
    });
  };

  if (interaction.kind === 'user_input' && interaction.questions?.length) {
    return (
      <form className="interaction-card question-card" onSubmit={handleSubmitAnswers}>
        <div className="interaction-head">
          <HelpCircle size={18} />
          <div>
            <strong>{interaction.title}</strong>
            <span>{t('Agent needs your input to continue', 'Agent 需要你的输入才能继续')}</span>
          </div>
        </div>

        <div className="question-list">
          {interaction.questions.map((q) => (
            <div key={q.id} className="question-block">
              <div className="question-label">{q.question}</div>
              {q.options && q.options.length > 0 && (
                <div className="question-options">
                  {q.options.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      className={`option-chip ${answers[q.id] === opt.label ? 'selected' : ''}`}
                      onClick={() => setAnswers((prev) => ({ ...prev, [q.id]: opt.label }))}
                    >
                      <strong>{opt.label}</strong>
                      {opt.description && <span>{opt.description}</span>}
                    </button>
                  ))}
                </div>
              )}
              {(q.isOther || !q.options?.length) && (
                <input
                  type={q.isSecret ? 'password' : 'text'}
                  value={answers[q.id] || ''}
                  onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                  placeholder={t('Type your answer...', '输入你的回答...')}
                />
              )}
            </div>
          ))}
        </div>

        <div className="interaction-actions">
          <button type="submit" className="btn-primary" disabled={submitting}>
            {t('Submit Answer', '提交回答')}
          </button>
        </div>
      </form>
    );
  }

  const files = interaction.files || [];

  return (
    <div className="interaction-card approval-card">
      <div className="interaction-head">
        {interaction.kind === 'file_approval' ? (
          <FileEdit size={18} />
        ) : (
          <ShieldAlert size={18} />
        )}
        <div>
          <strong>{interaction.title}</strong>
          {interaction.description && <span>{interaction.description}</span>}
        </div>
      </div>

      {interaction.reason && (
        <div className="approval-reason">
          {t('Reason:', '说明：')} {interaction.reason}
        </div>
      )}

      {interaction.command && (
        <div className="approval-cmd">
          <Terminal size={13} />
          <code>{interaction.command}</code>
        </div>
      )}

      {interaction.cwd && (
        <div className="approval-cwd">
          {t('Directory:', '目录：')} {interaction.cwd}
        </div>
      )}

      {interaction.kind === 'file_approval' && !files.some((file) => file.diff?.trim()) && (
        <div className="approval-reason">{t('Diff unavailable for this request', '本次审批暂无可用差异')}</div>
      )}
      {files.length > 0 && (
        <div className="approval-files" aria-label={t('Affected file changes', '涉及的文件改动')}>
          {files.map((file, idx) => (
            <ApprovalFileRow
              key={`${file.path}-${idx}`}
              file={file}
              defaultOpen={files.length <= 2 && idx === 0}
            />
          ))}
        </div>
      )}

      <div className="interaction-actions">
        <button
          type="button"
          className="btn-approve"
          disabled={submitting}
          onClick={() => sendDecision('accept')}
        >
          <Check size={15} /> {t('Allow Once', '允许一次')}
        </button>
        <button
          type="button"
          className="btn-approve-session"
          disabled={submitting}
          onClick={() => sendDecision('acceptForSession')}
        >
          <CheckCheck size={15} /> {t('Always for Session', '本会话始终允许')}
        </button>
        <button
          type="button"
          className="btn-decline"
          disabled={submitting}
          onClick={() => sendDecision('decline')}
        >
          <X size={15} /> {t('Decline', '拒绝')}
        </button>
      </div>
    </div>
  );
};
