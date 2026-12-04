/**
 * `pnpm demo:verify` — end-to-end verification of the 20-runner demonstration (#13). LOCAL ONLY;
 * a development tool, not production infrastructure. Needs `pnpm db:start` and Google Chrome.
 *
 * It runs the real pieces — `demo:setup`, the simulator CLI, the web app (Vite) and headless
 * Chrome (DevTools protocol, no extra dependency) — and checks:
 *   - all 20 runners upload; the browser shows exactly the 15 public runners, as snapshot rows
 *     and as map markers, never one of the 5 private ones; markers keep moving without a reload;
 *   - latency from `recorded_at` to the map poller's `firstSeenAt` for every fix the browser
 *     observed (development builds expose these on `window.__trackObservations`);
 *   - an induced snapshot outage: markers stay, "Reconnecting" shows, polling recovers.
 * Exit code 0 when every check passes (including p95 latency < 10 s), 1 otherwise.
 *
 *   pnpm demo:verify                       # 180 s run, 15 s outage half-way
 *   pnpm demo:verify --duration 300 --json # also print the full report as one JSON line
 *
 * Simulator, browser and this script run on the same machine and use the same system clock.
 */
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEMO_RACE_ID, demoRunners } from './demo.ts';
import {
  checkPrivacy,
  displayAgeBeforeUpdate,
  evaluateVerification,
  partitionObservations,
  percentile,
  summarizeLatency,
} from './demo-verify-analysis.ts';
import type { LatencySummary, Observation } from './demo-verify-analysis.ts';
import { localStack } from './local-stack.ts';
import type { SimulatorStats } from './simulator.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const NODE_ARGS = ['--experimental-strip-types', '--no-warnings=ExperimentalWarning'];
const WEB_PORT = 5174;
const SAMPLE_EVERY_MS = 10_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PUBLIC_IDS = demoRunners()
  .filter((r) => r.visibility === 'public')
  .map((r) => r.participantId);
const PRIVATE_IDS = demoRunners()
  .filter((r) => r.visibility === 'private')
  .map((r) => r.participantId);

function parseArgs(argv: string[]) {
  const opts = { durationS: 180, outageS: 15, outageAtS: null as number | null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const num = () => {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) throw new Error(`${arg} needs a positive number.`);
      return v;
    };
    if (arg === '--duration') opts.durationS = num();
    else if (arg === '--outage') opts.outageS = num();
    else if (arg === '--outage-at') opts.outageAtS = num();
    else if (arg === '--json') opts.json = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (opts.durationS < 60) throw new Error('--duration must be at least 60 s.');
  return { ...opts, outageAtS: opts.outageAtS ?? Math.round(opts.durationS / 2) };
}

function chromePath(): string {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter((p): p is string => !!p);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('Google Chrome not found; set CHROME_PATH.');
  return found;
}

/** Resolves with the child's stdout once it contains `pattern`. */
function waitForOutput(child: ChildProcess, pattern: RegExp, timeoutMs: number): Promise<void> {
  return new Promise((done, fail) => {
    let out = '';
    const timer = setTimeout(() => fail(new Error(`Timed out waiting for ${pattern}`)), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (pattern.test(out)) {
        clearTimeout(timer);
        done();
      }
    });
    child.on('exit', () => fail(new Error(`Process exited before ${pattern}`)));
  });
}

