/**
 * The local demo environment (#10) through the real APIs: `supabase/seed.sql` + `pnpm demo:setup`
 * give 20 demo accounts that really sign in through Supabase Auth, and an anonymous spectator's
 * `get_race_snapshot` shows exactly the 15 public runners — never the 5 private ones. Needs the
 * full local stack (`pnpm db:start`). Synthetic data only; the positions uploaded here are
 * deleted afterwards. IDs are repeated here on purpose (nothing imports from tools/).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
// This file sends the local service-role key: never to anything but this machine.
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(stack.API_URL)) {
  throw new Error(`Refusing to run against a non-local Supabase: ${stack.API_URL}`);
}
const pool = new pg.Pool({ connectionString: stack.DB_URL, max: 3 });

const RACE = 'd0000000-0000-4000-8000-000000000002';
const nn = (n: number) => String(n).padStart(2, '0');
const runner = (n: number) => ({
  n,
  participant: `d1000000-0000-4000-8000-0000000000${nn(n)}`,
  device: `d2000000-0000-4000-8000-0000000000${nn(n)}`,
  user: `d3000000-0000-4000-8000-0000000000${nn(n)}`,
  email: `runner-${nn(n)}@demo.track.test`,
  password: `local-demo-runner-${nn(n)}`,
});
const RUNNERS = Array.from({ length: 20 }, (_, i) => runner(i + 1));
const PUBLIC = RUNNERS.slice(0, 15);
const PRIVATE = RUNNERS.slice(15);

const runSetup = (env: NodeJS.ProcessEnv = process.env) =>
  execFileSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings=ExperimentalWarning',
      'tools/simulator/src/demo-setup.ts',
    ],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env },
  );

/**
 * Removes only the given positions. A participant whose current position was one of them gets
 * its newest remaining position back (e.g. one sent by a running simulator), so other processes'
 * data is never lost or hidden.
 */
