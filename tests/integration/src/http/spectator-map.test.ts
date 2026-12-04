/**
 * The web map's data source (#12) against the local stack: the spectator module the map uses
 * (apps/web/src/spectator-api.ts), with a real anonymous session, sees exactly the 15 public demo
 * runners and none of the 5 private ones, and reuses one anonymous session across polls. The
 * fuller privacy and latency verification is #13. Needs `pnpm db:start`.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createSpectatorApi } from '../../../../apps/web/src/spectator-api.ts';
import type { ApiFetch, KeyValueStorage } from '../../../../apps/web/src/spectator-api.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = JSON.parse(
  execFileSync(join(repoRoot, 'node_modules/.bin/supabase'), ['status', '-o', 'json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }),
) as { API_URL: string; ANON_KEY: string; SERVICE_ROLE_KEY: string };
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(stack.API_URL)) {
  throw new Error(`Refusing to run against a non-local Supabase: ${stack.API_URL}`);
}

const RACE = 'd0000000-0000-4000-8000-000000000002';
const participant = (n: number) => `d1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PUBLIC = Array.from({ length: 15 }, (_, i) => participant(i + 1));
const PRIVATE = Array.from({ length: 5 }, (_, i) => participant(i + 16));
const NODE_ARGS = ['--experimental-strip-types', '--no-warnings=ExperimentalWarning'];

const data = new Map<string, string>();
const storage: KeyValueStorage = {
  getItem: (k) => data.get(k) ?? null,
  setItem: (k, v) => void data.set(k, v),
  removeItem: (k) => void data.delete(k),
};
const api = createSpectatorApi({
  supabaseUrl: stack.API_URL,
  anonKey: stack.ANON_KEY,
  fetch: ((url, init) => fetch(url, init)) as ApiFetch,
  storage,
});

beforeAll(() => {
  // A live demo race with a recent position for every one of the 20 runners.
  for (const script of ['demo-setup.ts', 'simulate.ts']) {
    execFileSync(
      process.execPath,
      [
        ...NODE_ARGS,
        `tools/simulator/src/${script}`,
        ...(script === 'simulate.ts' ? ['--duration', '6'] : []),
      ],
      { cwd: repoRoot, stdio: 'ignore' },
    );
  }
}, 60_000);

afterAll(async () => {
  // Delete the anonymous user this test created (its ID is the token's subject).
  const stored = data.get('track.spectator.session');
  if (!stored) return;
  const token = (JSON.parse(stored) as { accessToken: string }).accessToken;
  const sub = (
    JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as {
      sub: string;
    }
  ).sub;
  await fetch(`${stack.API_URL}/auth/v1/admin/users/${sub}`, {
    method: 'DELETE',
    headers: { apikey: stack.SERVICE_ROLE_KEY, Authorization: `Bearer ${stack.SERVICE_ROLE_KEY}` },
  });
});

describe('the map data source for an anonymous spectator', () => {
  it('returns exactly the 15 public runners and none of the 5 private ones', async () => {
    const rows = await api.getSnapshot(RACE);
    const ids = rows.map((r) => r.participant_id).sort();
    expect(ids).toEqual([...PUBLIC].sort());
    for (const id of PRIVATE) expect(ids).not.toContain(id);
    // IDs, coordinates and time only: no names or user data.
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(
        ['accuracy_m', 'lat', 'lon', 'participant_id', 'recorded_at'].sort(),
      );
    }
  });

  it('reuses one anonymous session across polls', async () => {
    for (let i = 0; i < 3; i++) {
      const rows = await api.getSnapshot(RACE);
      expect(rows).toHaveLength(15);
    }
    expect(api.signInCount()).toBe(1);
    const token = (JSON.parse(data.get('track.spectator.session')!) as { accessToken: string })
      .accessToken;
    const claims = JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as {
      is_anonymous?: boolean;
      role?: string;
    };
    expect(claims).toMatchObject({ is_anonymous: true, role: 'authenticated' });
  });
});
