import crypto from 'node:crypto';
import type http from 'node:http';

export const AUTH_COOKIE_NAME = 'deskpilot_auth';

/**
 * Constant-time token comparison using SHA-256 digests so token length is never leaked.
 */
export function timingSafeTokenEqual(candidate: string, expected: string): boolean {
  if (typeof candidate !== 'string' || !candidate || !expected) return false;
  const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

interface FailureBucket {
  failures: number[];
  lockedUntil: number;
}

/**
 * In-memory per-IP authentication failure rate limiter to block brute-force attempts
 * over public tunnels while never affecting legitimate authenticated traffic.
 */
export class AuthRateLimiter {
  private readonly buckets = new Map<string, FailureBucket>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly lockMs: number;
  private readonly nowFn: () => number;

  constructor(options?: {
    maxFailures?: number;
    windowMs?: number;
    lockMs?: number;
    nowFn?: () => number;
  }) {
    this.maxFailures = options?.maxFailures ?? 12;
    this.windowMs = options?.windowMs ?? 5 * 60_000;
    this.lockMs = options?.lockMs ?? 5 * 60_000;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  checkBlocked(clientIp: string): { blocked: boolean; retryAfterSec: number } {
    const key = clientIp || 'unknown';
    const bucket = this.buckets.get(key);
    if (!bucket) return { blocked: false, retryAfterSec: 0 };
    const now = this.nowFn();
    if (bucket.lockedUntil > now) {
      return {
        blocked: true,
        retryAfterSec: Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000)),
      };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  recordFailure(clientIp: string): { blocked: boolean; retryAfterSec: number } {
    const key = clientIp || 'unknown';
    const now = this.nowFn();
    const cutoff = now - this.windowMs;
    const bucket = this.buckets.get(key) || { failures: [], lockedUntil: 0 };
    bucket.failures = bucket.failures.filter((ts) => ts > cutoff);
    bucket.failures.push(now);
    if (bucket.failures.length >= this.maxFailures) {
      bucket.lockedUntil = now + this.lockMs;
      bucket.failures = [];
      this.buckets.set(key, bucket);
      return { blocked: true, retryAfterSec: Math.ceil(this.lockMs / 1000) };
    }
    this.buckets.set(key, bucket);
    return { blocked: false, retryAfterSec: 0 };
  }

  recordSuccess(clientIp: string): void {
    const key = clientIp || 'unknown';
    this.buckets.delete(key);
  }
}

export function extractClientIp(req: http.IncomingMessage): string {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(val);
    } catch {
      result[name] = val;
    }
  }
  return result;
}

export function isRequestSecure(req: http.IncomingMessage): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

export function buildAuthCookieHeader(token: string, secure: boolean): string {
  const parts = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=2592000',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function resolveAllowedCorsOrigin(
  originHeader: string | undefined,
  currentBaseUrl: string,
): string | null {
  if (!originHeader) return null;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return null;
  }

  // Always allow same origin as the current bridge/tunnel base URL
  try {
    const baseOrigin = new URL(currentBaseUrl).origin;
    if (parsed.origin === baseOrigin) return parsed.origin;
  } catch {
    // ignore
  }

  // Allow localhost / LAN / Tailscale dev origins
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^10\.\d+\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host) ||
    /^100\.\d+\.\d+\.\d+$/.test(host)
  ) {
    return parsed.origin;
  }

  return null;
}
