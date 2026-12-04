/**
 * Pure analysis for `pnpm demo:verify` (#13): latency of browser-observed positions and the
 * privacy of snapshot responses. No I/O, so it is unit-tested directly.
 *
 * Generated vs observed: the simulator records one fix per runner per second and uploads them
 * about every 5 s; the snapshot returns only each participant's latest fix, polled every 3 s. A
 * fix superseded by a newer one before any poll is never visible — that is expected, not a
 * latency failure — so latency is measured only for fixes the browser actually observed, from
 * `recorded_at` to the poller's `firstSeenAt`.
 */

export type Observation = { participant_id: string; recorded_at: string; firstSeenAt: number };

export type LatencySummary = {
  observed: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  over10s: number;
  over10sPct: number;
};

/** Nearest-rank percentile of sorted values. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new RangeError('no values');
  return sorted[
    Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  ]!;
}

export function summarizeLatency(observations: readonly Observation[]): LatencySummary {
  const latencies = observations
    .map((o) => o.firstSeenAt - Date.parse(o.recorded_at))
    .sort((a, b) => a - b);
  const over10s = latencies.filter((ms) => ms > 10_000).length;
  return {
    observed: latencies.length,
    p50Ms: latencies.length ? percentile(latencies, 50) : null,
    p95Ms: latencies.length ? percentile(latencies, 95) : null,
    maxMs: latencies.length ? latencies[latencies.length - 1]! : null,
    over10s,
    over10sPct: latencies.length ? (100 * over10s) / latencies.length : 0,
  };
}

/**
 * Splits observations into those from this run and outside any outage, and those affected by
 * the induced outage (recorded before recovery and first seen after it started).
 */
export function partitionObservations(
  observations: readonly Observation[],
  run: { startedAt: number; endedAt: number },
  outage: { startedAt: number; recoveredAt: number } | null,
) {
  const inRun = observations.filter((o) => {
    const recorded = Date.parse(o.recorded_at);
    return recorded >= run.startedAt && recorded <= run.endedAt;
  });
  if (!outage) return { normal: inRun, outageAffected: [] as Observation[] };
  const affected = (o: Observation) =>
    Date.parse(o.recorded_at) <= outage.recoveredAt && o.firstSeenAt >= outage.startedAt;
  return { normal: inRun.filter((o) => !affected(o)), outageAffected: inRun.filter(affected) };
}

/**
 * Displayed-position age (freshness): how old a runner's shown position has become when the map
 * replaces it with the next one — for consecutive observed fixes of one participant,
 * `next.firstSeenAt - previous.recorded_at`. This is how far behind the map can be (up to about
 * one upload interval plus one poll), unlike first-seen latency, which is how quickly a new fix
 * appears. Updates spanning `gap` (an induced outage) are returned separately in `acrossGap`.
 */
export function displayAgeBeforeUpdate(
  observations: readonly Observation[],
  gap: { startedAt: number; endedAt: number } | null,
): { normal: number[]; acrossGap: number[] } {
  const byParticipant = new Map<string, Observation[]>();
  for (const o of observations) {
    const list = byParticipant.get(o.participant_id) ?? [];
    list.push(o);
    byParticipant.set(o.participant_id, list);
  }
  const normal: number[] = [];
  const acrossGap: number[] = [];
  for (const list of byParticipant.values()) {
    list.sort((a, b) => a.firstSeenAt - b.firstSeenAt);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1]!;
      const next = list[i]!;
      const age = next.firstSeenAt - Date.parse(prev.recorded_at);
      const spansGap = !!gap && prev.firstSeenAt < gap.endedAt && next.firstSeenAt > gap.startedAt;
      (spansGap ? acrossGap : normal).push(age);
    }
  }
  return { normal: normal.sort((a, b) => a - b), acrossGap: acrossGap.sort((a, b) => a - b) };
}

export type PrivacyResult = {
  responses: number;
  distinctParticipants: string[];
  missingPublic: string[];
  privateSeen: string[];
  unexpected: string[];
  rowsWithExtraFields: number;
  /** Responses before any position exists (e.g. right after a reset) are empty. */
  emptyResponses: number;
  /** Empty responses after the first non-empty one: public runners disappeared. */
  emptyAfterData: number;
  /** Every non-empty response contains exactly the public participants. */
  everyResponseExactlyPublic: boolean;
};

const ALLOWED_FIELDS = 'accuracy_m,lat,lon,participant_id,recorded_at';

