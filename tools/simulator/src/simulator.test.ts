import { positionEventSchema } from '@track/shared';
import type { PositionEvent } from '@track/shared';
import { describe, expect, it } from 'vitest';

import { courseLengthM, demoCourse, distanceM } from './course.ts';
import { demoRunner, demoRunners } from './demo.ts';
import { courseWalker, runnerProfile } from './movement.ts';
import { createSession, REFRESH_MARGIN_MS } from './session.ts';
import { createSimulator, RESUME_INTERVAL_MS } from './simulator.ts';
import type { SimulatorFetch } from './simulator.ts';

const URL_ = 'http://127.0.0.1:54321';
const ANON = 'local-anon-key';

/** Fake Auth + ingest: password and refresh grants, and an ingest that deduplicates. */
function fakeStack() {
  const stored = new Map<string, PositionEvent>();
  const ingestCalls: { device: string; token: string; events: PositionEvent[] }[] = [];
  const authCalls: { grant: string; email?: string }[] = [];
  let tokenVersion = 0;
  const refusedTokens = new Set<string>();
  let refuseRefresh = false;
  let loseNextResponses = 0;
  let expiresIn = 3600;
  let hold: Promise<void> | null = null;
  let arrivals = 0;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
    json: async () => body,
  });

  const fetch: SimulatorFetch = async (url, init) => {
    expect(init.redirect).toBe('error');
    if (url.includes('/auth/v1/token')) {
      const grant = new URL(url).searchParams.get('grant_type')!;
      const body = JSON.parse(init.body) as { email?: string; refresh_token?: string };
      authCalls.push({ grant, ...(body.email ? { email: body.email } : {}) });
      expect(init.headers.apikey).toBe(ANON);
      if (grant === 'refresh_token' && refuseRefresh) return json(400, { error: 'invalid_grant' });
      const email = body.email ?? body.refresh_token!.split('|')[1]!;
      tokenVersion += 1;
      return json(200, {
        access_token: `access|${email}|${tokenVersion}`,
        refresh_token: `refresh|${email}`,
        expires_in: expiresIn,
      });
    }
    expect(url).toBe(`${URL_}/functions/v1/ingest`);
    const token = init.headers.Authorization!.replace('Bearer ', '');
    const device = init.headers['X-Track-Device-Id']!;
    if (refusedTokens.has(token))
      return json(401, { error: { code: 'unauthorized', message: 'x' } });
    arrivals += 1;
    if (hold) await hold;
    const { events } = JSON.parse(init.body) as { events: PositionEvent[] };
    ingestCalls.push({ device, token, events });
    const results = events.map((e, index) => {
      const duplicate = stored.has(e.event_id);
      stored.set(e.event_id, e);
      return { index, status: duplicate ? 'duplicate' : 'accepted' };
    });
    if (loseNextResponses > 0) {
      loseNextResponses -= 1;
      throw new TypeError('connection reset');
    }
    return json(200, { server_time: new Date().toISOString(), results });
  };

  return {
    fetch,
    stored,
    ingestCalls,
    authCalls,
    refuseToken: (token: string) => refusedTokens.add(token),
    setRefuseRefresh: (v: boolean) => (refuseRefresh = v),
    loseNextResponses: (n: number) => (loseNextResponses = n),
    setExpiresIn: (s: number) => (expiresIn = s),
    /** Holds every ingest request until `release()` (a slow server). */
    holdRequests: () => {
      let release!: () => void;
      hold = new Promise<void>((resolve) => (release = resolve));
      return () => {
        hold = null;
        release();
      };
    },
    arrivals: () => arrivals,
  };
}

function setup(runners = demoRunners()) {
  const stack = fakeStack();
  let clock = Date.parse('2026-12-04T10:00:00.000Z');
  let ids = 0;
  const simulator = createSimulator({
    supabaseUrl: URL_,
    anonKey: ANON,
    runners,
    fetch: stack.fetch,
    now: () => clock,
    newEventId: () => `00000000-0000-4000-8000-${(++ids).toString(16).padStart(12, '0')}`,
    random: () => 1,
  });
  const advance = (ms: number) => (clock += ms);
  /** `seconds` fixes, one per simulated second. */
  const run = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      await simulator.tick();
      advance(1000);
    }
  };
  return { stack, simulator, advance, run, now: () => clock };
}

