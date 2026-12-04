import { describe, expect, it } from 'vitest';

import {
  checkPrivacy,
  displayAgeBeforeUpdate,
  evaluateVerification,
  partitionObservations,
  percentile,
  summarizeLatency,
} from './demo-verify-analysis.ts';
import type { Observation, VerificationInput } from './demo-verify-analysis.ts';

const T0 = Date.parse('2026-12-04T12:00:00.000Z');
const obs = (id: string, recordedS: number, seenS: number): Observation => ({
  participant_id: id,
  recorded_at: new Date(T0 + recordedS * 1000).toISOString(),
  firstSeenAt: T0 + seenS * 1000,
});

describe('latency', () => {
  it('nearest-rank percentiles', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile([7], 95)).toBe(7);
  });

  it('measures recorded_at → firstSeenAt for observed fixes only', () => {
    const summary = summarizeLatency([obs('a', 0, 4), obs('b', 0, 6), obs('a', 10, 21.5)]);
    expect(summary).toEqual({
      observed: 3,
      p50Ms: 6_000,
      p95Ms: 11_500,
      maxMs: 11_500,
      over10s: 1,
      over10sPct: (100 * 1) / 3,
    });
  });

  it('reports nothing (rather than inventing values) without observations', () => {
    expect(summarizeLatency([])).toMatchObject({
      observed: 0,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
    });
  });
});

describe('partitionObservations', () => {
  it('keeps only fixes recorded during the run and separates those hit by the outage', () => {
    const all = [
      obs('old', -100, 1), // from an earlier run
      obs('a', 5, 8),
      obs('a', 30, 52), // recorded before recovery, seen after the outage began
      obs('a', 60, 63),
    ];
    const { normal, outageAffected } = partitionObservations(
      all,
      { startedAt: T0, endedAt: T0 + 120_000 },
      { startedAt: T0 + 35_000, recoveredAt: T0 + 50_000 },
    );
    expect(normal.map((o) => o.firstSeenAt - T0)).toEqual([8_000, 63_000]);
    expect(outageAffected.map((o) => o.firstSeenAt - T0)).toEqual([52_000]);
  });
});

describe('displayAgeBeforeUpdate', () => {
  it('is the age of the shown fix when the next one appears; pairs across the gap separate', () => {
    const ages = displayAgeBeforeUpdate(
      [obs('a', 0, 2), obs('a', 5, 7), obs('a', 40, 52), obs('b', 1, 3), obs('b', 6, 9)],
      { startedAt: T0 + 20_000, endedAt: T0 + 50_000 },
    );
    // a: 7 - 0 = 7 s; (7 → 52) spans the gap: 52 - 5 = 47 s, reported separately; b: 9 - 1 = 8 s
    expect(ages).toEqual({ normal: [7_000, 8_000], acrossGap: [47_000] });
  });
});

describe('checkPrivacy', () => {
  const row = (id: string, extra: object = {}) => ({
    participant_id: id,
    recorded_at: 'x',
    lat: 1,
    lon: 2,
    accuracy_m: 5,
    ...extra,
  });

  it('passes when every response is exactly the public set', () => {
    const result = checkPrivacy(
      [
        [row('p1'), row('p2')],
        [row('p2'), row('p1')],
      ],
      ['p1', 'p2'],
      ['x1'],
    );
    expect(result).toMatchObject({
      responses: 2,
      missingPublic: [],
      privateSeen: [],
      unexpected: [],
      rowsWithExtraFields: 0,
      emptyResponses: 0,
      everyResponseExactlyPublic: true,
    });
  });

  it('ignores empty responses for the exact-set check but counts them', () => {
    const result = checkPrivacy([[], [row('p1'), row('p2')]], ['p1', 'p2'], ['x1']);
    expect(result).toMatchObject({ emptyResponses: 1, everyResponseExactlyPublic: true });
  });

  it('detects a private participant, a missing public one and extra fields', () => {
    const result = checkPrivacy(
      [[row('p1'), row('x1', { display_name: 'n' })]],
      ['p1', 'p2'],
      ['x1'],
    );
    expect(result.privateSeen).toEqual(['x1']);
    expect(result.missingPublic).toEqual(['p2']);
    expect(result.rowsWithExtraFields).toBe(1);
    expect(result.everyResponseExactlyPublic).toBe(false);
  });
});

