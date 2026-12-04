/**
 * The tracking-client HTTP transport (#45) with the real Uploader and queue against the local
 * `ingest` function: a lost response followed by a retry stores every position exactly once.
 * Needs the full local stack (`pnpm db:start`). Synthetic data only; everything created here is
 * deleted afterwards.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PositionEvent } from '@track/shared';
import {
  createHttpTransport,
  InMemoryPositionQueue,
  InMemoryRejectedEventStore,
  Uploader,
} from '@track/tracking-client';
import type { FetchLike } from '@track/tracking-client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = JSON.parse(
  execFileSync(join(repoRoot, 'node_modules/.bin/supabase'), ['status', '-o', 'json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }),
) as { API_URL: string; DB_URL: string; ANON_KEY: string; SERVICE_ROLE_KEY: string };
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(stack.API_URL)) {
  throw new Error(`Refusing to run against a non-local Supabase: ${stack.API_URL}`);
}
const pool = new pg.Pool({ connectionString: stack.DB_URL, max: 3 });
const admin = {
  apikey: stack.SERVICE_ROLE_KEY,
  Authorization: `Bearer ${stack.SERVICE_ROLE_KEY}`,
  'Content-Type': 'application/json',
};

const ids = {
  organization: randomUUID(),
  race: randomUUID(),
  participant: randomUUID(),
  device: randomUUID(),
  user: '',
};
let token = '';

/** Platform fetch, adapted to the transport's FetchLike (Node's fetch is structurally the same). */
const realFetch: FetchLike = (url, init) => fetch(url, init as RequestInit);

const events = (n: number): PositionEvent[] =>
  Array.from({ length: n }, (_, i) => ({
    contract_version: 1,
    event_id: randomUUID(),
    source_type: 'simulator',
    recorded_at: new Date(Date.now() - 60_000 + i * 1_000).toISOString(),
    lat: 59.33 + i / 10_000,
    lon: 18.06,
  }));

async function storedCount(eventIds: string[]): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    'select count(*)::int as n from public.position_events where participant_id = $1 and event_id = any($2)',
    [ids.participant, eventIds],
  );
  return rows[0]!.n;
}

function uploader(
  queue: InMemoryPositionQueue,
  fetchImpl: FetchLike,
  accessToken = token,
  apiKey?: string,
) {
  return new Uploader({
    queue,
    rejectedStore: new InMemoryRejectedEventStore(),
    transport: createHttpTransport({
      supabaseUrl: stack.API_URL,
      deviceId: ids.device,
      getAccessToken: async () => accessToken,
      ...(apiKey === undefined ? {} : { apiKey }),
      fetch: fetchImpl,
    }),
    random: () => 1,
  });
}

beforeAll(async () => {
  const email = `transport-${randomUUID()}@example.test`;
  const password = `Synthetic-${randomUUID()}`;
  const created = (await (
    await fetch(`${stack.API_URL}/auth/v1/admin/users`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ email, password, email_confirm: true }),
    })
  ).json()) as { id: string };
  ids.user = created.id;
  token = (
    (await (
      await fetch(`${stack.API_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: stack.ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
    ).json()) as { access_token: string }
  ).access_token;

  await pool.query('insert into public.organizations (id, name) values ($1, $2)', [
    ids.organization,
    'Transport integration organizer',
  ]);
  await pool.query(
    `insert into public.races (id, organization_id, name, starts_at, ends_at, timezone)
     values ($1, $2, 'Transport race', now() - interval '1 hour', now() + interval '3 hours', 'UTC')`,
    [ids.race, ids.organization],
  );
  await pool.query(
    `insert into public.participants (id, race_id, bib, display_name, user_id)
     values ($1, $2, '1', 'Transport test runner', $3)`,
    [ids.participant, ids.race, ids.user],
  );
  await pool.query(
    `insert into public.devices (id, participant_id, source_type) values ($1, $2, 'simulator')`,
    [ids.device, ids.participant],
  );
});

afterAll(async () => {
  await pool.query('delete from public.organizations where id = $1', [ids.organization]);
  if (ids.user) {
    await fetch(`${stack.API_URL}/auth/v1/admin/users/${ids.user}`, {
      method: 'DELETE',
      headers: admin,
    });
  }
  await pool.end();
});

describe('HTTP transport against the local ingest function', () => {
  it('uploads a batch and empties the queue', async () => {
    const batch = events(5);
    const queue = new InMemoryPositionQueue();
    await queue.enqueue(batch);
    const up = uploader(queue, realFetch);
    expect(await up.flush()).toEqual({ outcome: 'drained', acknowledged: 5, rejected: 0 });
    expect(await queue.size()).toBe(0);
    expect(await storedCount(batch.map((e) => e.event_id))).toBe(5);
    await up.stop();
  });

  it('also works with the client-safe key as apikey (as hosted projects expect)', async () => {
    const batch = events(3);
    const queue = new InMemoryPositionQueue();
    await queue.enqueue(batch);
    const up = uploader(queue, realFetch, token, stack.ANON_KEY);
    expect(await up.flush()).toEqual({ outcome: 'drained', acknowledged: 3, rejected: 0 });
    expect(await storedCount(batch.map((e) => e.event_id))).toBe(3);
    await up.stop();
  });

  it('a lost response followed by a retry stores nothing twice', async () => {
    const batch = events(20);
    const queue = new InMemoryPositionQueue();
    await queue.enqueue(batch);
    let lose = true;
    const lossyFetch: FetchLike = async (url, init) => {
      const response = await realFetch(url, init);
      if (lose) {
        lose = false;
        await response.text(); // the server has answered (and stored) ...
        throw new TypeError('connection reset'); // ... but the answer never reaches the device
      }
      return response;
    };
    const up = uploader(queue, lossyFetch);

    expect((await up.flush()).outcome).toBe('retry_scheduled');
    expect(await queue.size()).toBe(20); // nothing acknowledged without an answer
    expect(await storedCount(batch.map((e) => e.event_id))).toBe(20); // but the server has them

    // Retry now instead of waiting for the backoff timer.
    expect(await up.connectivityRestored()).toEqual({
      outcome: 'drained',
      acknowledged: 20,
      rejected: 0,
    });
    expect(await queue.size()).toBe(0);
    expect(await storedCount(batch.map((e) => e.event_id))).toBe(20);
    const { rows } = await pool.query<{ n: number }>(
      'select count(*)::int as n from public.position_events where participant_id = $1',
      [ids.participant],
    );
    expect(rows[0]!.n).toBe(28); // 5 + 3 from the tests above + 20, no duplicates
    await up.stop();
  });

  it('an invalid token pauses the uploader as unauthorized and keeps the events', async () => {
    const queue = new InMemoryPositionQueue();
    await queue.enqueue(events(2));
    const up = uploader(queue, realFetch, 'not-a-valid-jwt');
    expect((await up.flush()).outcome).toBe('unauthorized');
    expect(up.status().state).toBe('paused_unauthorized');
    expect(await queue.size()).toBe(2);
    await up.stop();
  });
});