async function removePositions(eventIds: string[]): Promise<void> {
  if (eventIds.length === 0) return;
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query<{ participant_id: string }>(
      'delete from public.latest_positions where event_id = any($1) returning participant_id',
      [eventIds],
    );
    await client.query('delete from public.position_events where event_id = any($1)', [eventIds]);
    await client.query(
      `insert into public.latest_positions (
         participant_id, race_id, device_id, source_type, event_id, recorded_at, received_at,
         lat, lon, accuracy_m, altitude_m, speed_mps, heading_deg)
       select distinct on (participant_id)
         participant_id, race_id, device_id, source_type, event_id, recorded_at, received_at,
         lat, lon, accuracy_m, altitude_m, speed_mps, heading_deg
       from public.position_events
       where participant_id = any($1)
       order by participant_id, recorded_at desc, received_at desc, id desc
       on conflict (participant_id) do nothing`,
      [rows.map((r) => r.participant_id)],
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

/** Uploads one synthetic position for a demo runner through ingest; returns its event_id. */
async function upload(r: (typeof RUNNERS)[number], token: string, ageMs: number): Promise<string> {
  const event_id = randomUUID();
  const response = await fetch(`${stack.API_URL}/functions/v1/ingest`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Track-Device-Id': r.device,
    },
    body: JSON.stringify({
      events: [
        {
          contract_version: 1,
          event_id,
          source_type: 'simulator',
          recorded_at: new Date(Date.now() - ageMs).toISOString(),
          lat: 59.33 + r.n / 10_000,
          lon: 18.06,
        },
      ],
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { results: { status: string }[] };
  expect(body.results[0]!.status).toBe('accepted');
  return event_id;
}

// The test's positions are 5 minutes old, so a simulator running at the same time (newer
// positions) keeps its runners' current positions while this file runs.
const TEST_POSITION_AGE_MS = 5 * 60_000;

async function signIn(email: string, password: string): Promise<string> {
  const response = await fetch(`${stack.API_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: stack.ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
}

async function snapshot(token: string): Promise<string[]> {
  const response = await fetch(`${stack.API_URL}/rest/v1/rpc/get_race_snapshot`, {
    method: 'POST',
    headers: {
      apikey: stack.ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ target_race_id: RACE }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { participant_id: string }[]).map((r) => r.participant_id);
}

/** Demo state as stored in the database. */
async function state() {
  const { rows } = await pool.query<{
    participants: number;
    public: number;
    private: number;
    claimed_correctly: number;
    devices: number;
    accounts: number;
  }>(
    `select
       (select count(*)::int from public.participants where race_id = $1) as participants,
       (select count(*)::int from public.participants where race_id = $1 and visibility = 'public') as public,
       (select count(*)::int from public.participants where race_id = $1 and visibility = 'private') as private,
       (select count(*)::int from public.participants p join auth.users u on u.id = p.user_id
         where p.race_id = $1
           and u.email = format('runner-%s@demo.track.test', right(p.id::text, 2))
           and right(u.id::text, 2) = right(p.id::text, 2)) as claimed_correctly,
       (select count(*)::int from public.devices d join public.participants p on p.id = d.participant_id
         where p.race_id = $1 and d.source_type = 'simulator' and d.revoked_at is null
           and right(d.id::text, 2) = right(p.id::text, 2)) as devices,
       (select count(*)::int from auth.users where email like '%@demo.track.test') as accounts`,
    [RACE],
  );
  return rows[0];
}

const EXPECTED_STATE = {
  participants: 20,
  public: 15,
  private: 5,
  claimed_correctly: 20,
  devices: 20,
  accounts: 20,
};

const uploadedEvents: string[] = [];
const otherEvents: string[] = [];
const anonymousUsers: string[] = [];
const tokens = new Map<number, string>();

beforeAll(() => {
  runSetup();
});

afterAll(async () => {
  await removePositions([...uploadedEvents, ...otherEvents]);
  for (const id of anonymousUsers) {
    await fetch(`${stack.API_URL}/auth/v1/admin/users/${id}`, {
      method: 'DELETE',
      headers: {
        apikey: stack.SERVICE_ROLE_KEY,
        Authorization: `Bearer ${stack.SERVICE_ROLE_KEY}`,
      },
    });
  }
  await pool.end();
});

describe('demo setup', () => {
  it('produces the expected state: 20 claimed entries (15 public, 5 private), 20 devices', async () => {
    expect(await state()).toEqual(EXPECTED_STATE);
    const { rows } = await pool.query<{ live: boolean }>(
      'select private.race_is_live($1) as live',
      [RACE],
    );
    expect(rows[0]!.live).toBe(true);
  });

  it('refuses to run when the configuration points the stack at a hosted project', async () => {
    const before = await pool.query('select starts_at from public.races where id = $1', [RACE]);
    // `supabase status` then reports this URL (with the local key): setup must send nothing.
    const env = { ...process.env, SUPABASE_API_EXTERNAL_URL: 'https://abcdefgh.supabase.co' };
    let stderr = '';
    try {
      runSetup(env);
    } catch (error) {
      stderr = String((error as { stderr?: string }).stderr);
    }
    expect(stderr).toMatch(/Refusing to run against a non-local Supabase/);
    const after = await pool.query('select starts_at from public.races where id = $1', [RACE]);
    expect(after.rows).toEqual(before.rows);
  });

  it('is idempotent: re-running the seed and the setup creates no duplicates', async () => {
    await pool.query(readFileSync(join(repoRoot, 'supabase/seed.sql'), 'utf8'));
    expect(runSetup()).toContain('0 created, 0 entries claimed now');
    expect(await state()).toEqual(EXPECTED_STATE);
  });
});

describe('demo accounts', () => {
  it('all 20 sign in through Supabase Auth with their documented password', async () => {
    for (const r of RUNNERS) tokens.set(r.n, await signIn(r.email, r.password));
    expect(tokens.size).toBe(20);
  });

  it('reject a wrong password', async () => {
    const response = await fetch(`${stack.API_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: stack.ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: RUNNERS[0]!.email, password: 'wrong-password' }),
    });
    expect(response.status).toBe(400);
  });

  it('each uploads a position for its own device through ingest', async () => {
    for (const r of RUNNERS) {
      uploadedEvents.push(await upload(r, tokens.get(r.n)!, TEST_POSITION_AGE_MS));
    }
  });
});

