/**
 * HTTP transport for the `ingest` Edge Function (#45): sends one batch and maps the answer to the
 * uploader's outcomes (architecture §4.4–§4.5). It contains no upload logic of its own — queueing,
 * acknowledgement, retries and backoff stay in the Uploader.
 *
 * | Answer                                   | Outcome                                     |
 * | ---------------------------------------- | ------------------------------------------- |
 * | 200 that passes `parseIngestResponse`    | `response` (results mapped to event IDs)    |
 * | 200 that does not                        | `fatal` (nothing is removed from the queue) |
 * | 401, 403, no session                     | `unauthorized`                              |
 * | 429                                      | `retryable` with `Retry-After`              |
 * | 408, 5xx, network error, timeout         | `retryable`                                 |
 * | any other status (400, 405, 413, 415, …) | `fatal`                                     |
 *
 * Privacy: outcome reasons contain only HTTP statuses, error codes and the server's value-free
 * rejection reasons — never coordinates, tokens or response bodies. The transport logs nothing.
 *
 * Redirects: the ingest function never redirects, so the transport asks fetch to refuse them
 * (`redirect: 'error'`; browsers, Node and Deno honour it). React Native's fetch ignores the option
 * and follows redirects natively; there the platform decides about `Authorization` on a redirect to
 * another host (Android's OkHttp removes it; iOS's URL loading treats it as a reserved header).
 * Mitigation: `supabaseUrl` is fixed configuration of the app build (HTTPS in production), never
 * taken from user or server input. Custom headers (`apikey`, `X-Track-Device-Id`) can follow a
 * redirect on React Native, which is why `apikey` may only hold a public key.
 */
import { INGEST_ERROR_CODES, MAX_REQUEST_BYTES, parseIngestResponse } from '@track/shared';
import type { PositionEvent } from '@track/shared';

import type { RejectedInBatch, Transport, UploadOutcome } from './transport.ts';

/** The part of a fetch Response the transport uses. */
export type HttpResponseLike = {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
};

/** The part of `fetch` the transport uses; pass the platform's `fetch`. */
export type FetchLike = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: unknown;
    /** Browsers, Node and Deno then refuse redirects; React Native ignores it (see below). */
    redirect: 'error';
  },
) => Promise<HttpResponseLike>;

export type HttpTransportOptions = {
  /** Supabase project URL, e.g. `http://127.0.0.1:54321`; the function is at /functions/v1/ingest. */
  supabaseUrl: string;
  /** The registered device this source uploads for (`X-Track-Device-Id`). */
  deviceId: string;
  /** The signed-in user's current access token, or null without a session. Called per attempt. */
  getAccessToken: () => Promise<string | null>;
  /**
   * The project's client-safe key — a publishable key (`sb_publishable_…`) or the legacy anon key
   * — sent as the `apikey` header, as Supabase clients do. Optional (the local stack does not
   * need it) but recommended for hosted projects. Never a secret or service-role key: those are
   * refused. Identity always comes from the user's access token in `Authorization`.
   */
  apiKey?: string;
  fetch: FetchLike;
  /** At least 30 s (default): the server may need 5 s for Auth plus 15 s for the database. */
  timeoutMs?: number;
  /** Device clock for `sent_at`; injected in tests. */
  now?: () => Date;
};

export const MIN_HTTP_TIMEOUT_MS = 30_000;
/** Upper bound for an honoured `Retry-After` (the server sends at most 60 s). */
export const MAX_RETRY_AFTER_MS = 10 * 60_000;

// Available on every target platform (React Native, browsers, Node, Deno) but not part of the
// ES library types this platform-neutral package is compiled with.
const platform = globalThis as unknown as {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  AbortController: new () => { signal: unknown; abort(): void };
  atob?: (data: string) => string;
};

/**
 * Throws for keys that must never be in a client: new secret keys and legacy service-role JWTs.
 * (A first line of defence against misconfiguration; the build must not contain them at all.)
 */
export function assertClientSafeKey(key: string): void {
  if (key.startsWith('sb_secret_')) {
    throw new Error('apiKey must be a publishable key, never a secret key.');
  }
  const payload = key.split('.')[1];
  if (payload === undefined || !platform.atob) return;
  let role: unknown;
  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    role = (
      JSON.parse(platform.atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))) as {
        role?: unknown;
      }
    ).role;
  } catch {
    return; // not a JWT
  }
  if (role === 'service_role') {
    throw new Error('apiKey must be a publishable key, never a service-role key.');
  }
}

