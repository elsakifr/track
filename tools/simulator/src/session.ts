/**
 * One demo runner's Supabase Auth session (#11): signs in with the runner's local demo account,
 * refreshes the access token shortly before it expires, and signs in again if the refresh token
 * no longer works. Tokens stay in memory and are never printed.
 */
import { assertLocalUrl } from './demo.ts';

type AuthFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    redirect: 'error';
    signal: AbortSignal;
  },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export type SessionOptions = {
  supabaseUrl: string;
  /** The local stack's client-safe anon key. */
  anonKey: string;
  email: string;
  password: string;
  fetch: AuthFetch;
  now?: () => number;
  /** Per Auth request (default 10 s), so signing in can never hang. */
  timeoutMs?: number;
};

/** Refresh when less than this is left of the access token's lifetime. */
export const REFRESH_MARGIN_MS = 60_000;

export type Session = {
  /** A valid access token; signs in or refreshes as needed. Throws if Auth is unreachable. */
  getAccessToken(): Promise<string>;
  /** Forget the current token (e.g. after the server refused it); the next call signs in again. */
  invalidate(): void;
};

type Tokens = { accessToken: string; refreshToken: string; expiresAt: number };

export function createSession(options: SessionOptions): Session {
  assertLocalUrl(options.supabaseUrl);
  const base = options.supabaseUrl.replace(/\/+$/, '');
  const now = options.now ?? Date.now;
  let tokens: Tokens | null = null;
  let pending: Promise<string> | null = null;

  const grant = async (
    type: 'password' | 'refresh_token',
    body: object,
  ): Promise<Tokens | null> => {
    const response = await options.fetch(`${base}/auth/v1/token?grant_type=${type}`, {
      method: 'POST',
      headers: { apikey: options.anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (response.status === 400 || response.status === 401) return null; // refused
    if (response.status !== 200) throw new Error(`Auth answered HTTP ${response.status}.`);
    const data = (await response.json()) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
    };
    if (
      typeof data.access_token !== 'string' ||
      typeof data.refresh_token !== 'string' ||
      typeof data.expires_in !== 'number'
    ) {
      throw new Error('Auth answered with an unexpected body.');
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: now() + data.expires_in * 1000,
    };
  };

  const renew = async (): Promise<string> => {
    let next: Tokens | null = null;
    if (tokens) next = await grant('refresh_token', { refresh_token: tokens.refreshToken });
    next ??= await grant('password', { email: options.email, password: options.password });
    if (!next) throw new Error('The demo account was refused; run `pnpm demo:setup`.');
    tokens = next;
    return next.accessToken;
  };

  return {
    async getAccessToken() {
      if (tokens && tokens.expiresAt - now() > REFRESH_MARGIN_MS) return tokens.accessToken;
      // One renewal at a time, even if several callers ask at once.
      pending ??= renew().finally(() => {
        pending = null;
      });
      return pending;
    },
    invalidate() {
      if (tokens) tokens = { ...tokens, expiresAt: 0 };
    },
  };
}
