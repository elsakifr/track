/**
 * The web map's anonymous sign-in (#12) with the real Node fetch against a local HTTP server that
 * sends the response headers and then never finishes the body: the request must still fail after
 * the Auth deadline instead of hanging. No database needed (part of `pnpm check`).
 */
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, describe, expect, it } from 'vitest';

import { createSpectatorApi } from '../../../../apps/web/src/spectator-api.ts';
import type { ApiFetch } from '../../../../apps/web/src/spectator-api.ts';

const open = new Set<ServerResponse>();
const server = createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.write('{"access_token":'); // headers and part of the body, then nothing
  open.add(res);
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

afterAll(async () => {
  for (const res of open) res.destroy();
  await new Promise((done) => server.close(done));
});

describe('anonymous sign-in deadline with a real fetch', () => {
  it('fails after the deadline when the body stalls after the headers', async () => {
    const api = createSpectatorApi({
      supabaseUrl: url,
      anonKey: 'anon-key',
      authTimeoutMs: 300,
      fetch: ((u, init) => fetch(u, init)) as ApiFetch,
    });
    const started = Date.now();
    await expect(api.getSnapshot('d0000000-0000-4000-8000-000000000002')).rejects.toThrow(
      /No answer within 300 ms/,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
