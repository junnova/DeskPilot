import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatUntrackedFileAsDiff,
  parseGitNumstat,
  parseGitStatusPorcelainV1,
  readGitFileDiff,
  readGitStatus,
  truncateDiffOutput,
  validateRelativeGitPath,
} from '../git.js';

describe('git parsers & validators', () => {
  it('parses porcelain v1 status with branch, ahead/behind, renames, and untracked files', () => {
    const sample = [
      '## main...origin/main [ahead 2, behind 1]',
      'M  src/staged.ts',
      ' M src/unstaged.ts',
      'MM src/both.ts',
      'R  old/name.ts -> new/name.ts',
      'D  removed.ts',
      '?? notes/todo.md',
      'UU conflict.ts',
    ].join('\n');

    const res = parseGitStatusPorcelainV1(sample);
    expect(res.branch).toBe('main');
    expect(res.ahead).toBe(2);
    expect(res.behind).toBe(1);
    expect(res.truncated).toBe(false);
    expect(res.files).toEqual([
      {
        path: 'src/staged.ts',
        origPath: undefined,
        indexStatus: 'M',
        workTreeStatus: ' ',
        kind: 'modified',
        staged: true,
        unstaged: false,
      },
      {
        path: 'src/unstaged.ts',
        origPath: undefined,
        indexStatus: ' ',
        workTreeStatus: 'M',
        kind: 'modified',
        staged: false,
        unstaged: true,
      },
      {
        path: 'src/both.ts',
        origPath: undefined,
        indexStatus: 'M',
        workTreeStatus: 'M',
        kind: 'modified',
        staged: true,
        unstaged: true,
      },
      {
        path: 'new/name.ts',
        origPath: 'old/name.ts',
        indexStatus: 'R',
        workTreeStatus: ' ',
        kind: 'renamed',
        staged: true,
        unstaged: false,
      },
      {
        path: 'removed.ts',
        origPath: undefined,
        indexStatus: 'D',
        workTreeStatus: ' ',
        kind: 'deleted',
        staged: true,
        unstaged: false,
      },
      {
        path: 'notes/todo.md',
        origPath: undefined,
        indexStatus: '?',
        workTreeStatus: '?',
        kind: 'untracked',
        staged: false,
        unstaged: false,
      },
      {
        path: 'conflict.ts',
        origPath: undefined,
        indexStatus: 'U',
        workTreeStatus: 'U',
        kind: 'conflicted',
        staged: true,
        unstaged: true,
      },
    ]);
  });

  it('parses numstat including rename expressions and binary lines', () => {
    const numstat = [
      '10\t3\tsrc/app.ts',
      '5\t0\tsrc/{old => new}/index.ts',
      '-\t-\tassets/logo.png',
    ].join('\n');

    const map = parseGitNumstat(numstat);
    expect(map.get('src/app.ts')).toEqual({ additions: 10, deletions: 3 });
    expect(map.get('src/new/index.ts')).toEqual({ additions: 5, deletions: 0 });
    expect(map.get('assets/logo.png')).toEqual({ additions: 0, deletions: 0 });
  });

  it('validates relative git paths strictly', () => {
    expect(validateRelativeGitPath('src/index.ts')).toBe('src/index.ts');
    expect(validateRelativeGitPath('src\\sub\\file.ts')).toBe('src/sub/file.ts');
    expect(() => validateRelativeGitPath('../secret.txt')).toThrow();
    expect(() => validateRelativeGitPath('/etc/passwd')).toThrow();
    expect(() => validateRelativeGitPath('C:/Windows/win.ini')).toThrow();
    expect(() => validateRelativeGitPath('--exec=evil')).toThrow();
    expect(() => validateRelativeGitPath('')).toThrow();
  });

  it('formats untracked content as unified diff and truncates long diffs cleanly', () => {
    const formatted = formatUntrackedFileAsDiff('hello.txt', 'line 1\nline 2\n');
    expect(formatted.truncated).toBe(false);
    expect(formatted.diff).toContain('+++ b/hello.txt');
    expect(formatted.diff).toContain('+line 1');
    expect(formatted.diff).toContain('+line 2');

    const huge = Array.from({ length: 100 }, (_, i) => `+line ${i}`).join('\n');
    const trunc = truncateDiffOutput(huge, 120);
    expect(trunc.truncated).toBe(true);
    expect(trunc.diff.length).toBeLessThanOrEqual(120);
  });

  it('reads real git status and file diff on a temporary repository', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskpilot-git-test-'));
    try {
      execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'DeskPilot Test'], { cwd: tmpDir, stdio: 'ignore' });

      fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'first\nsecond\n', 'utf8');
      execFileSync('git', ['add', 'a.txt'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

      fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'first\nsecond modified\nthird\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'new.txt'), 'brand new line\n', 'utf8');

      const status = await readGitStatus({ cwd: tmpDir });
      expect(status.isGitRepo).toBe(true);
      expect(status.files.map((f) => f.path).sort()).toEqual(['a.txt', 'new.txt']);
      const aFile = status.files.find((f) => f.path === 'a.txt');
      expect(aFile?.additions).toBe(2);
      expect(aFile?.deletions).toBe(1);

      const trackedDiff = await readGitFileDiff({ cwd: tmpDir, filePath: 'a.txt' });
      expect(trackedDiff.diff).toContain('-second');
      expect(trackedDiff.diff).toContain('+second modified');
      expect(trackedDiff.diff).toContain('+third');

      const untrackedDiff = await readGitFileDiff({
        cwd: tmpDir,
        filePath: 'new.txt',
        untracked: true,
      });
      expect(untrackedDiff.isUntracked).toBe(true);
      expect(untrackedDiff.diff).toContain('+brand new line');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
