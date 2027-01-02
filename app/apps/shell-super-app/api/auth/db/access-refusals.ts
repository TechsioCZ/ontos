import { captureRequestEvidence, CurrentRequestEvidence } from '@app/core-runtime/http/request-evidence';
import { Clock, Context, Effect, Function as Fn, Schema } from 'effect';
import type { Types } from 'effect';
import { HttpEffect, HttpRouter } from 'effect/http';
import type { HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { AuthDatabaseExecutor } from './types.ts';
import { AuthDatabase } from './client.ts';
import { recordSettledEvent } from './staff-security-events.ts';

const NativeRefusalSchema = Schema.Literals([
  'api_key_expired',
  'api_key_revoked',
  'api_key_unknown',
  'api_key_malformed',
  'session_refused',
]);
type NativeRefusal = typeof NativeRefusalSchema.Type;
export const RefusalObserver = Context.Reference<(reason: NativeRefusal) => void>(
  '@app/shell-super-app/auth/RefusalObserver',
  { defaultValue: () => Fn.constVoid },
);

const refusalReason = (
  request: Pick<HttpServerRequest.HttpServerRequest, 'url' | 'headers' | 'cookies'>,
  status: number,
) => {
  const path = request.url.split('?', 1)[0] ?? '';
  if (![400, 401, 403, 429].includes(status)) {
    return null;
  }
  if (path.endsWith('/mcp')) {
    return 'mcp_refused';
  }
  if (path.includes('/oauth/') || path.includes('/oauth2/')) {
    return 'oauth_refused';
  }
  if (request.headers['x-api-key'] !== undefined) {
    return status === 403 ? 'api_key_unauthorized' : 'api_key_refused';
  }
  if (request.headers['authorization'] !== undefined) {
    return 'assertion_refused';
  }
  if (
    (status === 401 || status === 403) &&
    Object.keys(request.cookies).some((name) => name.endsWith('session_token'))
  ) {
    return 'session_refused';
  }
  return null;
};

// Insertion order is admission order. Only evict a sample after its full minute has elapsed.
export const makeRefusalWindow = () => {
  const buckets = new Map<string, { address: string; suppressed: number; until: number }>();
  let overflow = 0;
  return function sample(
    source: string,
    reason: NativeRefusal | NonNullable<ReturnType<typeof refusalReason>>,
    now: number,
    address = source,
  ) {
    const key = `${source}:${reason}`;
    const bucket = buckets.get(key);
    if (bucket !== undefined && bucket.until > now) {
      bucket.suppressed += 1;
      return null;
    }
    // Rotating device identifiers at one address must leave room for other addresses.
    let active = 0;
    for (const entry of buckets.values()) {
      if (entry.address === address && entry.until > now) {
        active += 1;
      }
      if (active >= 30) {
        overflow += 1;
        return null;
      }
    }
    if (bucket !== undefined) {
      buckets.delete(key);
    } else if (buckets.size >= 300) {
      const oldest = buckets.entries().next();
      if (oldest.done === true || oldest.value[1].until > now) {
        overflow += 1;
        return null;
      }
      overflow += oldest.value[1].suppressed;
      buckets.delete(oldest.value[0]);
    }
    buckets.set(key, { address, suppressed: 0, until: now + 60_000 });
    const counts = { overflowCount: overflow, suppressedCount: bucket?.suppressed ?? 0 };
    overflow = 0;
    return counts;
  };
};

const recordRefusal = Effect.fnUntraced(function* recordRefusal(
  executor: AuthDatabaseExecutor,
  admit: ReturnType<typeof makeRefusalWindow>,
  refused: NativeRefusal | undefined,
  request: HttpServerRequest.HttpServerRequest,
  response: HttpServerResponse.HttpServerResponse,
) {
  const failureCode =
    refused === 'session_refused' && !Object.keys(request.cookies).some((name) => name.endsWith('session_token'))
      ? refusalReason(request, response.status)
      : (refused ?? refusalReason(request, response.status));
  if (failureCode === null) {
    return response;
  }
  const evidence = yield* captureRequestEvidence(request);
  const client = evidence.deviceId ?? `${evidence.fingerprint}:${evidence.headerFingerprint}`;
  const address = evidence.realIp ?? evidence.peerIp ?? 'unknown';
  const counts = admit(`${address}:${client}`, failureCode, yield* Clock.currentTimeMillis, address);
  if (counts !== null) {
    yield* recordSettledEvent(executor, { failureCode, kind: 'access_refused' }).pipe(
      Effect.updateService(CurrentRequestEvidence, () => ({ ...evidence, ...counts })),
    );
  }
  return response;
});

const withRefusalAudit =
  (executor: AuthDatabaseExecutor, admit: ReturnType<typeof makeRefusalWindow>) =>
  (next: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
    Effect.suspend(() => {
      let refused: NativeRefusal | undefined;
      const observe = (reason: NativeRefusal) => {
        refused = reason;
      };
      const record: HttpEffect.PreResponseHandler = (request, response) =>
        recordRefusal(executor, admit, refused, request, response);
      return next.pipe(
        Effect.updateService(RefusalObserver, () => observe),
        HttpEffect.withPreResponseHandler(record),
      );
    });

export const AccessRefusalsLive = HttpRouter.middleware(
  AuthDatabase.pipe(Effect.map(({ executor }) => withRefusalAudit(executor, makeRefusalWindow()))),
  { global: true },
);
