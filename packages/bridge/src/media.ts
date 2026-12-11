import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MessageAttachment } from '@deskpilot/protocol';
import { discoverCodexSshHosts, type CodexSshHostSpec } from './adapters/codex.js';
import { tr } from './i18n.js';
import { resolveCliBinary, spawnResolvedCli } from './utils/cliSpawn.js';

/**
 * Conservative limits aligned with Codex / Claude Code / Antigravity CLIs and
 * multimodal vision APIs so uploads never hit payload or format errors.
 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_FILE_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_MEDIA_PREVIEW_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_TEXT_PREVIEW_BYTES = 120 * 1024; // 120 KB
export const DEFAULT_UPLOAD_RETENTION_DAYS = 14;

const PREVIEWABLE_TEXT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.log',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.csv',
  '.tsv',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.diff',
  '.patch',
  '.dockerfile',
  '.gitignore',
]);

/** Image formats natively accepted by multimodal vision endpoints (including Codex localImage). */
export const VISION_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const PREVIEW_IMAGE_EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

const EXT_TO_MIME: Record<string, string> = {
  ...PREVIEW_IMAGE_EXT_TO_MIME,
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
};

const ATTACHMENT_BLOCK_HEADER = '[DeskPilot 附件]';
const ATTACHMENT_BLOCK_HINT = '请直接使用文件读取工具查看上述路径中的附件内容。';

export class MediaError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function getUploadLimits() {
  return {
    maxAttachmentsPerMessage: MAX_ATTACHMENTS_PER_MESSAGE,
    maxImageBytes: MAX_IMAGE_UPLOAD_BYTES,
    maxFileBytes: MAX_FILE_UPLOAD_BYTES,
  };
}

export function inferMimeType(fileName: string, providedMime?: string): string {
  const cleanProvided = (providedMime || '').split(';')[0].trim().toLowerCase();
  if (cleanProvided && cleanProvided !== 'application/octet-stream') {
    if (cleanProvided === 'image/jpg') return 'image/jpeg';
    return cleanProvided;
  }
  const ext = path.extname(fileName).toLowerCase();
  return EXT_TO_MIME[ext] || 'application/octet-stream';
}

export function isVisionImageAttachment(mimeType: string, fileName?: string): boolean {
  const normalized = inferMimeType(fileName || '', mimeType);
  return VISION_IMAGE_MIME_TYPES.has(normalized);
}

export function isPreviewableImagePath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext in PREVIEW_IMAGE_EXT_TO_MIME;
}

export function isPreviewableTextPath(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  // Never expose private keys or raw .env secret files via preview
  if (
    base === '.env' ||
    (base.startsWith('.env.') && !base.endsWith('.example') && !base.endsWith('.sample')) ||
    base === 'id_rsa' ||
    base === 'id_ed25519' ||
    base.endsWith('.pem') ||
    base.endsWith('.key')
  ) {
    return false;
  }
  const ext = path.extname(base);
  if (PREVIEWABLE_TEXT_EXTS.has(ext)) return true;
  if (
    base === 'dockerfile' ||
    base === 'makefile' ||
    base === 'readme' ||
    base === 'license' ||
    base === '.env.example' ||
    base === '.env.sample'
  ) {
    return true;
  }
  return false;
}

