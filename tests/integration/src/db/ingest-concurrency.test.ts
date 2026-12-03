/**
 * Concurrency tests for public.ingest_positions (#9): several database sessions at the same
 * time, which pgTAP (one session) cannot do. Needs a running local database (`pnpm db:start` or
 * `pnpm supabase db start`). Synthetic data only; everything created here is deleted afterwards.
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 50 });

const ids = {
  user: randomUUID(),
  organization: randomUUID(),
  race: randomUUID(),
  participant: randomUUID(),
  devices: Array.from({ length: 6 }, () => randomUUID()),
  // A second runner in the same race, with their own device.
  otherUser: randomUUID(),
  otherParticipant: randomUUID(),
  otherDevice: randomUUID(),
};

type Result = { index: number; status: string; code?: string };
type IngestReply = { results?: Result[]; error?: string; retry_after_seconds?: number };

const event = (eventId: string, lat = 59.3, secondsAgo = 30) => ({
  contract_version: 1,
  event_id: eventId,
  source_type: 'simulator',
  recorded_at: new Date(Date.now() - secondsAgo * 1000).toISOString(),
  lat,
  lon: 18.05,
});

/** Calls ingest_positions as the service role, in its own transaction on `client`. */
async function ingestWith(
  client: pg.PoolClient | pg.Client,
  device: string,
  events: object[],
  submitted = events.length,
  user = ids.user,
): Promise<IngestReply> {
  const batch = events.map((e, index) => ({ index, event: e }));
  const { rows } = await client.query<{ reply: IngestReply }>(
    'select public.ingest_positions($1, $2, $3::jsonb, $4) as reply',
    [user, device, JSON.stringify(batch), submitted],
  );
  return rows[0]!.reply;
}

/** One autocommitted call on a fresh pooled connection. */
async function ingest(device: string, events: object[], submitted?: number) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local role service_role');
    const reply = await ingestWith(client, device, events, submitted);
    await client.query('commit');
    return reply;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

/** A client with an open transaction, for holding locks while other sessions run. */
async function openTransaction() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  await client.query('begin');
  await client.query('set local role service_role');
  return client;
}

const storedRows = async (eventId: string) =>
  (
    await pool.query<{ lat: number }>(
      'select lat from public.position_events where participant_id = $1 and event_id = $2',
      [ids.participant, eventId],
    )
  ).rows;

/**
 * Starts an ingest call in its own transaction and returns its backend PID, so a test can wait
 * until that session is really blocked instead of sleeping for a guessed amount of time.
 */
async function startIngest(device: string, events: object[], user = ids.user) {
  const client = await openTransaction();
  const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
  const reply = ingestWith(client, device, events, events.length, user)
    .then(async (result) => {
      await client.query('commit');
      return result;
    })
    .finally(() => client.end());
  return { pid: rows[0]!.pid, reply };
}