describe('privacy through get_race_snapshot', () => {
  it('a real anonymous spectator sees all 15 public runners and none of the 5 private', async () => {
    const response = await fetch(`${stack.API_URL}/auth/v1/signup`, {
      method: 'POST',
      headers: { apikey: stack.ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);
    const session = (await response.json()) as {
      access_token: string;
      user: { id: string; is_anonymous: boolean };
    };
    anonymousUsers.push(session.user.id);
    expect(session.user.is_anonymous).toBe(true);

    const visible = await snapshot(session.access_token);
    expect([...visible].sort()).toEqual(PUBLIC.map((r) => r.participant).sort());
    for (const r of PRIVATE) expect(visible).not.toContain(r.participant);
  });

  it('the anon key alone cannot call the snapshot or read position tables', async () => {
    const rpc = await fetch(`${stack.API_URL}/rest/v1/rpc/get_race_snapshot`, {
      method: 'POST',
      headers: {
        apikey: stack.ANON_KEY,
        Authorization: `Bearer ${stack.ANON_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ target_race_id: RACE }),
    });
    expect(rpc.ok).toBe(false);
    for (const table of ['latest_positions', 'position_events']) {
      const read = await fetch(`${stack.API_URL}/rest/v1/${table}?select=participant_id`, {
        headers: { apikey: stack.ANON_KEY, Authorization: `Bearer ${tokens.get(16)!}` },
      });
      const rows = read.ok ? ((await read.json()) as unknown[]) : [];
      expect(rows).toEqual([]);
    }
  });

  it('a private runner sees their own position, plus the public runners, but no other private one', async () => {
    for (const owner of PRIVATE) {
      const visible = await snapshot(tokens.get(owner.n)!);
      expect([...visible].sort()).toEqual(
        [...PUBLIC.map((r) => r.participant), owner.participant].sort(),
      );
    }
  });

  it('a public runner sees only the public runners', async () => {
    const visible = await snapshot(tokens.get(1)!);
    expect([...visible].sort()).toEqual(PUBLIC.map((r) => r.participant).sort());
  });
});

describe('cleanup isolation', () => {
  it('removes only the test positions and restores positions sent by other processes', async () => {
    const [r3, r4] = [RUNNERS[2]!, RUNNERS[3]!];
    // Stand-in for another process (e.g. a simulator): an older position for runner 3.
    const other = await upload(r3, tokens.get(3)!, 60_000);
    otherEvents.push(other);
    // The test's own positions, newest for both runners (newer than any earlier simulator run).
    const mine = [await upload(r3, tokens.get(3)!, 0), await upload(r4, tokens.get(4)!, 0)];
    uploadedEvents.push(...mine);

    const latestOf = async () =>
      (
        await pool.query<{ participant_id: string; latest: string | null; newest: string | null }>(
          `select p.id as participant_id,
                  (select event_id::text from public.latest_positions l
                    where l.participant_id = p.id) as latest,
                  (select event_id::text from public.position_events e where e.participant_id = p.id
                    order by recorded_at desc, received_at desc, id desc limit 1) as newest
             from public.participants p where p.id = any($1) order by p.id`,
          [[r3.participant, r4.participant]],
        )
      ).rows;
    // Precondition: the test's positions are the current ones, so the cleanup has to restore.
    expect((await latestOf()).map((r) => r.latest)).toEqual(mine);

    await removePositions(uploadedEvents);

    const events = await pool.query<{ event_id: string }>(
      'select event_id from public.position_events where event_id = any($1)',
      [[...uploadedEvents, other]],
    );
    expect(events.rows.map((r) => r.event_id)).toEqual([other]);
    // Each runner's current position is now its newest remaining one: `other` (or a newer
    // position from another process) for runner 3; for runner 4 whatever else it has, or none.
    for (const row of await latestOf()) expect(row.latest).toBe(row.newest);
    expect((await latestOf())[0]!.latest).not.toBeNull();
  });
});
