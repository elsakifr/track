/**
 * Deterministic movement along the synthetic demo course (#11): each runner has a fixed speed and
 * start offset, so its position depends only on the elapsed time. No randomness, no noise.
 */
import type { Point } from './course.ts';
import { distanceM } from './course.ts';

export type RunnerProfile = {
  /** Metres per second; 2.40–3.92 m/s (about 4:15–6:56 min/km), different for every runner. */
  speedMps: number;
  /** Metres along the course at the start, so runners do not overlap. */
  startOffsetM: number;
};

/** Runner 1..20: distinct speeds (n·7 mod 20 is a permutation of 0..19) and a 10 m spacing. */
export function runnerProfile(n: number): RunnerProfile {
  return { speedMps: 2.4 + ((n * 7) % 20) * 0.08, startOffsetM: (n - 1) * 10 };
}

export type CoursePosition = Point & { headingDeg: number };

/** Positions along a closed course by distance; distances beyond one lap wrap around. */
export function courseWalker(course: readonly Point[]) {
  const cumulative = [0];
  for (let i = 1; i < course.length; i++) {
    cumulative.push(cumulative[i - 1]! + distanceM(course[i - 1]!, course[i]!));
  }
  const lengthM = cumulative[cumulative.length - 1]!;

  const at = (distance: number): CoursePosition => {
    const d = ((distance % lengthM) + lengthM) % lengthM;
    let i = 1;
    while (i < cumulative.length - 1 && cumulative[i]! < d) i++;
    const a = course[i - 1]!;
    const b = course[i]!;
    const segment = cumulative[i]! - cumulative[i - 1]!;
    const f = segment === 0 ? 0 : (d - cumulative[i - 1]!) / segment;
    return {
      lat: a.lat + (b.lat - a.lat) * f,
      lon: a.lon + (b.lon - a.lon) * f,
      headingDeg: bearingDeg(a, b),
    };
  };
  return { lengthM, at };
}

function bearingDeg(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const y = Math.sin((b.lon - a.lon) * rad) * Math.cos(b.lat * rad);
  const x =
    Math.cos(a.lat * rad) * Math.sin(b.lat * rad) -
    Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lon - a.lon) * rad);
  const deg = (Math.atan2(y, x) / rad + 360) % 360;
  return deg >= 360 ? 0 : deg;
}
