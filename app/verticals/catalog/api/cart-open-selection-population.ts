import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import {
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '@app/core-runtime/modules/active-application-composition';
import type { OperationalScope } from '@app/core-runtime';
import {
  OpenSelectionPopulationEntrySchema,
  OpenSelectionPopulationRequestSchema,
  OpenSelectionPopulationResponseSchema,
} from '@app/commerce-cart-contracts/open-selection-population';
import { executeOpenSelectionPopulationWithAuthorization } from '@app/commerce-cart-contracts/open-selection-population/client';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  readVerifiedGatewayRecovery,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { SecureRandom, WebCrypto } from 'effect/crypto';

import {
  CartOpenSelectionPopulationEvidenceSchema,
  CartOpenSelectionPopulationUnavailable,
} from '../shared/domain/catalog-open-selection-population.ts';
import { CartOpenSelectionPopulationService } from '../shared/domain/cart-open-selection-population-service.ts';
import {
  catalogOpenSelectionPopulationDeclarationKey,
  catalogOpenSelectionPopulationRequirementKey,
} from '../src/registered-workload-calls.ts';

const unavailable = (reason: string) =>
  new CartOpenSelectionPopulationUnavailable({ code: 'cart_open_selection_population_unavailable', reason });

/** Keeps the underlying failure on a non-enumerable `cause` so it is never serialized to callers. */
const unavailableBecause = (reason: string) => (cause: unknown) =>
  Object.defineProperty(unavailable(reason), 'cause', { value: cause });

const hexadecimalDigest = (bytes: Uint8Array) =>
  Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');

/**
 * A direct human catalog change relays the verified requester as itself. A registered Catalog workload (Symmy's
 * product import) forwards that workload assertion under the exact Cart read and conditional requirement declared by
 * the Catalog manifest, so Shell can prove the downstream call from the installed contracts.
 */
export const cartOpenSelectionPopulationDelegationSubject = (
  scope: OperationalScope,
  request: typeof OpenSelectionPopulationRequestSchema.Type,
): GatewayDelegationSubject => {
  const recovery = readVerifiedGatewayRecovery(scope);
  if (readVerifiedGatewayWorkload(scope) === undefined) {
    return { _tag: 'Assertion', scope };
  }
  const subject = {
    _tag: 'RegisteredAssertion' as const,
    declarationKey: catalogOpenSelectionPopulationDeclarationKey,
    operationRequirementKey: catalogOpenSelectionPopulationRequirementKey,
    scope,
  };
  return recovery === undefined ? subject : { ...subject, recoveryRequestHash: computeCanonicalValueHash(request) };
};

/** Decode the owner read and verify its complete canonical material before releasing Catalog evidence. */
export const verifyCartPopulation = Effect.fn('CatalogCartOpenSelectionPopulation.verify')(function* verify(
  population: typeof OpenSelectionPopulationResponseSchema.Type,
  tenantId: string,
) {
  if (population.tenantId !== tenantId) {
    return yield* unavailable('The Cart owner returned a population for a different Tenant');
  }
  const canonical = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(OpenSelectionPopulationEntrySchema)))(
    population.entries,
  ).pipe(Effect.mapError(unavailableBecause('The Cart population material is invalid')));
  const bytes = new TextEncoder().encode(canonical);
  if (bytes.length > 2_097_152) {
    return yield* unavailable('The Cart population exceeds its declared V1 material limit');
  }
  const hashed = yield* sha256Bytes(yield* WebCrypto.WebCrypto, bytes, '5 seconds').pipe(
    Effect.mapError(unavailableBecause('The Cart population material could not be verified')),
  );
  const digest = hexadecimalDigest(hashed);
  if (
    population.digest !== digest ||
    population.revisionToken !== `cart:v1:${tenantId}:${population.generation}:${digest}`
  ) {
    return yield* unavailable('The Cart population token does not bind its complete owner material');
  }
  return yield* Schema.decodeUnknownEffect(CartOpenSelectionPopulationEvidenceSchema)({
    complete: population.complete,
    observedAt: DateTime.formatIso(population.observedAt),
    revisionToken: population.revisionToken,
    selections: population.entries.map(({ selection, selectionId }) => ({ selection, selectionId })),
    tenantId: population.tenantId,
  }).pipe(Effect.mapError(unavailableBecause('The Cart population cannot be represented by the Catalog contract')));
});

/**
 * The production bridge calls the published Cart client with a fresh delegated Shell context that acts
 * for the Catalog action's subject. Configuration, composition and owner health are consulted lazily,
 * so an unavailable Cart cannot prevent unrelated Catalog operations from starting.
 */
export const cartOpenSelectionPopulationLive = Layer.effect(
  CartOpenSelectionPopulationService,
  Effect.gen(function* makeCartOpenSelectionPopulation() {
    const composition = yield* ActiveApplicationCompositionService;
    const crypto = yield* SecureRandom.SecureRandom;
    return {
      read: Effect.fn('CatalogCartOpenSelectionPopulation.read')(function* read(input: {
        readonly scope: OperationalScope;
        readonly tenantId: string;
      }) {
        const payload = yield* Schema.decodeUnknownEffect(OpenSelectionPopulationRequestSchema)({
          tenantId: input.tenantId,
        }).pipe(Effect.mapError(unavailableBecause('The requested Cart population Tenant is invalid')));
        const [snapshot, requestCorrelation] = yield* Effect.all(
          [
            loadActiveApplicationComposition(composition).pipe(
              Effect.mapError(unavailableBecause('The active Cart population composition is unavailable')),
            ),
            Effect.suspend(() => crypto.uuidV4()),
          ],
          { concurrency: 1 },
        );
        // This Tenant-wide read forbids Legal Entity scope, so no legal entity is requested. The Shell
        // verifies the subject's assertion; the receiving Cart owner checks the calling module (Catalog).
        const credential = yield* acquireDelegatedGatewayContext(
          {
            audience: 'commerce-cart',
            callingAppId: 'catalog',
            legalEntityScope: 'tenant',
            requestCorrelation,
            subject: cartOpenSelectionPopulationDelegationSubject(input.scope, payload),
          },
          crypto,
        ).pipe(Effect.mapError(unavailableBecause('The Cart population gateway credential could not be issued')));
        // The Shell names the Cart release's own API base, at the backend this composition approves for it.
        const apiUrl = new URL(credential.apiBaseUrl);
        const cart = snapshot.composition.modules.find(({ deployment }) => deployment.appId === 'commerce-cart');
        if (
          credential.compositionRevision !== snapshot.composition.revision ||
          cart === undefined ||
          apiUrl.href !== new URL('/commerce-cart-api', cart.backend.baseUrl).href
        ) {
          return yield* unavailable('The Cart population credential does not name the expected owner and composition');
        }
        const response = yield* executeOpenSelectionPopulationWithAuthorization(
          payload,
          credential.authorization,
          requestCorrelation,
          {
            baseUrl: apiUrl,
            compositionRevision: snapshot.composition.revision,
          },
        ).pipe(Effect.mapError(unavailableBecause('The authoritative Cart population read is unavailable')));
        const population = yield* Schema.decodeUnknownEffect(Schema.toType(OpenSelectionPopulationResponseSchema), {
          onExcessProperty: 'error',
        })(response).pipe(Effect.mapError(unavailableBecause('The Cart owner returned an invalid population')));
        return yield* verifyCartPopulation(population, payload.tenantId);
      }),
    };
  }),
);
