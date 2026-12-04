/**
 * Development builds only (#13): records every position fix the first time the map shows it, so
 * `pnpm demo:verify` can measure latency from `recorded_at` to `firstSeenAt` (the poller's own
 * timestamp). Production builds never call this (`import.meta.env.DEV` is false there).
 */
import type { PollerState } from './snapshot-poller';

export type Observation = { participant_id: string; recorded_at: string; firstSeenAt: number };

/** Returns a recorder that appends each new (participant, fix) once to `sink`. */
export function observationRecorder(sink: Observation[]) {
  const seen = new Set<string>();
  return (state: PollerState) => {
    for (const p of state.positions.values()) {
      const key = `${p.participant_id}|${p.recorded_at}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sink.push({
        participant_id: p.participant_id,
        recorded_at: p.recorded_at,
        firstSeenAt: p.firstSeenAt,
      });
    }
  };
}

declare global {
  interface Window {
    /** Set in development builds only; read by `pnpm demo:verify`. */
    __trackObservations?: Observation[];
  }
}
