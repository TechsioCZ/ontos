import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import {
  SearchProjectionStatusResponseSchema,
  SearchProjectionStatusForbiddenProblemSchema,
} from '../../../verticals/commerce-search/shared/apis/search-projection-status.ts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import type { DiscoveryTenantPair } from './commerce-search-discovery-tenants.mts';

interface Binding {
  readonly composition: { readonly revision: string };
  readonly englishProjectionRevision: string;
  readonly projectionRevision: string;
  readonly tenants: DiscoveryTenantPair;
}
interface Input extends Binding {
  readonly baseUrl: string;
  readonly signDenied: Effect.Effect<Redacted.Redacted, Error>;
  readonly signOperator: Effect.Effect<Redacted.Redacted, Error>;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryDiagnosticsProof'));
export type DiscoveryDiagnosticsProof = typeof Proof.Type;
const receipts = new WeakMap<object, Binding>();
export const isDiscoveryDiagnosticsProof = (proof: typeof Schema.Unknown.Type, input: Binding): boolean => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.composition.revision === input.composition.revision &&
    saved.projectionRevision === input.projectionRevision &&
    saved.englishProjectionRevision === input.englishProjectionRevision &&
    isDeepStrictEqual(saved.tenants, input.tenants)
  );
};
const invalid = () => new Error('D26: invalid governed projection diagnostics');
const strict = { onExcessProperty: 'error' } as const;
const decode = Schema.decodeUnknownEffect(SearchProjectionStatusResponseSchema, strict);
const encode = Schema.encodeEffect(SearchProjectionStatusResponseSchema);
const forbidden = SearchProjectionStatusForbiddenProblemSchema.make({
  detail: 'The principal is not permitted to perform this read.',
  status: 403,
  title: 'Read forbidden',
  type: 'https://ontos.dev/problems/read-forbidden',
});
type Status = typeof SearchProjectionStatusResponseSchema.Type;
const lane = (revision: string) => revision.split(':')[0];

// The read exposes a seller's latest ten runs per slice, not a global recovery history.
export const discoveryStatusReady = (status: Status, binding: Binding) => {
  const { first, second } = binding.tenants;
  const expected = new Map([
    ['cs-CZ', lane(binding.projectionRevision)],
    ['en-US', lane(binding.englishProjectionRevision)],
  ]);
  const ids = new Set([
    second.tenantId,
    second.legalEntityId,
    second.marketId,
    second.clientId,
    second.storefrontRegistrationId,
    ...second.productIds,
    ...second.variantIds,
    lane(second.projectionRevision),
    lane(second.englishProjectionRevision),
  ]);
  const fresh = (id: string) => {
    if (ids.has(id)) {
      return false;
    }
    ids.add(id);
    return true;
  };
  return (
    status.reconciliationIntervalMs === 900_000 &&
    status.runnerHeartbeatAt !== undefined &&
    status.nextReconciliationAt !== undefined &&
    status.slices.length === 2 &&
    status.slices.every((slice) => {
      const serving = expected.get(slice.languageTag);
      expected.delete(slice.languageTag);
      const [latest] = slice.runs;
      return (
        serving !== undefined &&
        slice.storefrontAppId === first.storefrontAppId &&
        slice.marketId === first.marketId &&
        slice.state === 'ACTIVE' &&
        slice.freshness === 'READY' &&
        slice.lastVerifiedAt !== undefined &&
        fresh(slice.sliceId) &&
        slice.servingLaneId === serving &&
        slice.lanes.every(
          (item) =>
            fresh(item.laneId) &&
            /^[a-f0-9]{64}$/u.test(item.profileFingerprint) &&
            item.state === (item.laneId === serving ? 'SERVING' : 'RETIRED'),
        ) &&
        latest?.laneId === serving &&
        latest.status === 'ACTIVATED' &&
        slice.runs.length <= 10 &&
        slice.runs.every((run, index) => {
          const previous = slice.runs[index - 1];
          return (
            fresh(run.runId) &&
            slice.lanes.some((item) => item.laneId === run.laneId) &&
            run.status !== 'RUNNING' &&
            run.finishedAt !== undefined &&
            DateTime.toEpochMillis(run.finishedAt) >= DateTime.toEpochMillis(run.startedAt) &&
            (previous === undefined ||
              DateTime.toEpochMillis(previous.startedAt) >= DateTime.toEpochMillis(run.startedAt))
          );
        })
      );
    })
  );
};

export const discoveryStatusReader = Effect.fnUntraced(function* statusReader(
  input: Pick<Input, 'baseUrl' | 'composition'>,
) {
  const used = new Set<string>();
  const body = yield* HttpBody.json({});
  const request = Effect.fnUntraced(function* request(sign: Input['signOperator'], denied: boolean) {
    const authorization = Redacted.value(yield* sign);
    if (!/^Bearer \S+$/u.test(authorization) || used.has(authorization)) {
      return yield* Effect.fail(invalid());
    }
    used.add(authorization);
    const response = yield* HttpClient.post(`${input.baseUrl}/reads/search-projection-status`, {
      body,
      headers: {
        authorization,
        'x-correlation-id': randomUUID(),
        'x-ontos-composition-revision': input.composition.revision,
      },
    });
    if (
      response.status !== (denied ? 403 : 200) ||
      response.headers['content-type']?.split(';')[0] !== (denied ? 'application/problem+json' : 'application/json') ||
      response.headers['www-authenticate'] !== undefined ||
      response.headers['set-cookie'] !== undefined
    ) {
      return yield* Effect.fail(invalid());
    }
    return yield* response.json;
  });
  return {
    deny: (sign: Input['signDenied']) =>
      request(sign, true).pipe(
        Effect.filterOrFail((raw) => isDeepStrictEqual(raw, forbidden), invalid),
        Effect.asVoid,
      ),
    read: Effect.fnUntraced(function* read(sign: Input['signOperator']) {
      const raw = yield* request(sign, false);
      const status = yield* decode(raw);
      if (!isDeepStrictEqual(raw, yield* encode(status))) {
        return yield* Effect.fail(invalid());
      }
      return status;
    }),
  };
});

export const runDiscoveryDiagnostics = Effect.fnUntraced(
  function* diagnostics(input: Input) {
    const binding: Binding = {
      composition: { revision: input.composition.revision },
      englishProjectionRevision: input.englishProjectionRevision,
      projectionRevision: input.projectionRevision,
      tenants: structuredClone(input.tenants),
    };
    const { first, second } = binding.tenants;
    const revisions = [
      binding.projectionRevision,
      binding.englishProjectionRevision,
      second.projectionRevision,
      second.englishProjectionRevision,
    ];
    if (
      !binding.composition.revision.trim() ||
      first.tenantId === second.tenantId ||
      first.legalEntityId === second.legalEntityId ||
      first.marketId === second.marketId ||
      !revisions.every((revision) => servingRevision(revision)) ||
      new Set(revisions.map(lane)).size !== 4
    ) {
      return yield* Effect.fail(invalid());
    }
    const reader = yield* discoveryStatusReader(input);
    const allowed = reader
      .read(input.signOperator)
      .pipe(Effect.filterOrFail((status) => discoveryStatusReady(status, binding), invalid));
    const before = yield* allowed;
    yield* reader.deny(input.signDenied);
    if (!isDeepStrictEqual(yield* allowed, before)) {
      return yield* Effect.fail(invalid());
    }
    const proof = Proof.make(Object.freeze({}));
    receipts.set(proof, binding);
    return proof;
  },
  Effect.withTracerEnabled(false),
  Effect.catchCause(() => Effect.fail(invalid())),
);
