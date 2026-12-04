/**
 * The synthetic demo course (#10): a generated, closed loop of about 5 km. Not a real route and
 * not derived from anyone's GPS data — just geometry, so no map data or GPX files are needed.
 */

export type Point = { lat: number; lon: number };

const CENTER: Point = { lat: 59.3326, lon: 18.0649 };
const SEMI_AXIS_NORTH_M = 600;
const SEMI_AXIS_EAST_M = 1000;
const POINTS = 360;
const EARTH_RADIUS_M = 6_371_000;

/** The loop as `POINTS` points; the last point is the first one again (closed). */
export function demoCourse(): Point[] {
  const metresPerDegLat = (Math.PI / 180) * EARTH_RADIUS_M;
  const metresPerDegLon = metresPerDegLat * Math.cos((CENTER.lat * Math.PI) / 180);
  const points: Point[] = [];
  for (let i = 0; i <= POINTS; i++) {
    const angle = ((i % POINTS) / POINTS) * 2 * Math.PI;
    points.push({
      lat: CENTER.lat + (SEMI_AXIS_NORTH_M * Math.sin(angle)) / metresPerDegLat,
      lon: CENTER.lon + (SEMI_AXIS_EAST_M * Math.cos(angle)) / metresPerDegLon,
    });
  }
  return points;
}

/** Great-circle distance in metres. */
export function distanceM(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

export function courseLengthM(points: Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += distanceM(points[i - 1]!, points[i]!);
  return total;
}
