import { randomUUID } from 'node:crypto';
import { DateTime, Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { SearchProjectionStatusResponseSchema } from '../../../verticals/commerce-search/shared/apis/search-projection-status.ts';
import { runDiscoveryRecovery } from '../../integration/support/commerce-search-discovery-recovery.mts';
import type { DiscoveryTenantPair } from '../../integration/support/commerce-search-discovery-tenants.mts';
import { diagnosticsInput } from './commerce-search-discovery-diagnostics.spec.mts';

interface Input {
  readonly composition: { readonly revision: string };
  readonly englishProjectionRevision: string;
  readonly projectionRevision: string;
  readonly tenants: DiscoveryTenantPair;
}
const lane = (laneId: string, state: string) => ({ laneId, profileFingerprint: 'b'.repeat(64), state });
const fixture = (
  now: DateTime.Utc,
  owner: Pick<Input['tenants']['first'], 'marketId' | 'storefrontAppId'>,
  original: Pick<Input, 'projectionRevision' | 'englishProjectionRevision'>,
  recovered?: { readonly recoveredEnglishRevision: string; readonly recoveredRevision: string },
) => {
  const at = (seconds: number) => DateTime.formatIso(DateTime.subtract(now, { seconds }));
  const slice = (languageTag: string, revision: string, replacement?: string) => {
    const old = revision.split(':')[0] ?? '';
    const next = replacement?.split(':')[0] ?? randomUUID();
    const run = (laneId: string, status: string, age: number) => ({
      finishedAt: at(age),
      laneId,
      runId: randomUUID(),
      startedAt: at(age + 1),
      status,
    });
    const common = {
      freshness: recovered ? 'READY' : 'UNVERIFIED',
      lanes: [lane(next, recovered ? 'SERVING' : 'REQUESTED'), lane(old, 'RETIRED')] as const,
      languageTag,
      marketId: owner.marketId,
      runs: [run(next, recovered ? 'ACTIVATED' : 'ABANDONED', 0), run(old, 'ACTIVATED', 4)] as const,
      sliceId: randomUUID(),
      state: recovered ? 'ACTIVE' : 'PLANNED',
      storefrontAppId: owner.storefrontAppId,
    };
    return recovered ? { ...common, lastVerifiedAt: at(0), servingLaneId: next } : common;
  };
  const status = {
    groupUnits: [],
    nextReconciliationAt: DateTime.formatIso(DateTime.add(now, { minutes: 15 })),
    reconciliationIntervalMs: 900_000,
    runnerHeartbeatAt: at(0),
    slices: [
      slice('cs-CZ', original.projectionRevision, recovered?.recoveredRevision),
      slice('en-US', original.englishProjectionRevision, recovered?.recoveredEnglishRevision),
    ] as const,
  };
  Schema.decodeUnknownSync(SearchProjectionStatusResponseSchema)(status);
  return status;
};
const decodeBody = (value: { readonly body: Uint8Array }) => new TextDecoder().decode(value.body);
const emptyBody = () => '';
export const exerciseRecovery = (
  change: (index: number, status: ReturnType<typeof fixture>) => Response | null = () => null,
  input: Input = diagnosticsInput,
) => {
  const events: string[] = [];
  const calls: {
    authorization: string | undefined;
    body: string;
    composition: string | undefined;
    correlation: string | undefined;
    method: string;
    url: string;
  }[] = [];
  const revisions = { recoveredEnglishRevision: `${randomUUID()}:2:4:0`, recoveredRevision: `${randomUUID()}:2:4:0` };
  const mark = (event: string) =>
    Effect.sync(() => {
      events.push(event);
    });
  const sign = (side: string) =>
    Effect.sync(() => {
      events.push(`sign ${side}`);
      return Redacted.make(`Bearer ${side}-${calls.length}`);
    });
  const start = Effect.gen(function* start() {
    const now = yield* DateTime.now;
    const first = fixture(now, input.tenants.first, input, revisions);
    const second = fixture(now, input.tenants.second, input.tenants.second);
    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        const index = calls.length;
        events.push('read');
        calls.push({
          authorization: request.headers['authorization'],
          body: Match.value(request.body).pipe(Match.tag('Uint8Array', decodeBody), Match.orElse(emptyBody)),
          composition: request.headers['x-ontos-composition-revision'],
          correlation: request.headers['x-correlation-id'],
          method: request.method,
          url: url.href,
        });
        const status = index === 1 ? first : second;
        return HttpClientResponse.fromWeb(request, change(index, status) ?? Response.json(status));
      }),
    );
    return yield* runDiscoveryRecovery({
      ...input,
      baseUrl: 'https://fixture.invalid/commerce-search-api',
      recoverFirst: Effect.as(mark('recover'), revisions),
      signFirst: sign('A'),
      signSecond: sign('B'),
      startUnverified: Effect.as(mark('start'), mark('check')),
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  });
  return { calls, events, revisions, start };
};
export const runRecovery = (input: Input) => exerciseRecovery(undefined, input).start;
