/**
 * Minimal live map (#12): one marker per participant the snapshot returns, updated by polling.
 * Markers carry no names (the snapshot has none). No Realtime, search or follow mode.
 */
import { Map as MapLibreMap, Marker, NavigationControl } from 'maplibre-gl';
import type { StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { WebConfig } from './config';
import { observationRecorder } from './dev-observations';
import { diffMarkers } from './markers';
import type { LngLat } from './markers';
import { createSnapshotPoller } from './snapshot-poller';
import type { PollerState } from './snapshot-poller';
import { createSpectatorApi } from './spectator-api';

/**
 * The synthetic demo course's area (a ~2 km × 1.2 km loop around 59.3326, 18.0649; see
 * tools/simulator/src/course.ts), with a small margin.
 */
const DEMO_COURSE_BOUNDS: [[number, number], [number, number]] = [
  [18.0455, 59.3262],
  [18.0843, 59.339],
];

/** OpenStreetMap raster tiles: free and keyless, fine for local demos (not for production). */
const MAP_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution:
        '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

function localStorageOrNull(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function statusText(state: PollerState | null, now: number): string {
  if (!state || state.status === 'connecting') return 'Connecting…';
  const count = state.positions.size;
  const age =
    state.lastSuccessAt === null
      ? ''
      : `updated ${Math.max(0, Math.round((now - state.lastSuccessAt) / 1000))} s ago`;
  if (state.status === 'live') return `Live · ${count} runner${count === 1 ? '' : 's'} · ${age}`;
  return `Reconnecting… · ${count} runner${count === 1 ? '' : 's'} shown${age ? ` · last ${age}` : ''}`;
}

export function LiveMap({ config }: { config: WebConfig }) {
  const container = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<PollerState | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // One API (and so one anonymous session) per map, shared by React StrictMode's second mount.
  const api = useMemo(
    () =>
      createSpectatorApi({
        supabaseUrl: config.supabaseUrl,
        anonKey: config.anonKey,
        fetch: (url, init) => fetch(url, init),
        storage: localStorageOrNull(),
      }),
    [config],
  );

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const map = new MapLibreMap({
      container: element,
      style: MAP_STYLE,
      bounds: DEMO_COURSE_BOUNDS,
      fitBoundsOptions: { padding: 24 },
      attributionControl: { compact: false },
    });
    map.addControl(new NavigationControl({ showCompass: false }), 'top-right');

    const markers = new Map<string, Marker>();
    const shown = new Map<string, LngLat>();
    // Development only: first-seen times for the latency measurement (#13, `pnpm demo:verify`).
    const recordObservations = import.meta.env.DEV
      ? observationRecorder((window.__trackObservations ??= []))
      : undefined;
    const poller = createSnapshotPoller({
      fetchSnapshot: (signal) => api.getSnapshot(config.raceId, signal),
      onUpdate: (next) => {
        setState(next);
        recordObservations?.(next);
        const changes = diffMarkers(shown, next.positions);
        for (const p of changes.add) {
          const dot = document.createElement('div');
          dot.className = 'runner-marker';
          dot.dataset.participantId = p.id; // already in the snapshot; used by `pnpm demo:verify`
          markers.set(p.id, new Marker({ element: dot }).setLngLat([p.lon, p.lat]).addTo(map));
          shown.set(p.id, p);
        }
        for (const p of changes.move) {
          markers.get(p.id)?.setLngLat([p.lon, p.lat]);
          shown.set(p.id, p);
        }
        for (const id of changes.remove) {
          markers.get(id)?.remove();
          markers.delete(id);
          shown.delete(id);
        }
      },
    });
    poller.start();
    const clock = setInterval(() => setNow(Date.now()), 1_000);

    return () => {
      clearInterval(clock);
      poller.stop();
      for (const marker of markers.values()) marker.remove();
      map.remove();
    };
  }, [api, config]);

  return (
    <div className="live-map">
      <div ref={container} className="live-map-canvas" />
      <div
        className={`live-map-status ${state?.status === 'reconnecting' ? 'is-reconnecting' : ''}`}
        role="status"
        aria-live="polite"
      >
        {statusText(state, now)}
      </div>
    </div>
  );
}
