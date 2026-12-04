/**
 * The 20-runner demo simulator (#11). Every runner signs in with its own local demo account and
 * uploads through the tracking-client — `InMemoryPositionQueue`, `Uploader` and
 * `createHttpTransport` — exactly like a real source; there is no upload, retry or
 * acknowledgement logic here. The CLI (simulate.ts) calls `tick()` every second and `flush()`
 * about every five seconds; tests call them directly.
 */
import { CONTRACT_VERSION } from '@track/shared';
import type { PositionEvent } from '@track/shared';
import {
  createHttpTransport,
  InMemoryPositionQueue,
  InMemoryRejectedEventStore,
  Uploader,
} from '@track/tracking-client';
import type { Transport, UploadOutcome } from '@track/tracking-client';

import { demoCourse } from './course.ts';
import type { Point } from './course.ts';
import { assertLocalUrl } from './demo.ts';
import type { DemoRunner } from './demo.ts';
import { courseWalker, runnerProfile } from './movement.ts';
import type { RunnerProfile } from './movement.ts';
import { createSession } from './session.ts';
import type { Session } from './session.ts';

/** One fetch for Auth and ingest; the platform `fetch` fits. */
export type SimulatorFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    redirect: 'error';
    signal?: unknown;
  },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}>;

export type SimulatorOptions = {
  supabaseUrl: string;
  /** The local stack's client-safe anon key (never the service-role key). */
  anonKey: string;
  runners: readonly DemoRunner[];
  fetch: SimulatorFetch;
  course?: readonly Point[];
  now?: () => number;
  newEventId?: () => string;
  /** Uploader jitter; injected in tests. */
  random?: () => number;
};

/** A paused (401/403) uploader is resumed with a fresh session at most this often. */
export const RESUME_INTERVAL_MS = 30_000;

type SimulatedRunner = {
  runner: DemoRunner;
  profile: RunnerProfile;
  session: Session;
  queue: InMemoryPositionQueue;
  rejected: InMemoryRejectedEventStore;
  uploader: Uploader;
  generated: number;
  lastResumeAt: number;
};

export type RunnerStats = {
  number: number;
  visibility: 'public' | 'private';
  generated: number;
  acknowledged: number;
  backlog: number;
  rejected: number;
  state: string;
};

export type SimulatorStats = {
  elapsedS: number;
  activeRunners: number;
  generated: number;
  acknowledged: number;
  backlog: number;
  rejected: number;
  /** Upload attempts by outcome (`response` = the server answered and the batch was processed). */
  uploads: Record<UploadOutcome['kind'], number>;
  /** Rejections by code, e.g. `outside_window` when the race is not live. */
  rejectionCodes: Record<string, number>;
  /**
   * Seconds from `recorded_at` until ingest acknowledged the position (accepted or duplicate).
   * Upload delay only — not the end-to-end latency to the map, which #13 measures.
   */
  uploadDelayS: { p50: number; p95: number; max: number; samples: number } | null;
  runners: RunnerStats[];
};

const MAX_DELAY_SAMPLES = 50_000;

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;

