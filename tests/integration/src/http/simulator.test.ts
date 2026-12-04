/**
 * `pnpm demo:simulate` (#11) end to end: the CLI moves all 20 demo runners and uploads through
 * the real local `ingest` function; every acknowledged position is stored exactly once, and
 * Ctrl+C stops it gracefully. Needs the full local stack (`pnpm db:start`). Like a manual
 * simulator run, it leaves its synthetic positions in the local demo race.
 */
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = JSON.parse(
  execFileSync(join(repoRoot, 'node_modules/.bin/supabase'), ['status', '-o', 'json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }),
) as { DB_URL: string };
const pool = new pg.Pool({ connectionString: stack.DB_URL, max: 2 });
const RACE = 'd0000000-0000-4000-8000-000000000002';
const NODE_ARGS = ['--experimental-strip-types', '--no-warnings=ExperimentalWarning'];

type Summary = {
  backlog: number;
  generated: number;
  acknowledged: number;
  rejected: number;
  uploads: { response: number; retryable: number; unauthorized: number; fatal: number };
  runners: { number: number; visibility: string; generated: number; acknowledged: number }[];
};

/** Runs the CLI; `interruptAfter` sends SIGINT once that many stats lines have been printed. */
function simulate(args: string[], interruptAfter?: number) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(
      process.execPath,
      [...NODE_ARGS, 'tools/simulator/src/simulate.ts', ...args],
      {
        cwd: repoRoot,
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (interruptAfter !== undefined && (stdout.match(/^\[/gm) ?? []).length >= interruptAfter) {
        interruptAfter = undefined;
        child.kill('SIGINT');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

beforeAll(() => {
  // The race must be live and the accounts present.
  execFileSync(process.execPath, [...NODE_ARGS, 'tools/simulator/src/demo-setup.ts'], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
});

afterAll(async () => {
  await pool.end();
});

describe('pnpm demo:simulate', () => {
  it('uploads positions for all 20 runners through ingest, each stored exactly once', async () => {
    const startedAt = new Date();
    const { code, stdout } = await simulate(['--duration', '12', '--json']);
    expect(code).toBe(0);
    const summary = JSON.parse(stdout.split('\nSUMMARY ')[1]!) as Summary;

    expect(summary.runners).toHaveLength(20);
    expect(summary.runners.filter((r) => r.visibility === 'private')).toHaveLength(5);
    expect(summary).toMatchObject({ backlog: 0, rejected: 0 });
    expect(summary.uploads).toMatchObject({ retryable: 0, unauthorized: 0, fatal: 0 });
    // About one request per runner every 5 s (12 s run: 2-3 cycles plus the final upload on
    // stop), far below the per-device limit of 30 requests per minute.
    expect(summary.uploads.response).toBeLessThanOrEqual(20 * 4);
    for (const r of summary.runners) {
      expect(r.generated).toBeGreaterThanOrEqual(10);
      expect(r.acknowledged).toBe(r.generated);
    }

    const { rows } = await pool.query<{ n: string; stored: number; distinct_ids: number }>(
      `select right(p.id::text, 2) as n, count(e.*)::int as stored,
              count(distinct e.event_id)::int as distinct_ids
         from public.participants p
         left join public.position_events e
           on e.participant_id = p.id and e.recorded_at >= $2 and e.source_type = 'simulator'
        where p.race_id = $1
        group by 1 order by 1`,
      [RACE, startedAt],
    );
    expect(rows).toHaveLength(20);
    for (const row of rows) {
      const runner = summary.runners.find((r) => r.number === Number(row.n))!;
      expect(row.stored).toBe(runner.acknowledged);
      expect(row.distinct_ids).toBe(row.stored);
    }
  });

  it('stops gracefully on Ctrl+C after uploading what is queued', async () => {
    const { code, stdout } = await simulate(['--json'], 1);
    expect(code).toBe(0);
    expect(stdout).toContain('Stopping: uploading what is queued');
    const summary = JSON.parse(stdout.split('\nSUMMARY ')[1]!) as Summary;
    expect(summary.backlog).toBe(0);
    expect(summary.acknowledged).toBe(summary.generated);
  });

  it('prints no tokens, passwords or coordinates', async () => {
    const { stdout, stderr } = await simulate(['--duration', '6']);
    const output = stdout + stderr;
    expect(output).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
    expect(output).not.toMatch(/local-demo-runner-\d{2}/);
    expect(output).not.toMatch(/59\.3\d{3,}|18\.0\d{3,}/);
  });
});
