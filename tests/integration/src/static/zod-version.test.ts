/**
 * Edge Functions import `packages/shared`, but Deno resolves `zod` through each function's own
 * `deno.json` (e.g. "zod": "npm:zod@4.6.7"). This check fails if that pinned version differs
 * from the zod version installed for `packages/shared`, so both always validate the same way.
 * Runs without a database (part of `pnpm check`).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const functionsDir = join(repoRoot, 'supabase/functions');

/** The zod version actually installed for packages/shared (from the lockfile). */
const sharedZodVersion = (): string => {
  const requireFromShared = createRequire(join(repoRoot, 'packages/shared/package.json'));
  const manifest = requireFromShared('zod/package.json') as { version: string };
  return manifest.version;
};

/** Every Edge Function directory (folders starting with "_" hold shared code, not functions). */
const functionNames = (): string[] =>
  existsSync(functionsDir)
    ? readdirSync(functionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_'))
        .map((entry) => entry.name)
    : [];

const importsShared = (name: string): boolean => {
  const entry = join(functionsDir, name, 'index.ts');
  return existsSync(entry) && readFileSync(entry, 'utf8').includes('packages/shared');
};

const pinnedZod = (name: string): string | null => {
  const config = join(functionsDir, name, 'deno.json');
  if (!existsSync(config)) return null;
  const imports = (JSON.parse(readFileSync(config, 'utf8')) as { imports?: Record<string, string> })
    .imports;
  return imports?.zod ?? null;
};

describe('zod version consistency between packages/shared and Edge Functions', () => {
  it('finds the zod version installed for packages/shared', () => {
    expect(sharedZodVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('pins exactly that version in every Edge Function that imports packages/shared', () => {
    const expected = `npm:zod@${sharedZodVersion()}`;
    for (const name of functionNames().filter(importsShared)) {
      expect({ function: name, zod: pinnedZod(name) }).toEqual({ function: name, zod: expected });
    }
  });
});