describe('movement', () => {
  it('gives the 20 runners distinct, deterministic speeds and start offsets', () => {
    const profiles = demoRunners().map((r) => runnerProfile(r.number));
    expect(new Set(profiles.map((p) => p.speedMps)).size).toBe(20);
    for (const p of profiles) {
      expect(p.speedMps).toBeGreaterThanOrEqual(2.4);
      expect(p.speedMps).toBeLessThanOrEqual(3.92);
    }
    expect(profiles.map((p) => p.startOffsetM)).toEqual(
      Array.from({ length: 20 }, (_, i) => i * 10),
    );
    expect(runnerProfile(7)).toEqual(runnerProfile(7));
  });

  it('moves continuously along the course at the runner speed and wraps after a lap', () => {
    const walker = courseWalker(demoCourse());
    expect(walker.lengthM).toBeCloseTo(courseLengthM(demoCourse()), 6);
    const { speedMps } = runnerProfile(3);
    for (let t = 0; t < 600; t++) {
      const a = walker.at(speedMps * t);
      const b = walker.at(speedMps * (t + 1));
      expect(distanceM(a, b)).toBeGreaterThan(speedMps * 0.95);
      expect(distanceM(a, b)).toBeLessThan(speedMps * 1.05);
    }
    const start = walker.at(0);
    const lap = walker.at(walker.lengthM);
    expect(distanceM(start, lap)).toBeLessThan(0.01);
    expect(walker.at(123)).toEqual(walker.at(123 + walker.lengthM));
  });
});

describe('events', () => {
  it('are valid contract events with unique IDs and the fix time as recorded_at', async () => {
    const { simulator, stack, run } = setup([demoRunner(1), demoRunner(16)]);
    await simulator.start();
    await run(3);
    await simulator.flush();
    const events = stack.ingestCalls.flatMap((c) => c.events);
    expect(events).toHaveLength(6);
    for (const e of events) {
      expect(positionEventSchema.safeParse(e).success).toBe(true);
      expect(e.source_type).toBe('simulator');
    }
    expect(new Set(events.map((e) => e.event_id)).size).toBe(6);
    expect(events.filter((_, i) => i < 3).map((e) => e.recorded_at)).toEqual([
      '2026-12-04T10:00:00.000Z',
      '2026-12-04T10:00:01.000Z',
      '2026-12-04T10:00:02.000Z',
    ]);
  });

  it('are deterministic: the same run gives the same positions', async () => {
    const positions = async () => {
      const { simulator, stack, run } = setup([demoRunner(5)]);
      await simulator.start();
      await run(10);
      await simulator.flush();
      return stack.ingestCalls.flatMap((c) => c.events.map((e) => [e.lat, e.lon, e.heading_deg]));
    };
    expect(await positions()).toEqual(await positions());
  });
});

describe('identity', () => {
  it('each runner signs in with its own account and uploads for its own device', async () => {
    const { simulator, stack, run } = setup();
    await simulator.start();
    expect(stack.authCalls.map((c) => c.email).sort()).toEqual(
      demoRunners()
        .map((r) => r.email)
        .sort(),
    );
    await run(1);
    await simulator.flush();
    expect(stack.ingestCalls).toHaveLength(20);
    for (const call of stack.ingestCalls) {
      const runner = demoRunners().find((r) => r.deviceId === call.device)!;
      expect(call.token.split('|')[1]).toBe(runner.email);
    }
  });
});

describe('queue and uploader', () => {
  it('queues one fix per runner per tick and one flush uploads them all', async () => {
    const { simulator, run } = setup();
    await simulator.start();
    await run(5);
    let stats = await simulator.stats();
    expect(stats).toMatchObject({ generated: 100, acknowledged: 0, backlog: 100 });
    await simulator.flush();
    stats = await simulator.stats();
    expect(stats).toMatchObject({
      activeRunners: 20,
      generated: 100,
      acknowledged: 100,
      backlog: 0,
      rejected: 0,
      uploads: { response: 20, retryable: 0, unauthorized: 0, fatal: 0 },
    });
    expect(stats.runners.every((r) => r.acknowledged === 5)).toBe(true);
    expect(stats.uploadDelayS?.samples).toBe(100);
  });

  it('a lost response keeps positions queued; they are acknowledged later without duplicates', async () => {
    const { simulator, stack, run } = setup([demoRunner(2)]);
    await simulator.start();
    await run(5);
    stack.loseNextResponses(1);
    await simulator.flush();
    expect(await simulator.stats()).toMatchObject({ backlog: 5, acknowledged: 0 });
    expect(stack.stored.size).toBe(5); // the server has them
    const final = await simulator.stop(); // retries now
    expect(final).toMatchObject({ backlog: 0, acknowledged: 5 });
    expect(stack.stored.size).toBe(5);
  });
});