export function createSimulator(options: SimulatorOptions) {
  assertLocalUrl(options.supabaseUrl);
  const now = options.now ?? Date.now;
  const newEventId = options.newEventId ?? (() => crypto.randomUUID());
  const walker = courseWalker(options.course ?? demoCourse());
  const startedAt = now();
  const uploads: Record<UploadOutcome['kind'], number> = {
    response: 0,
    retryable: 0,
    unauthorized: 0,
    fatal: 0,
  };
  const rejectionCodes: Record<string, number> = {};
  const delaysMs: number[] = [];
  let stopped = false;

  /** Counts outcomes and upload delays around the real transport; changes nothing. */
  const observe =
    (transport: Transport): Transport =>
    async (batch) => {
      const outcome = await transport(batch);
      uploads[outcome.kind] += 1;
      if (outcome.kind === 'response') {
        const at = now();
        const recorded = new Map(batch.map((e) => [e.event_id, Date.parse(e.recorded_at)]));
        for (const id of [...outcome.accepted, ...outcome.duplicates]) {
          const t = recorded.get(id);
          if (t !== undefined && delaysMs.length < MAX_DELAY_SAMPLES) delaysMs.push(at - t);
        }
        for (const { reason } of outcome.rejected) {
          const code = reason.split(':')[0]!;
          rejectionCodes[code] = (rejectionCodes[code] ?? 0) + 1;
        }
      }
      return outcome;
    };

  const runners: SimulatedRunner[] = options.runners.map((runner) => {
    const session = createSession({
      supabaseUrl: options.supabaseUrl,
      anonKey: options.anonKey,
      email: runner.email,
      password: runner.password,
      fetch: options.fetch,
      now,
    });
    const queue = new InMemoryPositionQueue();
    const rejected = new InMemoryRejectedEventStore();
    const uploader = new Uploader({
      queue,
      rejectedStore: rejected,
      transport: observe(
        createHttpTransport({
          supabaseUrl: options.supabaseUrl,
          deviceId: runner.deviceId,
          getAccessToken: () => session.getAccessToken(),
          apiKey: options.anonKey,
          fetch: options.fetch,
        }),
      ),
      ...(options.random ? { random: options.random } : {}),
    });
    return {
      runner,
      profile: runnerProfile(runner.number),
      session,
      queue,
      rejected,
      uploader,
      generated: 0,
      lastResumeAt: Number.NEGATIVE_INFINITY,
    };
  });

  /** The position of runner `r` at time `t`, as a contract event. */
  const eventAt = (r: SimulatedRunner, t: number): PositionEvent => {
    const elapsedS = (t - startedAt) / 1000;
    const p = walker.at(r.profile.startOffsetM + r.profile.speedMps * elapsedS);
    return {
      contract_version: CONTRACT_VERSION,
      event_id: newEventId(),
      source_type: 'simulator',
      // The real wall-clock time of the fix, so #13 can measure latency from it.
      recorded_at: new Date(t).toISOString(),
      lat: Math.round(p.lat * 1e7) / 1e7,
      lon: Math.round(p.lon * 1e7) / 1e7,
      accuracy_m: 5,
      altitude_m: null,
      speed_mps: r.profile.speedMps,
      heading_deg: (Math.round(p.headingDeg * 10) / 10) % 360,
    };
  };

  return {
    /** Signs every runner in once, so a wrong setup fails at the start. */
    async start(): Promise<void> {
      await Promise.all(runners.map((r) => r.session.getAccessToken()));
    },

    /** One GPS fix per runner, queued (call about once per second). */
    async tick(): Promise<void> {
      if (stopped) return;
      const t = now();
      await Promise.all(
        runners.map(async (r) => {
          await r.queue.enqueue([eventAt(r, t)]);
          r.generated += 1;
        }),
      );
    },

    /**
     * Asks every uploader to send its backlog (call about every five seconds). A runner paused
     * because its token was refused gets a fresh session and is resumed (at most every 30 s).
     * Resolves when these uploads have finished.
     */
    async flush(): Promise<void> {
      if (stopped) return;
      const t = now();
      await Promise.all(
        runners.map(async (r) => {
          if (r.uploader.status().state === 'paused_unauthorized') {
            if (t - r.lastResumeAt < RESUME_INTERVAL_MS) return;
            r.lastResumeAt = t;
            r.session.invalidate();
            await r.uploader.resume();
            return;
          }
          await r.uploader.flush();
        }),
      );
    },

    async stats(): Promise<SimulatorStats> {
      const perRunner = await Promise.all(
        runners.map(async (r): Promise<RunnerStats> => {
          const backlog = await r.queue.size();
          const rejected = (await r.rejected.list()).length;
          return {
            number: r.runner.number,
            visibility: r.runner.visibility,
            generated: r.generated,
            acknowledged: r.generated - backlog - rejected,
            backlog,
            rejected,
            state: r.uploader.status().state,
          };
        }),
      );
      const sum = (key: 'generated' | 'acknowledged' | 'backlog' | 'rejected') =>
        perRunner.reduce((total, r) => total + r[key], 0);
      const sorted = [...delaysMs].sort((a, b) => a - b);
      return {
        elapsedS: Math.round((now() - startedAt) / 1000),
        activeRunners: perRunner.filter(
          (r) => !r.state.startsWith('paused') && r.state !== 'stopped',
        ).length,
        generated: sum('generated'),
        acknowledged: sum('acknowledged'),
        backlog: sum('backlog'),
        rejected: sum('rejected'),
        uploads: { ...uploads },
        rejectionCodes: { ...rejectionCodes },
        uploadDelayS:
          sorted.length === 0
            ? null
            : {
                p50: percentile(sorted, 50) / 1000,
                p95: percentile(sorted, 95) / 1000,
                max: sorted[sorted.length - 1]! / 1000,
                samples: sorted.length,
              },
        runners: perRunner,
      };
    },

    /**
     * Graceful stop: no new positions, one last upload attempt per runner (bounded by the
     * transport's timeout), then every uploader is stopped. Returns the final statistics.
     */
    async stop(): Promise<SimulatorStats> {
      if (!stopped) {
        stopped = true;
        await Promise.all(
          runners.map(async (r) => {
            const state = r.uploader.status().state;
            if (state !== 'paused_unauthorized' && state !== 'paused_fatal') {
              await r.uploader.connectivityRestored(); // try now, even if a retry was scheduled
            }
            await r.uploader.stop();
          }),
        );
      }
      return this.stats();
    },
  };
}

export type Simulator = ReturnType<typeof createSimulator>;