/** A minimal DevTools-protocol client for one page. */
async function openPage(port: number) {
  let target: { type: string; webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 50 && !target; i++) {
    try {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
        type: string;
        webSocketDebuggerUrl: string;
      }[];
      target = list.find((t) => t.type === 'page');
    } catch {
      // not ready yet
    }
    if (!target) await sleep(200);
  }
  if (!target) throw new Error('No Chrome page target.');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let nextId = 0;
  const pending = new Map<number, (result: Record<string, unknown>) => void>();
  const listeners: ((method: string, params: Record<string, unknown>) => void)[] = [];
  ws.addEventListener('message', (m) => {
    const msg = JSON.parse(String(m.data)) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: Record<string, unknown>;
    };
    if (msg.id !== undefined) {
      pending.get(msg.id)?.(msg.result ?? {});
      pending.delete(msg.id);
    } else if (msg.method) for (const l of listeners) l(msg.method, msg.params ?? {});
  });
  const send = (method: string, params: object = {}) =>
    new Promise<Record<string, unknown>>((r) => {
      const id = ++nextId;
      pending.set(id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async <T>(expression: string): Promise<T> =>
    ((await send('Runtime.evaluate', { expression, returnByValue: true })).result as { value: T })
      .value;
  return {
    send,
    evaluate,
    on: (l: (typeof listeners)[number]) => listeners.push(l),
    close: () => ws.close(),
  };
}

type PageSample = { at: number; status: string; markers: Record<string, string> };

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const stack = localStack(); // refuses a non-local Supabase
  const children: ChildProcess[] = [];
  const profile = mkdtempSync(join(tmpdir(), 'track-demo-verify-'));
  const cleanup = async () => {
    const running = children.filter((c) => c.exitCode === null && c.signalCode === null);
    await Promise.all(
      running.map(
        (c) =>
          new Promise<void>((done) => {
            const timer = setTimeout(() => {
              c.kill('SIGKILL');
              done();
            }, 5_000);
            c.once('exit', () => {
              clearTimeout(timer);
              done();
            });
            c.kill('SIGTERM');
          }),
      ),
    );
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  process.on('SIGINT', () => {
    void cleanup().then(() => process.exit(130));
  });

  try {
    const log = (line: string) => process.stdout.write(`${line}\n`);
    log(
      `Verifying the demo for ${opts.durationS} s (outage of ${opts.outageS} s at ${opts.outageAtS} s)…`,
    );
    execFileSync(process.execPath, [...NODE_ARGS, 'tools/simulator/src/demo-setup.ts'], {
      cwd: repoRoot,
      stdio: 'ignore',
    });

    // The real web app, configured through VITE_* variables (browser-safe values only).
    const web = spawn(
      join(repoRoot, 'node_modules/.bin/vite'),
      ['--port', String(WEB_PORT), '--strictPort'],
      {
        cwd: join(repoRoot, 'apps/web'),
        env: {
          ...process.env,
          VITE_SUPABASE_URL: stack.url,
          VITE_SUPABASE_ANON_KEY: stack.anonKey,
          VITE_DEMO_RACE_ID: DEMO_RACE_ID,
        },
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    children.push(web);
    await waitForOutput(web, /Local:/, 30_000);

    const chrome = spawn(
      chromePath(),
      [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--window-size=1200,800',
        '--no-first-run',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    children.push(chrome);
    let port = 0;
    for (let i = 0; i < 100 && !port; i++) {
      try {
        port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
      } catch {
        await sleep(100);
      }
    }
    const page = await openPage(port);

    // Network evidence: every snapshot response body, anonymous sign-ins, navigations.
    const requests = new Map<string, { url: string; method: string }>();
    const snapshotBodies: unknown[][] = [];
    const bodyReads: Promise<void>[] = [];
    let signIns = 0;
    let navigations = 0;
    page.on((method, params) => {
      if (method === 'Network.requestWillBeSent') {
        const req = params.request as { url: string; method: string };
        requests.set(params.requestId as string, req);
        if (req.method === 'POST' && req.url.includes('/auth/v1/signup')) signIns++;
      } else if (method === 'Network.loadingFinished') {
        const req = requests.get(params.requestId as string);
        if (req?.method === 'POST' && req.url.includes('/rpc/get_race_snapshot')) {
          bodyReads.push(
            page.send('Network.getResponseBody', { requestId: params.requestId }).then((r) => {
              try {
                const rows = JSON.parse(r.body as string) as unknown;
                if (Array.isArray(rows)) snapshotBodies.push(rows);
              } catch {
                // an error body (e.g. during the outage) is not a snapshot
              }
            }),
          );
        }
      } else if (
        method === 'Page.frameNavigated' &&
        !(params.frame as { parentId?: string }).parentId
      ) {
        navigations++;
      }
    });
    await page.send('Network.enable');
    await page.send('Page.enable');
    await page.send('Page.navigate', { url: `http://localhost:${WEB_PORT}/` });

    const sample = async (): Promise<PageSample> => ({
      at: Date.now(),
      ...(await page.evaluate<Omit<PageSample, 'at'>>(`({
        status: document.querySelector('.live-map-status')?.textContent ?? '',
        markers: Object.fromEntries([...document.querySelectorAll('.runner-marker')]
          .map((m) => [m.dataset.participantId, m.style.transform])),
      })`)),
    });
    for (let i = 0; i < 60 && !(await sample()).status.startsWith('Live'); i++) await sleep(500);

    // The real simulator for the whole run.
    const runStartedAt = Date.now();
    const sim = spawn(
      process.execPath,
      [
        ...NODE_ARGS,
        'tools/simulator/src/simulate.ts',
        '--duration',
        String(opts.durationS),
        '--json',
      ],
      {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    children.push(sim);
    let simOut = '';
    sim.stdout.on('data', (c: Buffer) => (simOut += c.toString()));
    const simExit = new Promise<number | null>((r) => sim.on('exit', (code) => r(code)));

    // Sample the page, with one induced outage of the snapshot endpoint.
    const samples: PageSample[] = [];
    let outage: {
      startedAt: number;
      endedAt: number;
      recoveredAt: number | null;
      movingAgainAt: number | null;
      during: PageSample | null;
      before: PageSample | null;
    } | null = null;
    const outageAt = runStartedAt + opts.outageAtS * 1000;
    // The first uploads become visible after sign-in + ~5.5 s + up to one 3 s poll; sample from
    // then on. Every later 10 s window contains at least one new fix per runner (5 s uploads).
    await sleep(12_000);
    while (Date.now() < runStartedAt + opts.durationS * 1000) {
      if (!outage && Date.now() >= outageAt) {
        const before = await sample();
        await page.send('Network.setBlockedURLs', { urls: ['*get_race_snapshot*'] });
        outage = {
          startedAt: Date.now(),
          endedAt: 0,
          recoveredAt: null,
          movingAgainAt: null,
          during: null,
          before,
        };
        await sleep(opts.outageS * 1000);
        outage.during = await sample();
        await page.send('Network.setBlockedURLs', { urls: [] });
        outage.endedAt = Date.now();
        const atUnblock = outage.during.markers;
        for (let i = 0; i < 160 && (!outage.recoveredAt || !outage.movingAgainAt); i++) {
          const s = await sample();
          if (!outage.recoveredAt && s.status.startsWith('Live')) outage.recoveredAt = s.at;
          if (
            !outage.movingAgainAt &&
            Object.entries(s.markers).some(([id, t]) => atUnblock[id] !== t)
          ) {
            outage.movingAgainAt = s.at;
          }
          await sleep(250);
        }
        continue;
      }
      samples.push(await sample());
      await sleep(SAMPLE_EVERY_MS);
    }
    const simCode = await simExit;
    const runEndedAt = Date.now();
    await sleep(4_000); // one more poll, so the final fixes are seen
    samples.push(await sample());
    const observations =
      (await page.evaluate<Observation[] | null>('window.__trackObservations ?? null')) ?? [];
    await Promise.all(bodyReads);
    page.close();

    // ---- Analysis --------------------------------------------------------------------------
    const summary = JSON.parse(simOut.split('\nSUMMARY ')[1] ?? 'null') as SimulatorStats | null;
    const privacy = checkPrivacy(snapshotBodies, PUBLIC_IDS, PRIVATE_IDS);
    // Fixes recorded during the outage are superseded before recovery, so the browser jumps to
    // the newest fix afterwards: the outage shows as a gap in updates, not as late fixes. Latency
    // therefore covers every fix observed during the run; those first seen right after recovery
    // are also reported separately.
    const { normal, outageAffected } = partitionObservations(
      observations,
      { startedAt: runStartedAt, endedAt: runEndedAt },
      outage && { startedAt: outage.startedAt, recoveredAt: outage.recoveredAt ?? Date.now() },
    );
    const inRun = normal.concat(outageAffected);
    const latency = summarizeLatency(inRun);
    const afterRecovery = summarizeLatency(outageAffected);
    const ages = displayAgeBeforeUpdate(
      inRun,
      outage && { startedAt: outage.startedAt, endedAt: outage.recoveredAt ?? Date.now() },
    );
    const displayAge = ages.normal.length
      ? {
          updates: ages.normal.length,
          p50Ms: percentile(ages.normal, 50),
          p95Ms: percentile(ages.normal, 95),
          maxMs: ages.normal[ages.normal.length - 1]!,
          acrossOutage: ages.acrossGap.length,
          acrossOutageMaxMs: ages.acrossGap.length
            ? ages.acrossGap[ages.acrossGap.length - 1]!
            : null,
        }
      : null;
    const publicGenerated =
      summary?.runners
        .filter((r) => r.visibility === 'public')
        .reduce((n, r) => n + r.generated, 0) ?? 0;
    const observedPublic = new Set(inRun.map((o) => `${o.participant_id}|${o.recorded_at}`)).size;
    const outsideOutage = samples.filter(
      (s) => !outage || s.at < outage.startedAt || s.at > (outage.movingAgainAt ?? Infinity),
    );
    const movement = outsideOutage.slice(1).map((s, i) => {
      const prev = outsideOutage[i]!;
      return Object.keys(s.markers).filter(
        (id) => prev.markers[id] !== undefined && prev.markers[id] !== s.markers[id],
      ).length;
    });

    const checks = evaluateVerification({
      publicIds: PUBLIC_IDS,
      simulatorExitCode: simCode,
      simulator: summary && {
        runners: summary.runners,
        backlog: summary.backlog,
        failedUploads:
          summary.uploads.retryable + summary.uploads.unauthorized + summary.uploads.fatal,
      },
      privacy,
      markerSamples: samples.map((s) => Object.keys(s.markers)),
      movement,
      signIns,
      navigations,
      outage: outage && {
        during: outage.during && {
          status: outage.during.status,
          markerIds: Object.keys(outage.during.markers),
        },
        recovered: outage.recoveredAt !== null,
        movingAgain: outage.movingAgainAt !== null,
      },
      latency,
      observations: inRun,
    });

    const s = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`);
    const line = (l: LatencySummary) =>
      `observed ${l.observed}, p50 ${s(l.p50Ms)}, p95 ${s(l.p95Ms)}, max ${s(l.maxMs)}, over 10 s ${l.over10s} (${l.over10sPct.toFixed(1)} %)`;
    log('');
    log(
      `Positions: generated ${summary?.generated ?? '?'} (public ${publicGenerated}), acknowledged ${summary?.acknowledged ?? '?'}, observed by the browser ${observedPublic} distinct public fixes (${publicGenerated ? ((100 * observedPublic) / publicGenerated).toFixed(1) : '–'} % of public fixes; the snapshot shows only each runner's latest fix).`,
    );
    log(
      `Upload delay (simulator, recorded → acknowledged): p50 ${summary?.uploadDelayS?.p50.toFixed(1) ?? '–'} s, p95 ${summary?.uploadDelayS?.p95.toFixed(1) ?? '–'} s, max ${summary?.uploadDelayS?.max.toFixed(1) ?? '–'} s.`,
    );
    log(
      `First-seen latency (recorded_at → firstSeenAt: how quickly a new fix appears; NOT how far behind the map is): ${line(latency)}.`,
    );
    log(`  of which first seen right after the outage (included above): ${line(afterRecovery)}.`);
    log(
      `Displayed-position age before the next update (how far behind the map can be): ${displayAge ? `p50 ${s(displayAge.p50Ms)}, p95 ${s(displayAge.p95Ms)}, max ${s(displayAge.maxMs)} (${displayAge.updates} updates; ${displayAge.acrossOutage} updates across the outage reported separately, max ${s(displayAge.acrossOutageMaxMs)})` : '–'}.`,
    );
    log(`Markers moved between samples (of 15): ${movement.join(', ')}.`);
    log(
      `Privacy: ${privacy.responses} snapshot responses (${privacy.emptyResponses} empty at startup, ${privacy.emptyAfterData} empty later), ${privacy.distinctParticipants.length} distinct participants, ${privacy.privateSeen.length} private.`,
    );
    if (outage) {
      log(
        `Outage ${((outage.endedAt - outage.startedAt) / 1000).toFixed(1)} s: during it "${outage.during?.status}"; "Live" again ${outage.recoveredAt ? s(outage.recoveredAt - outage.endedAt) : 'never'} and markers moving ${outage.movingAgainAt ? s(outage.movingAgainAt - outage.endedAt) : 'never'} after it ended.`,
      );
    }
    log('');
    for (const [name, ok] of checks) log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (opts.json) {
      log(
        `REPORT ${JSON.stringify({ durationS: opts.durationS, checks: Object.fromEntries(checks), generated: summary?.generated, acknowledged: summary?.acknowledged, publicGenerated, observedPublic, uploadDelayS: summary?.uploadDelayS, latency, afterRecovery, displayAge, privacy: { ...privacy, distinctParticipants: privacy.distinctParticipants.length }, outage: outage && { durationMs: outage.endedAt - outage.startedAt, recoveredAfterMs: outage.recoveredAt && outage.recoveredAt - outage.endedAt, movingAgainAfterMs: outage.movingAgainAt && outage.movingAgainAt - outage.endedAt }, movementPerSample: movement, signIns, navigations })}`,
      );
    }
    process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
  } finally {
    await cleanup();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Verification failed.'}\n`);
  process.exit(1);
});
