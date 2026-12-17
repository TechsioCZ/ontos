import { randomUUID } from 'node:crypto';
import { DateTime, Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import {
  SearchProjectionStatusForbiddenProblemSchema,
  SearchProjectionStatusResponseSchema,
} from '../../../verticals/commerce-search/shared/apis/search-projection-status.ts';
import { runDiscoveryDiagnostics } from '../../integration/support/commerce-search-discovery-diagnostics.mts';
import type { DiscoveryTenantPair } from '../../integration/support/commerce-search-discovery-tenants.mts';
import { tenants } from './commerce-search-discovery-tenants.spec.mts';

const decodeBody = (value: { readonly body: Uint8Array }) => new TextDecoder().decode(value.body);
const emptyBody = () => '';
const cs = randomUUID();
const en = randomUUID();
export const diagnosticsInput = {
  composition: { revision: 'a'.repeat(64) },
  englishProjectionRevision: `${en}:2:4:0`,
  projectionRevision: `${cs}:2:4:0`,
  tenants,
};
const forbidden = Schema.decodeUnknownSync(SearchProjectionStatusForbiddenProblemSchema)({
  _tag: 'SearchProjectionStatusForbiddenProblem',
  detail: 'The principal is not permitted to perform this read.',
  status: 403,
  title: 'Read forbidden',
  type: 'https://ontos.dev/problems/read-forbidden',
});
interface DiagnosticsBinding {
  readonly composition: { readonly revision: string };
  readonly englishProjectionRevision: string;
  readonly projectionRevision: string;
  readonly tenants: DiscoveryTenantPair;
}
const statusFixture = (now: DateTime.Utc, input: DiagnosticsBinding) => {
  const instant = DateTime.formatIso(now);
  const slice = (languageTag: string, laneId: string) => ({
    freshness: 'READY',
    lanes: [{ laneId, profileFingerprint: 'b'.repeat(64), state: 'SERVING' }] as const,
    languageTag,
    lastVerifiedAt: instant,
    marketId: input.tenants.first.marketId,
    runs: [
      {
        finishedAt: instant,
        laneId,
        runId: randomUUID(),
        startedAt: DateTime.formatIso(DateTime.subtract(now, { seconds: 2 })),
        status: 'ACTIVATED',
      },
    ] as const,
    servingLaneId: laneId,
    sliceId: randomUUID(),
    state: 'ACTIVE',
    storefrontAppId: input.tenants.first.storefrontAppId,
  });
  const status = {
    groupUnits: [],
    nextReconciliationAt: DateTime.formatIso(DateTime.add(now, { minutes: 15 })),
    reconciliationIntervalMs: 900_000,
    runnerHeartbeatAt: instant,
    slices: [
      slice('cs-CZ', input.projectionRevision.split(':')[0] ?? ''),
      slice('en-US', input.englishProjectionRevision.split(':')[0] ?? ''),
    ] as const,
  };
  Schema.decodeUnknownSync(SearchProjectionStatusResponseSchema)(status);
  return status;
};
export const exerciseDiagnostics = (
  change: (index: number, status: ReturnType<typeof statusFixture>, denial: typeof forbidden) => Response | null = () =>
    null,
  input: DiagnosticsBinding = diagnosticsInput,
) => {
  const calls: {
    authorization: string | undefined;
    body: string;
    composition: string | undefined;
    correlation: string | undefined;
    method: string;
    url: string;
  }[] = [];
  const signed: string[] = [];
  const sign = (role: string) =>
    Effect.sync(() => {
      const token = `Bearer ${role}-${signed.length}`;
      signed.push(token);
      return Redacted.make(token);
    });
  const start = Effect.gen(function* start() {
    const status = statusFixture(yield* DateTime.now, input);
    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        const index = calls.length;
        calls.push({
          authorization: request.headers['authorization'],
          body: Match.value(request.body).pipe(Match.tag('Uint8Array', decodeBody), Match.orElse(emptyBody)),
          composition: request.headers['x-ontos-composition-revision'],
          correlation: request.headers['x-correlation-id'],
          method: request.method,
          url: url.href,
        });
        const response =
          change(index, status, forbidden) ??
          (index === 1
            ? Response.json(forbidden, { headers: { 'content-type': 'application/problem+json' }, status: 403 })
            : Response.json(status));
        return HttpClientResponse.fromWeb(request, response);
      }),
    );
    return yield* runDiscoveryDiagnostics({
      ...input,
      baseUrl: 'https://fixture.invalid/commerce-search-api',
      signDenied: sign('denied'),
      signOperator: sign('operator'),
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  });
  return { calls, signed, start };
};

export const runDiagnostics = (input: DiagnosticsBinding) => exerciseDiagnostics(undefined, input).start;
