import { GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import type { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { executeRequestSearchProjectionWorkWithAuthorization } from '@app/commerce-search/api/client';
import { Effect, Redacted, Schema } from 'effect';
import type { Statement } from 'effect/sql';

import { StorefrontApplicationIdSchema } from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { discoveryProjectionWorker } from '../../../verticals/commerce-search/src/projection/run/registration.ts';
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
import {
  discoveryRebuildRefusalStatement,
  startDiscoveryRebuildRefusal,
} from './commerce-search-discovery-rebuild-refusal.mts';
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
const workAction = 'request-search-projection-work';
const { topic: workTopic } = discoveryProjectionWorker;
const rebuildPayload = ({ marketId, storefrontAppId }: Pick<Scope, 'marketId' | 'storefrontAppId'>) =>
  Schema.decodeEffect(RequestSearchProjectionWorkPayloadSchema)({
    kind: 'REBUILD',
    languageTag,
    marketId,
    storefrontAppId,
  }).pipe(Effect.mapError(failure));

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
  const payload = yield* rebuildPayload(scope);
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
    workAction,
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

interface SellerWork {
  readonly messages: string;
  readonly queue: string | null;
  readonly wakes: string;
}
const otherSellerChanged = () => new Error("Discovery REBUILD: the admitted seller's projection work changed");
// One seller's runner row, its wakes and their messages, read while the worker is stopped.
const sellerWork = (
  admin: Statement.Constructor,
  { legalEntityId, tenantId }: Pick<Scope, 'legalEntityId' | 'tenantId'>,
) =>
  admin<SellerWork>`
    select (select to_jsonb(r)::text from commerce_search.projection_runners r
        where r.tenant_id = ${tenantId} and r.selling_legal_entity_id = ${legalEntityId}) as queue,
      array(select e.domain_event_id from core.domain_events e
        where e.tenant_id = ${tenantId} and e.legal_entity_id = ${legalEntityId} and e.event_type = ${workTopic}
        order by e.domain_event_id)::text as wakes,
      array(select m.outbox_message_id from core.outbox_messages m
        where m.tenant_id = ${tenantId} and m.topic = ${workTopic}
          and m.payload_json->>'sellingLegalEntityId' = ${legalEntityId}::text
        order by m.outbox_message_id)::text as messages
  `.pipe(
    Effect.mapError(failure),
    Effect.flatMap(([row]) => (row ? Effect.succeed(row) : Effect.fail(failure()))),
  );
interface OtherScopeInput extends Pick<Input, 'admin' | 'requesterId'> {
  readonly admitted: Pick<Scope, 'legalEntityId' | 'tenantId'>;
  readonly issueRequesterFor: (seller: string, correlation: string) => ReturnType<typeof issueApiKeyGatewayContext>;
  readonly target: Scope;
}

// Core binds the requester's workload to its whole Tenant, so the key may name every company of that Tenant (O73): a
// REBUILD for the Tenant's other seller is admitted. It is queued, woken and audited for that seller alone, and the
// admitted seller's queue, wakes and messages stay as they were.
export const requestOtherSellerRebuild = Effect.fn('Discovery.otherSellerRebuild')(function* request(
  input: OtherScopeInput & Pick<Input, 'baseUrl' | 'compositionRevision'>,
) {
  const { admin, admitted, baseUrl, compositionRevision, requesterId } = input;
  const target = scopeOf(input.target);
  if (target.tenantId !== admitted.tenantId || target.legalEntityId === admitted.legalEntityId) {
    return yield* Effect.fail(failure());
  }
  const correlationId = randomUUID();
  const idempotencyKey = randomUUID();
  const before = yield* sellerWork(admin, admitted);
  const context = yield* input.issueRequesterFor(target.legalEntityId, correlationId).pipe(Effect.mapError(failure));
  const { requestId } = yield* runDiscoveryOwnerAction(
    workAction,
    RequestSearchProjectionWorkResultSchema,
    executeRequestSearchProjectionWorkWithAuthorization(
      yield* rebuildPayload(target),
      `Bearer ${context.token}`,
      correlationId,
      { baseUrl, compositionRevision, idempotencyKey },
    ),
  );
  yield* verifyDiscoveryRebuildAudit({
    admin,
    ...target,
    correlationId,
    idempotencyKey,
    languageTag,
    requesterId,
    requestId,
  });
  return isDeepStrictEqual(before, yield* sellerWork(admin, admitted))
    ? yield* Effect.void
    : yield* Effect.fail(otherSellerChanged());
});

// Shell derives the Tenant from the key and mints a context only for a company of that Tenant, so it refuses the
// foreign Tenant's seller. A wrongly granted request would land in the key's Tenant, so both Tenants are observed.
export const checkForeignTenantRebuild = Effect.fn('Discovery.foreignTenantRebuild')(function* check(
  input: OtherScopeInput,
) {
  const { admin, admitted, requesterId, target } = input;
  const { legalEntityId, tenantId } = target;
  if (tenantId === admitted.tenantId) {
    return yield* Effect.fail(failure());
  }
  const correlationId = randomUUID();
  const idempotencyKey = randomUUID();
  const observe = Effect.forEach([tenantId, admitted.tenantId], (observed) =>
    discoveryRebuildRefusalStatement({
      admin,
      correlationId,
      idempotencyKey,
      legalEntityId,
      staffPrincipalId: requesterId,
      tenantId: observed,
    }).pipe(
      Effect.mapError(failure),
      Effect.flatMap(([row]) => (row ? Effect.succeed(row) : Effect.fail(failure()))),
    ),
  );
  // The same key still mints a context for its own seller, so the refusal below is about the foreign Tenant.
  yield* input.issueRequesterFor(admitted.legalEntityId, randomUUID()).pipe(Effect.mapError(failure));
  const before = yield* observe;
  const refusal = yield* input.issueRequesterFor(legalEntityId, correlationId).pipe(
    Effect.flip,
    Effect.mapError(() => new Error('Discovery REBUILD: foreign Tenant context not refused')),
  );
  if (!Schema.is(GatewayForbiddenProblemSchema)(refusal)) {
    return yield* Effect.fail(failure());
  }
  const after = yield* observe;
  const unchanged = before.every((row, index) => {
    const next = after[index];
    return (
      next !== undefined &&
      row.denied === null &&
      next.denied === null &&
      !row.succeeded &&
      !next.succeeded &&
      row.events === next.events &&
      row.messages === next.messages &&
      row.queues === next.queues
    );
  });
  return unchanged ? yield* Effect.void : yield* Effect.fail(new Error('Discovery REBUILD: foreign work changed'));
});