export function sanitizeUploadFileName(rawName: string): string {
  const base = path.basename(rawName || '').trim();
  // Keep readable unicode, letters, digits, dot, dash, underscore; replace everything else.
  const cleaned = base
    .replace(/[\r\n\t\0<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .replace(/_+/g, '_');

  if (!cleaned) return 'attachment.bin';
  if (cleaned.length <= 80) return cleaned;

  const ext = path.extname(cleaned).slice(0, 16);
  const stem = cleaned.slice(0, Math.max(1, 80 - ext.length));
  return `${stem}${ext}`;
}

export function sanitizeSessionFolder(sessionId?: string): string {
  const raw = (sessionId || 'general').trim();
  const safe = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return safe || 'general';
}

export function normalizeMediaPath(rawPath: string): string | null {
  const trimmed = (rawPath || '').trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  let decoded = trimmed;
  if (/^file:\/\//i.test(decoded)) {
    decoded = decoded.replace(/^file:\/\//i, '');
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep raw if percent encoding is malformed
    }
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
  }

  // Must be an absolute POSIX or Windows path
  const isWindowsAbs = /^[A-Za-z]:[\\/]/.test(decoded);
  const isPosixAbs = decoded.startsWith('/');
  if (!isWindowsAbs && !isPosixAbs) return null;

  return decoded;
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveAllowedSshHost(
  remoteHost: string,
  extraSshHosts: string[] = [],
): CodexSshHostSpec | null {
  const target = remoteHost.trim();
  if (!target) return null;
  const known = discoverCodexSshHosts(extraSshHosts);
  return known.find((h) => h.alias === target) || null;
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

export interface SaveUploadOptions {
  buffer: Buffer;
  fileName: string;
  mimeType?: string;
  sessionId?: string;
  remoteHost?: string;
  extraSshHosts?: string[];
}

export async function saveUploadedAttachment(options: SaveUploadOptions): Promise<MessageAttachment> {
  const { buffer } = options;
  if (!buffer || buffer.length === 0) {
    throw new MediaError(400, tr('Uploaded file is empty', '上传的文件为空'));
  }

  const safeName = sanitizeUploadFileName(options.fileName);
  const mimeType = inferMimeType(safeName, options.mimeType);
  const isImage = isVisionImageAttachment(mimeType, safeName);
  const maxBytes = isImage ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES;

  if (buffer.length > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    throw new MediaError(
      413,
      tr(
        `${isImage ? 'Image' : 'File'} exceeds limit (max ${limitMb} MB)`,
        `${isImage ? '图片' : '文件'}超过上限（最大 ${limitMb} MB）`,
      ),
    );
  }

  const folder = sanitizeSessionFolder(options.sessionId);
  const id = crypto.randomUUID().slice(0, 12);
  const uniqueName = `${Date.now()}-${id.slice(0, 6)}-${safeName}`;
  const remoteHost = options.remoteHost?.trim() || undefined;

  if (remoteHost) {
    const spec = resolveAllowedSshHost(remoteHost, options.extraSshHosts);
    if (!spec) {
      throw new MediaError(403, tr(`Unrecognized SSH remote host: ${remoteHost}`, `未识别的 SSH 远端主机: ${remoteHost}`));
    }
    const sshBin = resolveCliBinary('ssh');
    if (!sshBin) {
      throw new MediaError(
        500,
        tr('ssh command not found; cannot upload attachments to remote host', '本机未找到 ssh 命令，无法上传附件到远端主机'),
      );
    }

    const remoteCmd = `dir="$HOME/.deskpilot/uploads/"${shellQuotePosix(folder)} && mkdir -p "$dir" && dest="$dir/"${shellQuotePosix(uniqueName)} && cat > "$dest" && printf '%s' "$dest"`;
    const remotePath = await new Promise<string>((resolve, reject) => {
      const child = spawnResolvedCli(sshBin, buildSshArgs(spec, remoteCmd), {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new MediaError(504, tr(`Timed out uploading attachment to ${remoteHost}`, `上传附件到 ${remoteHost} 超时`)));
        }
      }, 60_000);

      child.stdout?.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new MediaError(502, tr(`SSH upload failed: ${err.message}`, `SSH 上传失败: ${err.message}`)));
        }
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          const errText = Buffer.concat(errChunks).toString('utf8').trim();
          reject(
            new MediaError(
              502,
              tr(
                `SSH upload to ${remoteHost} failed: ${errText || `exit ${code}`}`,
                `SSH 上传到 ${remoteHost} 失败: ${errText || `exit ${code}`}`,
              ),
            ),
          );
          return;
        }
        const savedPath = Buffer.concat(outChunks).toString('utf8').trim();
        if (!savedPath) {
          reject(new MediaError(502, tr('SSH upload did not return a remote file path', 'SSH 上传未返回远端文件路径')));
          return;
        }
        resolve(savedPath);
      });

      child.stdin?.on('error', () => {
        // handled by close/error
      });
      child.stdin?.end(buffer);
    });

    return {
      id,
      name: safeName,
      path: remotePath,
      mimeType,
      size: buffer.length,
      kind: isImage ? 'image' : 'file',
      remoteHost,
    };
  }

  const uploadDir = path.join(os.homedir(), '.deskpilot', 'uploads', folder);
  await fs.promises.mkdir(uploadDir, { recursive: true });
  const localPath = path.join(uploadDir, uniqueName);
  await fs.promises.writeFile(localPath, buffer);

  return {
    id,
    name: safeName,
    path: localPath,
    mimeType,
    size: buffer.length,
    kind: isImage ? 'image' : 'file',
  };
}

