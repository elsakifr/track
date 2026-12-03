/**
 * Security-focused tests of the ingest Edge Function's request handling (handler.ts), with fake
 * dependencies instead of the Auth service and database. Runs in `pnpm check`. The full function
 * is tested over HTTP in src/http.
 */
import { describe, expect, it } from 'vitest';

import { handleIngest } from '../../../../supabase/functions/ingest/handler.ts';
import type {
  AuthOutcome,
  IngestDependencies,
} from '../../../../supabase/functions/ingest/handler.ts';

const VERIFIED_USER = '11111111-1111-4111-8111-111111111111';
const CLIENT_CLAIMED_USER = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';
const SECRET = 'service-role-secret-do-not-leak';

const event = (overrides: Record<string, unknown> = {}) => ({
  contract_version: 1,
  event_id: '44444444-4444-4444-8444-444444444444',
  source_type: 'simulator',
  recorded_at: '2026-12-03T10:00:00Z',
  lat: 59.27318264,
  lon: 18.05,
  ...overrides,
});

function setup(overrides: Partial<IngestDependencies> = {}) {
  const calls: Parameters<IngestDependencies['ingest']>[0][] = [];
  const logs: Record<string, unknown>[] = [];
  const deps: IngestDependencies = {
    verifyUser: async (): Promise<AuthOutcome> => ({ ok: true, userId: VERIFIED_USER }),
    ingest: async (args) => {
      calls.push(args);
      return {
        results: args.events.map(({ index }) => ({ index, status: 'accepted' })),
      };
    },
    log: (entry) => logs.push(entry),
    now: () => new Date('2026-12-03T10:00:05Z'),
    ...overrides,
  };
  return { deps, calls, logs };
}

const request = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://localhost/ingest', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer user-token',
      'Content-Type': 'application/json',
      'X-Track-Device-Id': DEVICE,
      ...headers,
    },
    body: JSON.stringify(body),
  });

describe('identity', () => {
  it('passes only the verified user ID to the database, whatever the client claims', async () => {
    const { deps, calls } = setup();
    const response = await handleIngest(
      request(
        { events: [event(), event({ user_id: CLIENT_CLAIMED_USER, sub: CLIENT_CLAIMED_USER })] },
        { 'X-User-Id': CLIENT_CLAIMED_USER, 'X-Supabase-User': CLIENT_CLAIMED_USER },
      ),
      deps,
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.userId).toBe(VERIFIED_USER);
    expect(JSON.stringify(calls)).not.toContain(CLIENT_CLAIMED_USER);
    // The event carrying identity fields fails the strict contract and is never stored.
    expect(calls[0]!.events.map((e) => e.index)).toEqual([0]);
  });

  it('passes the token only to verifyUser', async () => {
    const seen: string[] = [];
    const { deps, calls } = setup({
      verifyUser: async (token) => {
        seen.push(token);
        return { ok: true, userId: VERIFIED_USER };
      },
    });
    await handleIngest(request({ events: [event()] }), deps);
    expect(seen).toEqual(['user-token']);
    expect(JSON.stringify(calls)).not.toContain('user-token');
  });
});

describe('failures never leak details', () => {
  it('turns an exception while verifying the user into a generic 500', async () => {
    const { deps, logs } = setup({
      verifyUser: async () => {
        throw new Error(`unexpected answer containing ${SECRET}`);
      },
    });
    const response = await handleIngest(request({ events: [event()] }), deps);
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({
      error: { code: 'internal', message: 'The request could not be processed; retry later.' },
    });
    expect(text + JSON.stringify(logs)).not.toContain(SECRET);
  });

  it('turns a database failure into a generic 500 without its message', async () => {
    const { deps, logs } = setup({
      ingest: async () => {
        throw new Error(`connection postgresql://service_role:${SECRET}@db failed`);
      },
    });
    const response = await handleIngest(request({ events: [event()] }), deps);
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(text + JSON.stringify(logs)).not.toContain(SECRET);
    expect(text + JSON.stringify(logs)).not.toContain('59.27318264');
  });

  it('answers 500 when the Auth service is unavailable', async () => {
    const { deps } = setup({ verifyUser: async () => ({ ok: false, reason: 'unavailable' }) });
    expect((await handleIngest(request({ events: [event()] }), deps)).status).toBe(500);
  });

  it('never sends a response that misses an index; answers 500 instead', async () => {
    const { deps } = setup({ ingest: async () => ({ results: [] }) });
    const response = await handleIngest(request({ events: [event()] }), deps);
    expect(response.status).toBe(500);
  });

  it('still answers when logging itself fails', async () => {
    const { deps } = setup({
      ingest: async () => {
        throw new Error('db down');
      },
      log: () => {
        throw new Error('log sink down');
      },
    });
    expect((await handleIngest(request({ events: [event()] }), deps)).status).toBe(500);
  });
});

describe('rate limits', () => {
  it.each([
    [0.2, '1'],
    [17, '17'],
    [500, '60'],
  ])('clamps retry_after_seconds %s to Retry-After %s', async (seconds, header) => {
    const { deps } = setup({
      ingest: async () => ({ error: 'rate_limited', retry_after_seconds: seconds }),
    });
    const response = await handleIngest(request({ events: [event()] }), deps);
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe(header);
  });
});
