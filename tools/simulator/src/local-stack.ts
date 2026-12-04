/**
 * Reads the running local Supabase stack's URL and keys from `supabase status` (demo keys of the
 * local stack, never real credentials) and refuses anything that is not on this machine. Used by
 * `pnpm demo:setup` and `pnpm demo:simulate`; values are never printed or stored.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertLocalUrl } from './demo.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export type LocalStack = { url: string; anonKey: string; serviceRoleKey: string };

export function localStack(): LocalStack {
  let status: { API_URL?: string; ANON_KEY?: string; SERVICE_ROLE_KEY?: string };
  try {
    status = JSON.parse(
      execFileSync(join(repoRoot, 'node_modules/.bin/supabase'), ['status', '-o', 'json'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ) as typeof status;
  } catch {
    throw new Error('Local Supabase is not running. Start it with `pnpm db:start`.');
  }
  if (!status.API_URL || !status.ANON_KEY || !status.SERVICE_ROLE_KEY) {
    throw new Error('Unexpected `supabase status`.');
  }
  assertLocalUrl(status.API_URL);
  return { url: status.API_URL, anonKey: status.ANON_KEY, serviceRoleKey: status.SERVICE_ROLE_KEY };
}
