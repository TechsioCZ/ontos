import { NodeCrypto } from '@effect/platform-node';
import { CatalogSearchPricingRequestSchema } from '@app/catalog-selection-contracts/catalog-search-pricing';
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { readCatalogSearchPricingAnswer } from '../../src/api/catalog-search-pricing.read.ts';

const uuid = (prefix: string, suffix: number) => `${prefix}-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid('a1111111', 1);
const foreignTenantId = uuid('b1111111', 1);
const principalId = uuid('c1111111', 1);
const seller = uuid('d1111111', 1);
const otherSeller = uuid('d1111111', 2);
const incarnation = uuid('e1111111', 1);
const product = (suffix: number) => uuid('f1111111', suffix);
const searchApp = 'commerce-search';
const searchBuild = 'commerce.search.discovery-projection';
const jobKey = 'commerce.search.run-search-projection-work';
const compositionRevision = 'c'.repeat(64);
const correlationId = 'catalog-search-pricing-test';
const systemScope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${uuid('a2222222', 1)}`,
  authMethod: 'system',
  correlationId,
  legalEntityId: seller,
  principalId,
  tenantId,
};

const recovery = {
  originalActionInvocationId: uuid('a3333333', 1),
  originalActionKey: 'commerce.search.run-search-projection',
  originalAuthContextRef: 'job:original:run:1',
  originalIdempotencyKey: 'original-idempotency-key',
  originalPrincipalId: principalId,
  originalRequestHash: 'a'.repeat(64),
  requestHash: 'b'.repeat(64),
};

interface ClaimOverrides {
  readonly recovery?: typeof recovery;
  readonly sourceAppId?: string;
  readonly workerKey?: string | null;
  readonly workloadKey?: string;
}

/** A Shell-verified Search worker claim for this read; an override of `null` removes the key. */
const workloadScope = (claim: ClaimOverrides = {}, scope: Partial<OperationalScope> = {}) =>
  trustVerifiedGatewayPrincipalContext(
    { ...systemScope, ...scope },
    compositionRevision,
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)(
      Object.fromEntries(
        Object.entries({
          admissionInvocationId: uuid('a4444444', 1),
          bindingIncarnation: seller,
          declarationKey: 'commerce.catalog.catalog-search-pricing.read',
          entrypointKey: 'commerce.catalog.api.catalog-search-pricing',
          jobKey,
          legalEntityId: seller,
          legalEntityScope: 'required',
          originalOwnerBindingIncarnation: uuid('a5555555', 1),
          originalPrincipalId: principalId,
          originalWorkloadBindingIncarnation: uuid('a6666666', 1),
          originalWorkloadKey: searchBuild,
          runReference: uuid('a2222222', 1),
          schemaVersion: '1',
          sourceAppId: searchApp,
          sourceBuildMarker: 'test-build',
          sourceMode: 'worker',
          workerKey: jobKey,
          workloadKey: searchBuild,
          ...claim,
        }).filter(([, value]) => value !== null),
      ),
    ),
  );

const request = (tenant: string) =>
  Schema.decodeUnknownSync(CatalogSearchPricingRequestSchema)({
    amount: '1',
    expectedBasis: {
      incarnation,
      inventoryEpoch: '1',
      locale: 'cs',
      schemaVersion: '1',
      sourceEpoch: '2',
      tenantId: tenant,
    },
    productRefs: [
      {
        moduleId: 'commerce.catalog',
        resourceId: product(1),
        resourceType: 'commerce.catalog.product',
        tenantId: tenant,
      },
    ],
  });
describe('Catalog search pricing', () => {
  it.effect('refuses unverified, wrong caller, recovery, seller and tenant claims before reading', () =>
    Effect.gen(function* refuse() {
      const binding = { read: () => Effect.die('unexpected owner read') };
      for (const scope of [
        systemScope,
        workloadScope({ sourceAppId: 'assortment' }),
        workloadScope({ recovery }),
        workloadScope({}, { legalEntityId: otherSeller }),
        { ...systemScope, authMethod: 'api_key' as const },
      ]) {
        expect(yield* Effect.flip(readCatalogSearchPricingAnswer(request(tenantId), scope, binding))).toBeInstanceOf(
          ReadPermissionDenied,
        );
      }
      expect(
        yield* Effect.flip(readCatalogSearchPricingAnswer(request(foreignTenantId), workloadScope(), binding)),
      ).toBeInstanceOf(ReadPermissionDenied);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect('preserves unavailability from the seller-scoped owner read', () =>
    Effect.gen(function* preserve() {
      const input = request(tenantId);
      const answer = yield* readCatalogSearchPricingAnswer(input, workloadScope(), {
        read: (received) => {
          expect(received).toEqual(input);
          return Effect.succeed({ kind: 'unavailable' } as const);
        },
      });
      expect(answer).toEqual({ kind: 'unavailable' });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});
