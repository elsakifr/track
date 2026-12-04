import type { PositionEvent } from '@track/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertClientSafeKey,
  createHttpTransport,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
} from './http-transport.ts';
import type { FetchLike, HttpResponseLike, HttpTransportOptions } from './http-transport.ts';
import { InMemoryPositionQueue } from './memory-queue.ts';
import { makeEvent } from './queue-conformance.ts';
import { InMemoryRejectedEventStore } from './rejected-store.ts';
import type { UploadOutcome } from './transport.ts';
import { Uploader } from './uploader.ts';

const TOKEN = 'eyJ-user-access-token-do-not-leak';

// This package is compiled without Node or DOM types; the tests reach these through globalThis.
const g = globalThis as unknown as {
  setTimeout(callback: () => void, ms: number): unknown;
  setImmediate(callback: () => void): unknown;
  btoa(data: string): string;
  process: {
    on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
    off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  };
};
const DEVICE = '33333333-3333-4333-8333-333333333333';
const MARKER_LAT = 59.27318264;
const NOW = new Date('2026-12-04T10:00:00.000Z');

type Call = { url: string; init: Parameters<FetchLike>[1] };

const response = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponseLike => ({
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

const errorBody = (code: string) => ({ error: { code, message: 'A value-free message.' } });

/** A transport whose fetch answers with `answer` and records every call. */
function setup(
  answer: (call: Call) => Promise<HttpResponseLike> | HttpResponseLike,
  options: Partial<HttpTransportOptions> = {},
) {
  const calls: Call[] = [];
  const transport = createHttpTransport({
    supabaseUrl: 'http://127.0.0.1:54321/',
    deviceId: DEVICE,
    getAccessToken: async () => TOKEN,
    fetch: async (url, init) => {
      const call = { url, init };
      calls.push(call);
      return answer(call);
    },
    now: () => NOW,
    ...options,
  });
  return { transport, calls };
}

const batch = (n: number, overrides: Partial<PositionEvent> = {}) =>
  Array.from({ length: n }, (_, i) => makeEvent(i, { lat: MARKER_LAT, ...overrides }));

const sentBody = (call: Call) =>
  JSON.parse(call.init.body) as { sent_at: string; events: PositionEvent[] };

/** Every outcome reason seen, to check that none leaks a token, coordinate or body. */
const reasons: string[] = [];
const record = (outcome: UploadOutcome) => {
  if (outcome.kind === 'response') reasons.push(...outcome.rejected.map((r) => r.reason));
  else reasons.push(outcome.reason);
  return outcome;
};

afterEach(() => {
  vi.useRealTimers();
});

describe('request', () => {
  it('posts the batch with sent_at, the bearer token and the device header', async () => {
    const events = batch(2);
    const { transport, calls } = setup(() =>
      response(200, {
        server_time: NOW.toISOString(),
        results: [
          { index: 0, status: 'accepted' },
          { index: 1, status: 'accepted' },
        ],
      }),
    );
    await transport(events);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe('http://127.0.0.1:54321/functions/v1/ingest');
    expect(call!.init.method).toBe('POST');
    expect(call!.init.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'X-Track-Device-Id': DEVICE,
    });
    expect(sentBody(call!)).toEqual({ sent_at: NOW.toISOString(), events });
    expect(call!.init.signal).toBeDefined();
    expect(call!.init.redirect).toBe('error');
  });

  it('sends the injected publishable key as apikey, next to the user token', async () => {
    const { transport, calls } = setup(() => response(503, errorBody('internal')), {
      apiKey: 'sb_publishable_demo123',
    });
    await transport(batch(1));
    expect(calls[0]!.init.headers).toEqual({
      apikey: 'sb_publishable_demo123',
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'X-Track-Device-Id': DEVICE,
    });
  });

  it('sets sent_at and asks for the token again on every attempt', async () => {
    let clock = NOW.getTime();
    const getAccessToken = vi.fn(async () => TOKEN);
    const { transport, calls } = setup(() => response(503, errorBody('internal')), {
      now: () => new Date((clock += 5_000)),
      getAccessToken,
    });
    await transport(batch(1));
    await transport(batch(1));
    expect(calls.map((c) => sentBody(c).sent_at)).toEqual([
      new Date(NOW.getTime() + 5_000).toISOString(),
      new Date(NOW.getTime() + 10_000).toISOString(),
    ]);
    expect(getAccessToken).toHaveBeenCalledTimes(2);
  });

  it('refuses a timeout below 30 s and defaults to 30 s', () => {
    expect(() => setup(() => response(200, {}), { timeoutMs: 29_999 })).toThrow(RangeError);
    expect(() => setup(() => response(200, {}), { timeoutMs: 30_000 })).not.toThrow();
  });
});

describe('sending nothing', () => {
  it('is unauthorized without a session', async () => {
    const { transport, calls } = setup(() => response(200, {}), {
      getAccessToken: async () => null,
    });
    expect(record(await transport(batch(1))).kind).toBe('unauthorized');
    expect(calls).toHaveLength(0);
  });

  it('is retryable when the token cannot be obtained (e.g. refresh while offline)', async () => {
    const { transport, calls } = setup(() => response(200, {}), {
      getAccessToken: async () => {
        throw new Error(`refresh failed for ${TOKEN}`);
      },
    });
    expect(record(await transport(batch(1))).kind).toBe('retryable');
    expect(calls).toHaveLength(0);
  });

  it('is fatal for a batch with duplicate event IDs', async () => {
    const { transport, calls } = setup(() => response(200, {}));
    const outcome = record(await transport([makeEvent(1), makeEvent(1)]));
    expect(outcome.kind).toBe('fatal');
    expect(calls).toHaveLength(0);
  });

  it('is fatal for a batch larger than the request limit', async () => {
    const { transport, calls } = setup(() => response(200, {}));
    const huge = { ...makeEvent(1), padding: 'ü'.repeat(140_000) } as PositionEvent;
    expect(record(await transport([huge])).kind).toBe('fatal');
    expect(calls).toHaveLength(0);
  });
});

describe('200 responses', () => {
  it('maps results by index to event IDs, with code and reason for rejections', async () => {
    const events = batch(3);
    const { transport } = setup(() =>
      response(200, {
        server_time: NOW.toISOString(),
        results: [
          { index: 0, status: 'accepted' },
          { index: 1, status: 'duplicate' },
          {
            index: 2,
            status: 'rejected',
            code: 'outside_window',
            reason: 'recorded_at is outside the race tracking window.',
          },
        ],
      }),
    );
    expect(record(await transport(events))).toEqual({
      kind: 'response',
      accepted: [events[0]!.event_id],
      duplicates: [events[1]!.event_id],
      rejected: [
        { index: 2, reason: 'outside_window: recorded_at is outside the race tracking window.' },
      ],
    });
  });

  it.each([
    ['a body that is not JSON', 'not json'],
    [
      'a missing result',
      { server_time: NOW.toISOString(), results: [{ index: 0, status: 'accepted' }] },
    ],
    [
      'results out of order',
      {
        server_time: NOW.toISOString(),
        results: [
          { index: 1, status: 'accepted' },
          { index: 0, status: 'accepted' },
        ],
      },
    ],
    [
      'an extra field (e.g. event data)',
      {
        server_time: NOW.toISOString(),
        results: [
          { index: 0, status: 'accepted', lat: MARKER_LAT },
          { index: 1, status: 'accepted' },
        ],
      },
    ],
    ['an error body', errorBody('internal')],
  ])('is fatal for %s (nothing is acknowledged)', async (_, body) => {
    const { transport } = setup(() => response(200, body));
    expect(record(await transport(batch(2))).kind).toBe('fatal');
  });
});

describe('error statuses', () => {
  it.each([
    [401, errorBody('unauthorized')],
    [401, { msg: 'Invalid JWT' }], // the gateway's own body
    [403, errorBody('forbidden')],
  ])('%s is unauthorized', async (status, body) => {
    const { transport } = setup(() => response(status, body));
    const outcome = record(await transport(batch(1)));
    expect(outcome.kind).toBe('unauthorized');
  });

  it('includes the contract error code, never the message', async () => {
    const { transport } = setup(() =>
      response(403, { error: { code: 'forbidden', message: `secret ${TOKEN}` } }),
    );
    expect(record(await transport(batch(1)))).toEqual({
      kind: 'unauthorized',
      reason: 'The server answered HTTP 403 (forbidden).',
    });
  });

  it.each([408, 500, 502, 503, 504])('%s is retryable', async (status) => {
    const { transport } = setup(() => response(status, errorBody('internal')));
    expect(record(await transport(batch(1))).kind).toBe('retryable');
  });

  it.each([400, 404, 405, 413, 415])('%s is fatal (a client bug; data is kept)', async (status) => {
    const { transport } = setup(() => response(status, 'body'));
    expect(record(await transport(batch(1))).kind).toBe('fatal');
  });
});

describe('429 and Retry-After', () => {
  it.each([
    ['17', 17_000],
    ['0', 0],
    ['Fri, 04 Dec 2026 10:00:30 GMT', 30_000],
    ['Fri, 04 Dec 2026 09:00:00 GMT', 0],
    ['999999', MAX_RETRY_AFTER_MS],
  ])('Retry-After %s waits %s ms', async (header, ms) => {
    const { transport } = setup(() =>
      response(429, errorBody('rate_limited'), { 'retry-after': header }),
    );
    expect(record(await transport(batch(1)))).toEqual({
      kind: 'retryable',
      reason: 'The server answered HTTP 429 (rate_limited).',
      retryAfterMs: ms,
    });
  });

  it.each([null, 'soon', '-5', '1.5'])(
    'an unusable Retry-After (%s) uses normal backoff',
    (header) => {
      expect(parseRetryAfter(header, NOW)).toBeUndefined();
    },
  );
});

describe('failures without an answer', () => {
  it('a network error is retryable and its message is not passed on', async () => {
    const { transport } = setup(() => {
      throw new TypeError(`fetch failed: http://127.0.0.1:54321/?token=${TOKEN}`);
    });
    expect(record(await transport(batch(1)))).toEqual({
      kind: 'retryable',
      reason: 'The request failed (network error).',
    });
  });

  it('gives up after 30 s, aborts the request and reports retryable', async () => {
    vi.useFakeTimers();
    let signal: { aborted?: boolean } | undefined;
    const { transport } = setup((call) => {
      signal = call.init.signal as { aborted?: boolean };
      return new Promise<HttpResponseLike>(() => {}); // never answers
    });
    let outcome: UploadOutcome | undefined;
    void transport(batch(1)).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ kind: 'retryable', reason: 'No answer within 30000 ms.' });
    expect(signal?.aborted).toBe(true);
  });

  it('the timeout also covers a body that never finishes', async () => {
    vi.useFakeTimers();
    const { transport } = setup(() => ({
      ...response(200, {}),
      text: () => new Promise<string>(() => {}),
    }));
    let outcome: UploadOutcome | undefined;
    void transport(batch(1)).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(outcome?.kind).toBe('retryable');
  });
});

