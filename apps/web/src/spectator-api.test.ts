import { describe, expect, it } from 'vitest';

import { createSpectatorApi, REFRESH_MARGIN_MS, SnapshotError } from './spectator-api';
import type { ApiFetch, KeyValueStorage } from './spectator-api';

const URL_ = 'http://127.0.0.1:54321';
const RACE = 'd0000000-0000-4000-8000-000000000002';
const ROWS = [
  {
    participant_id: 'd1000000-0000-4000-8000-000000000001',
    recorded_at: '2026-12-04T12:00:00Z',
    lat: 59.33,
    lon: 18.06,
    accuracy_m: 5,
  },
];

/** Fake Auth + PostgREST. Tokens are numbered; `refused` tokens get 401 from the RPC. */
function fakeServer() {
  const calls: { path: string; token?: string; body: unknown }[] = [];
  const refused = new Set<string>();
  let n = 0;
  let refreshWorks = true;
  let rpcStatus = 200;
  const json = (status: number, body: unknown) => ({ status, json: async () => body });
  const fetch: ApiFetch = async (url, init) => {
    const path = url.slice(URL_.length);
    const token = init.headers.Authorization?.replace('Bearer ', '');
    calls.push({ path, ...(token ? { token } : {}), body: JSON.parse(init.body) as unknown });
    expect(init.headers.apikey).toBe('anon-key');
    if (path.startsWith('/auth/v1/')) {
      if (path.includes('refresh_token') && !refreshWorks) return json(400, {});
      n += 1;
      return json(200, { access_token: `t${n}`, refresh_token: `r${n}`, expires_in: 3600 });
    }
    if (refused.has(token!)) return json(401, { message: 'JWT expired' });
    return json(rpcStatus, rpcStatus === 200 ? ROWS : { message: 'error' });
  };
  return {
    fetch,
    calls,
    refuse: (t: string) => refused.add(t),
    setRefreshWorks: (v: boolean) => (refreshWorks = v),
    setRpcStatus: (s: number) => (rpcStatus = s),
  };
}

function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

describe('spectator API', () => {
  it('calls get_race_snapshot with an anonymous session and returns the rows as given', async () => {
    const server = fakeServer();
    const api = createSpectatorApi({ supabaseUrl: URL_, anonKey: 'anon-key', fetch: server.fetch });
    expect(await api.getSnapshot(RACE)).toEqual(ROWS);
    expect(server.calls.map((c) => c.path)).toEqual([
      '/auth/v1/signup',
      '/rest/v1/rpc/get_race_snapshot',
    ]);
    expect(server.calls[1]).toMatchObject({ token: 't1', body: { target_race_id: RACE } });
  });

  it('reuses the session: one anonymous sign-in for many snapshots', async () => {
    const server = fakeServer();
    const api = createSpectatorApi({ supabaseUrl: URL_, anonKey: 'anon-key', fetch: server.fetch });
    for (let i = 0; i < 10; i++) await api.getSnapshot(RACE);
    expect(api.signInCount()).toBe(1);
    expect(server.calls.filter((c) => c.path.startsWith('/auth')).length).toBe(1);
  });

  it('reuses a stored session across page loads', async () => {
    const server = fakeServer();
    const storage = memoryStorage();
    const first = createSpectatorApi({
      supabaseUrl: URL_,
      anonKey: 'anon-key',
      fetch: server.fetch,
      storage,
    });
    await first.getSnapshot(RACE);
    const second = createSpectatorApi({
      supabaseUrl: URL_,
      anonKey: 'anon-key',
      fetch: server.fetch,
      storage,
    });
    await second.getSnapshot(RACE);
    expect(second.signInCount()).toBe(0);
    expect(server.calls.at(-1)!.token).toBe('t1');
  });

  it('refreshes the token shortly before it expires', async () => {
    const server = fakeServer();
    let clock = 0;
    const api = createSpectatorApi({
      supabaseUrl: URL_,
      anonKey: 'anon-key',
      fetch: server.fetch,
      now: () => clock,
    });
    await api.getSnapshot(RACE);
    clock = 3_600_000 - REFRESH_MARGIN_MS + 1;
    await api.getSnapshot(RACE);
    expect(server.calls.map((c) => c.path)).toContain('/auth/v1/token?grant_type=refresh_token');
    expect(server.calls.at(-1)!.token).toBe('t2');
    expect(api.signInCount()).toBe(1);
  });

  it('renews a refused session once and retries (e.g. after a database reset)', async () => {
    const server = fakeServer();
    const api = createSpectatorApi({ supabaseUrl: URL_, anonKey: 'anon-key', fetch: server.fetch });
    await api.getSnapshot(RACE);
    server.refuse('t1');
    server.setRefreshWorks(false); // the anonymous user no longer exists
    expect(await api.getSnapshot(RACE)).toEqual(ROWS);
    expect(api.signInCount()).toBe(2);
    expect(server.calls.at(-1)!.token).toBe('t2');
  });

  it('throws when the renewed session is refused too, instead of looping', async () => {
    const server = fakeServer();
    const api = createSpectatorApi({ supabaseUrl: URL_, anonKey: 'anon-key', fetch: server.fetch });
    await api.getSnapshot(RACE);
    server.refuse('t1');
    server.refuse('t2');
    await expect(api.getSnapshot(RACE)).rejects.toThrow(SnapshotError);
    expect(server.calls.filter((c) => c.path.includes('rpc')).length).toBe(3);
  });

  it('one sign-in for concurrent callers; aborting a poll never cancels the sign-in', async () => {
    const server = fakeServer();
    const signals: (AbortSignal | undefined)[] = [];
    const api = createSpectatorApi({
      supabaseUrl: URL_,
      anonKey: 'anon-key',
      fetch: (url, init) => {
        if (url.includes('/auth/')) signals.push(init.signal);
        return server.fetch(url, init);
      },
    });
    const poll = new AbortController();
    const first = api.getSnapshot(RACE, poll.signal);
    poll.abort(); // e.g. React StrictMode unmounting the first map
    const second = api.getSnapshot(RACE);
    await Promise.allSettled([first, second]);
    expect(await second).toEqual(ROWS);
    expect(api.signInCount()).toBe(1);
    expect(signals.every((s) => s !== poll.signal)).toBe(true);
  });

  it('the Auth deadline covers the body: headers received but a body that never finishes', async () => {
    const server = fakeServer();
    let stall = true;
    const api = createSpectatorApi({
      supabaseUrl: URL_,
      anonKey: 'anon-key',
      authTimeoutMs: 50,
      fetch: async (url, init) => {
        if (stall && url.includes('/auth/')) {
          return { status: 200, json: () => new Promise<unknown>(() => {}) }; // never finishes
        }
        return server.fetch(url, init);
      },
    });
    const started = Date.now();
    await expect(api.getSnapshot(RACE)).rejects.toThrow(/No answer within 50 ms/);
    expect(Date.now() - started).toBeLessThan(1_000);
    // The failed sign-in does not block later attempts.
    stall = false;
    expect(await api.getSnapshot(RACE)).toEqual(ROWS);
  });

  it('throws on a server error or an unexpected answer', async () => {
    const server = fakeServer();
    const api = createSpectatorApi({ supabaseUrl: URL_, anonKey: 'anon-key', fetch: server.fetch });
    server.setRpcStatus(500);
    await expect(api.getSnapshot(RACE)).rejects.toThrow(/HTTP 500/);
  });
});
