import fs from 'node:fs';
import path from 'node:path';
import type {
  GitChangeFile,
  GitDiffResult,
  GitFileChangeKind,
  GitStatusResult,
} from '@deskpilot/protocol';
import type { CodexSshHostSpec } from './adapters/codex.js';
import { MediaError, resolveAllowedSshHost } from './media.js';
import { tr } from './i18n.js';
import { resolveCliBinary, spawnResolvedCli, type ResolvedCli } from './utils/cliSpawn.js';

const MAX_GIT_FILES = 200;
const MAX_GIT_DIFF_CHARS = 60_000;
const MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES = 200 * 1024;
const LOCAL_GIT_TIMEOUT_MS = 12_000;
const REMOTE_GIT_TIMEOUT_MS = 18_000;

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildSshArgs(spec: CodexSshHostSpec, remoteCommand: string): string[] {
  const args = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=30',
  ];
  if (spec.sshPort) {
    args.push('-p', String(spec.sshPort));
  }
  args.push(spec.alias, remoteCommand);
  return args;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (/[0-7]/.test(next) && i + 3 < inner.length && /[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        const escapedMap: Record<string, number> = {
          n: 10,
          r: 13,
          t: 9,
          '"': 34,
          '\\': 92,
        };
        if (next in escapedMap) {
          bytes.push(escapedMap[next]);
          i += 1;
          continue;
        }
      }
      const chunk = Buffer.from(inner[i], 'utf8');
      for (const b of chunk) bytes.push(b);
    }
    return Buffer.from(bytes).toString('utf8');
  }
  return trimmed;
}

function classifyGitFileKind(indexStatus: string, workTreeStatus: string): GitFileChangeKind {
  const pair = `${indexStatus}${workTreeStatus}`;
  if (pair === '??') return 'untracked';
  if (
    pair === 'DD' ||
    pair === 'AU' ||
    pair === 'UD' ||
    pair === 'UA' ||
    pair === 'DU' ||
    pair === 'AA' ||
    pair === 'UU'
  ) {
    return 'conflicted';
  }
  if (indexStatus === 'R' || workTreeStatus === 'R') return 'renamed';
  if (indexStatus === 'A' || workTreeStatus === 'A') return 'added';
  if (indexStatus === 'D' || workTreeStatus === 'D') return 'deleted';
  return 'modified';
}

export function parseGitStatusPorcelainV1(output: string): {
  branch?: string;
  ahead?: number;
  behind?: number;
  files: GitChangeFile[];
  truncated: boolean;
} {
  const lines = output.replace(/\r\n/g, '\n').split('\n');
  let branch: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  const files: GitChangeFile[] = [];
  let truncated = false;

  for (const rawLine of lines) {
    if (!rawLine) continue;
    if (rawLine.startsWith('## ')) {
      const head = rawLine.slice(3).trim();
      const bracketMatch = head.match(/\[(.+)\]$/);
      if (bracketMatch) {
        const meta = bracketMatch[1];
        const aheadMatch = meta.match(/ahead (\d+)/);
        const behindMatch = meta.match(/behind (\d+)/);
        if (aheadMatch) ahead = Number(aheadMatch[1]);
        if (behindMatch) behind = Number(behindMatch[1]);
      }
      const withoutBracket = head.replace(/\s*\[.+\]$/, '').trim();
      const unbornMatch = withoutBracket.match(/^No commits yet on (.+)$/i);
      if (unbornMatch) {
        branch = unbornMatch[1].trim();
      } else if (/^HEAD\s+\(no branch\)/i.test(withoutBracket)) {
        branch = 'HEAD (detached)';
      } else {
        branch = withoutBracket.split('...')[0].trim() || undefined;
      }
      continue;
    }

    if (rawLine.length < 4) continue;
    const indexStatus = rawLine[0];
    const workTreeStatus = rawLine[1];
    if (indexStatus === '!' && workTreeStatus === '!') continue;

    if (files.length >= MAX_GIT_FILES) {
      truncated = true;
      continue;
    }

    const rest = rawLine.slice(3);
    let filePath = rest;
    let origPath: string | undefined;

    if (indexStatus === 'R' || indexStatus === 'C' || workTreeStatus === 'R' || workTreeStatus === 'C') {
      const arrowIdx = rest.indexOf(' -> ');
      if (arrowIdx !== -1) {
        origPath = unquoteGitPath(rest.slice(0, arrowIdx));
        filePath = unquoteGitPath(rest.slice(arrowIdx + 4));
      } else {
        filePath = unquoteGitPath(rest);
      }
    } else {
      filePath = unquoteGitPath(rest);
    }

    const kind = classifyGitFileKind(indexStatus, workTreeStatus);
    const staged = indexStatus !== ' ' && indexStatus !== '?';
    const unstaged = workTreeStatus !== ' ' && workTreeStatus !== '?';

    files.push({
      path: filePath,
      origPath,
      indexStatus,
      workTreeStatus,
      kind,
      staged,
      unstaged,
    });
  }

  return { branch, ahead, behind, files, truncated };
}