/** UTF-8 length of a string, without TextEncoder. */
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4; // surrogate pair: one 4-byte character
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** `Retry-After` as delay-seconds or an HTTP date; undefined if absent or unusable. */
export function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  let ms: number;
  if (/^\d+$/.test(trimmed)) ms = Number(trimmed) * 1000;
  else {
    // Only real HTTP dates ("Fri, 04 Dec 2026 10:00:30 GMT"): Date.parse alone also accepts
    // values such as "-5" or "1.5".
    if (!/ GMT$/.test(trimmed)) return undefined;
    const date = Date.parse(trimmed);
    if (Number.isNaN(date)) return undefined;
    ms = Math.max(0, date - now.getTime());
  }
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/** The contract's error code from a non-200 body, if it has one (codes are value-free). */
async function errorCode(response: HttpResponseLike): Promise<string | null> {
  try {
    const body = JSON.parse(await response.text()) as { error?: { code?: unknown } };
    const code = body.error?.code;
    return typeof code === 'string' && (INGEST_ERROR_CODES as readonly string[]).includes(code)
      ? code
      : null;
  } catch {
    return null;
  }
}

export function createHttpTransport(options: HttpTransportOptions): Transport {
  const timeoutMs = options.timeoutMs ?? MIN_HTTP_TIMEOUT_MS;
  if (!(timeoutMs >= MIN_HTTP_TIMEOUT_MS)) {
    throw new RangeError(`timeoutMs must be at least ${MIN_HTTP_TIMEOUT_MS} ms`);
  }
  if (options.apiKey !== undefined) assertClientSafeKey(options.apiKey);
  const url = `${options.supabaseUrl.replace(/\/+$/, '')}/functions/v1/ingest`;
  const now = options.now ?? (() => new Date());

  const send = async (batch: readonly PositionEvent[], signal: unknown): Promise<UploadOutcome> => {
    if (batch.length === 0) return { kind: 'fatal', reason: 'Empty batch.' };
    if (new Set(batch.map((e) => e.event_id)).size !== batch.length) {
      // The queue makes this impossible; never send a batch whose results cannot be mapped back.
      return { kind: 'fatal', reason: 'The batch contains duplicate event IDs.' };
    }

    let token: string | null;
    try {
      token = await options.getAccessToken();
    } catch {
      return { kind: 'retryable', reason: 'Could not get an access token.' };
    }
    if (!token) return { kind: 'unauthorized', reason: 'Not signed in.' };

    // sent_at is the device clock at this attempt (diagnostics for clock skew on the server).
    const body = JSON.stringify({ sent_at: now().toISOString(), events: batch });
    if (utf8Bytes(body) > MAX_REQUEST_BYTES) {
      return { kind: 'fatal', reason: `The batch exceeds ${MAX_REQUEST_BYTES} bytes.` };
    }

    const response = await options.fetch(url, {
      method: 'POST',
      headers: {
        ...(options.apiKey === undefined ? {} : { apikey: options.apiKey }),
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Track-Device-Id': options.deviceId,
      },
      body,
      signal,
      redirect: 'error',
    });
    return interpret(response, batch);
  };

  const interpret = async (
    response: HttpResponseLike,
    batch: readonly PositionEvent[],
  ): Promise<UploadOutcome> => {
    const { status } = response;
    if (status === 200) {
      let json: unknown;
      try {
        json = JSON.parse(await response.text());
      } catch {
        return { kind: 'fatal', reason: 'The server answered 200 with a body that is not JSON.' };
      }
      const parsed = parseIngestResponse(json, batch.length);
      if (!parsed.ok) {
        return { kind: 'fatal', reason: 'The server answer does not match the ingest contract.' };
      }
      const accepted: string[] = [];
      const duplicates: string[] = [];
      const rejected: RejectedInBatch[] = [];
      for (const result of parsed.response.results) {
        const eventId = batch[result.index]!.event_id;
        if (result.status === 'accepted') accepted.push(eventId);
        else if (result.status === 'duplicate') duplicates.push(eventId);
        else rejected.push({ index: result.index, reason: `${result.code}: ${result.reason}` });
      }
      return { kind: 'response', accepted, duplicates, rejected };
    }

    const code = await errorCode(response);
    const reason = `The server answered HTTP ${status}${code ? ` (${code})` : ''}.`;
    if (status === 401 || status === 403) return { kind: 'unauthorized', reason };
    if (status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), now());
      return retryAfterMs === undefined
        ? { kind: 'retryable', reason }
        : { kind: 'retryable', reason, retryAfterMs };
    }
    if (status === 408 || status >= 500) return { kind: 'retryable', reason };
    return { kind: 'fatal', reason };
  };

  return async (batch) => {
    const attempt = new platform.AbortController();
    let timer: unknown;
    const timeout = new Promise<UploadOutcome>((resolve) => {
      timer = platform.setTimeout(() => {
        attempt.abort();
        resolve({ kind: 'retryable', reason: `No answer within ${timeoutMs} ms.` });
      }, timeoutMs);
    });
    try {
      // The timeout covers the whole attempt, including reading the body. Promise.race subscribes
      // to both promises, so if `send` rejects after the timeout has won (the aborted fetch or
      // body read settling later), that rejection is handled and never unhandled.
      return await Promise.race([send(batch, attempt.signal), timeout]);
    } catch {
      // Network errors and aborts; the message may contain the URL, so it is not passed on.
      return { kind: 'retryable', reason: 'The request failed (network error).' };
    } finally {
      platform.clearTimeout(timer);
    }
  };
}
