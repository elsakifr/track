import { describe, expect, it } from 'vitest';

import { observationRecorder } from './dev-observations';
import type { Observation } from './dev-observations';
import type { PollerState, ShownPosition } from './snapshot-poller';

const state = (positions: ShownPosition[]): PollerState => ({
  status: 'live',
  positions: new Map(positions.map((p) => [p.participant_id, p])),
  lastSuccessAt: 0,
  consecutiveFailures: 0,
  nextAttemptAt: null,
});
const pos = (id: string, recordedAt: string, firstSeenAt: number): ShownPosition => ({
  participant_id: id,
  recorded_at: recordedAt,
  lat: 59.33,
  lon: 18.06,
  accuracy_m: 5,
  firstSeenAt,
});

describe('observationRecorder', () => {
  it('records each fix once, with the poller firstSeenAt, and a newer fix separately', () => {
    const sink: Observation[] = [];
    const record = observationRecorder(sink);
    record(state([pos('a', 't1', 100), pos('b', 't1', 100)]));
    record(state([pos('a', 't1', 100), pos('b', 't2', 103)])); // a unchanged, b newer
    record(state([pos('a', 't1', 100)]));
    expect(sink).toEqual([
      { participant_id: 'a', recorded_at: 't1', firstSeenAt: 100 },
      { participant_id: 'b', recorded_at: 't1', firstSeenAt: 100 },
      { participant_id: 'b', recorded_at: 't2', firstSeenAt: 103 },
    ]);
  });
});
