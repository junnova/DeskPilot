import React, { useMemo } from 'react';
import { useI18n } from '../lib/i18n';

export interface DiffLineItem {
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'ctx';
  text: string;
}

export function summarizeDiff(diff?: string): { additions: number; deletions: number } {
  if (!diff) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

export function parseDiffLines(diff: string): DiffLineItem[] {
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.map((line) => {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ')
    ) {
      return { kind: 'meta', text: line };
    }
    if (line.startsWith('@@')) {
      return { kind: 'hunk', text: line };
    }
    if (line.startsWith('+')) {
      return { kind: 'add', text: line };
    }
    if (line.startsWith('-')) {
      return { kind: 'del', text: line };
    }
    return { kind: 'ctx', text: line };
  });
}

interface DiffViewProps {
  diff: string;
  truncated?: boolean;
  compact?: boolean;
}

export const DiffView: React.FC<DiffViewProps> = React.memo(({ diff, truncated, compact }) => {
  const { t } = useI18n();
  const lines = useMemo(() => parseDiffLines(diff), [diff]);

  if (lines.length === 0) {
    return <div className="diff-empty">{t('No text diff available', '无文本差异内容')}</div>;
  }

  return (
    <div className={`diff-view ${compact ? 'compact' : ''}`}>
      <div className="diff-scroll">
        <code className="diff-code">
          {lines.map((line, idx) => (
            <span key={idx} className={`diff-line diff-line-${line.kind}`}>
              {line.text || ' '}
            </span>
          ))}
        </code>
      </div>
      {truncated && (
        <div className="diff-truncated-note">
          {t('Diff is large — showing the first portion only', '差异内容较长，已截断显示前部分内容')}
        </div>
      )}
    </div>
  );
});
