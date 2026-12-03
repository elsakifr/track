/**
 * HTTP integration tests for the Edge Function `ingest` (#9), through the local gateway exactly
 * as a client calls it. Needs the full local stack (`pnpm db:start`). Synthetic data only;
 * every user, race and position created here is deleted afterwards.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseIngestResponse } from '@track/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** Local stack URLs and demo keys (never real credentials). */
const stack = JSON.parse(
  execFileSync(join(repoRoot, 'node_modules/.bin/supabase'), ['status', '-o', 'json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }),
) as {
  API_URL: string;
  DB_URL: string;
  ANON_KEY: string;
  SERVICE_ROLE_KEY: string;
  JWT_SECRET: string;
};

const INGEST_URL = `${stack.API_URL}/functions/v1/ingest`;
const pool = new pg.Pool({ connectionString: stack.DB_URL, max: 5 });
const admin = {
  apikey: stack.SERVICE_ROLE_KEY,
  Authorization: `Bearer ${stack.SERVICE_ROLE_KEY}`,
  'Content-Type': 'application/json',
};

// A distinctive synthetic coordinate, so the tests can check it never appears in responses/logs.
const MARKER_LAT = 59.27318264;

type Runner = { user: string; token: string; participant: string; devices: string[] };
const ids = { organization: randomUUID(), race: randomUUID() };
const runners: Runner[] = [];
const usersToDelete: string[] = [];
const allResponseTexts: string[] = [];
const allTokens: string[] = [];

async function createUser(): Promise<{ id: string; token: string }> {
  const email = `http-${randomUUID()}@example.test`;
  const password = `Synthetic-${randomUUID()}`;
  const created = (await (
    await fetch(`${stack.API_URL}/auth/v1/admin/users`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ email, password, email_confirm: true }),
    })
  ).json()) as { id: string };
  usersToDelete.push(created.id);
  const session = (await (
    await fetch(`${stack.API_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: stack.ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
  ).json()) as { access_token: string };
  allTokens.push(session.access_token);
  return { id: created.id, token: session.access_token };
}

/** A user with a claimed participant entry in the test race and `deviceCount` devices. */
async function createRunner(deviceCount = 1): Promise<Runner> {
  const user = await createUser();
  const runner: Runner = {
    user: user.id,
    token: user.token,
    participant: randomUUID(),
    devices: Array.from({ length: deviceCount }, () => randomUUID()),
  };
  await pool.query(
    `insert into public.participants (id, race_id, bib, display_name, user_id)
     values ($1, $2, $3, 'HTTP test runner', $4)`,
    [runner.participant, ids.race, runner.participant.slice(0, 8), runner.user],
  );
  for (const device of runner.devices) {
    await pool.query(
      `insert into public.devices (id, participant_id, source_type) values ($1, $2, 'simulator')`,
      [device, runner.participant],
    );
  }
  runners.push(runner);
  return runner;
}

const event = (overrides: Record<string, unknown> = {}) => ({
  contract_version: 1,
  event_id: randomUUID(),
  source_type: 'simulator',
  recorded_at: new Date(Date.now() - 30_000).toISOString(),
  lat: MARKER_LAT,
  lon: 18.05,
  ...overrides,
});

type Call = { status: number; headers: Headers; text: string; json: unknown };

async function post(
  body: unknown,
  options: {
    token?: string | null;
    device?: string | null;
    contentType?: string;
    method?: string;
  } = {},
): Promise<Call> {
  const headers: Record<string, string> = {};
  if (options.token !== null)
    headers.Authorization = `Bearer ${options.token ?? runners[0]!.token}`;
  if (options.device !== null)
    headers['X-Track-Device-Id'] = options.device ?? runners[0]!.devices[0]!;
  headers['Content-Type'] = options.contentType ?? 'application/json';
  const response = await fetch(INGEST_URL, {
    method: options.method ?? 'POST',
    headers,
    body:
      options.method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  allResponseTexts.push(text);
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON (e.g. gateway errors) is kept as text
  }
  return { status: response.status, headers: response.headers, text, json };
}

const statuses = (call: Call) =>
  (call.json as { results: { status: string; code?: string }[] }).results.map((r) =>
    r.code ? `${r.status}:${r.code}` : r.status,
  );
const errorCode = (call: Call) => (call.json as { error?: { code?: string } })?.error?.code;
const storedCount = async (participant: string) =>
  Number(
    (
      await pool.query<{ n: string }>(
        'select count(*) as n from public.position_events where participant_id = $1',
        [participant],
      )
    ).rows[0]!.n,
  );

/** HS256 JWT signed with the local demo secret (for an expired-token test). */
function signJwt(payload: Record<string, unknown>) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}`;
  const signature = createHmac('sha256', stack.JWT_SECRET).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}

async function awayFromMinuteBoundary(margin = 15) {
  const remaining = 60 - new Date().getSeconds();
  if (remaining < margin) await new Promise((r) => setTimeout(r, remaining * 1000 + 500));
}

beforeAll(async () => {
  await pool.query('insert into public.organizations (id, name) values ($1, $2)', [
    ids.organization,
    'HTTP integration organizer',
  ]);
  await pool.query(
    `insert into public.races (id, organization_id, name, starts_at, ends_at, timezone)
     values ($1, $2, 'HTTP race', now() - interval '1 hour', now() + interval '3 hours', 'UTC')`,
    [ids.race, ids.organization],
  );
  await createRunner(3); // runners[0]: default caller
  await createRunner(1); // runners[1]: another runner
});

afterAll(async () => {
  await pool.query('delete from public.organizations where id = $1', [ids.organization]);
  for (const user of usersToDelete) {
    await fetch(`${stack.API_URL}/auth/v1/admin/users/${user}`, {
      method: 'DELETE',
      headers: admin,
    });
  }
  await pool.end();
});

describe('authentication', () => {
  it('rejects a request without a token', async () => {
    expect((await post({ events: [event()] }, { token: null })).status).toBe(401);
  });

  it('rejects an invalid token', async () => {
    expect((await post({ events: [event()] }, { token: 'not-a-jwt' })).status).toBe(401);
  });

  it('rejects an expired token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = signJwt({
      sub: runners[0]!.user,
      role: 'authenticated',
      aud: 'authenticated',
      iat: now - 7200,
      exp: now - 3600,
    });
    expect((await post({ events: [event()] }, { token: expired })).status).toBe(401);
  });

  it('rejects the anon key and the service-role key as user identities', async () => {
    const anon = await post({ events: [event()] }, { token: stack.ANON_KEY });
    expect([anon.status, errorCode(anon)]).toEqual([401, 'unauthorized']);
    const service = await post({ events: [event()] }, { token: stack.SERVICE_ROLE_KEY });
    expect([service.status, errorCode(service)]).toEqual([401, 'unauthorized']);
  });

  it('rejects an anonymous session', async () => {
    const session = (await (
      await fetch(`${stack.API_URL}/auth/v1/signup`, {
        method: 'POST',
        headers: { apikey: stack.ANON_KEY, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json()) as { access_token: string; user: { id: string; is_anonymous: boolean } };
    usersToDelete.push(session.user.id);
    allTokens.push(session.access_token);
    expect(session.user.is_anonymous).toBe(true);
    // Give the anonymous user their own claimed entry and device, so the database would accept
    // the upload: only the function's own check can reject it.
    const participant = randomUUID();
    const device = randomUUID();
    await pool.query(
      `insert into public.participants (id, race_id, bib, display_name, user_id)
       values ($1, $2, $3, 'Anonymous test entry', $4)`,
      [participant, ids.race, participant.slice(0, 8), session.user.id],
    );
    await pool.query(
      `insert into public.devices (id, participant_id, source_type) values ($1, $2, 'simulator')`,
      [device, participant],
    );
    const call = await post({ events: [event()] }, { token: session.access_token, device });
    expect([call.status, errorCode(call)]).toEqual([403, 'forbidden']);
    expect(await storedCount(participant)).toBe(0);
  });

  it('rejects a still-unexpired token of a deleted account', async () => {
    const runner = await createRunner();
    await fetch(`${stack.API_URL}/auth/v1/admin/users/${runner.user}`, {
      method: 'DELETE',
      headers: admin,
    });
    const call = await post(
      { events: [event()] },
      { token: runner.token, device: runner.devices[0]! },
    );
    expect([call.status, errorCode(call)]).toEqual([401, 'unauthorized']);
    expect(await storedCount(runner.participant)).toBe(0);
  });
});

describe('request validation', () => {
  it.each([
    ['GET', { method: 'GET' }, 405, 'method_not_allowed'],
    ['text/plain', { contentType: 'text/plain' }, 415, 'unsupported_media_type'],
    ['no device header', { device: null }, 400, 'invalid_request'],
    ['a malformed device header', { device: 'device-1' }, 400, 'invalid_request'],
  ] as const)('rejects %s', async (_label, options, status, code) => {
    const call = await post({ events: [event()] }, options);
    expect([call.status, errorCode(call)]).toEqual([status, code]);
  });

  it.each([
    ['invalid JSON', '{"events": ['],
    ['an empty batch', { events: [] }],
    ['more than 500 events', { events: Array.from({ length: 501 }, () => event()) }],
    ['an unknown top-level field', { events: [event()], participant_id: randomUUID() }],
  ])('rejects %s with 400', async (_label, body) => {
    const call = await post(body);
    expect([call.status, errorCode(call)]).toEqual([400, 'invalid_request']);
  });

  it('rejects a body larger than 256 KB with 413', async () => {
    const call = await post({ events: [event({ padding: 'x'.repeat(300 * 1024) })] });
    expect([call.status, errorCode(call)]).toEqual([413, 'payload_too_large']);
  });

  it('rejects an oversized chunked body that has no Content-Length with 413', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 6) return controller.close(); // 384 KB in total
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const response = await fetch(INGEST_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runners[0]!.token}`,
        'X-Track-Device-Id': runners[0]!.devices[0]!,
        'Content-Type': 'application/json',
      },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const text = await response.text();
    allResponseTexts.push(text);
    expect(response.status).toBe(413);
  });

  it('ignores a malformed sent_at and still accepts the valid events', async () => {
    const call = await post({ sent_at: 'not a date', events: [event(), event()] });
    expect(call.status).toBe(200);
    expect(statuses(call)).toEqual(['accepted', 'accepted']);
  });
});

describe('device ownership', () => {
  it("forbids uploading through another runner's device", async () => {
    const call = await post({ events: [event()] }, { device: runners[1]!.devices[0]! });
    expect([call.status, errorCode(call)]).toEqual([403, 'forbidden']);
    expect(await storedCount(runners[1]!.participant)).toBe(0);
  });

  it('forbids an unknown device', async () => {
    const call = await post({ events: [event()] }, { device: randomUUID() });
    expect([call.status, errorCode(call)]).toEqual([403, 'forbidden']);
  });
});

describe('results', () => {
  it('returns one result per event, in input order, for a mixed batch', async () => {
    const batch = [
      event(),
      event({ lat: 91 }), // fails the contract
      event({ recorded_at: new Date(Date.now() + 3_600_000).toISOString() }), // future
      event({ event_id: 'not-a-uuid' }), // fails the contract
      event(),
    ];
    const call = await post({ events: batch });
    expect(call.status).toBe(200);
    expect(parseIngestResponse(call.json, batch.length).ok).toBe(true);
    expect(statuses(call)).toEqual([
      'accepted',
      'rejected:invalid',
      'rejected:future',
      'rejected:invalid',
      'accepted',
    ]);
    // Value-free reasons: field and rule, never the submitted value.
    expect(call.text).toContain('lat: must be at most 90');
    expect(call.text).not.toContain('not-a-uuid');
  });

  it('reports a resend as duplicate, changed data as conflict, and a repeat in the batch', async () => {
    const original = event();
    expect(statuses(await post({ events: [original] }))).toEqual(['accepted']);
    expect(statuses(await post({ events: [original] }))).toEqual(['duplicate']);
    expect(statuses(await post({ events: [{ ...original, lat: 10 }] }))).toEqual([
      'rejected:conflict',
    ]);
    const repeated = event();
    expect(statuses(await post({ events: [repeated, { ...repeated, lat: 11 }] }))).toEqual([
      'accepted',
      'rejected:duplicate_in_batch',
    ]);
    const { rows } = await pool.query<{ lat: number }>(
      'select lat from public.position_events where event_id = any($1) order by lat',
      [[original.event_id, repeated.event_id]],
    );
    expect(rows.map((r) => r.lat)).toEqual([MARKER_LAT, MARKER_LAT]); // never overwritten
  });
});

describe('full batches', () => {
  it('stores a full batch of 500 events well within the time limits', async () => {
    const runner = await createRunner();
    const batch = Array.from({ length: 500 }, (_, i) =>
      event({ recorded_at: new Date(Date.now() - 60_000 + i * 100).toISOString() }),
    );
    const start = Date.now();
    const call = await post({ events: batch }, { token: runner.token, device: runner.devices[0]! });
    const elapsed = Date.now() - start;
    expect(call.status).toBe(200);
    expect(new Set(statuses(call))).toEqual(new Set(['accepted']));
    expect(await storedCount(runner.participant)).toBe(500);
    // Far below the 15 s database timeout and the 5 s lock timeout.
    expect(elapsed).toBeLessThan(5_000);
  });
});

describe('rate limits', () => {
  it('returns 429 with Retry-After after 30 requests per minute from one device', async () => {
    await awayFromMinuteBoundary();
    const device = runners[0]!.devices[1]!;
    for (let i = 0; i < 30; i += 1) {
      expect((await post({ events: [event()] }, { device })).status).toBe(200);
    }
    const limited = await post({ events: [event()] }, { device });
    expect([limited.status, errorCode(limited)]).toEqual([429, 'rate_limited']);
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60).toBe(true);
    // Another device of the same runner is not affected.
    expect((await post({ events: [event()] }, { device: runners[0]!.devices[2]! })).status).toBe(
      200,
    );
  });
});

describe('failures', () => {
  it('returns a generic 500 and stores nothing when the database fails', async () => {
    const failing = event();
    const good = event();
    await pool.query(`create function public.zz_http_test_fail() returns trigger language plpgsql as $$
      begin raise exception 'simulated database failure (secret detail)'; end; $$`);
    await pool.query(
      `create trigger zz_http_test_fail before insert on public.position_events for each row
       when (new.event_id = '${failing.event_id}') execute function public.zz_http_test_fail()`,
    );
    try {
      const call = await post({ events: [good, failing] }, { device: runners[0]!.devices[2]! });
      expect([call.status, errorCode(call)]).toEqual([500, 'internal']);
      expect(call.text).not.toContain('simulated');
      expect(call.text).not.toContain('secret detail');
      const { rows } = await pool.query(
        'select 1 from public.position_events where event_id = any($1)',
        [[good.event_id, failing.event_id]],
      );
      expect(rows).toHaveLength(0); // the valid event was rolled back too
    } finally {
      await pool.query('drop trigger zz_http_test_fail on public.position_events');
      await pool.query('drop function public.zz_http_test_fail()');
    }
  });

  it('gives up within the lock timeout instead of waiting forever for a held lock', async () => {
    const runner = await createRunner();
    const holder = new pg.Client({ connectionString: stack.DB_URL });
    await holder.connect();
    try {
      await holder.query('begin');
      // Simulates an account deletion that never finishes: an exclusive lock on the participant.
      await holder.query('select 1 from public.participants where id = $1 for update', [
        runner.participant,
      ]);
      const start = Date.now();
      const call = await post(
        { events: [event()] },
        { token: runner.token, device: runner.devices[0]! },
      );
      const elapsed = Date.now() - start;
      expect([call.status, errorCode(call)]).toEqual([500, 'internal']);
      expect(elapsed).toBeGreaterThanOrEqual(4_500); // waited for the 5 s lock_timeout ...
      expect(elapsed).toBeLessThan(20_000); // ... and then gave up
    } finally {
      await holder.query('rollback');
      await holder.end();
    }
    expect(await storedCount(runner.participant)).toBe(0);
  });
});

describe('privacy of responses and logs', () => {
  it('never returns submitted coordinates, tokens or the service-role key', () => {
    const all = allResponseTexts.join('\n');
    expect(all).not.toContain(String(MARKER_LAT));
    expect(all).not.toContain(stack.SERVICE_ROLE_KEY);
    for (const token of allTokens) expect(all).not.toContain(token);
  });

  it('never logs submitted coordinates, tokens or the service-role key', () => {
    // The runtime writes function logs to stderr; check both streams.
    const result = spawnSync('docker', ['logs', 'supabase_edge_runtime_track'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const logs = `${result.stdout}\n${result.stderr}`;
    expect(logs).toContain('"event":"ingest"'); // the function did log diagnostics
    expect(logs).not.toContain(String(MARKER_LAT));
    expect(logs).not.toContain(stack.SERVICE_ROLE_KEY);
    for (const token of allTokens) expect(logs).not.toContain(token);
  });
});