describe('privacy', () => {
  it('no outcome reason above contains the token or a coordinate', () => {
    expect(reasons.length).toBeGreaterThan(20);
    for (const reason of reasons) {
      expect(reason).not.toContain(TOKEN);
      expect(reason).not.toContain(String(MARKER_LAT));
      expect(reason).not.toContain('secret');
    }
  });
});

/**
 * With the real Uploader and queue: a fake fetch that behaves like the ingest function
 * (deduplicates on event_id, one result per index).
 */
describe('with the Uploader', () => {
  function fakeIngest() {
    const stored = new Set<string>();
    let loseNext = false;
    let status = 200;
    const fetch: FetchLike = async (_url, init) => {
      if (status !== 200) return response(status, errorBody('unauthorized'));
      const { events } = JSON.parse(init.body) as { events: PositionEvent[] };
      const results = events.map((e, index) => {
        const duplicate = stored.has(e.event_id);
        stored.add(e.event_id);
        return { index, status: duplicate ? 'duplicate' : 'accepted' };
      });
      if (loseNext) {
        loseNext = false;
        throw new TypeError('connection reset'); // stored, but the answer never arrives
      }
      return response(200, { server_time: NOW.toISOString(), results });
    };
    return {
      stored,
      fetch,
      loseNextResponse: () => (loseNext = true),
      setStatus: (s: number) => (status = s),
    };
  }

  async function uploaderWith(server: ReturnType<typeof fakeIngest>, events: PositionEvent[]) {
    const queue = new InMemoryPositionQueue();
    await queue.enqueue(events);
    const uploader = new Uploader({
      queue,
      rejectedStore: new InMemoryRejectedEventStore(),
      transport: createHttpTransport({
        supabaseUrl: 'http://127.0.0.1:54321',
        deviceId: DEVICE,
        getAccessToken: async () => TOKEN,
        fetch: server.fetch,
      }),
      random: () => 1,
    });
    return { queue, uploader };
  }

  it('a lost response keeps the events queued; the retry is acknowledged as duplicates', async () => {
    const server = fakeIngest();
    const { queue, uploader } = await uploaderWith(server, batch(3));
    server.loseNextResponse();
    expect((await uploader.flush()).outcome).toBe('retry_scheduled');
    expect(await queue.size()).toBe(3);
    expect(server.stored.size).toBe(3);

    const retry = await uploader.connectivityRestored();
    expect(retry).toEqual({ outcome: 'drained', acknowledged: 3, rejected: 0 });
    expect(await queue.size()).toBe(0);
    expect(server.stored.size).toBe(3);
    await uploader.stop();
  });

  it('401 pauses the uploader and keeps every event', async () => {
    const server = fakeIngest();
    server.setStatus(401);
    const { queue, uploader } = await uploaderWith(server, batch(2));
    expect((await uploader.flush()).outcome).toBe('unauthorized');
    expect(uploader.status().state).toBe('paused_unauthorized');
    expect(await queue.size()).toBe(2);
    await uploader.stop();
  });
});

