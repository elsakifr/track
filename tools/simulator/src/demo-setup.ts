/**
 * `pnpm demo:setup` — prepares the local demo environment (#10). LOCAL ONLY.
 *
 * Needs `pnpm db:start` (and `pnpm db:reset` for a fresh seed). Steps, each idempotent:
 *   1. read the local stack's URL and keys from `supabase status` and refuse non-local URLs;
 *   2. move the seeded demo race's window so it is live now (and keep it published);
 *   3. create the 20 demo accounts through the Auth Admin API (fixed IDs; existing ones are
 *      kept and their password is reset to the documented one);
 *   4. let each account claim its seeded participant entry;
 *   5. check that every participant has its simulator device.
 * It fails loudly (instead of repairing) if an entry is claimed by someone else or released;
 * `pnpm db:reset && pnpm demo:setup` always gives the expected state.
 *
 * The service-role key is read at run time from the local CLI, used only for these local
 * requests and never printed or stored.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertLocalUrl,
  DEMO_RACE_ID,
  DEMO_RUNNER_COUNT,
  demoRunners,
  localAdminClient,
} from './demo.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function localStack(): { url: string; serviceRoleKey: string } {
  let status: { API_URL?: string; SERVICE_ROLE_KEY?: string };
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
  if (!status.API_URL || !status.SERVICE_ROLE_KEY) throw new Error('Unexpected `supabase status`.');
  assertLocalUrl(status.API_URL);
  return { url: status.API_URL, serviceRoleKey: status.SERVICE_ROLE_KEY };
}

async function main(): Promise<void> {
  const { url, serviceRoleKey } = localStack();
  // Every privileged request below goes through this one client: same verified local origin,
  // no redirects.
  const request = localAdminClient(url, serviceRoleKey);
  const expectOk = async (response: Response, what: string): Promise<unknown> => {
    if (!response.ok) throw new Error(`${what} failed with HTTP ${response.status}.`);
    const text = await response.text();
    return text ? (JSON.parse(text) as unknown) : null;
  };

  // 2. Race: published and live now.
  const now = Date.now();
  const minute = 60_000;
  const races = (await expectOk(
    await request(`/rest/v1/races?id=eq.${DEMO_RACE_ID}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        is_published: true,
        starts_at: new Date(Math.floor(now / minute) * minute - 30 * minute).toISOString(),
        ends_at: new Date(Math.floor(now / minute) * minute + 360 * minute).toISOString(),
      }),
    }),
    'Updating the demo race',
  )) as unknown[];
  if (races.length !== 1) {
    throw new Error('The demo race is missing. Run `pnpm db:reset` to apply supabase/seed.sql.');
  }

  // 3. Accounts.
  const runners = demoRunners();
  let created = 0;
  for (const runner of runners) {
    const response = await request('/auth/v1/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        id: runner.userId,
        email: runner.email,
        password: runner.password,
        email_confirm: true,
        user_metadata: { demo: true },
      }),
    });
    if (response.ok) {
      created++;
      await response.body?.cancel();
      continue;
    }
    await response.body?.cancel();
    // Already there: it must be the same account (same fixed ID and email).
    const existing = (await expectOk(
      await request(`/auth/v1/admin/users/${runner.userId}`),
      `Looking up demo account ${runner.number}`,
    )) as { id?: string; email?: string } | null;
    if (existing?.email !== runner.email) {
      throw new Error(
        `Demo account ${runner.number} conflicts with an existing account. Run \`pnpm db:reset\`.`,
      );
    }
    await expectOk(
      await request(`/auth/v1/admin/users/${runner.userId}`, {
        method: 'PUT',
        body: JSON.stringify({ password: runner.password, email_confirm: true }),
      }),
      `Resetting demo account ${runner.number}`,
    );
  }

  // 4. Claims.
  const participants = (await expectOk(
    await request(
      `/rest/v1/participants?race_id=eq.${DEMO_RACE_ID}&select=id,user_id,visibility,ownership_released_at`,
    ),
    'Reading the demo participants',
  )) as {
    id: string;
    user_id: string | null;
    visibility: string;
    ownership_released_at: string | null;
  }[];
  const byId = new Map(participants.map((p) => [p.id, p]));
  let claimed = 0;
  for (const runner of runners) {
    const participant = byId.get(runner.participantId);
    if (!participant || participant.visibility !== runner.visibility) {
      throw new Error(
        `Demo participant ${runner.number} is missing or changed. Run \`pnpm db:reset\`.`,
      );
    }
    if (participant.user_id === runner.userId) continue;
    if (participant.user_id !== null || participant.ownership_released_at !== null) {
      throw new Error(
        `Demo participant ${runner.number} is claimed by another account or released. Run \`pnpm db:reset\`.`,
      );
    }
    await expectOk(
      await request(`/rest/v1/participants?id=eq.${runner.participantId}&user_id=is.null`, {
        method: 'PATCH',
        body: JSON.stringify({ user_id: runner.userId }),
      }),
      `Claiming demo participant ${runner.number}`,
    );
    claimed++;
  }

  // 5. Devices.
  const devices = (await expectOk(
    await request(
      `/rest/v1/devices?select=id,participant_id,source_type,revoked_at&id=in.(${runners
        .map((r) => r.deviceId)
        .join(',')})`,
    ),
    'Reading the demo devices',
  )) as { id: string; participant_id: string; source_type: string; revoked_at: string | null }[];
  for (const runner of runners) {
    const device = devices.find((d) => d.id === runner.deviceId);
    if (
      device?.participant_id !== runner.participantId ||
      device.source_type !== 'simulator' ||
      device.revoked_at !== null
    ) {
      throw new Error(`Demo device ${runner.number} is missing or changed. Run \`pnpm db:reset\`.`);
    }
  }

  process.stdout.write(
    `Demo ready: race ${DEMO_RACE_ID} live, ${DEMO_RUNNER_COUNT} accounts ` +
      `(${created} created, ${claimed} entries claimed now). Accounts: runner-01..20@demo.track.test.\n`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Demo setup failed.');
  process.exit(1);
});
