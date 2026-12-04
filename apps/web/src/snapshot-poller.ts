/**
 * Polls the race snapshot (#12), independent of React and MapLibre.
 *
 * - The next request is scheduled only after the previous one has finished: never overlapping.
 * - Every 3 s while it works; after a failure it keeps the last positions, reports
 *   `reconnecting` and backs off exponentially (6 s, 12 s, 24 s, then 30 s at most); the first
 *   success returns to 3 s.
 * - A request that has not finished (including its body) after 10 s is aborted and counts as a
 *   failure, so a stalled server can never freeze the map.
 * - `stop()` cancels the timer and aborts a request in flight; nothing is reported afterwards.
 *
 * Each position keeps `recorded_at` (device clock) and `firstSeenAt` (this client's clock when
 * that fix first appeared in a snapshot), so #13 can measure end-to-end latency. A fix keeps its
 * `firstSeenAt` across later polls, failed polls and a participant briefly missing from a
 * snapshot; only a different `recorded_at` (a newer fix) gets a new one.
 */
import { withDeadline } from './spectator-api';
import type { SnapshotPosition } from './spectator-api';

export type ShownPosition = SnapshotPosition & { firstSeenAt: number };

export type PollerState = {
  status: 'connecting' | 'live' | 'reconnecting';
  /** Last known positions by participant ID; kept unchanged while requests fail. */
  positions: ReadonlyMap<string, ShownPosition>;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  /** When the next request starts. */
  nextAttemptAt: number | null;
};

export type PollerOptions = {
  fetchSnapshot: (signal: AbortSignal) => Promise<SnapshotPosition[]>;
  onUpdate: (state: PollerState) => void;
  intervalMs?: number;
  maxBackoffMs?: number;
  /** Per request, including the body (default 10 s). */
  requestTimeoutMs?: number;
  now?: () => number;
};

export const POLL_INTERVAL_MS = 3_000;
export const MAX_BACKOFF_MS = 30_000;
export const REQUEST_TIMEOUT_MS = 10_000;

/** Delay before the next request after `failures` consecutive failures (0 = success). */
export function nextDelayMs(
  failures: number,
  intervalMs = POLL_INTERVAL_MS,
  maxBackoffMs = MAX_BACKOFF_MS,
): number {
  if (failures <= 0) return intervalMs;
  return Math.min(intervalMs * 2 ** failures, maxBackoffMs);
}

export function createSnapshotPoller(options: PollerOptions) {
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  const maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS;
  const now = options.now ?? Date.now;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  /** The fix last seen per participant and when it was first seen (kept while absent). */
  const firstSeen = new Map<string, { recordedAt: string; at: number }>();

  let state: PollerState = {
    status: 'connecting',
    positions: new Map(),
    lastSuccessAt: null,
    consecutiveFailures: 0,
    nextAttemptAt: null,
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: AbortController | null = null;
  let running = false;

  const publish = (next: PollerState) => {
    state = next;
    if (running) options.onUpdate(state);
  };

  const schedule = (delay: number) => {
    if (!running) return;
    timer = setTimeout(() => void poll(), delay);
    publish({ ...state, nextAttemptAt: now() + delay });
  };

  const poll = async () => {
    timer = null;
    const controller = new AbortController();
    inFlight = controller;
    try {
      const rows = await withDeadline(requestTimeoutMs, (deadline) => {
        // Either stop() or the deadline aborts the request.
        deadline.addEventListener('abort', () => controller.abort(), { once: true });
        return options.fetchSnapshot(controller.signal);
      });
      if (!running) return;
      const seenAt = now();
      const positions = new Map<string, ShownPosition>();
      for (const row of rows) {
        let seen = firstSeen.get(row.participant_id);
        if (!seen || seen.recordedAt !== row.recorded_at) {
          seen = { recordedAt: row.recorded_at, at: seenAt };
          firstSeen.set(row.participant_id, seen);
        }
        positions.set(row.participant_id, { ...row, firstSeenAt: seen.at });
      }
      publish({
        status: 'live',
        positions,
        lastSuccessAt: seenAt,
        consecutiveFailures: 0,
        nextAttemptAt: null,
      });
      schedule(intervalMs);
    } catch {
      if (!running) return; // stopped: report nothing
      const failures = state.consecutiveFailures + 1;
      publish({
        ...state,
        status: 'reconnecting',
        consecutiveFailures: failures,
        nextAttemptAt: null,
      });
      schedule(nextDelayMs(failures, intervalMs, maxBackoffMs));
    } finally {
      if (inFlight === controller) inFlight = null;
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      void poll();
    },
    stop() {
      running = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      inFlight?.abort();
      inFlight = null;
    },
    state: () => state,
  };
}

export type SnapshotPoller = ReturnType<typeof createSnapshotPoller>;
