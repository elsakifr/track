/**
 * The spectator's only data source (#12): `get_race_snapshot(race_id)`, called with an anonymous
 * Supabase session (ADR-0009). Which participants are visible is decided by the database alone —
 * this module never filters. No supabase-js: two Auth calls and one RPC are plain fetch requests.
 *
 * The anonymous session is reused across requests (and page loads, if storage is available):
 * refreshed shortly before it expires, and replaced by a new anonymous sign-in only when the
 * refresh token no longer works or the server refuses the session.
 */

/** One row of `get_race_snapshot`: IDs, coordinates and time only — never names. */
export type SnapshotPosition = {
  participant_id: string;
  recorded_at: string;
  lat: number;
  lon: number;
  accuracy_m: number | null;
};

type JsonResponse = { status: number; json(): Promise<unknown> };
export type ApiFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<JsonResponse>;

/** The subset of Web Storage used to keep the session across page loads. */
export type KeyValueStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type SpectatorApiOptions = {
  supabaseUrl: string;
  /** Browser-safe anon/publishable key. Never a service-role key. */
  anonKey: string;
  fetch: ApiFetch;
  storage?: KeyValueStorage | null;
  now?: () => number;
  /** Per Auth exchange, including the body (default 10 s). */
  authTimeoutMs?: number;
};

export class SnapshotError extends Error {}

/**
 * Runs `work` with a hard deadline that covers everything it does — the request, reading and
 * parsing the body — whatever the fetch implementation does with the abort signal.
 */
export async function withDeadline<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SnapshotError(`No answer within ${ms} ms.`));
    }, ms);
  });
  try {
    // Promise.race subscribes to both, so a late rejection of `work` is handled.
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type Session = { accessToken: string; refreshToken: string; expiresAt: number };

const STORAGE_KEY = 'track.spectator.session';
/** Refresh when less than this is left of the access token's lifetime. */
export const REFRESH_MARGIN_MS = 60_000;
const AUTH_TIMEOUT_MS = 10_000;

const isPosition = (row: unknown): row is SnapshotPosition => {
  if (typeof row !== 'object' || row === null) return false;
  const r = row as Record<string, unknown>;
  return (
    typeof r.participant_id === 'string' &&
    typeof r.recorded_at === 'string' &&
    typeof r.lat === 'number' &&
    typeof r.lon === 'number' &&
    (r.accuracy_m === null || r.accuracy_m === undefined || typeof r.accuracy_m === 'number')
  );
};

export function createSpectatorApi(options: SpectatorApiOptions) {
  const base = options.supabaseUrl.replace(/\/+$/, '');
  const now = options.now ?? Date.now;
  const storage = options.storage ?? null;

  const load = (): Session | null => {
    try {
      const raw = storage?.getItem(STORAGE_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw) as Partial<Session>;
      return typeof s.accessToken === 'string' &&
        typeof s.refreshToken === 'string' &&
        typeof s.expiresAt === 'number'
        ? (s as Session)
        : null;
    } catch {
      return null; // storage unavailable or corrupt: start a new session
    }
  };
  const save = (s: Session | null) => {
    try {
      if (s) storage?.setItem(STORAGE_KEY, JSON.stringify(s));
      else storage?.removeItem(STORAGE_KEY);
    } catch {
      // storage is a convenience only
    }
  };

  let session = load();
  let pending: Promise<Session> | null = null;
  /** Anonymous sign-ins performed (for tests and diagnostics). */
  let signIns = 0;

  // Auth requests are never cancelled by a caller (e.g. a poll being stopped): a sign-in that
  // reached the server would otherwise create an anonymous user nobody uses. They have their own
  // time limit instead, and a renewal in progress is shared by every caller.
  const auth = (path: string, body: object): Promise<Session | null> =>
    withDeadline(options.authTimeoutMs ?? AUTH_TIMEOUT_MS, async (signal) => {
      const response = await options.fetch(`${base}/auth/v1/${path}`, {
        method: 'POST',
        headers: { apikey: options.anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        return null;
      }
      if (response.status !== 200) {
        throw new SnapshotError(`Auth answered HTTP ${response.status}.`);
      }
      const data = (await response.json()) as Record<string, unknown>;
      if (
        typeof data.access_token !== 'string' ||
        typeof data.refresh_token !== 'string' ||
        typeof data.expires_in !== 'number'
      ) {
        throw new SnapshotError('Unexpected Auth answer.');
      }
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: now() + data.expires_in * 1000,
      };
    });

  const renew = async (): Promise<Session> => {
    let next: Session | null = null;
    if (session) {
      next = await auth('token?grant_type=refresh_token', { refresh_token: session.refreshToken });
    }
    if (!next) {
      signIns += 1;
      next = await auth('signup', {}); // anonymous sign-in
    }
    if (!next) throw new SnapshotError('Anonymous sign-in was refused.');
    session = next;
    save(next);
    return next;
  };

  const currentSession = (): Promise<Session> => {
    if (session && session.expiresAt - now() > REFRESH_MARGIN_MS) return Promise.resolve(session);
    pending ??= renew().finally(() => {
      pending = null;
    });
    return pending;
  };

  const rpc = async (raceId: string, s: Session, signal?: AbortSignal) =>
    options.fetch(`${base}/rest/v1/rpc/get_race_snapshot`, {
      method: 'POST',
      headers: {
        apikey: options.anonKey,
        Authorization: `Bearer ${s.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ target_race_id: raceId }),
      ...(signal ? { signal } : {}),
    });

  return {
    /** The visible participants' current positions. Throws SnapshotError on failure. */
    async getSnapshot(raceId: string, signal?: AbortSignal): Promise<SnapshotPosition[]> {
      let response = await rpc(raceId, await currentSession(), signal);
      if (response.status === 401 || response.status === 403) {
        // Expired or invalid session (e.g. the local database was reset): renew once and retry.
        if (session) session = { ...session, expiresAt: 0 };
        response = await rpc(raceId, await currentSession(), signal);
      }
      if (response.status !== 200) {
        throw new SnapshotError(`The snapshot request failed with HTTP ${response.status}.`);
      }
      const rows = await response.json();
      if (!Array.isArray(rows) || !rows.every(isPosition)) {
        throw new SnapshotError('Unexpected snapshot answer.');
      }
      return rows;
    },
    signInCount: () => signIns,
  };
}

export type SpectatorApi = ReturnType<typeof createSpectatorApi>;
