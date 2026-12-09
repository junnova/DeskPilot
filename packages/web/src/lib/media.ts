import type { MessageAttachment } from '@deskpilot/protocol';
import { tr } from './i18n';

export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_FILE_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB

const VISION_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

const IMAGE_EXT_REGEX = /\.(png|jpe?g|webp|gif|bmp|svg|avif|ico)(\?.*)?$/i;
const VISION_EXT_REGEX = /\.(png|jpe?g|webp|gif)$/i;
const TEXT_PREVIEW_EXT_REGEX =
  /\.(md|markdown|txt|log|json|jsonl|ya?ml|toml|ini|cfg|conf|csv|tsv|xml|html?|css|scss|less|jsx?|mjs|cjs|tsx?|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|bat|cmd|sql|diff|patch|dockerfile|gitignore)(#.*)?$/i;

const cookieAuthenticatedOrigins = new Set<string>();

export function markSameOriginCookieReady(baseUrl: string): void {
  try {
    cookieAuthenticatedOrigins.add(new URL(baseUrl).origin);
  } catch {
    // ignore
  }
}

export async function establishAuthCookie(baseUrl: string, token: string): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  try {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const targetOrigin = new URL(cleanBase).origin;
    if (targetOrigin !== window.location.origin) {
      return false;
    }
    const res = await fetch(`${cleanBase}/api/auth/session`, {
      method: 'POST',
      credentials: 'include',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      cookieAuthenticatedOrigins.add(targetOrigin);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function isImageFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  if (VISION_IMAGE_MIMES.has(mime)) return true;
  if (!mime && VISION_EXT_REGEX.test(file.name)) return true;
  return false;
}

export function isPreviewableImageSource(rawSrc: string): boolean {
  const trimmed = (rawSrc || '').trim();
  if (!trimmed) return false;
  if (/^data:image\//i.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed)) {
    return IMAGE_EXT_REGEX.test(trimmed) || true;
  }
  return IMAGE_EXT_REGEX.test(trimmed);
}

export function isPreviewableTextFile(rawPath: string): boolean {
  const clean = (rawPath || '').trim().split('#')[0];
  if (!clean) return false;
  const base = clean.split(/[\\/]/).pop()?.toLowerCase() || '';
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
  return TEXT_PREVIEW_EXT_REGEX.test(clean);
}

export function buildMediaPreviewUrl(
  baseUrl: string,
  token: string,
  rawPath: string,
  remoteHost?: string,
): string | null {
  const trimmed = (rawPath || '').trim();
  if (!trimmed) return null;

  if (/^(https?:\/\/|data:image\/)/i.test(trimmed)) {
    return trimmed;
  }

  // Must be file:// or an absolute local/remote path
  const isFileUri = /^file:\/\//i.test(trimmed);
  const isAbsPath = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isFileUri && !isAbsPath) return null;

  const cleanBase = baseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams();
  let omitQueryToken = false;
  if (typeof window !== 'undefined') {
    try {
      const origin = new URL(cleanBase).origin;
      if (origin === window.location.origin && cookieAuthenticatedOrigins.has(origin)) {
        omitQueryToken = true;
      }
    } catch {
      // ignore
    }
  }
  if (!omitQueryToken) {
    params.set('token', token);
  }
  params.set('path', trimmed);
  if (remoteHost) {
    params.set('remoteHost', remoteHost);
  }
  return `${cleanBase}/api/media?${params.toString()}`;
}

export function formatFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface TextFilePreviewResponse {
  path: string;
  fileName: string;
  content: string;
  size: number;
  truncated: boolean;
}

export async function fetchTextFilePreview(options: {
  baseUrl: string;
  token: string;
  rawPath: string;
  remoteHost?: string;
}): Promise<TextFilePreviewResponse> {
  const cleanBase = options.baseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams();
  params.set('path', options.rawPath.split('#')[0]);
  if (options.remoteHost) {
    params.set('remoteHost', options.remoteHost);
  }
  const res = await fetch(`${cleanBase}/api/files/preview?${params.toString()}`, {
    headers: { Authorization: `Bearer ${options.token}` },
  });
  const json = (await res.json()) as TextFilePreviewResponse & { error?: string };
  if (!res.ok) {
    throw new Error(
      json.error || tr(`Failed to preview file (HTTP ${res.status})`, `预览文件失败 (HTTP ${res.status})`),
    );
  }
  return json;
}

export interface UploadsCacheStats {
  fileCount: number;
  totalBytes: number;
  retentionDays: number;
}

export async function fetchUploadsStats(
  baseUrl: string,
  token: string,
): Promise<UploadsCacheStats | null> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${cleanBase}/api/uploads/stats`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  return (await res.json()) as UploadsCacheStats;
}

export async function cleanupUploadsCache(
  baseUrl: string,
  token: string,
  maxAgeDays: number,
): Promise<{
  deletedFiles: number;
  freedBytes: number;
  remainingFiles: number;
  remainingBytes: number;
}> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${cleanBase}/api/uploads/cleanup`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ maxAgeDays }),
  });
  const json = (await res.json()) as {
    deletedFiles: number;
    freedBytes: number;
    remainingFiles: number;
    remainingBytes: number;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(
      json.error || tr(`Cleanup failed (HTTP ${res.status})`, `清理失败 (HTTP ${res.status})`),
    );
  }
  return json;
}

export interface UploadAttachmentOptions {
  baseUrl: string;
  token: string;
  file: File;
  sessionId: string;
  remoteHost?: string;
}

export async function uploadAttachmentFile(
  options: UploadAttachmentOptions,
): Promise<MessageAttachment> {
  const { baseUrl, token, file, sessionId, remoteHost } = options;
  if (file.size <= 0) {
    throw new Error(tr('Cannot upload an empty file', '不能上传空文件'));
  }

  const visionImg = isImageFile(file);
  const maxBytes = visionImg ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES;
  if (file.size > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(
      tr(
        `${file.name} exceeds the size limit (max ${limitMb} MB)`,
        `${file.name} 超过大小上限（最大 ${limitMb} MB）`,
      ),
    );
  }

  const cleanBase = baseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams();
  params.set('filename', file.name || 'attachment.bin');
  params.set('sessionId', sessionId);
  if (remoteHost) {
    params.set('remoteHost', remoteHost);
  }

  const res = await fetch(`${cleanBase}/api/uploads?${params.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': file.type || 'application/octet-stream',
    },
    body: file,
  });

  if (!res.ok) {
    let errMsg = tr(`Upload failed (HTTP ${res.status})`, `上传失败 (HTTP ${res.status})`);
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) errMsg = data.error;
    } catch {
      // ignore
    }
    throw new Error(errMsg);
  }

  const data = (await res.json()) as { attachment: MessageAttachment };
  return data.attachment;
}