describe('evaluateVerification', () => {
  const PUBLIC = Array.from({ length: 15 }, (_, i) => `p${i + 1}`);
  const PRIVATE = ['x1', 'x2', 'x3', 'x4', 'x5'];
  const rows = (ids: string[]) =>
    ids.map((id) => ({ participant_id: id, recorded_at: 'x', lat: 1, lon: 2, accuracy_m: 5 }));
  /** Observed fixes: `perRunner` per public runner, each first seen `latencyS` after recording. */
  const observed = (perRunner: number, latencyS = 2) =>
    PUBLIC.flatMap((id) =>
      Array.from({ length: perRunner }, (_, i) => obs(id, i * 5, i * 5 + latencyS)),
    );

  /** A passing run; each test changes one thing. */
  const good = (): VerificationInput => ({
    publicIds: PUBLIC,
    simulatorExitCode: 0,
    simulator: {
      runners: Array.from({ length: 20 }, () => ({ generated: 100, acknowledged: 100 })),
      backlog: 0,
      failedUploads: 0,
    },
    privacy: checkPrivacy([[], rows(PUBLIC), rows(PUBLIC)], PUBLIC, PRIVATE),
    markerSamples: [PUBLIC, PUBLIC, PUBLIC],
    movement: [15, 15],
    signIns: 1,
    navigations: 1,
    outage: {
      during: { status: 'Reconnecting…', markerIds: PUBLIC },
      recovered: true,
      movingAgain: true,
    },
    latency: summarizeLatency(observed(5)),
    observations: observed(5),
  });
  const failed = (input: VerificationInput) =>
    evaluateVerification(input)
      .filter(([, ok]) => !ok)
      .map(([name]) => name);

  it('passes a complete, healthy run', () => {
    expect(failed(good())).toEqual([]);
  });

  it('fails when a private participant appears in a snapshot', () => {
    const input = good();
    input.privacy = checkPrivacy([rows(PUBLIC), rows([...PUBLIC, 'x3'])], PUBLIC, PRIVATE);
    expect(failed(input)).toContain('snapshots contain no private participant');
  });

  it('fails when a private participant appears as a map marker', () => {
    const input = good();
    input.markerSamples = [PUBLIC, [...PUBLIC, 'x2'], PUBLIC];
    expect(failed(input)).toEqual([
      'map markers are exactly the 15 public participants (every sample)',
    ]);
  });

  it('fails when a public participant is missing after startup (snapshot or marker)', () => {
    const snapshot = good();
    snapshot.privacy = checkPrivacy([rows(PUBLIC), rows(PUBLIC.slice(1))], PUBLIC, PRIVATE);
    expect(failed(snapshot)).toContain(
      'every snapshot after startup has exactly the 15 public participants',
    );
    const emptied = good();
    emptied.privacy = checkPrivacy([rows(PUBLIC), [], rows(PUBLIC)], PUBLIC, PRIVATE);
    expect(failed(emptied)).toContain(
      'every snapshot after startup has exactly the 15 public participants',
    );
    const marker = good();
    marker.markerSamples = [PUBLIC, PUBLIC.slice(1), PUBLIC];
    expect(failed(marker)).toContain(
      'map markers are exactly the 15 public participants (every sample)',
    );
  });

  it('fails when p95 first-seen latency reaches 10 s', () => {
    const at = (latencyS: number) => {
      const input = good();
      input.observations = observed(5, latencyS);
      input.latency = summarizeLatency(input.observations);
      return failed(input);
    };
    expect(at(9.999)).toEqual([]);
    expect(at(10)).toEqual(['p95 first-seen latency below 10 s']);
  });

  it('fails when the map does not recover after the outage', () => {
    for (const outage of [
      {
        during: { status: 'Reconnecting…', markerIds: PUBLIC },
        recovered: false,
        movingAgain: false,
      },
      {
        during: { status: 'Reconnecting…', markerIds: PUBLIC },
        recovered: true,
        movingAgain: false,
      },
    ]) {
      expect(failed({ ...good(), outage })).toEqual([
        'outage: polling recovered and markers moved again',
      ]);
    }
    expect(failed({ ...good(), outage: null })).toEqual([
      'outage: markers kept and "Reconnecting" shown',
      'outage: polling recovered and markers moved again',
    ]);
  });

  it('never passes on empty or insufficient data', () => {
    const empty: VerificationInput = {
      ...good(),
      simulator: null,
      simulatorExitCode: null,
      privacy: checkPrivacy([], PUBLIC, PRIVATE),
      markerSamples: [],
      movement: [],
      outage: null,
      latency: summarizeLatency([]),
      observations: [],
    };
    const results = evaluateVerification(empty);
    expect(results.filter(([, ok]) => ok).map(([name]) => name)).toEqual([
      'snapshots contain no private participant', // nothing private seen — true, but not enough
      'one anonymous sign-in, no page reload',
    ]);
    // Only empty snapshots: not "exactly the public participants".
    expect(failed({ ...good(), privacy: checkPrivacy([[], []], PUBLIC, PRIVATE) })).toContain(
      'every snapshot after startup has exactly the 15 public participants',
    );
    // Two fixes per runner: too few to judge latency, even with a low p95.
    const few = { ...good(), observations: observed(2), latency: summarizeLatency(observed(2)) };
    expect(failed(few)).toEqual([
      'enough observations (at least 3 fixes for every public runner)',
      'p95 first-seen latency below 10 s',
    ]);
  });
});
