/**
 * Ingest request handling (#9), independent of Deno so it can be type-checked and tested with
 * plain Web APIs. index.ts wires it to the environment.
 *
 * Order: method → content type → authentication → device header → body size → JSON → contract
 * → database (ownership, rate limit, deadline, per-event rules, storage) → one result per index.
 *
 * Privacy: responses and logs never contain submitted values (coordinates, timestamps, IDs),
 * tokens, keys or database error details.
 */
import {
  describeValidationIssues,
  INGEST_ERROR_HTTP_STATUS,
  MAX_REQUEST_BYTES,
  parseIngestResponse,
  parsePositionBatch,
  REJECTION_REASONS,
} from '../../../packages/shared/src/index.ts';
import type {
  EventResult,
  IngestErrorCode,
  RejectionCode,
} from '../../../packages/shared/src/index.ts';

/** The result of verifying the caller's token with the Auth service. */
export type AuthOutcome =
  | { ok: true; userId: string }
  | { ok: false; reason: 'unauthorized' | 'forbidden' | 'unavailable' };

/** What public.ingest_positions returns. */
export type IngestRpcResult =
  | { results: { index: number; status: string; code?: string }[] }
  | { error: 'forbidden' }
  | { error: 'rate_limited'; retry_after_seconds: number };

export type IngestDependencies = {
  /** Verifies the bearer token itself (signature, expiry, user exists); never trusts the client. */
  verifyUser(token: string): Promise<AuthOutcome>;
  /** Calls public.ingest_positions with the service role. Throws on any failure. */
  ingest(args: {
    userId: string;
    deviceId: string;
    events: { index: number; event: unknown }[];
    submittedCount: number;
  }): Promise<IngestRpcResult>;
  /** Structured diagnostics; entries never contain positions, tokens or keys. */
  log(entry: Record<string, unknown>): void;
  now(): Date;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEARER = /^Bearer\s+(\S+)$/i;

/** Fixed, value-free messages for every error code. */
const ERROR_MESSAGES: Record<IngestErrorCode, string> = {
  invalid_request: 'The request is not a valid position batch.',
  unauthorized: 'A valid signed-in session is required.',
  forbidden: 'This session may not upload positions for this device.',
  method_not_allowed: 'Use POST.',
  payload_too_large: `The request body exceeds ${MAX_REQUEST_BYTES} bytes.`,
  unsupported_media_type: 'The request body must be application/json.',
  rate_limited: 'Too many requests for this device; retry later.',
  internal: 'The request could not be processed; retry later.',
};

function errorResponse(code: IngestErrorCode, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code, message: ERROR_MESSAGES[code] } }), {
    status: INGEST_ERROR_HTTP_STATUS[code],
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** Reads the body up to `max` bytes; never buffers more than that, whatever Content-Length says. */
async function readBody(request: Request, max: number): Promise<Uint8Array | 'too_large'> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return 'too_large';
  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return 'too_large';
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const isRpcResultEntry = (
  value: unknown,
): value is { index: number; status: string; code?: string } =>
  typeof value === 'object' &&
  value !== null &&
  Number.isInteger((value as { index?: unknown }).index) &&
  typeof (value as { status?: unknown }).status === 'string';

/**
 * Handles one ingest request. Any unexpected error becomes the generic `internal` response and is
 * logged without its message (messages can contain request fragments), so nothing leaks.
 */
export async function handleIngest(request: Request, deps: IngestDependencies): Promise<Response> {
  try {
    return await handle(request, deps);
  } catch {
    try {
      deps.log({ event: 'ingest_failed', stage: 'unexpected' });
    } catch {
      // logging must never turn a handled failure into an unhandled one
    }
    return errorResponse('internal');
  }
}

async function handle(request: Request, deps: IngestDependencies): Promise<Response> {
  if (request.method !== 'POST') return errorResponse('method_not_allowed', { Allow: 'POST' });

  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.split(';')[0]!.trim().toLowerCase() !== 'application/json') {
    return errorResponse('unsupported_media_type');
  }

  // Identity comes only from the token, verified here (not only by the gateway).
  const token = BEARER.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) return errorResponse('unauthorized');
  const auth = await deps.verifyUser(token);
  if (!auth.ok) {
    if (auth.reason === 'unavailable') {
      deps.log({ event: 'ingest_failed', stage: 'auth' });
      return errorResponse('internal');
    }
    return errorResponse(auth.reason);
  }

  const deviceId = request.headers.get('x-track-device-id') ?? '';
  if (!UUID.test(deviceId)) return errorResponse('invalid_request');

  const body = await readBody(request, MAX_REQUEST_BYTES);
  if (body === 'too_large') return errorResponse('payload_too_large');

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return errorResponse('invalid_request');
  }

  const parsed = parsePositionBatch(json);
  if (!parsed.ok) return errorResponse('invalid_request');
  const submittedCount = parsed.valid.length + parsed.rejected.length;

  let rpc: IngestRpcResult;
  try {
    rpc = await deps.ingest({
      userId: auth.userId,
      deviceId,
      events: parsed.valid.map(({ index, event }) => ({ index, event })),
      submittedCount,
    });
  } catch {
    deps.log({ event: 'ingest_failed', stage: 'database', device_id: deviceId });
    return errorResponse('internal');
  }

  if ('error' in rpc) {
    if (rpc.error === 'forbidden') return errorResponse('forbidden');
    const retryAfter = Math.min(60, Math.max(1, Math.ceil(rpc.retry_after_seconds)));
    deps.log({ event: 'ingest_rate_limited', device_id: deviceId, submitted: submittedCount });
    return errorResponse('rate_limited', { 'Retry-After': String(retryAfter) });
  }

  // One result per submitted index, in batch order.
  const results: (EventResult | undefined)[] = new Array(submittedCount);
  for (const { index, issues } of parsed.rejected) {
    results[index] = {
      index,
      status: 'rejected',
      code: 'invalid',
      reason: describeValidationIssues(issues),
    };
  }
  for (const entry of Array.isArray(rpc.results) ? rpc.results : []) {
    if (!isRpcResultEntry(entry) || entry.index < 0 || entry.index >= submittedCount) continue;
    if (entry.status === 'accepted' || entry.status === 'duplicate') {
      results[entry.index] = { index: entry.index, status: entry.status };
    } else if (entry.status === 'rejected' && entry.code && entry.code in REJECTION_REASONS) {
      const code = entry.code as Exclude<RejectionCode, 'invalid'>;
      results[entry.index] = {
        index: entry.index,
        status: 'rejected',
        code,
        reason: REJECTION_REASONS[code],
      };
    }
  }

  const response = { server_time: deps.now().toISOString(), results };
  // Never send a response that breaks the contract (e.g. a missing index): fail instead, so the
  // client keeps every event queued and retries.
  if (!parseIngestResponse(response, submittedCount).ok) {
    deps.log({ event: 'ingest_failed', stage: 'response', device_id: deviceId });
    return errorResponse('internal');
  }

  const counts: Record<string, number> = {};
  for (const result of results) {
    const key = result!.status === 'rejected' ? `rejected_${result!.code}` : result!.status;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  deps.log({
    event: 'ingest',
    device_id: deviceId,
    submitted: submittedCount,
    ...counts,
    // Diagnostics only: how far the device clock is from the server clock.
    sent_at_skew_ms: parsed.sentAt ? deps.now().getTime() - Date.parse(parsed.sentAt) : null,
    sent_at_invalid: parsed.sentAtInvalid,
  });

  return new Response(JSON.stringify(response), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
