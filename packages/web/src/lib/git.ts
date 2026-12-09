import type { GitDiffResult, GitStatusResult } from '@deskpilot/protocol';
import { tr } from './i18n';
import { normalizeBaseUrl } from './wsClient';

export async function fetchGitStatus(options: {
  baseUrl: string;
  token: string;
  cwd: string;
  remoteHost?: string;
}): Promise<GitStatusResult> {
  const params = new URLSearchParams();
  params.set('cwd', options.cwd);
  if (options.remoteHost) {
    params.set('remoteHost', options.remoteHost);
  }
  const url = `${normalizeBaseUrl(options.baseUrl)}/api/git/status?${params.toString()}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${options.token}`,
    },
  });
  const json = (await res.json()) as GitStatusResult & { error?: string };
  if (!res.ok) {
    throw new Error(
      json.error || tr(`Failed to fetch Git status (${res.status})`, `获取 Git 状态失败 (${res.status})`),
    );
  }
  return json;
}

export async function fetchGitFileDiff(options: {
  baseUrl: string;
  token: string;
  cwd: string;
  path: string;
  remoteHost?: string;
  untracked?: boolean;
}): Promise<GitDiffResult> {
  const params = new URLSearchParams();
  params.set('cwd', options.cwd);
  params.set('path', options.path);
  if (options.remoteHost) {
    params.set('remoteHost', options.remoteHost);
  }
  if (options.untracked) {
    params.set('untracked', '1');
  }
  const url = `${normalizeBaseUrl(options.baseUrl)}/api/git/diff?${params.toString()}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${options.token}`,
    },
  });
  const json = (await res.json()) as GitDiffResult & { error?: string };
  if (!res.ok) {
    throw new Error(
      json.error || tr(`Failed to fetch file diff (${res.status})`, `获取文件 Diff 失败 (${res.status})`),
    );
  }
  return json;
}