export interface ReadMediaOptions {
  rawPath: string;
  remoteHost?: string;
  extraSshHosts?: string[];
}

export async function readPreviewMedia(
  options: ReadMediaOptions,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const normalized = normalizeMediaPath(options.rawPath);
  if (!normalized) {
    throw new MediaError(400, tr('Invalid image path', '无效的图片路径'));
  }

  const ext = path.extname(normalized).toLowerCase();
  const mimeType = PREVIEW_IMAGE_EXT_TO_MIME[ext];
  if (!mimeType) {
    throw new MediaError(403, tr('Only image files can be previewed', '仅允许预览图片文件'));
  }

  const remoteHost = options.remoteHost?.trim() || undefined;
  if (remoteHost) {
    const spec = resolveAllowedSshHost(remoteHost, options.extraSshHosts);
    if (!spec) {
      throw new MediaError(403, tr(`Unrecognized SSH remote host: ${remoteHost}`, `未识别的 SSH 远端主机: ${remoteHost}`));
    }
    const sshBin = resolveCliBinary('ssh');
    if (!sshBin) {
      throw new MediaError(500, tr('ssh command not found on this machine', '本机未找到 ssh 命令'));
    }

    const limitPlusOne = MAX_MEDIA_PREVIEW_BYTES + 1;
    const remoteCmd = `p=${shellQuotePosix(normalized)}; if [ ! -f "$p" ]; then exit 44; fi; head -c ${limitPlusOne} -- "$p"`;
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const child = spawnResolvedCli(sshBin, buildSshArgs(spec, remoteCmd), {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new MediaError(504, tr('Timed out reading remote image', '读取远端图片超时')));
        }
      }, 20_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total <= limitPlusOne) {
          chunks.push(chunk);
        }
      });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new MediaError(502, tr(`Failed to read remote image: ${err.message}`, `读取远端图片失败: ${err.message}`)));
        }
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 44) {
          reject(new MediaError(404, tr('Remote image not found', '远端图片不存在')));
          return;
        }
        if (code !== 0) {
          reject(new MediaError(502, tr(`Failed to read remote image (exit ${code})`, `读取远端图片失败 (exit ${code})`)));
          return;
        }
        const buf = Buffer.concat(chunks);
        if (buf.length > MAX_MEDIA_PREVIEW_BYTES) {
          reject(new MediaError(413, tr('Image exceeds preview size limit', '图片过大，超出预览上限')));
          return;
        }
        resolve(buf);
      });
    });

    return { buffer, mimeType };
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(normalized);
  } catch {
    throw new MediaError(404, tr('Image file not found', '图片文件不存在'));
  }
  if (!stat.isFile()) {
    throw new MediaError(404, tr('Target is not a file', '目标不是文件'));
  }
  if (stat.size > MAX_MEDIA_PREVIEW_BYTES) {
    throw new MediaError(413, tr('Image exceeds preview size limit', '图片过大，超出预览上限'));
  }

  const buffer = await fs.promises.readFile(normalized);
  return { buffer, mimeType };
}

/**
 * Formats user prompt + uploaded attachments into a deterministic block so
 * CLI agents (Antigravity / Claude Code / Codex non-image files) can read them,
 * and DeskPilot can round-trip them cleanly back into structured attachments.
 */
export function buildPromptWithAttachments(
  prompt: string,
  attachments: MessageAttachment[] | undefined,
): string {
  const trimmed = prompt.trim();
  const list = (attachments || []).slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
  if (list.length === 0) return trimmed;

  const lines = list.map((att) => `- ${att.kind}: ${att.name} -> ${att.path}`);
  const block = `${ATTACHMENT_BLOCK_HEADER}\n${lines.join('\n')}\n${ATTACHMENT_BLOCK_HINT}`;
  if (!trimmed) {
    return `请查看我上传的附件并协助处理。\n\n${block}`;
  }
  return `${trimmed}\n\n${block}`;
}