describe('upload scheduling', () => {
  it('an upload slower than 5 s is never overlapped; the backlog follows in one request', async () => {
    const { simulator, stack, run } = setup([demoRunner(4)]);
    await simulator.start();
    await run(5);
    const release = stack.holdRequests();
    const first = simulator.flush(); // in flight for longer than one upload interval
    await run(6);
    const second = simulator.flush(); // while the first is still in flight
    await run(5);
    const third = simulator.flush();
    expect(stack.arrivals()).toBe(1); // no second request while one is in flight
    release();
    await Promise.all([first, second, third]);
    // The slow batch (5 positions), then one catch-up request with the 11 queued meanwhile.
    expect(stack.ingestCalls.map((c) => c.events.length)).toEqual([5, 11]);
    expect(await simulator.stats()).toMatchObject({ backlog: 0, acknowledged: 16 });
  });
});

describe('authentication', () => {
  it('an Auth request that never answers fails after the timeout instead of hanging', async () => {
    const session = createSession({
      supabaseUrl: URL_,
      anonKey: ANON,
      email: 'runner-01@demo.track.test',
      password: 'x',
      timeoutMs: 50,
      fetch: (_url, init) =>
        new Promise((_, reject) =>
          init.signal.addEventListener('abort', () => reject(init.signal.reason)),
        ),
    });
    await expect(session.getAccessToken()).rejects.toThrow();
  });

  it('refreshes the token shortly before it expires', async () => {
    const { simulator, stack, run, advance } = setup([demoRunner(1)]);
    stack.setExpiresIn(600);
    await simulator.start();
    advance(600_000 - REFRESH_MARGIN_MS + 1_000);
    await run(1);
    await simulator.flush();
    expect(stack.authCalls.map((c) => c.grant)).toEqual(['password', 'refresh_token']);
    expect(stack.ingestCalls[0]!.token).toBe('access|runner-01@demo.track.test|2');
  });

  it('signs in again with the password when the refresh token is refused', async () => {
    const { simulator, stack, run, advance } = setup([demoRunner(1)]);
    stack.setExpiresIn(600);
    await simulator.start();
    stack.setRefuseRefresh(true);
    advance(600_000);
    await run(1);
    await simulator.flush();
    expect(stack.authCalls.map((c) => c.grant)).toEqual(['password', 'refresh_token', 'password']);
    expect((await simulator.stats()).backlog).toBe(0);
  });

  it('a refused token pauses the runner; the next flush re-authenticates and resumes', async () => {
    const { simulator, stack, run, advance } = setup([demoRunner(1)]);
    await simulator.start();
    stack.refuseToken('access|runner-01@demo.track.test|1');
    await run(2);
    await simulator.flush();
    let stats = await simulator.stats();
    expect(stats.runners[0]!.state).toBe('paused_unauthorized');
    expect(stats).toMatchObject({ activeRunners: 0, backlog: 2 });

    await simulator.flush(); // re-authenticates and resumes
    stats = await simulator.stats();
    expect(stats.runners[0]!.state).toBe('idle');
    expect(stats).toMatchObject({ backlog: 0, acknowledged: 2 });

    // A runner whose new token is refused too is retried at most every 30 s.
    stack.refuseToken('access|runner-01@demo.track.test|2');
    await run(1);
    await simulator.flush();
    const authBefore = stack.authCalls.length;
    await simulator.flush();
    expect(stack.authCalls.length).toBe(authBefore);
    advance(RESUME_INTERVAL_MS);
    await simulator.flush();
    expect(stack.authCalls.length).toBe(authBefore + 1);
  });
});

describe('local only', () => {
  it.each(['https://abcdefgh.supabase.co', 'http://10.0.0.5:54321'])(
    'refuses %s before sending anything',
    (url) => {
      const stack = fakeStack();
      expect(() =>
        createSimulator({
          supabaseUrl: url,
          anonKey: ANON,
          runners: demoRunners(),
          fetch: stack.fetch,
        }),
      ).toThrow(/Refusing to run/);
      expect(() =>
        createSession({
          supabaseUrl: url,
          anonKey: ANON,
          email: 'x@demo.track.test',
          password: 'x',
          fetch: stack.fetch,
        }),
      ).toThrow(/Refusing to run/);
      expect(stack.authCalls).toEqual([]);
    },
  );
});

describe('graceful shutdown', () => {
  it('uploads the backlog, stops every uploader and generates nothing afterwards', async () => {
    const { simulator, stack, run } = setup();
    await simulator.start();
    await run(3);
    const final = await simulator.stop();
    expect(final).toMatchObject({ generated: 60, acknowledged: 60, backlog: 0 });
    expect(final.runners.every((r) => r.state === 'stopped')).toBe(true);
    const sent = stack.ingestCalls.length;
    await run(2);
    await simulator.flush();
    expect(stack.ingestCalls.length).toBe(sent);
    expect((await simulator.stats()).generated).toBe(60);
  });
});
