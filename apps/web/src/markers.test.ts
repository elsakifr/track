import { describe, expect, it } from 'vitest';

import { isPrivilegedKey, readConfig } from './config';
import { diffMarkers } from './markers';

const at = (lat: number, lon = 18.06) => ({ lat, lon });

describe('diffMarkers', () => {
  it('adds new participants, moves changed ones, removes missing ones, leaves the rest', () => {
    const current = new Map([
      ['a', at(59.33)],
      ['b', at(59.331)],
      ['c', at(59.332)],
    ]);
    const next = new Map([
      ['a', at(59.33)], // unchanged
      ['b', at(59.3315)], // moved
      ['d', at(59.333)], // new
    ]);
    expect(diffMarkers(current, next)).toEqual({
      add: [{ id: 'd', lat: 59.333, lon: 18.06 }],
      move: [{ id: 'b', lat: 59.3315, lon: 18.06 }],
      remove: ['c'],
    });
  });

  it('removes everything for an empty snapshot and adds everything on the first one', () => {
    const shown = new Map([['a', at(59.33)]]);
    expect(diffMarkers(shown, new Map())).toEqual({ add: [], move: [], remove: ['a'] });
    expect(diffMarkers(new Map(), shown).add).toEqual([{ id: 'a', lat: 59.33, lon: 18.06 }]);
  });
});

describe('configuration', () => {
  const jwt = (role: string) =>
    `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.sig`;
  const env = {
    VITE_SUPABASE_URL: 'http://127.0.0.1:54321',
    VITE_SUPABASE_ANON_KEY: jwt('anon'),
    VITE_DEMO_RACE_ID: 'd0000000-0000-4000-8000-000000000002',
  };

  it('accepts browser-safe values', () => {
    expect(readConfig(env)).toEqual({
      supabaseUrl: env.VITE_SUPABASE_URL,
      anonKey: env.VITE_SUPABASE_ANON_KEY,
      raceId: env.VITE_DEMO_RACE_ID,
    });
  });

  it.each([['sb_secret_abc'], [jwt('service_role')]])('refuses a privileged key (%s)', (key) => {
    expect(isPrivilegedKey(key)).toBe(true);
    expect(readConfig({ ...env, VITE_SUPABASE_ANON_KEY: key })).toMatch(/privileged key/);
  });

  it('explains missing values instead of failing', () => {
    expect(readConfig({})).toMatch(/Set VITE_SUPABASE_URL/);
    expect(readConfig({ ...env, VITE_DEMO_RACE_ID: 'demo' })).toMatch(/UUID/);
  });
});
