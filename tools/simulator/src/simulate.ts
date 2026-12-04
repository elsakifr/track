/**
 * `pnpm demo:simulate` — moves the 20 demo runners along the synthetic course and uploads their
 * positions through the local `ingest` function (#11). LOCAL ONLY; needs `pnpm db:start`,
 * `pnpm db:reset` (seed) and `pnpm demo:setup`.
 *
 *   pnpm demo:simulate                  # until Ctrl+C (graceful; press twice to force)
 *   pnpm demo:simulate --duration 60    # stop after 60 s
 *   pnpm demo:simulate --json           # also print the final statistics as one JSON line
 *
 * One fix per runner per second, uploads about every five seconds. Prints counts only — never
 * tokens, passwords or coordinates.
 */
import { demoRunners } from './demo.ts';
import { localStack } from './local-stack.ts';
import { createSimulator } from './simulator.ts';
import type { SimulatorFetch, SimulatorStats } from './simulator.ts';

const FIX_INTERVAL_MS = 1_000;
const UPLOAD_INTERVAL_MS = 5_000;
const UPLOAD_OFFSET_MS = 500;
/** Shutdown gives up after this; each upload attempt alone may take up to 30 s (timeout). */
const SHUTDOWN_LIMIT_MS = 45_000;

function parseArgs(argv: string[]): { durationS: number | null; json: boolean } {
  let durationS: number | null = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--duration') {
      durationS = Number(argv[++i]);
      if (!Number.isFinite(durationS) || durationS <= 0) {
        throw new Error('--duration needs a positive number of seconds.');
      }
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return { durationS, json };
}

const line = (s: SimulatorStats) =>
  `[${String(s.elapsedS).padStart(4)} s] runners ${s.activeRunners}/${s.runners.length} active · ` +
  `positions ${s.generated} · acknowledged ${s.acknowledged} · backlog ${s.backlog} · ` +
  `rejected ${s.rejected} · uploads ok ${s.uploads.response}, failed ${s.uploads.retryable + s.uploads.unauthorized + s.uploads.fatal}\n`;

function summary(s: SimulatorStats): string {
  const lines = [`\nStopped after ${s.elapsedS} s.`, line(s).trimEnd()];
  for (const r of s.runners) {
    lines.push(
      `  runner ${String(r.number).padStart(2, '0')} (${r.visibility.padEnd(7)}) ` +
        `generated ${r.generated}, acknowledged ${r.acknowledged}, backlog ${r.backlog}, ` +
        `rejected ${r.rejected}, ${r.state}`,
    );
  }
  if (s.uploadDelayS) {
    const d = s.uploadDelayS;
    lines.push(
      `Upload delay (recorded_at → acknowledged by ingest): p50 ${d.p50.toFixed(1)} s, ` +
        `p95 ${d.p95.toFixed(1)} s, max ${d.max.toFixed(1)} s (${d.samples} positions). ` +
        'Not the map latency; #13 measures that.',
    );
  }
  if (s.rejectionCodes.outside_window) {
    lines.push(
      'Positions were rejected as outside_window: the race is not live; run `pnpm demo:setup`.',
    );
  }
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const { durationS, json } = parseArgs(process.argv.slice(2));
  const stack = localStack(); // refuses a non-local Supabase
  const simulator = createSimulator({
    supabaseUrl: stack.url,
    anonKey: stack.anonKey,
    runners: demoRunners(),
    fetch: ((url, init) => fetch(url, init as RequestInit)) as SimulatorFetch,
  });

  await simulator.start();
  process.stdout.write(
    `Simulating ${demoRunners().length} runners on the local demo race (Ctrl+C to stop).\n`,
  );

  const fixes = setInterval(() => void simulator.tick(), FIX_INTERVAL_MS);
  // Uploads run half a second after the fixes, so a new fix never lands while a batch is in
  // flight (the uploader would then send a second request right away: one per 5 s is enough,
  // well within the per-device rate limit of 30 requests per minute).
  let uploads: ReturnType<typeof setInterval> | undefined;
  const uploadsStart = setTimeout(() => {
    uploads = setInterval(() => {
      void simulator.flush().then(async () => process.stdout.write(line(await simulator.stats())));
    }, UPLOAD_INTERVAL_MS);
  }, UPLOAD_OFFSET_MS);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) {
      process.stdout.write('Forced stop; queued positions are discarded.\n');
      process.exit(1);
    }
    stopping = true;
    clearInterval(fixes);
    clearTimeout(uploadsStart);
    clearInterval(uploads);
    process.stdout.write('Stopping: uploading what is queued (Ctrl+C again to force)…\n');
    const limit = setTimeout(() => {
      process.stdout.write(
        `Shutdown did not finish within ${SHUTDOWN_LIMIT_MS / 1000} s; queued positions are discarded.\n`,
      );
      process.exit(2);
    }, SHUTDOWN_LIMIT_MS);
    const stats = await simulator.stop();
    clearTimeout(limit);
    process.stdout.write(summary(stats));
    if (stats.backlog > 0) {
      process.stdout.write(
        `${stats.backlog} positions could not be uploaded and are discarded (see backlog per runner).\n`,
      );
    }
    if (json) process.stdout.write(`SUMMARY ${JSON.stringify(stats)}\n`);
    process.exit(stats.backlog === 0 ? 0 : 2);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  if (durationS !== null) setTimeout(() => void shutdown(), durationS * 1000);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Simulator failed.'}\n`);
  process.exit(1);
});