describe('client-safe keys', () => {
  const jwt = (payload: object) =>
    `eyJhbGciOiJIUzI1NiJ9.${g.btoa(JSON.stringify(payload)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}.sig`;

  it.each([
    ['a new secret key', 'sb_secret_abc123'],
    ['a legacy service-role JWT', jwt({ iss: 'supabase', role: 'service_role' })],
  ])('refuses %s as apiKey', (_, key) => {
    expect(() => assertClientSafeKey(key)).toThrow(/never a/);
    expect(() => setup(() => response(200, {}), { apiKey: key })).toThrow(/never a/);
  });

  it.each([
    ['a publishable key', 'sb_publishable_abc123'],
    ['a legacy anon JWT', jwt({ iss: 'supabase', role: 'anon' })],
  ])('accepts %s', (_, key) => {
    expect(() => assertClientSafeKey(key)).not.toThrow();
  });
});

describe('late settlement after a timeout', () => {
  /** Rejections that reached no handler while `body` ran. */
  async function unhandledDuring(body: () => Promise<void>): Promise<unknown[]> {
    const proc = g.process;
    const seen: unknown[] = [];
    const listener = (reason: unknown) => seen.push(reason);
    proc.on('unhandledRejection', listener);
    try {
      await body();
      // Node reports unhandled rejections after the microtask queue drains: wait real ticks.
      vi.useRealTimers();
      for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => g.setImmediate(resolve));
    } finally {
      proc.off('unhandledRejection', listener);
    }
    return seen;
  }

  it('a fetch that rejects after the timeout causes no unhandled rejection', async () => {
    vi.useFakeTimers();
    const seen = await unhandledDuring(async () => {
      const { transport } = setup(
        () =>
          new Promise<HttpResponseLike>((_, reject) =>
            g.setTimeout(() => reject(new Error(`late failure ${TOKEN}`)), 40_000),
          ),
      );
      const outcome = transport(batch(1));
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await outcome).kind).toBe('retryable');
      await vi.advanceTimersByTimeAsync(10_000); // the fetch now rejects
    });
    expect(seen).toEqual([]);
  });

  it('a body read that rejects after the timeout causes no unhandled rejection', async () => {
    vi.useFakeTimers();
    const seen = await unhandledDuring(async () => {
      const { transport } = setup(() => ({
        ...response(200, {}),
        text: () =>
          new Promise<string>((_, reject) =>
            g.setTimeout(() => reject(new Error('body aborted')), 40_000),
          ),
      }));
      const outcome = transport(batch(1));
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await outcome).kind).toBe('retryable');
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(seen).toEqual([]);
  });
});
