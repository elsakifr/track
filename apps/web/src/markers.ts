/**
 * Which map markers to add, move or remove for a new set of positions (#12). Pure, so the
 * MapLibre code only applies the result.
 */
export type LngLat = { lat: number; lon: number };

export type MarkerChanges = {
  add: (LngLat & { id: string })[];
  move: (LngLat & { id: string })[];
  remove: string[];
};

export function diffMarkers(
  current: ReadonlyMap<string, LngLat>,
  next: ReadonlyMap<string, LngLat>,
): MarkerChanges {
  const changes: MarkerChanges = { add: [], move: [], remove: [] };
  for (const [id, p] of next) {
    const shown = current.get(id);
    if (!shown) changes.add.push({ id, lat: p.lat, lon: p.lon });
    else if (shown.lat !== p.lat || shown.lon !== p.lon)
      changes.move.push({ id, lat: p.lat, lon: p.lon });
  }
  for (const id of current.keys()) if (!next.has(id)) changes.remove.push(id);
  return changes;
}