export function parseGitNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  for (const line of output.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10);
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10);
    if (!Number.isFinite(add) || !Number.isFinite(del)) continue;
    // Handle rename formats like "dir/{old => new}/file" or "old => new"
    let rawPath = parts.slice(2).join('\t').trim();
    if (rawPath.includes(' => ')) {
      rawPath = rawPath
        .replace(/\{[^{}]*? => ([^{}]*?)\}/g, '$1')
        .replace(/^.* => /, '')
        .replace(/\/+/g, '/');
    }
    const cleanPath = unquoteGitPath(rawPath);
    const prev = stats.get(cleanPath) || { additions: 0, deletions: 0 };
    stats.set(cleanPath, {
      additions: prev.additions + add,
      deletions: prev.deletions + del,
    });
  }
  return stats;
}

export function truncateDiffOutput(
  diff: string,
  maxChars = MAX_GIT_DIFF_CHARS,
): { diff: string; truncated: boolean } {
  if (diff.length <= maxChars) {
    return { diff, truncated: false };
  }
  const cut = diff.slice(0, maxChars);
  const lastNewline = cut.lastIndexOf('\n');
  const clean = lastNewline > maxChars * 0.7 ? cut.slice(0, lastNewline) : cut;
  return { diff: clean, truncated: true };
}

