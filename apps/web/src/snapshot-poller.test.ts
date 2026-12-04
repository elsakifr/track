import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSnapshotPoller, nextDelayMs } from './snapshot-poller';
import type { PollerState } from './snapshot-poller';
import type { SnapshotPosition } from './spectator-api';

const row = (id: string, recordedAt: string, lat = 59.33): SnapshotPosition => ({
  participant_id: id,
  recorded_at: recordedAt,
  lat,
  lon: 18.06,
  accuracy_m: 5,
});

/** A fetchSnapshot whose answers are controlled by the test, one deferred promise per call. */
function controllable() {
  const calls: {
    signal: AbortSignal;
    resolve: (rows: SnapshotPosition[]) => void;
    reject: (e: Error) => void;
  }[] = [];
  const fetchSnapshot = (signal: AbortSignal) =>
    new Promise<SnapshotPosition[]>((resolve, reject) => calls.push({ signal, resolve, reject }));
  return { calls, fetchSnapshot };
}

function setup() {
  const source = controllable();
  const updates: PollerState[] = [];
  const poller = createSnapshotPoller({
    fetchSnapshot: source.fetchSnapshot,
    onUpdate: (s) => updates.push(s),
  });
  const last = () => updates[updates.length - 1]!;
  return { ...source, poller, updates, last };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('polling', () => {
  it('polls every 3 s while requests succeed', async () => {
    const { calls, poller, last } = setup();
    poller.start();
    expect(calls).toHaveLength(1);
    calls[0]!.resolve([row('a', '2026-12-04T11:59:58Z')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toMatchObject({ status: 'live', consecutiveFailures: 0 });
    expect([...last().positions.keys()]).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    poller.stop();
  });

  it('never overlaps requests: the next one waits for the previous to finish', async () => {
    const { calls, poller } = setup();
    poller.start();
    await vi.advanceTimersByTimeAsync(9_900); // the first request is still open (limit: 10 s)
    expect(calls).toHaveLength(1);
    calls[0]!.resolve([]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toHaveLength(2);
    poller.stop();
  });

  it('keeps firstSeenAt for an unchanged fix and resets it for a new one (latency, #13)', async () => {
    const { calls, poller, last } = setup();
    poller.start();
    calls[0]!.resolve([row('a', '2026-12-04T11:59:59Z')]);
    await vi.advanceTimersByTimeAsync(0);
    const firstSeen = last().positions.get('a')!.firstSeenAt;
    expect(firstSeen).toBe(Date.parse('2026-12-04T12:00:00Z'));
    await vi.advanceTimersByTimeAsync(3_000);
    calls[1]!.resolve([row('a', '2026-12-04T11:59:59Z')]); // same fix
    await vi.advanceTimersByTimeAsync(0);
    expect(last().positions.get('a')!.firstSeenAt).toBe(firstSeen);
    await vi.advanceTimersByTimeAsync(3_000);
    calls[2]!.resolve([row('a', '2026-12-04T12:00:05Z')]); // new fix
    await vi.advanceTimersByTimeAsync(0);
    expect(last().positions.get('a')!.firstSeenAt).toBe(Date.parse('2026-12-04T12:00:06Z'));
    poller.stop();
  });

  it('removes participants the snapshot no longer contains', async () => {
    const { calls, poller, last } = setup();
    poller.start();
    calls[0]!.resolve([row('a', '2026-12-04T11:59:59Z'), row('b', '2026-12-04T11:59:59Z')]);
    await vi.advanceTimersByTimeAsync(3_000);
    calls[1]!.resolve([row('a', '2026-12-04T12:00:02Z')]);
    await vi.advanceTimersByTimeAsync(0);
    expect([...last().positions.keys()]).toEqual(['a']);
    poller.stop();
  });
});

describe('first-seen timestamps (#13 latency)', () => {
  const T = (s: number) => Date.parse('2026-12-04T12:00:00Z') + s * 1000;

  it('keep the first time a fix was seen across failed polls and a brief absence', async () => {
    const { calls, poller, last } = setup();
    poller.start();
    calls[0]!.resolve([row('a', '2026-12-04T11:59:59Z'), row('b', '2026-12-04T11:59:58Z')]);
    await vi.advanceTimersByTimeAsync(3_000); // t = 3
    calls[1]!.reject(new Error('offline')); // failed poll: nothing changes
    await vi.advanceTimersByTimeAsync(6_000); // t = 9
    expect(last().positions.get('a')!.firstSeenAt).toBe(T(0));
    calls[2]!.resolve([row('b', '2026-12-04T11:59:58Z')]); // `a` briefly missing
    await vi.advanceTimersByTimeAsync(3_000); // t = 12
    calls[3]!.resolve([row('a', '2026-12-04T11:59:59Z'), row('b', '2026-12-04T12:00:11Z')]);
    await vi.advanceTimersByTimeAsync(0);
    // `a` returns with the same fix: still first seen at t = 0, not t = 12.
    expect(last().positions.get('a')!.firstSeenAt).toBe(T(0));
    // `b` has a newer fix: it gets its own first-seen time.
    expect(last().positions.get('b')!.firstSeenAt).toBe(T(12));
    poller.stop();
  });
});

describe('failures', () => {
  it('a request still open after 10 s is aborted and counts as a failure', async () => {
    const { calls, poller, last } = setup();
    poller.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls[0]!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(last()).toMatchObject({ status: 'reconnecting', consecutiveFailures: 1 });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(calls).toHaveLength(2); // retried
    calls[0]!.resolve([row('late', '2026-12-04T12:00:00Z')]); // a late answer is ignored
    await vi.advanceTimersByTimeAsync(0);
    expect(last().positions.has('late')).toBe(false);
    poller.stop();
  });

  it('backs off exponentially up to 30 s', () => {
    expect([0, 1, 2, 3, 4, 5, 10].map((f) => nextDelayMs(f))).toEqual([
      3_000, 6_000, 12_000, 24_000, 30_000, 30_000, 30_000,
    ]);
  });

  it('keeps the last positions, reports reconnecting and retries with backoff', async () => {
    const { calls, poller, last } = setup();
    poller.start();
    calls[0]!.resolve([row('a', '2026-12-04T11:59:59Z')]);
    await vi.advanceTimersByTimeAsync(3_000);
    const lastSuccessAt = last().lastSuccessAt;

    calls[1]!.reject(new Error('HTTP 500'));
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toMatchObject({ status: 'reconnecting', consecutiveFailures: 1, lastSuccessAt });
    expect([...last().positions.keys()]).toEqual(['a']); // still shown
    expect(last().nextAttemptAt! - Date.now()).toBe(6_000);

    await vi.advanceTimersByTimeAsync(5_999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    calls[2]!.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(0);
    expect(last().nextAttemptAt! - Date.now()).toBe(12_000);
    poller.stop();
  });

  it('returns to the 3 s interval after recovery', async () => {
    const { calls, poller, last } = setup();
    poller.start();
    calls[0]!.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(6_000);
    calls[1]!.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(12_000);
    calls[2]!.resolve([row('a', '2026-12-04T12:00:17Z')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toMatchObject({ status: 'live', consecutiveFailures: 0 });
    expect(last().nextAttemptAt! - Date.now()).toBe(3_000);
    poller.stop();
  });
});

describe('cleanup', () => {
  it('stop() cancels the timer, aborts the request in flight and reports nothing more', async () => {
    const { calls, poller, updates } = setup();
    poller.start();
    calls[0]!.resolve([]);
    await vi.advanceTimersByTimeAsync(3_000); // second request in flight
    expect(calls).toHaveLength(2);
    const reported = updates.length;
    poller.stop();
    expect(calls[1]!.signal.aborted).toBe(true);
    calls[1]!.resolve([row('a', '2026-12-04T12:00:02Z')]); // settles late
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(2);
    expect(updates).toHaveLength(reported);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop() while waiting for the next poll leaves no timers', async () => {
    const { calls, poller } = setup();
    poller.start();
    calls[0]!.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    poller.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
