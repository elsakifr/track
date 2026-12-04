/**
 * Browser-safe configuration from `VITE_*` variables (apps/web/.env.local; see .env.example).
 * Everything here ships to every browser, so a secret or service-role key is refused.
 */
export type WebConfig = { supabaseUrl: string; anonKey: string; raceId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for keys that must never reach a browser: secret keys and service-role JWTs. */
export function isPrivilegedKey(key: string): boolean {
  if (key.startsWith('sb_secret_')) return true;
  const payload = key.split('.')[1];
  if (!payload) return false;
  try {
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    return (JSON.parse(json) as { role?: unknown }).role === 'service_role';
  } catch {
    return false;
  }
}

export function readConfig(env: Record<string, string | undefined>): WebConfig | string {
  const supabaseUrl = env.VITE_SUPABASE_URL?.trim();
  const anonKey = env.VITE_SUPABASE_ANON_KEY?.trim();
  const raceId = env.VITE_DEMO_RACE_ID?.trim();
  if (!supabaseUrl || !anonKey || !raceId) {
    return 'Set VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY and VITE_DEMO_RACE_ID in apps/web/.env.local (see .env.example).';
  }
  if (isPrivilegedKey(anonKey)) {
    return 'VITE_SUPABASE_ANON_KEY holds a privileged key. Use the anon/publishable key only.';
  }
  if (!UUID.test(raceId)) return 'VITE_DEMO_RACE_ID must be a race UUID.';
  return { supabaseUrl, anonKey, raceId };
}