export function formatUntrackedFileAsDiff(filePath: string, content: string): {
  diff: string;
  truncated: boolean;
} {
  const normalized = content.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const header = [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${Math.max(1, rawLines.length)} @@`,
  ];
  const body = rawLines.map((line) => `+${line}`);
  return truncateDiffOutput([...header, ...body].join('\n'));
}

export function validateRelativeGitPath(rawPath: string): string {
  const cleaned = (rawPath || '').trim().replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0')) {
    throw new MediaError(400, tr('Invalid file path', '无效的文件路径'));
  }
  if (cleaned.startsWith('-') || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new MediaError(
      400,
      tr('File path must be relative to the repository root', '文件路径必须为仓库内相对路径'),
    );
  }
  const segments = cleaned.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new MediaError(400, tr('Directory traversal is not allowed', '不允许跨目录访问'));
  }
  return cleaned;
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCommandWithTimeout(
  cmd: ResolvedCli,
  args: string[],
  timeoutMs: number,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawnResolvedCli(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new MediaError(504, tr('Git command timed out', 'Git 命令执行超时')));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes < MAX_GIT_OUTPUT_BYTES) {
        const remaining = MAX_GIT_OUTPUT_BYTES - outBytes;
        outChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        outBytes += chunk.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < 64 * 1024) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new MediaError(500, tr(`Command failed: ${err.message}`, `执行命令失败: ${err.message}`)));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

async function runLocalGit(cwd: string, gitArgs: string[]): Promise<ExecResult> {
  const gitBin = resolveCliBinary('git');
  if (!gitBin) {
    throw new MediaError(500, tr('git is not installed on this machine', '本机未安装 git 命令'));
  }
  return runCommandWithTimeout(
    gitBin,
    ['-c', 'core.quotepath=false', '-C', cwd, ...gitArgs],
    LOCAL_GIT_TIMEOUT_MS,
  );
}

async function runRemoteShell(
  remoteHost: string,
  remoteCmd: string,
  extraSshHosts?: string[],
): Promise<ExecResult> {
  const spec = resolveAllowedSshHost(remoteHost, extraSshHosts);
  if (!spec) {
    throw new MediaError(403, tr(`Unrecognized SSH remote host: ${remoteHost}`, `未识别的 SSH 远端主机: ${remoteHost}`));
  }
  const sshBin = resolveCliBinary('ssh');
  if (!sshBin) {
    throw new MediaError(500, tr('ssh command not found on this machine', '本机未找到 ssh 命令'));
  }
  return runCommandWithTimeout(sshBin, buildSshArgs(spec, remoteCmd), REMOTE_GIT_TIMEOUT_MS);
}

function validateCwdInput(rawCwd: string, isRemote: boolean): string {
  const cwd = (rawCwd || '').trim();
  if (!cwd || cwd.includes('\0')) {
    throw new MediaError(400, tr('Missing valid working directory', '缺少有效的工作目录'));
  }
  if (!isRemote) {
    try {
      const stat = fs.statSync(cwd);
      if (!stat.isDirectory()) {
        throw new MediaError(400, tr('Working directory does not exist or is not a folder', '工作目录不存在或不是文件夹'));
      }
    } catch (err) {
      if (err instanceof MediaError) throw err;
      throw new MediaError(404, tr('Working directory does not exist', '工作目录不存在'));
    }
  }
  return cwd;
}

export interface GitQueryOptions {
  cwd: string;
  remoteHost?: string;
  extraSshHosts?: string[];
}

export async function readGitStatus(options: GitQueryOptions): Promise<GitStatusResult> {
  const remoteHost = options.remoteHost?.trim() || undefined;
  const cwd = validateCwdInput(options.cwd, Boolean(remoteHost));

  if (remoteHost) {
    const qCwd = shellQuotePosix(cwd);
    const sep1 = '__DESKPILOT_GIT_STATUS__';
    const sep2 = '__DESKPILOT_GIT_NUMSTAT_UNSTAGED__';
    const sep3 = '__DESKPILOT_GIT_NUMSTAT_STAGED__';
    const remoteCmd = [
      `cd ${qCwd} 2>/dev/null || exit 44`,
      `root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 45`,
      `printf '%s\\n' "$root"`,
      `printf '${sep1}\\n'`,
      `git -c core.quotepath=false status --porcelain=v1 -b -uall`,
      `printf '${sep2}\\n'`,
      `git -c core.quotepath=false diff --numstat 2>/dev/null || true`,
      `printf '${sep3}\\n'`,
      `git -c core.quotepath=false diff --cached --numstat 2>/dev/null || true`,
    ].join('; ');

    const res = await runRemoteShell(remoteHost, remoteCmd, options.extraSshHosts);
    if (res.code === 44) {
      throw new MediaError(404, tr(`Remote directory not found: ${cwd}`, `远端目录不存在: ${cwd}`));
    }
    if (res.code === 45) {
      return { isGitRepo: false, files: [], totalAdditions: 0, totalDeletions: 0 };
    }
    if (res.code !== 0) {
      throw new MediaError(
        502,
        tr(
          `Failed to read remote Git status: ${res.stderr.trim() || `exit ${res.code}`}`,
          `读取远端 Git 状态失败: ${res.stderr.trim() || `exit ${res.code}`}`,
        ),
      );
    }

    const [rootPart, after1 = ''] = res.stdout.split(`${sep1}\n`);
    const [statusPart, after2 = ''] = after1.split(`${sep2}\n`);
    const [unstagedNumstat, stagedNumstat = ''] = after2.split(`${sep3}\n`);
    return assembleGitStatus(rootPart.trim(), statusPart, unstagedNumstat, stagedNumstat);
  }

  const rootRes = await runLocalGit(cwd, ['rev-parse', '--show-toplevel']);
  if (rootRes.code !== 0) {
    return { isGitRepo: false, files: [], totalAdditions: 0, totalDeletions: 0 };
  }
  const repoRoot = rootRes.stdout.trim();

  const [statusRes, unstagedRes, stagedRes] = await Promise.all([
    runLocalGit(repoRoot, ['status', '--porcelain=v1', '-b', '-uall']),
    runLocalGit(repoRoot, ['diff', '--numstat']),
    runLocalGit(repoRoot, ['diff', '--cached', '--numstat']),
  ]);

  if (statusRes.code !== 0) {
    throw new MediaError(
      500,
      tr(
        `Failed to read Git status: ${statusRes.stderr.trim() || `exit ${statusRes.code}`}`,
        `读取 Git 状态失败: ${statusRes.stderr.trim() || `exit ${statusRes.code}`}`,
      ),
    );
  }

  return assembleGitStatus(
    repoRoot,
    statusRes.stdout,
    unstagedRes.code === 0 ? unstagedRes.stdout : '',
    stagedRes.code === 0 ? stagedRes.stdout : '',
  );
}

function assembleGitStatus(
  repoRoot: string,
  statusOutput: string,
  unstagedNumstat: string,
  stagedNumstat: string,
): GitStatusResult {
  const parsed = parseGitStatusPorcelainV1(statusOutput);
  const unstagedMap = parseGitNumstat(unstagedNumstat);
  const stagedMap = parseGitNumstat(stagedNumstat);

  let totalAdditions = 0;
  let totalDeletions = 0;

  const files = parsed.files.map((file) => {
    const u = unstagedMap.get(file.path);
    const s = stagedMap.get(file.path);
    const additions = (u?.additions ?? 0) + (s?.additions ?? 0);
    const deletions = (u?.deletions ?? 0) + (s?.deletions ?? 0);
    totalAdditions += additions;
    totalDeletions += deletions;
    return {
      ...file,
      ...(u || s ? { additions, deletions } : {}),
    };
  });

  return {
    isGitRepo: true,
    branch: parsed.branch,
    ahead: parsed.ahead,
    behind: parsed.behind,
    repoRoot: repoRoot || undefined,
    files,
    totalAdditions,
    totalDeletions,
    truncated: parsed.truncated || undefined,
  };
}

export interface GitDiffQueryOptions extends GitQueryOptions {
  filePath: string;
  untracked?: boolean;
}

export async function readGitFileDiff(options: GitDiffQueryOptions): Promise<GitDiffResult> {
  const remoteHost = options.remoteHost?.trim() || undefined;
  const cwd = validateCwdInput(options.cwd, Boolean(remoteHost));
  const relPath = validateRelativeGitPath(options.filePath);

  if (remoteHost) {
    const qCwd = shellQuotePosix(cwd);
    const qPath = shellQuotePosix(relPath);

    if (options.untracked) {
      const remoteCmd = [
        `cd ${qCwd} 2>/dev/null || exit 44`,
        `root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 45`,
        `cd "$root"`,
        `if [ ! -f ${qPath} ]; then exit 46; fi`,
        `head -c ${MAX_UNTRACKED_PREVIEW_BYTES} -- ${qPath}`,
      ].join('; ');
      const res = await runRemoteShell(remoteHost, remoteCmd, options.extraSshHosts);
      if (res.code === 44 || res.code === 46) {
        throw new MediaError(404, tr('File not found', '文件不存在'));
      }
      if (res.code === 45) {
        throw new MediaError(400, tr('Target directory is not a Git repository', '目标目录不是 Git 仓库'));
      }
      if (res.code !== 0) {
        throw new MediaError(
          502,
          tr(
            `Failed to read remote untracked file: ${res.stderr.trim() || `exit ${res.code}`}`,
            `读取远端未跟踪文件失败: ${res.stderr.trim() || `exit ${res.code}`}`,
          ),
        );
      }
      if (res.stdout.includes('\0')) {
        return { path: relPath, diff: '', truncated: false, binary: true, isUntracked: true };
      }
      const formatted = formatUntrackedFileAsDiff(relPath, res.stdout);
      return {
        path: relPath,
        diff: formatted.diff,
        truncated: formatted.truncated,
        isUntracked: true,
      };
    }

    const remoteCmd = [
      `cd ${qCwd} 2>/dev/null || exit 44`,
      `root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 45`,
      `cd "$root"`,
      `if git rev-parse --verify HEAD >/dev/null 2>&1; then git -c core.quotepath=false diff --no-color HEAD -- ${qPath}; else git -c core.quotepath=false diff --no-color --cached -- ${qPath}; git -c core.quotepath=false diff --no-color -- ${qPath}; fi`,
    ].join('; ');
    const res = await runRemoteShell(remoteHost, remoteCmd, options.extraSshHosts);
    if (res.code === 44) throw new MediaError(404, tr(`Remote directory not found: ${cwd}`, `远端目录不存在: ${cwd}`));
    if (res.code === 45) throw new MediaError(400, tr('Target directory is not a Git repository', '目标目录不是 Git 仓库'));
    if (res.code !== 0) {
      throw new MediaError(
        502,
        tr(
          `Failed to read remote Git diff: ${res.stderr.trim() || `exit ${res.code}`}`,
          `读取远端 Git Diff 失败: ${res.stderr.trim() || `exit ${res.code}`}`,
        ),
      );
    }
    const isBinary = /Binary files .+ differ/i.test(res.stdout);
    const truncated = truncateDiffOutput(res.stdout);
    return {
      path: relPath,
      diff: truncated.diff,
      truncated: truncated.truncated,
      binary: isBinary || undefined,
    };
  }

  const rootRes = await runLocalGit(cwd, ['rev-parse', '--show-toplevel']);
  if (rootRes.code !== 0) {
    throw new MediaError(400, tr('Target directory is not a Git repository', '目标目录不是 Git 仓库'));
  }
  const repoRoot = rootRes.stdout.trim();

  if (options.untracked) {
    const absFile = path.resolve(repoRoot, relPath);
    const normalizedRoot = path.resolve(repoRoot);
    if (
      absFile !== normalizedRoot &&
      !absFile.startsWith(normalizedRoot + path.sep)
    ) {
      throw new MediaError(403, tr('Access outside repository is denied', '拒绝访问仓库外路径'));
    }
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(absFile, 'r');
    } catch {
      throw new MediaError(404, tr('File not found', '文件不存在'));
    }
    try {
      const buf = Buffer.alloc(MAX_UNTRACKED_PREVIEW_BYTES);
      const { bytesRead } = await handle.read(buf, 0, MAX_UNTRACKED_PREVIEW_BYTES, 0);
      const slice = buf.subarray(0, bytesRead);
      if (slice.includes(0)) {
        return { path: relPath, diff: '', truncated: false, binary: true, isUntracked: true };
      }
      const formatted = formatUntrackedFileAsDiff(relPath, slice.toString('utf8'));
      return {
        path: relPath,
        diff: formatted.diff,
        truncated: formatted.truncated || bytesRead >= MAX_UNTRACKED_PREVIEW_BYTES,
        isUntracked: true,
      };
    } finally {
      await handle.close();
    }
  }

  const hasHead = (await runLocalGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])).code === 0;
  let rawDiff = '';
  if (hasHead) {
    const diffRes = await runLocalGit(repoRoot, ['diff', '--no-color', 'HEAD', '--', relPath]);
    if (diffRes.code !== 0) {
      throw new MediaError(
        500,
        tr(
          `Failed to read Git diff: ${diffRes.stderr.trim() || `exit ${diffRes.code}`}`,
          `读取 Git Diff 失败: ${diffRes.stderr.trim() || `exit ${diffRes.code}`}`,
        ),
      );
    }
    rawDiff = diffRes.stdout;
  } else {
    const [cachedRes, workRes] = await Promise.all([
      runLocalGit(repoRoot, ['diff', '--no-color', '--cached', '--', relPath]),
      runLocalGit(repoRoot, ['diff', '--no-color', '--', relPath]),
    ]);
    rawDiff = [cachedRes.stdout, workRes.stdout].filter(Boolean).join('\n');
  }

  const isBinary = /Binary files .+ differ/i.test(rawDiff);
  const truncated = truncateDiffOutput(rawDiff);
  return {
    path: relPath,
    diff: truncated.diff,
    truncated: truncated.truncated,
    binary: isBinary || undefined,
  };
}