/** Checks every snapshot response body the browser received. */
export function checkPrivacy(
  responses: readonly unknown[][],
  publicIds: readonly string[],
  privateIds: readonly string[],
): PrivacyResult {
  const ids = (rows: unknown[]) =>
    rows
      .map((r) => (r as { participant_id?: unknown }).participant_id)
      .filter((id) => typeof id === 'string') as string[];
  const all = new Set(responses.flatMap(ids));
  const expected = [...publicIds].sort().join();
  return {
    responses: responses.length,
    distinctParticipants: [...all].sort(),
    missingPublic: publicIds.filter((id) => !all.has(id)),
    privateSeen: privateIds.filter((id) => all.has(id)),
    unexpected: [...all].filter((id) => !publicIds.includes(id) && !privateIds.includes(id)),
    rowsWithExtraFields: responses.flat().filter(
      (r) =>
        Object.keys(r as object)
          .sort()
          .join() !== ALLOWED_FIELDS,
    ).length,
    emptyResponses: responses.filter((rows) => rows.length === 0).length,
    emptyAfterData: (() => {
      const first = responses.findIndex((rows) => rows.length > 0);
      return first < 0 ? 0 : responses.slice(first).filter((rows) => rows.length === 0).length;
    })(),
    everyResponseExactlyPublic: responses
      .filter((rows) => rows.length > 0)
      .every((rows) => [...ids(rows)].sort().join() === expected),
  };
}

/** Fewer observed fixes per public runner than this cannot pass the latency check. */
export const MIN_OBSERVED_PER_RUNNER = 3;
export const MIN_PAGE_SAMPLES = 3;
export const TARGET_P95_MS = 10_000;

export type VerificationInput = {
  publicIds: readonly string[];
  simulatorExitCode: number | null;
  simulator: {
    runners: { generated: number; acknowledged: number }[];
    backlog: number;
    failedUploads: number;
  } | null;
  privacy: PrivacyResult;
  /** Participant IDs of the map markers, per page sample. */
  markerSamples: readonly (readonly string[])[];
  /** Markers that moved between consecutive samples outside the outage. */
  movement: readonly number[];
  signIns: number;
  navigations: number;
  outage: {
    during: { status: string; markerIds: readonly string[] } | null;
    recovered: boolean;
    movingAgain: boolean;
  } | null;
  latency: LatencySummary;
  /** Observed fixes in the run, for the minimum-data check. */
  observations: readonly Observation[];
};

/**
 * Every PASS/FAIL check of `pnpm demo:verify`. Each check needs positive evidence: empty or
 * insufficient data fails, it never passes vacuously.
 */
export function evaluateVerification(input: VerificationInput): [string, boolean][] {
  const expected = [...input.publicIds].sort().join();
  const isPublicSet = (ids: readonly string[]) => [...ids].sort().join() === expected;
  const sim = input.simulator;
  const perRunner = new Map<string, number>();
  for (const o of input.observations) {
    perRunner.set(o.participant_id, (perRunner.get(o.participant_id) ?? 0) + 1);
  }
  const p = input.privacy;
  return [
    ['simulator exited cleanly', input.simulatorExitCode === 0],
    [
      'all 20 runners generated positions',
      !!sim && sim.runners.length === 20 && sim.runners.every((r) => r.generated > 0),
    ],
    [
      'every generated position was acknowledged (backlog 0)',
      !!sim && sim.backlog === 0 && sim.runners.every((r) => r.acknowledged === r.generated),
    ],
    ['no failed uploads', !!sim && sim.failedUploads === 0],
    [
      'snapshots contain no private participant',
      p.privateSeen.length === 0 && p.unexpected.length === 0,
    ],
    [
      'every snapshot after startup has exactly the 15 public participants',
      p.responses > 0 &&
        p.responses > p.emptyResponses &&
        p.emptyAfterData === 0 &&
        p.everyResponseExactlyPublic &&
        p.missingPublic.length === 0,
    ],
    ['snapshot rows carry no extra fields', p.responses > 0 && p.rowsWithExtraFields === 0],
    [
      'map markers are exactly the 15 public participants (every sample)',
      input.markerSamples.length >= MIN_PAGE_SAMPLES && input.markerSamples.every(isPublicSet),
    ],
    [
      'all 15 markers moved between consecutive samples (outside the outage)',
      input.movement.length >= MIN_PAGE_SAMPLES - 1 &&
        input.movement.every((n) => n === input.publicIds.length),
    ],
    ['one anonymous sign-in, no page reload', input.signIns === 1 && input.navigations === 1],
    [
      'outage: markers kept and "Reconnecting" shown',
      !!input.outage?.during &&
        isPublicSet(input.outage.during.markerIds) &&
        input.outage.during.status.startsWith('Reconnecting'),
    ],
    [
      'outage: polling recovered and markers moved again',
      !!input.outage?.recovered && input.outage.movingAgain,
    ],
    [
      `enough observations (at least ${MIN_OBSERVED_PER_RUNNER} fixes for every public runner)`,
      input.publicIds.every((id) => (perRunner.get(id) ?? 0) >= MIN_OBSERVED_PER_RUNNER),
    ],
    [
      `p95 first-seen latency below ${TARGET_P95_MS / 1000} s`,
      input.latency.p95Ms !== null &&
        input.latency.observed >= input.publicIds.length * MIN_OBSERVED_PER_RUNNER &&
        input.latency.p95Ms < TARGET_P95_MS,
    ],
  ];
}
