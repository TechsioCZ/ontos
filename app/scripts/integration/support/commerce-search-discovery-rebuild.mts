import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { executeRequestSearchProjectionWorkWithAuthorization } from '@app/commerce-search/api/client';
import { Effect, Redacted, Schema } from 'effect';
import type { Statement } from 'effect/sql';

import { StorefrontApplicationIdSchema } from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import {
  RequestSearchProjectionWorkPayloadSchema,
  RequestSearchProjectionWorkResultSchema,
} from '../../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import { isDiscoveryLossProof } from './commerce-search-discovery-loss.mts';
import type { DiscoveryLossProof } from './commerce-search-discovery-loss.mts';
import { expectDiscoveryRebuildDenial, runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';
import { verifyDiscoveryRebuildAudit } from './commerce-search-discovery-rebuild-audit.mts';
import { startDiscoveryRebuildRefusal } from './commerce-search-discovery-rebuild-refusal.mts';
import type { DiscoveryTenantScope } from './commerce-search-discovery-tenants.mts';

type Scope = Pick<DiscoveryTenantScope, 'tenantId' | 'legalEntityId' | 'marketId' | 'storefrontAppId'>;
interface Initial {
  readonly catalog: Parameters<typeof isDiscoveryLossProof>[1];
  readonly initialProjectionRevision: string;
}
interface Recovery {
  readonly lossProof: DiscoveryLossProof;
  readonly projectionRevision: string;
}
interface Input extends Initial {
  readonly admin: Statement.Constructor;
  readonly baseUrl: string;
  readonly compositionRevision: string;
  readonly requesterId: string;
  readonly scope: Scope;
  readonly signRequester: Effect.Effect<Redacted.Redacted, Error>;
  readonly signStaff: Effect.Effect<Redacted.Redacted, Error>;
  readonly staffPrincipalId: string;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRebuildProof'));
export type DiscoveryRebuildProof = typeof Proof.Type;
const verified = new WeakMap<
  object,
  Initial &
    Recovery & { readonly compositionRevision: string; readonly scope: Scope; readonly snapshot: Initial['catalog'] }
>();
const scopeOf = ({ legalEntityId, marketId, storefrontAppId, tenantId }: Scope) => ({
  legalEntityId,
  marketId,
  storefrontAppId,
  tenantId,
});
export const isDiscoveryRebuildProof = (
  proof: typeof Schema.Unknown.Type,
  input: Initial &
    Recovery & { readonly composition: { readonly revision: string }; readonly tenants: { readonly first: Scope } },
) => {
  const saved = Schema.is(Proof)(proof) ? verified.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.compositionRevision === input.composition.revision &&
    saved.lossProof === input.lossProof &&
    saved.catalog === input.catalog &&
    isDeepStrictEqual(saved.snapshot, input.catalog) &&
    isDeepStrictEqual(saved.scope, scopeOf(input.tenants.first)) &&
    saved.initialProjectionRevision === input.initialProjectionRevision &&
    saved.projectionRevision === input.projectionRevision
  );
};
const { languageTag } = discoveryExpectedFacts['guest-czech-mug'][1].intent;
const validId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const validBearer = (bearer: Redacted.Redacted) => /^Bearer \S+$/u.test(Redacted.value(bearer));
const failure = () => new Error('D24 REBUILD: invalid authority or recovery');

// The worker is stopped. Check the same seller and tuple under each principal before consuming any wake.
export const requestDiscoveryRebuild = Effect.fn('Discovery.requestRebuild')(function* request(input: Input) {
  const { admin, baseUrl, catalog, compositionRevision, initialProjectionRevision, requesterId, staffPrincipalId } =
    input;
  const snapshot = structuredClone(catalog);
  const scope = scopeOf(input.scope);
  const { legalEntityId, marketId, storefrontAppId, tenantId } = scope;
  const ids = [tenantId, legalEntityId, marketId, requesterId, staffPrincipalId];
  if (
    !ids.every(validId) ||
    new Set(ids).size !== ids.length ||
    !Schema.is(StorefrontApplicationIdSchema)(storefrontAppId) ||
    !servingRevision(initialProjectionRevision)
  ) {
    return yield* Effect.fail(failure());
  }
  const payload = yield* Schema.decodeEffect(RequestSearchProjectionWorkPayloadSchema)({
    kind: 'REBUILD',
    languageTag,
    marketId,
    storefrontAppId,
  }).pipe(Effect.mapError(failure));
  const invoke = (
    bearer: Redacted.Redacted,
    { correlationId, idempotencyKey }: { readonly correlationId: string; readonly idempotencyKey: string },
  ) =>
    executeRequestSearchProjectionWorkWithAuthorization(payload, Redacted.value(bearer), correlationId, {
      baseUrl,
      compositionRevision,
      idempotencyKey,
    });
  const staff = yield* input.signStaff;
  if (!validBearer(staff)) {
    return yield* Effect.fail(failure());
  }
  const denied = { correlationId: randomUUID(), idempotencyKey: randomUUID() };
  const verifyRefusal = yield* startDiscoveryRebuildRefusal({
    admin,
    legalEntityId,
    staffPrincipalId,
    tenantId,
    ...denied,
  });
  yield* expectDiscoveryRebuildDenial(invoke(staff, denied));
  yield* verifyRefusal;
  const requester = yield* input.signRequester;
  if (!validBearer(requester) || Redacted.value(requester) === Redacted.value(staff)) {
    return yield* Effect.fail(failure());
  }
  const allowed = { correlationId: randomUUID(), idempotencyKey: randomUUID() };
  const { requestId } = yield* runDiscoveryOwnerAction(
    'request-search-projection-work',
    RequestSearchProjectionWorkResultSchema,
    invoke(requester, allowed),
  );
  yield* verifyDiscoveryRebuildAudit({ admin, ...scope, ...allowed, languageTag, requesterId, requestId });
  let finished = false;
  const finish = Effect.fn('Discovery.finishRebuild')(function* finish({ lossProof, projectionRevision }: Recovery) {
    if (
      finished ||
      !isDeepStrictEqual(snapshot, catalog) ||
      !isDiscoveryLossProof(lossProof, catalog, initialProjectionRevision, projectionRevision)
    ) {
      return yield* Effect.fail(failure());
    }
    finished = true;
    const proof = Proof.make(Object.freeze({}));
    verified.set(proof, {
      catalog,
      compositionRevision,
      initialProjectionRevision,
      lossProof,
      projectionRevision,
      scope,
      snapshot,
    });
    return proof;
  });
  return { finish, requestId };
});