/**
 * Extracts DeskPilot attachment markers from persisted transcript text so
 * session history renders clean image thumbnails / file chips instead of raw paths.
 */
export function extractDeskPilotAttachmentsFromText(
  rawText: string,
  remoteHost?: string,
): { text: string; attachments: MessageAttachment[] } {
  if (!rawText || !rawText.includes(ATTACHMENT_BLOCK_HEADER)) {
    return { text: rawText, attachments: [] };
  }

  const headerIdx = rawText.indexOf(ATTACHMENT_BLOCK_HEADER);
  const before = rawText.slice(0, headerIdx).trimEnd();
  const tail = rawText.slice(headerIdx + ATTACHMENT_BLOCK_HEADER.length);
  const lines = tail.split(/\r?\n/);

  const attachments: MessageAttachment[] = [];
  let consumed = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line && i === 0) {
      consumed = i + 1;
      continue;
    }
    const m = line.match(/^-\s+(image|file):\s+(.+?)\s+->\s+(.+)$/);
    if (m) {
      const kind = m[1] === 'image' ? 'image' : 'file';
      const name = m[2].trim();
      const filePath = m[3].trim();
      attachments.push({
        id: `att-${attachments.length}-${name}`,
        name,
        path: filePath,
        mimeType: inferMimeType(name),
        kind,
        remoteHost,
      });
      consumed = i + 1;
      continue;
    }
    if (line === ATTACHMENT_BLOCK_HINT) {
      consumed = i + 1;
      continue;
    }
    break;
  }

  if (attachments.length === 0) {
    return { text: rawText, attachments: [] };
  }

  const after = lines.slice(consumed).join('\n').trim();
  let cleanedText = [before, after].filter(Boolean).join('\n\n').trim();
  if (cleanedText === '请查看我上传的附件并协助处理。') {
    cleanedText = '';
  }

  return { text: cleanedText, attachments };
}

/** Returns unique parent directories of local/remote attachments for CLI `--add-dir`. */
export function getAttachmentUploadDirs(attachments: MessageAttachment[] | undefined): string[] {
  if (!attachments || attachments.length === 0) return [];
  const dirs = new Set<string>();
  for (const att of attachments) {
    if (!att.path) continue;
    const isPosix = att.path.startsWith('/');
    const dir = isPosix ? path.posix.dirname(att.path) : path.win32.dirname(att.path);
    if (dir && dir !== '.' && dir !== '/') {
      dirs.add(dir);
    }
  }
  return Array.from(dirs);
}

export interface TextFilePreviewResult {
  path: string;
  fileName: string;
  content: string;
  size: number;
  truncated: boolean;
}

