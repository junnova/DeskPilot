import { describe, expect, it } from 'vitest';
import {
  AuthRateLimiter,
  buildAuthCookieHeader,
  JumpTicketStore,
  parseCookies,
  resolveAllowedCorsOrigin,
  timingSafeTokenEqual,
} from '../security.js';

describe('security primitives', () => {
  it('compares tokens safely regardless of length', () => {
    expect(timingSafeTokenEqual('secret-token-123', 'secret-token-123')).toBe(true);
    expect(timingSafeTokenEqual('secret-token-123', 'secret-token-124')).toBe(false);
    expect(timingSafeTokenEqual('short', 'much-longer-token')).toBe(false);
    expect(timingSafeTokenEqual('', 'token')).toBe(false);
  });

  it('issues single-use jump tickets that expire after TTL', () => {
    let now = 1_000_000;
    const store = new JumpTicketStore({ defaultTtlMs: 60_000, nowFn: () => now });

    const issued = store.issue({ sessionKey: 'codex:abc' });
    expect(issued.ticket.length).toBeGreaterThan(16);

    // First redemption succeeds
    const redeemed = store.redeem(issued.ticket);
    expect(redeemed?.sessionKey).toBe('codex:abc');

    // Second redemption fails (one-time use)
    expect(store.redeem(issued.ticket)).toBeNull();

    // Expired ticket fails
    const expiring = store.issue({ sessionKey: 'claude:xyz', ttlMs: 5_000 });
    now += 6_000;
    expect(store.redeem(expiring.ticket)).toBeNull();
  });

  it('rate-limits repeated auth failures and unlocks after window', () => {
    let now = 10_000;
    const limiter = new AuthRateLimiter({
      maxFailures: 3,
      windowMs: 60_000,
      lockMs: 30_000,
      nowFn: () => now,
    });

    expect(limiter.recordFailure('1.2.3.4').blocked).toBe(false);
    expect(limiter.recordFailure('1.2.3.4').blocked).toBe(false);
    const third = limiter.recordFailure('1.2.3.4');
    expect(third.blocked).toBe(true);
    expect(limiter.checkBlocked('1.2.3.4').blocked).toBe(true);
    expect(limiter.checkBlocked('5.6.7.8').blocked).toBe(false);

    now += 31_000;
    expect(limiter.checkBlocked('1.2.3.4').blocked).toBe(false);
  });

  it('parses cookies, builds HttpOnly auth cookie, and restricts CORS origins', () => {
    const cookies = parseCookies('foo=bar; deskpilot_auth=tok%2B123; theme=dark');
    expect(cookies.deskpilot_auth).toBe('tok+123');

    const header = buildAuthCookieHeader('my-token', true);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Secure');

    expect(resolveAllowedCorsOrigin('https://home.example.com', 'https://home.example.com')).toBe(
      'https://home.example.com',
    );
    expect(resolveAllowedCorsOrigin('http://localhost:5173', 'https://home.example.com')).toBe(
      'http://localhost:5173',
    );
    expect(resolveAllowedCorsOrigin('https://evil.example.org', 'https://home.example.com')).toBeNull();
  });
});