/** Polls pg_stat_activity until the session `pid` waits on a lock (no fixed sleep). */
async function waitUntilBlocked(pid: number, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ wait_event_type: string | null }>(
      'select wait_event_type from pg_stat_activity where pid = $1',
      [pid],
    );
    if (rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Session ${pid} did not start waiting on a lock within ${timeoutMs} ms`);
}

/**
 * Waits until at least `margin` seconds remain in the current minute, so a burst of requests
 * stays in one rate-limit window. The test that depends on this also asserts that it did.
 */
async function awayFromMinuteBoundary(margin = 15) {
  const remaining = 60 - new Date().getSeconds();
  if (remaining < margin)
    await new Promise((resolve) => setTimeout(resolve, remaining * 1000 + 500));
}

beforeAll(async () => {
  for (const user of [ids.user, ids.otherUser]) {
    await pool.query('insert into auth.users (id, email) values ($1, $2)', [
      user,
      `integration-${user}@example.test`,
    ]);
  }
  await pool.query('insert into public.organizations (id, name) values ($1, $2)', [
    ids.organization,
    'Integration test organizer',
  ]);
  await pool.query(
    `insert into public.races (id, organization_id, name, starts_at, ends_at, timezone)
     values ($1, $2, 'Integration race', now() - interval '1 hour', now() + interval '3 hours', 'UTC')`,
    [ids.race, ids.organization],
  );
  await pool.query(
    `insert into public.participants (id, race_id, bib, display_name, user_id)
     values ($1, $2, '1', 'Integration runner', $3)`,
    [ids.participant, ids.race, ids.user],
  );
  await pool.query(
    `insert into public.participants (id, race_id, bib, display_name, user_id)
     values ($1, $2, '2', 'Other integration runner', $3)`,
    [ids.otherParticipant, ids.race, ids.otherUser],
  );
  for (const device of ids.devices) {
    await pool.query(
      `insert into public.devices (id, participant_id, source_type) values ($1, $2, 'simulator')`,
      [device, ids.participant],
    );
  }
  await pool.query(
    `insert into public.devices (id, participant_id, source_type) values ($1, $2, 'simulator')`,
    [ids.otherDevice, ids.otherParticipant],
  );
});

/** Users created by createRunner(), deleted in afterAll (if a test did not delete them). */
const extraUsers: string[] = [];

/** A new runner in the test race: user, claimed participant and one device. */
async function createRunner() {
  const runner = { user: randomUUID(), participant: randomUUID(), device: randomUUID() };
  extraUsers.push(runner.user);
  await pool.query('insert into auth.users (id, email) values ($1, $2)', [
    runner.user,
    `integration-${runner.user}@example.test`,
  ]);
  await pool.query(
    `insert into public.participants (id, race_id, bib, display_name, user_id)
     values ($1, $2, $3, 'Integration runner', $4)`,
    [runner.participant, ids.race, runner.participant.slice(0, 8), runner.user],
  );
  await pool.query(
    `insert into public.devices (id, participant_id, source_type) values ($1, $2, 'simulator')`,
    [runner.device, runner.participant],
  );
  return runner;
}

/** Runs `sql` on its own connection (autocommit) and returns its PID and completion. */
async function startStatement(sql: string, params: unknown[]) {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
  const done = client.query(sql, params).finally(() => client.end());
  return { pid: rows[0]!.pid, done };
}

const positionCount = async (participant: string) =>
  Number(
    (
      await pool.query<{ n: string }>(
        'select count(*) as n from public.position_events where participant_id = $1',
        [participant],
      )
    ).rows[0]!.n,
  );

afterAll(async () => {
  // Deleting the organization cascades to races, participants, devices, positions and limits.
  await pool.query('delete from public.organizations where id = $1', [ids.organization]);
  await pool.query('delete from auth.users where id = any($1)', [
    [ids.user, ids.otherUser, ...extraUsers],
  ]);
  await pool.end();
});

describe('concurrent requests with the same event_id', () => {
  it('stores identical events once; every other copy is a duplicate', async () => {
    const eventIds = Array.from({ length: 5 }, () => randomUUID());
    const batch = eventIds.map((id, i) => event(id, 59.3 + i / 1000));

    const replies = await Promise.all(
      Array.from({ length: 10 }, () => ingest(ids.devices[0]!, batch)),
    );

    for (const [i, eventId] of eventIds.entries()) {
      const statuses = replies.map((reply) => reply.results![i]!.status);
      expect(statuses.filter((s) => s === 'accepted')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'duplicate')).toHaveLength(9);
      expect(await storedRows(eventId)).toHaveLength(1);
    }
  });

  it('accepts exactly one of several different events with the same event_id; the rest conflict', async () => {
    const eventId = randomUUID();
    const lats = Array.from({ length: 10 }, (_, i) => 50 + i);

    const replies = await Promise.all(
      lats.map((lat) => ingest(ids.devices[0]!, [event(eventId, lat, 20)])),
    );

    const accepted = replies.flatMap((reply, i) =>
      reply.results![0]!.status === 'accepted' ? [lats[i]] : [],
    );
    const conflicts = replies.filter((reply) => reply.results![0]!.code === 'conflict');
    expect(accepted).toHaveLength(1);
    expect(conflicts).toHaveLength(9);
    // The stored row is the accepted one; no conflicting request overwrote it.
    expect(await storedRows(eventId)).toEqual([{ lat: accepted[0] }]);
  });

  it('classifies a resend as duplicate once a concurrent insert commits', async () => {
    const eventId = randomUUID();
    const same = event(eventId); // identical data in both requests
    const first = await openTransaction();
    try {
      expect((await ingestWith(first, ids.devices[1]!, [same])).results![0]!.status).toBe(
        'accepted',
      );
      // The second request waits on the unique constraint until the first one commits.
      const second = await startIngest(ids.devices[1]!, [same]);
      await waitUntilBlocked(second.pid);
      await first.query('commit');
      expect((await second.reply).results![0]!.status).toBe('duplicate');
    } finally {
      await first.end();
    }
    expect(await storedRows(eventId)).toHaveLength(1);
  });

  it('accepts the event if the concurrent insert rolls back instead', async () => {
    const eventId = randomUUID();
    const same = event(eventId);
    const first = await openTransaction();
    try {
      await ingestWith(first, ids.devices[1]!, [same]);
      const second = await startIngest(ids.devices[1]!, [same]);
      await waitUntilBlocked(second.pid);
      await first.query('rollback');
      expect((await second.reply).results![0]!.status).toBe('accepted');
    } finally {
      await first.end();
    }
    expect(await storedRows(eventId)).toHaveLength(1);
  });
});

describe('rate limits under concurrency', () => {
  it('cannot be bypassed with parallel requests', async () => {
    await awayFromMinuteBoundary();
    const device = ids.devices[2]!;

    const replies = await Promise.all(Array.from({ length: 45 }, () => ingest(device, [], 1)));

    expect(replies.filter((reply) => reply.error === 'rate_limited')).toHaveLength(15);
    expect(replies.filter((reply) => reply.results !== undefined)).toHaveLength(30);
    // All 45 requests counted in one window; a smaller count would mean the burst straddled a
    // minute boundary (a test-environment problem, not a limit bypass).
    const { rows } = await pool.query<{ request_count: number }>(
      'select request_count from private.ingest_rate_limits where device_id = $1',
      [device],
    );
    expect(rows[0]!.request_count).toBe(45);
  });

  it('never blocks another runner in the same race while a device is uploading', async () => {
    await awayFromMinuteBoundary();
    const holder = await openTransaction();
    const other = await openTransaction();
    try {
      // Holds device 3's rate-limit row, its participant's latest_positions row and a shared
      // lock on the race row.
      await ingestWith(holder, ids.devices[3]!, [event(randomUUID())]);

      // If this session had to wait for the holder, lock_timeout would make it fail.
      await other.query("set local lock_timeout = '2s'");
      const reply = await ingestWith(
        other,
        ids.otherDevice,
        [event(randomUUID())],
        1,
        ids.otherUser,
      );
      expect(reply.results![0]!.status).toBe('accepted');
    } finally {
      for (const client of [holder, other]) {
        await client.query('rollback').catch(() => undefined);
        await client.end();
      }
    }
  });

  it('serializes uploads of the same device', async () => {
    await awayFromMinuteBoundary();
    const holder = await openTransaction();
    const blocked = await openTransaction();
    try {
      await ingestWith(holder, ids.devices[4]!, [], 1);
      await blocked.query("set local lock_timeout = '300ms'");
      await expect(ingestWith(blocked, ids.devices[4]!, [], 1)).rejects.toMatchObject({
        code: '55P03', // lock_not_available: waits for the device's rate-limit row
      });
    } finally {
      for (const client of [holder, blocked]) {
        await client.query('rollback').catch(() => undefined);
        await client.end();
      }
    }
  });

  it("lets two devices of the same runner take turns on the runner's latest position", async () => {
    // Expected and harmless: latest_positions has one row per participant, so two devices of
    // one runner (e.g. phone and watch) storing positions at the same moment wait for each other.
    await awayFromMinuteBoundary();
    const holder = await openTransaction();
    const second = await openTransaction();
    try {
      await ingestWith(holder, ids.devices[3]!, [event(randomUUID())]);
      await second.query("set local lock_timeout = '300ms'");
      await expect(
        ingestWith(second, ids.devices[5]!, [event(randomUUID())]),
      ).rejects.toMatchObject({
        code: '55P03',
      });
    } finally {
      for (const client of [holder, second]) {
        await client.query('rollback').catch(() => undefined);
        await client.end();
      }
    }
  });
});

describe('account deletion and device revocation during an upload', () => {
  it('upload first: the account deletion waits until the upload has committed', async () => {
    const runner = await createRunner();
    const upload = await openTransaction();
    try {
      const reply = await ingestWith(upload, runner.device, [event(randomUUID())], 1, runner.user);
      expect(reply.results![0]!.status).toBe('accepted');

      const deletion = await startStatement('delete from auth.users where id = $1', [runner.user]);
      await waitUntilBlocked(deletion.pid); // waits for the upload's lock on the participant
      await upload.query('commit');
      await deletion.done;
    } finally {
      await upload.end();
    }
    // The position was committed before the deletion completed, and is now released with it.
    expect(await positionCount(runner.participant)).toBe(1);
    const { rows } = await pool.query<{ released: boolean }>(
      'select ownership_released_at is not null as released from public.participants where id = $1',
      [runner.participant],
    );
    expect(rows[0]!.released).toBe(true);
  });

  it('deletion first: the upload waits, re-checks ownership and is forbidden', async () => {
    const runner = await createRunner();
    const deletion = new pg.Client({ connectionString: DATABASE_URL });
    await deletion.connect();
    try {
      await deletion.query('begin');
      await deletion.query('delete from auth.users where id = $1', [runner.user]);

      const upload = await startIngest(runner.device, [event(randomUUID())], runner.user);
      await waitUntilBlocked(upload.pid); // waits for the uncommitted deletion
      await deletion.query('commit');

      expect(await upload.reply).toEqual({ error: 'forbidden' });
    } finally {
      await deletion.end();
    }
    // No position can be committed after the account deletion has completed.
    expect(await positionCount(runner.participant)).toBe(0);
  });

  it('revocation first: the upload waits, re-checks the device and is forbidden', async () => {
    const runner = await createRunner();
    const revocation = new pg.Client({ connectionString: DATABASE_URL });
    await revocation.connect();
    try {
      await revocation.query('begin');
      await revocation.query('update public.devices set revoked_at = now() where id = $1', [
        runner.device,
      ]);

      const upload = await startIngest(runner.device, [event(randomUUID())], runner.user);
      await waitUntilBlocked(upload.pid);
      await revocation.query('commit');

      expect(await upload.reply).toEqual({ error: 'forbidden' });
    } finally {
      await revocation.end();
    }
    expect(await positionCount(runner.participant)).toBe(0);
  });

  it('does not serialize concurrent uploads of the same participant on the ownership lock', async () => {
    // An upload with no events takes the shared ownership lock (and its device's rate-limit row)
    // but touches no position rows; another device of the same participant must not wait for it.
    await awayFromMinuteBoundary();
    const holder = await openTransaction();
    const other = await openTransaction();
    try {
      await ingestWith(holder, ids.devices[3]!, [], 1);
      await other.query("set local lock_timeout = '2s'");
      const reply = await ingestWith(other, ids.devices[5]!, [], 1);
      expect(reply.results).toEqual([]);
    } finally {
      for (const client of [holder, other]) {
        await client.query('rollback').catch(() => undefined);
        await client.end();
      }
    }
  });

  it('has no deadlocks with many concurrent uploads of one participant across devices', async () => {
    await awayFromMinuteBoundary();
    // Devices the earlier tests use little, so 8 calls each stay well under 30 requests/minute.
    const devices = [ids.devices[1]!, ids.devices[3]!, ids.devices[5]!];
    const replies = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        ingest(devices[i % devices.length]!, [
          event(randomUUID(), 59.3, 30 - i),
          event(randomUUID()),
        ]),
      ),
    );
    // A deadlock would make a call reject (40P01); every call must return results instead.
    for (const reply of replies) {
      expect(reply.results?.map((r) => r.status)).toEqual(['accepted', 'accepted']);
    }
  });
});