export async function readTextFilePreview(
  options: ReadMediaOptions,
): Promise<TextFilePreviewResult> {
  const normalized = normalizeMediaPath(options.rawPath);
  if (!normalized) {
    throw new MediaError(400, tr('Invalid file path', '无效的文件路径'));
  }
  if (!isPreviewableTextPath(normalized)) {
    throw new MediaError(403, tr('This file type does not support text preview', '该文件类型不支持文本只读预览'));
  }

  const fileName = path.basename(normalized);
  const remoteHost = options.remoteHost?.trim() || undefined;

  if (remoteHost) {
    const spec = resolveAllowedSshHost(remoteHost, options.extraSshHosts);
    if (!spec) {
      throw new MediaError(403, tr(`Unrecognized SSH remote host: ${remoteHost}`, `未识别的 SSH 远端主机: ${remoteHost}`));
    }
    const sshBin = resolveCliBinary('ssh');
    if (!sshBin) {
      throw new MediaError(500, tr('ssh command not found on this machine', '本机未找到 ssh 命令'));
    }
    const limitPlusOne = MAX_TEXT_PREVIEW_BYTES + 1;
    const remoteCmd = `p=${shellQuotePosix(normalized)}; if [ ! -f "$p" ]; then exit 44; fi; head -c ${limitPlusOne} -- "$p"`;
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const child = spawnResolvedCli(sshBin, buildSshArgs(spec, remoteCmd), {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(new MediaError(504, tr('Timed out reading remote text file', '读取远端文本文件超时')));
      }, 15_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (total <= limitPlusOne) {
          chunks.push(chunk);
          total += chunk.length;
        }
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new MediaError(502, tr(`Failed to read remote file: ${err.message}`, `读取远端文件失败: ${err.message}`)));
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 44) {
          reject(new MediaError(404, tr('Remote file not found', '远端文件不存在')));
          return;
        }
        if (code !== 0) {
          reject(new MediaError(502, tr(`Failed to read remote file (exit ${code})`, `读取远端文件失败 (exit ${code})`)));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
    });

    const truncated = buffer.length > MAX_TEXT_PREVIEW_BYTES;
    const slice = truncated ? buffer.subarray(0, MAX_TEXT_PREVIEW_BYTES) : buffer;
    if (slice.includes(0)) {
      throw new MediaError(415, tr('Binary file detected; text preview is not supported', '检测到二进制内容，不支持文本预览'));
    }
    return {
      path: normalized,
      fileName,
      content: slice.toString('utf8'),
      size: slice.length,
      truncated,
    };
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(normalized);
  } catch {
    throw new MediaError(404, tr('File not found', '文件不存在'));
  }
  if (!stat.isFile()) {
    throw new MediaError(404, tr('Target is not a file', '目标不是文件'));
  }

  const readLen = Math.min(stat.size, MAX_TEXT_PREVIEW_BYTES);
  const handle = await fs.promises.open(normalized, 'r');
  try {
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, 0);
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) {
      throw new MediaError(415, tr('Binary file detected; text preview is not supported', '检测到二进制内容，不支持文本预览'));
    }
    return {
      path: normalized,
      fileName,
      content: slice.toString('utf8'),
      size: stat.size,
      truncated: stat.size > MAX_TEXT_PREVIEW_BYTES,
    };
  } finally {
    await handle.close();
  }
}

export interface UploadsCleanupResult {
  deletedFiles: number;
  freedBytes: number;
  remainingFiles: number;
  remainingBytes: number;
}

export function getUploadsRootDir(): string {
  return path.join(os.homedir(), '.deskpilot', 'uploads');
}

export async function getUploadsStats(baseDir = getUploadsRootDir()): Promise<{
  fileCount: number;
  totalBytes: number;
}> {
  if (!fs.existsSync(baseDir)) {
    return { fileCount: 0, totalBytes: 0 };
  }
  let fileCount = 0;
  let totalBytes = 0;

  const walk = async (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.stat(full);
          fileCount += 1;
          totalBytes += st.size;
        } catch {
          // ignore
        }
      }
    }
  };
  await walk(baseDir);
  return { fileCount, totalBytes };
}

export async function cleanupExpiredUploads(options?: {
  maxAgeDays?: number;
  baseDir?: string;
  nowMs?: number;
}): Promise<UploadsCleanupResult> {
  const baseDir = options?.baseDir || getUploadsRootDir();
  const maxAgeDays = options?.maxAgeDays ?? DEFAULT_UPLOAD_RETENTION_DAYS;
  const nowMs = options?.nowMs ?? Date.now();
  const cutoffMs = maxAgeDays <= 0 ? Number.POSITIVE_INFINITY : nowMs - maxAgeDays * 86_400_000;

  if (!fs.existsSync(baseDir)) {
    return { deletedFiles: 0, freedBytes: 0, remainingFiles: 0, remainingBytes: 0 };
  }

  let deletedFiles = 0;
  let freedBytes = 0;
  let remainingFiles = 0;
  let remainingBytes = 0;

  const walk = async (dir: string, isRoot: boolean): Promise<boolean> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let hasRemaining = false;
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const subHas = await walk(full, false);
        if (subHas) hasRemaining = true;
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.stat(full);
          if (st.mtimeMs < cutoffMs) {
            await fs.promises.unlink(full);
            deletedFiles += 1;
            freedBytes += st.size;
          } else {
            remainingFiles += 1;
            remainingBytes += st.size;
            hasRemaining = true;
          }
        } catch {
          // ignore individual unlink/stat failures
        }
      }
    }
    if (!isRoot && !hasRemaining) {
      try {
        await fs.promises.rmdir(dir);
      } catch {
        // ignore if non-empty
      }
    }
    return hasRemaining;
  };

  await walk(baseDir, true);
  return { deletedFiles, freedBytes, remainingFiles, remainingBytes };
}
