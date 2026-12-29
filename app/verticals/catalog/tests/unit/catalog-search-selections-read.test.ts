import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { CatalogSearchSelectionsRequestSchema } from '@app/catalog-selection-contracts/catalog-search-selections';
import { readCatalogSearchSelectionsAnswer } from '../../src/api/catalog-search-selections.read.ts';

const uuid = (prefix: string, suffix: number) => `${prefix}-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid('a1111111', 1);
const foreignTenantId = uuid('b1111111', 1);
const principalId = uuid('c1111111', 1);
const seller = uuid('d1111111', 1);
const otherSeller = uuid('d1111111', 2);
const incarnation = uuid('e1111111', 1);
const product = (suffix: number) => uuid('f1111111', suffix);
const boundary = '2027-01-01T00:00:00.123456Z';
const searchApp = 'commerce-search';
const searchBuild = 'commerce.search.discovery-projection';
const jobKey = 'commerce.search.run-search-projection-work';
const compositionRevision = 'c'.repeat(64);
const correlationId = 'catalog-search-selections-contract-test';
const systemScope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${uuid('a2222222', 1)}`,
  authMethod: 'system',
  correlationId,
  legalEntityId: seller,
  principalId,
  tenantId,
};
const workloadScope = (
  claim: { readonly declarationKey?: string; readonly sourceAppId?: string } = {},
  scope: Partial<OperationalScope> = {},
) =>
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
          declarationKey: 'commerce.catalog.catalog-search-selections.read',
          entrypointKey: 'commerce.catalog.api.catalog-search-selections',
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
const input = Schema.decodeUnknownSync(CatalogSearchSelectionsRequestSchema)({
  expectedBasis: {
    incarnation,
    inventoryEpoch: '7',
    locale: 'cs',
    nextBoundary: boundary,
    schemaVersion: '1',
    sourceEpoch: '41',
    tenantId,
  },
  productRefs: [
    { moduleId: 'commerce.catalog', resourceId: product(1), resourceType: 'commerce.catalog.product', tenantId },
  ],
});
it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('rejects unverified, misdirected and cross-scope calls before reading Catalog', () =>
    Effect.gen(function* refuse() {
      const binding = { read: () => Effect.die('unauthorized owner read') };
      for (const scope of [
        systemScope,
        { ...systemScope, authMethod: 'api_key' as const },
        workloadScope({ sourceAppId: 'assortment' }),
        workloadScope({ declarationKey: 'commerce.catalog.catalog-search-source.read' }),
        workloadScope({}, { legalEntityId: otherSeller }),
        workloadScope({}, { tenantId: foreignTenantId }),
      ]) {
        expect(yield* Effect.flip(readCatalogSearchSelectionsAnswer(input, scope, binding))).toBeInstanceOf(
          ReadPermissionDenied,
        );
      }
    }),
  );
  suite.effect('preserves an incomplete owner answer and withholds a truncated verified roster', () =>
    Effect.gen(function* boundRoster() {
      const scope = workloadScope();
      const products = input.productRefs.map((productRef) => ({
        productRef,
        productRevision: CatalogRevisionNumberSchema.make(1),
        selections: [],
      }));
      const verified = { basis: input.expectedBasis, kind: 'verified', products } as const;
      expect(
        yield* readCatalogSearchSelectionsAnswer(input, scope, { read: () => Effect.succeed(verified) }),
      ).toStrictEqual(verified);
      expect(
        yield* readCatalogSearchSelectionsAnswer(input, scope, {
          read: () => Effect.succeed({ ...verified, basis: { ...input.expectedBasis, sourceEpoch: '42' } }),
        }),
      ).toStrictEqual({ kind: 'unavailable' });
      expect(
        yield* readCatalogSearchSelectionsAnswer(input, scope, {
          read: () => Effect.succeed({ kind: 'incomplete' } as const),
        }),
      ).toEqual({ kind: 'incomplete' });
      expect(
        yield* readCatalogSearchSelectionsAnswer(input, scope, {
          read: () => Effect.succeed({ basis: input.expectedBasis, kind: 'verified', products: [] } as const),
        }),
      ).toEqual({ kind: 'unavailable' });
    }),
  );
});
