import React, { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import type { GitChangeFile, GitDiffResult, GitStatusResult } from '@deskpilot/protocol';
import { fetchGitFileDiff, fetchGitStatus } from '../lib/git';
import { DiffView } from './DiffView';

interface GitChangesDrawerProps {
  baseUrl: string;
  token: string;
  cwd: string;
  remoteHost?: string;
  onClose: () => void;
}

function kindShortBadge(file: GitChangeFile): { label: string; cls: string } {
  switch (file.kind) {
    case 'added':
      return { label: 'A', cls: 'kind-add' };
    case 'deleted':
      return { label: 'D', cls: 'kind-delete' };
    case 'renamed':
      return { label: 'R', cls: 'kind-rename' };
    case 'untracked':
      return { label: '?', cls: 'kind-untracked' };
    case 'conflicted':
      return { label: '!', cls: 'kind-conflict' };
    default:
      return { label: 'M', cls: 'kind-edit' };
  }
}

export const GitChangesDrawer: React.FC<GitChangesDrawerProps> = ({
  baseUrl,
  token,
  cwd,
  remoteHost,
  onClose,
}) => {
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({});
  const [diffsByPath, setDiffsByPath] = useState<
    Record<string, { loading: boolean; data?: GitDiffResult; error?: string }>
  >({});

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchGitStatus({ baseUrl, token, cwd, remoteHost });
      setStatus(res);
      setDiffsByPath({});
      setExpandedPaths({});
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 Git 状态失败');
    } finally {
      setLoading(false);
    }
  }, [baseUrl, token, cwd, remoteHost]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toggleFileDiff = async (file: GitChangeFile) => {
    const key = file.path;
    const nextOpen = !expandedPaths[key];
    setExpandedPaths((prev) => ({ ...prev, [key]: nextOpen }));
    if (!nextOpen) return;

    const existing = diffsByPath[key];
    if (existing?.loading || existing?.data) return;

    setDiffsByPath((prev) => ({ ...prev, [key]: { loading: true } }));
    try {
      const data = await fetchGitFileDiff({
        baseUrl,
        token,
        cwd,
        path: file.path,
        remoteHost,
        untracked: file.kind === 'untracked',
      });
      setDiffsByPath((prev) => ({ ...prev, [key]: { loading: false, data } }));
    } catch (err) {
      setDiffsByPath((prev) => ({
        ...prev,
        [key]: {
          loading: false,
          error: err instanceof Error ? err.message : '加载差异失败',
        },
      }));
    }
  };

  return (
    <div
      className="git-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="项目 Git 改动"
      onClick={onClose}
    >
      <div className="git-drawer-panel" onClick={(e) => e.stopPropagation()}>
        <header className="git-drawer-header">
          <div className="git-drawer-title-group">
            <FolderGit2 size={17} />
            <div>
              <h3>Git 改动（只读）</h3>
              <span className="git-drawer-cwd" title={cwd}>
                {remoteHost ? `SSH · ${remoteHost} · ${cwd}` : cwd}
              </span>
            </div>
          </div>
          <div className="git-drawer-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() => void loadStatus()}
              disabled={loading}
              title="刷新改动"
              aria-label="刷新改动"
            >
              <RefreshCw size={15} className={loading ? 'ptr-icon spinning' : undefined} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="关闭"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {status?.isGitRepo && (
          <div className="git-drawer-summary">
            <span className="git-branch-pill">
              <GitBranch size={12} />
              <span>{status.branch || 'HEAD'}</span>
              {status.ahead ? <span className="git-sync-tag">↑{status.ahead}</span> : null}
              {status.behind ? <span className="git-sync-tag">↓{status.behind}</span> : null}
            </span>
            <div className="git-summary-stats">
              <span className="git-file-count">{status.files.length} 个文件</span>
              {(status.totalAdditions > 0 || status.totalDeletions > 0) && (
                <span className="diff-stat-pair">
                  {status.totalAdditions > 0 && (
                    <span className="diff-stat-add">+{status.totalAdditions}</span>
                  )}
                  {status.totalDeletions > 0 && (
                    <span className="diff-stat-del">-{status.totalDeletions}</span>
                  )}
                </span>
              )}
            </div>
          </div>
        )}

        <div className="git-drawer-body">
          {loading && !status ? (
            <div className="git-drawer-state">
              <Loader2 size={18} className="spin" />
              <span>正在检查工作区改动...</span>
            </div>
          ) : error ? (
            <div className="git-drawer-state error">
              <p>{error}</p>
              <button type="button" className="btn-secondary" onClick={() => void loadStatus()}>
                重试
              </button>
            </div>
          ) : !status?.isGitRepo ? (
            <div className="git-drawer-state">
              <span>当前工作目录不是 Git 仓库</span>
            </div>
          ) : status.files.length === 0 ? (
            <div className="git-drawer-state">
              <span>工作区干净，暂无未提交改动</span>
            </div>
          ) : (
            <div className="git-file-list">
              {status.truncated && (
                <div className="git-truncated-banner">
                  改动文件数量较多，仅展示前 {status.files.length} 个文件
                </div>
              )}
              {status.files.map((file) => {
                const badge = kindShortBadge(file);
                const open = Boolean(expandedPaths[file.path]);
                const diffState = diffsByPath[file.path];
                return (
                  <div key={file.path} className={`git-file-card ${open ? 'open' : ''}`}>
                    <button
                      type="button"
                      className="git-file-row"
                      onClick={() => void toggleFileDiff(file)}
                      aria-expanded={open}
                    >
                      <span className="git-file-chevron">
                        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      </span>
                      <span className={`git-kind-badge ${badge.cls}`}>{badge.label}</span>
                      <span className="git-file-path" title={file.path}>
                        {file.origPath ? `${file.origPath} → ${file.path}` : file.path}
                      </span>
                      <span className="git-file-meta">
                        {file.staged && <span className="git-staged-tag">已暂存</span>}
                        {(file.additions || file.deletions) ? (
                          <span className="diff-stat-pair">
                            {file.additions ? (
                              <span className="diff-stat-add">+{file.additions}</span>
                            ) : null}
                            {file.deletions ? (
                              <span className="diff-stat-del">-{file.deletions}</span>
                            ) : null}
                          </span>
                        ) : null}
                      </span>
                    </button>

                    {open && (
                      <div className="git-file-diff-body">
                        {diffState?.loading ? (
                          <div className="git-diff-loading">
                            <Loader2 size={14} className="spin" />
                            <span>正在加载差异...</span>
                          </div>
                        ) : diffState?.error ? (
                          <div className="git-diff-error">{diffState.error}</div>
                        ) : diffState?.data?.binary ? (
                          <div className="diff-empty">二进制文件，不支持文本 Diff 预览</div>
                        ) : diffState?.data ? (
                          <DiffView
                            diff={diffState.data.diff}
                            truncated={diffState.data.truncated}
                          />
                        ) : null}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
