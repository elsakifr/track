/**
 * Edge Function `ingest` (#9): receives position batches from GPS sources.
 * Design: docs/architecture.md §4.2–§4.5. All request logic is in handler.ts; this file only
 * connects it to the Auth service and the database.
 *
 * The service-role key is read from the function's environment and used only for the call to
 * public.ingest_positions; it is never returned, logged or sent anywhere else.
 */
import { handleIngest } from './handler.ts';
import type { AuthOutcome, IngestDependencies, IngestRpcResult } from './handler.ts';

// Time limits: see docs/architecture.md §4.5 ("Time limits"). Clients must wait at least 30 s.
const AUTH_TIMEOUT_MS = 5_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Longer than the database function's lock_timeout (5 s) plus the work for 500 events.
const DATABASE_TIMEOUT_MS = 15_000;

const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY');
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

async function verifyUser(token: string): Promise<AuthOutcome> {
  if (!SUPABASE_URL || !ANON_KEY) return { ok: false, reason: 'unavailable' };
  let response: Response;
  try {
    // The Auth service verifies the signature and expiry and that the user still exists.
    response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    await response.body?.cancel();
    return { ok: false, reason: 'unauthorized' };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, reason: 'unavailable' };
  }
  let user: { id?: unknown; role?: unknown; is_anonymous?: unknown };
  try {
    user = (await response.json()) as typeof user;
  } catch {
    return { ok: false, reason: 'unavailable' }; // unreadable answer or timeout while reading
  }
  // The user ID comes only from this verified answer, never from the request.
  if (typeof user.id !== 'string' || !UUID.test(user.id) || user.role !== 'authenticated') {
    return { ok: false, reason: 'unauthorized' };
  }
  if (user.is_anonymous === true) return { ok: false, reason: 'forbidden' };
  return { ok: true, userId: user.id };
}

const ingest: IngestDependencies['ingest'] = async ({
  userId,
  deviceId,
  events,
  submittedCount,
}) => {
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) throw new Error('missing configuration');
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/ingest_positions`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      p_user_id: userId,
      p_device_id: deviceId,
      p_events: events,
      p_submitted_count: submittedCount,
    }),
    signal: AbortSignal.timeout(DATABASE_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel(); // the error body may contain database details: never forwarded
    throw new Error(`ingest_positions failed with HTTP ${response.status}`);
  }
  return (await response.json()) as IngestRpcResult;
};

Deno.serve((request) =>
  handleIngest(request, {
    verifyUser,
    ingest,
    log: (entry) => console.log(JSON.stringify(entry)),
    now: () => new Date(),
  }),
);
