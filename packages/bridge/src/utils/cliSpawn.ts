import { spawn, execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { tr } from '../i18n.js';

export function requireLocalDirectory(cwd: string): string {
  const dir = cwd === '~' ? os.homedir() :
    /^~[\\/]/.test(cwd) ? path.join(os.homedir(), cwd.slice(2)) : cwd;
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(tr(`Working directory not found: ${cwd}`, `工作目录不存在：${cwd}`));
  }
  return dir;
}

// Embedded in both SSH launchers. Never run a task in a substitute workspace.
export const REMOTE_CWD_CHECK = [
  "let cwd=cfg.cwd",
  "if(cwd==='~'||cwd.startsWith('~/'))cwd=os.homedir()+cwd.slice(1)",
  "if(fs.statSync(cwd,{throwIfNoEntry:false})?.isDirectory()!==true){console.error('Working directory not found: '+cwd);process.exit(1)}",
].join(';');

export interface ResolvedCli {
  command: string;
  argsPrefix: string[];
  resolvedPath: string;
}

/**
 * Resolves a CLI binary across Windows, macOS, and Linux.
 * On Windows, npm-installed CLIs (`codex`, `claude`, `gemini`) are `.cmd` shims.
 * Parsing the shim to invoke `node <script>` directly avoids cmd.exe shell escaping
 * issues with multi-line prompts, quotes, and special characters, and guarantees
 * reliable stdio streaming and clean child process termination.
 */
export function resolveCliBinary(name: string): ResolvedCli | null {
  const isWin = process.platform === 'win32';
  const lookupCmd = isWin ? 'where.exe' : 'which';

  let candidates: string[] = [];
  try {
    const out = execFileSync(lookupCmd, [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    candidates = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }

  if (candidates.length === 0) return null;

  if (!isWin) {
    return {
      command: candidates[0],
      argsPrefix: [],
      resolvedPath: candidates[0],
    };
  }

  // Prefer .exe if present
  const exe = candidates.find((c) => c.toLowerCase().endsWith('.exe'));
  if (exe) {
    return { command: exe, argsPrefix: [], resolvedPath: exe };
  }

  // Parse npm .cmd shim to invoke node directly without shell quoting hazards
  const cmdShim = candidates.find((c) => c.toLowerCase().endsWith('.cmd'));
  if (cmdShim && fs.existsSync(cmdShim)) {
    const parsed = parseNpmCmdShim(cmdShim);
    if (parsed) return parsed;
    return {
      command: process.env.COMSPEC || 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c', cmdShim],
      resolvedPath: cmdShim,
    };
  }

  return {
    command: candidates[0],
    argsPrefix: [],
    resolvedPath: candidates[0],
  };
}

function parseNpmCmdShim(cmdPath: string): ResolvedCli | null {
  try {
    const content = fs.readFileSync(cmdPath, 'utf8');
    const dir = path.dirname(cmdPath);
    // Match npm shim pattern: "%_prog%"  "%dp0%\node_modules\...\bin\cli.js" %*
    const match = content.match(/"%_prog%"\s+"%dp0%\\([^"]+)"/);
    if (!match) return null;
    const jsEntry = path.resolve(dir, match[1]);
    if (!fs.existsSync(jsEntry)) return null;

    const bundledNode = path.join(dir, 'node.exe');
    const nodeBin = fs.existsSync(bundledNode) ? bundledNode : process.execPath;
    return {
      command: nodeBin,
      argsPrefix: [jsEntry],
      resolvedPath: cmdPath,
    };
  } catch {
    return null;
  }
}

export function spawnResolvedCli(
  resolved: ResolvedCli,
  args: string[],
  options: SpawnOptions = {},
): ChildProcess {
  return spawn(resolved.command, [...resolved.argsPrefix, ...args], {
    windowsHide: true,
    ...options,
  });
}

export function getCliVersion(resolved: ResolvedCli, versionArg = '--version'): string | undefined {
  try {
    const out = execFileSync(resolved.command, [...resolved.argsPrefix, versionArg], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4000,
      windowsHide: true,
    });
    const firstLine = out.trim().split(/\r?\n/)[0]?.trim();
    return firstLine || undefined;
  } catch {
    return undefined;
  }
}
