/**
 * The local demo environment (#10): fixed IDs and local-only test accounts for the 20 synthetic
 * runners seeded by `supabase/seed.sql`. Shared by `pnpm demo:setup` and the simulator (#11).
 *
 * The accounts exist only in a local Supabase stack. Their passwords are deliberately public
 * and must never be used anywhere else.
 */

export const DEMO_RUNNER_COUNT = 20;
/** Runners 1–15 are public, 16–20 private. */
export const DEMO_PUBLIC_RUNNERS = 15;

export const DEMO_ORGANIZATION_ID = 'd0000000-0000-4000-8000-000000000001';
export const DEMO_RACE_ID = 'd0000000-0000-4000-8000-000000000002';

const id = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

export type DemoRunner = {
  /** 1..20 */
  number: number;
  visibility: 'public' | 'private';
  participantId: string;
  deviceId: string;
  userId: string;
  email: string;
  /** Local-only, intentionally public test password. */
  password: string;
};

export const demoRunner = (n: number): DemoRunner => {
  if (!Number.isInteger(n) || n < 1 || n > DEMO_RUNNER_COUNT) {
    throw new RangeError(`demo runner number must be 1..${DEMO_RUNNER_COUNT}`);
  }
  const nn = String(n).padStart(2, '0');
  return {
    number: n,
    visibility: n <= DEMO_PUBLIC_RUNNERS ? 'public' : 'private',
    participantId: id('d1000000', n),
    deviceId: id('d2000000', n),
    userId: id('d3000000', n),
    // .test is a reserved domain (RFC 2606): no mail can ever be delivered.
    email: `runner-${nn}@demo.track.test`,
    password: `local-demo-runner-${nn}`,
  };
};

export const demoRunners = (): DemoRunner[] =>
  Array.from({ length: DEMO_RUNNER_COUNT }, (_, i) => demoRunner(i + 1));

/**
 * Throws unless `url` points at this machine. Everything that uses the demo accounts or the
 * service-role key calls this first, so it can never touch a hosted project.
 */
export function assertLocalUrl(url: string): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error('Refusing to run: the Supabase URL is not a valid URL.');
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
    throw new Error(`Refusing to run against a non-local Supabase (${host}); local stack only.`);
  }
}

/**
 * A client for privileged requests to the local stack only. It re-checks that `baseUrl` is local,
 * keeps every request on exactly that origin (a path cannot switch host), and refuses redirects:
 * `fetch` would otherwise follow one to another host and send the `apikey` header along.
 */
export function localAdminClient(
  baseUrl: string,
  serviceRoleKey: string,
): (path: string, init?: RequestInit) => Promise<Response> {
  assertLocalUrl(baseUrl);
  const origin = new URL(baseUrl).origin;
  return async (path, init = {}) => {
    const leaves = () => new Error('Refusing to run: a request would leave the local Supabase.');
    if (!path.startsWith('/') || path.startsWith('//')) throw leaves();
    const target = new URL(`${origin}${path}`);
    if (target.origin !== origin) throw leaves();
    return fetch(target, {
      ...init,
      redirect: 'error',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    });
  };
}
