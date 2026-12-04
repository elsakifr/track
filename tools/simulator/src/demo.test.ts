import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { courseLengthM, demoCourse, distanceM } from './course.ts';
import { assertLocalUrl, demoRunner, demoRunners, localAdminClient } from './demo.ts';

describe('demo runners', () => {
  it('has 20 runners with unique, deterministic IDs: 15 public, 5 private', () => {
    const runners = demoRunners();
    expect(runners).toHaveLength(20);
    expect(runners.filter((r) => r.visibility === 'public')).toHaveLength(15);
    expect(runners.filter((r) => r.visibility === 'private').map((r) => r.number)).toEqual([
      16, 17, 18, 19, 20,
    ]);
    for (const key of ['participantId', 'deviceId', 'userId', 'email'] as const) {
      expect(new Set(runners.map((r) => r[key])).size).toBe(20);
    }
    expect(demoRunner(7)).toEqual(demoRunners()[6]);
    expect(demoRunner(7).participantId).toBe('d1000000-0000-4000-8000-000000000007');
  });

  it('uses only a reserved, undeliverable mail domain', () => {
    for (const runner of demoRunners()) expect(runner.email).toMatch(/@demo\.track\.test$/);
  });

  it('rejects runner numbers outside 1..20', () => {
    expect(() => demoRunner(0)).toThrow(RangeError);
    expect(() => demoRunner(21)).toThrow(RangeError);
  });
});

describe('assertLocalUrl', () => {
  it.each(['http://127.0.0.1:54321', 'http://localhost:54321', 'http://[::1]:54321'])(
    'accepts %s',
    (url) => expect(() => assertLocalUrl(url)).not.toThrow(),
  );

  it.each([
    'https://abcdefgh.supabase.co',
    'http://127.0.0.1.example.com:54321',
    'http://10.0.0.5:54321',
    'not a url',
  ])('refuses %s', (url) => expect(() => assertLocalUrl(url)).toThrow(/Refusing to run/));
});

describe('demo course', () => {
  it('is a closed loop of about 5 km with evenly spaced points', () => {
    const course = demoCourse();
    expect(course[0]).toEqual(course[course.length - 1]);
    const length = courseLengthM(course);
    expect(length).toBeGreaterThan(4_500);
    expect(length).toBeLessThan(5_500);
    for (let i = 1; i < course.length; i++) {
      expect(distanceM(course[i - 1]!, course[i]!)).toBeLessThan(25);
    }
  });
});

describe('localAdminClient', () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  /** A local HTTP server that records the apikey headers it receives. */
  async function server(handler: (res: ServerResponse) => void) {
    const received: (string | undefined)[] = [];
    const s = createServer((req, res) => {
      received.push(req.headers.apikey as string | undefined);
      handler(res);
    });
    servers.push(s);
    await new Promise<void>((done) => s.listen(0, '127.0.0.1', done));
    return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, received };
  }

  it('refuses a non-local base URL before sending anything', () => {
    expect(() => localAdminClient('https://abcdefgh.supabase.co', 'key')).toThrow(
      /Refusing to run/,
    );
  });

  it('never follows a redirect, so the key cannot reach another server', async () => {
    const elsewhere = await server((res) => res.end('{}'));
    const local = await server((res) => {
      res.writeHead(302, { Location: `${elsewhere.url}/rest/v1/races` });
      res.end();
    });
    const request = localAdminClient(local.url, 'secret-key');
    await expect(request('/rest/v1/races')).rejects.toThrow();
    expect(local.received).toEqual(['secret-key']);
    expect(elsewhere.received).toEqual([]);
  });

  it.each(['//abcdefgh.supabase.co/rest/v1/races', '@abcdefgh.supabase.co/x', 'rest/v1/races'])(
    'refuses the path %s, which could leave the local origin',
    async (path) => {
      const local = await server((res) => res.end('{}'));
      await expect(localAdminClient(local.url, 'secret-key')(path)).rejects.toThrow(
        /leave the local Supabase/,
      );
      expect(local.received).toEqual([]);
    },
  );

  it('sends the key to the local origin', async () => {
    const local = await server((res) => res.end('{}'));
    expect((await localAdminClient(local.url, 'secret-key')('/rest/v1/races')).status).toBe(200);
    expect(local.received).toEqual(['secret-key']);
  });
});
