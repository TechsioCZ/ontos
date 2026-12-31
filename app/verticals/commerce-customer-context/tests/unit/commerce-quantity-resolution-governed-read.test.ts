import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { OperationContextUnavailable, ReadHandlerUnavailable } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { expect, it } from 'effect-rstest';

import { getReadStages } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { insideDatabaseTransaction } from '../../../../packages/core-runtime/src/db/transaction-io-guard.ts';
import { getReadServiceFactory } from '@app/core-runtime/testing/reads';

import {
  CommerceQuantityResolutionRequestSchema,
  CommerceQuantityResolutionResponseSchema,
} from '../../shared/apis/commerce-quantity-resolution.ts';
import { unavailableCommerceQuantityCatalogPort } from '../../shared/domain/commerce-quantity-catalog-port.ts';
import {
  commerceQuantityResolutionRead,
  makeCommerceQuantityResolutionServices,
  handleCommerceQuantityResolution,
} from '../../src/api/commerce-quantity-resolution.read.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '20000000-0000-4000-8000-000000000001';
const storefrontId = 'tenant-a-cz';
const selection = {
  productRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '50000000-0000-4000-8000-000000000001',
    resourceType: 'commerce.catalog.product' as const,
    tenantId,
  },
  variantRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '50000000-0000-4000-8000-000000000002',
    resourceType: 'commerce.catalog.variant' as const,
    tenantId,
  },
};
const request = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
  at: '2020-01-01T00:00:00.000Z',
  lines: [{ lineId: 'line-1', requestedQuantity: '7', selection }],
  purchasingContext: {
    channelId: 'web',
    commerceMarketId: 'cz',
    sellingLegalEntityId,
    storefrontId,
    tenantId,
  },
  subject: { kind: 'GUEST' as const },
});
const scope = {
  authMethod: 'system' as const,
  correlationId: 'quantity-resolution-test',
  legalEntityId: sellingLegalEntityId,
  principalId: '30000000-0000-4000-8000-000000000001',
  tenantId,
  trustedStorefrontId: storefrontId,
};

it('publishes the exact quantity request and every typed resolution outcome through the governed API', () => {
  expect(Schema.is(CommerceQuantityResolutionRequestSchema)(request)).toBe(true);
  expect(
    Schema.is(CommerceQuantityResolutionResponseSchema)({
      _tag: 'MISSING_COMMERCE_QUANTITY_POLICY',
      equivalentSelectionKey: 'selection-1',
      lineIds: ['line-1'],
    }),
  ).toBe(true);
  expect(
    Schema.is(CommerceQuantityResolutionResponseSchema)({
      _tag: 'COMMERCE_QUANTITY_REJECTED',
      actualQuantity: '7',
      limit: '5',
      lineIds: ['line-1'],
      reason: 'NOT_MULTIPLE',
    }),
  ).toBe(true);
});

it.effect('uses server observation time and retains the typed domain outcome', () =>
  Effect.gen(function* authoritativeQuantityResolution() {
    let observedAt = '';
    const response = yield* handleCommerceQuantityResolution(request, {
      readKey: 'commerce.customer-context.api.commerce-quantity-resolution',
      scope,
      services: {
        resolve: (trustedRequest) => {
          observedAt = trustedRequest.at;
          return Effect.succeed({
            _tag: 'MISSING_COMMERCE_QUANTITY_POLICY' as const,
            equivalentSelectionKey: 'selection-1',
            lineIds: ['line-1'],
          });
        },
      },
    });
    expect(observedAt).not.toBe(request.at);
    expect(response).toEqual({
      evidence: { resultCount: 1 },
      result: {
        _tag: 'MISSING_COMMERCE_QUANTITY_POLICY',
        equivalentSelectionKey: 'selection-1',
        lineIds: ['line-1'],
      },
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects claimed purchasing scope before invoking dependencies', () =>
  Effect.gen(function* rejectMismatchedScope() {
    let called = false;
    const failure = yield* handleCommerceQuantityResolution(
      yield* Schema.decodeUnknownEffect(CommerceQuantityResolutionRequestSchema)({
        ...request,
        purchasingContext: { ...request.purchasingContext, storefrontId: 'other-storefront' },
      }),
      {
        readKey: 'commerce.customer-context.api.commerce-quantity-resolution',
        scope,
        services: {
          resolve: () => {
            called = true;
            return Effect.die('Scope mismatch must be rejected before resolution');
          },
        },
      },
    ).pipe(Effect.flip);
    expect(failure).toMatchObject({ code: 'read_permission_denied' });
    expect(called).toBe(false);
  }),
);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('the registered production factory needs a trusted seller and Storefront before it asks any owner', () =>
    Effect.gen(function* productionFactory() {
      expect(getReadServiceFactory(commerceQuantityResolutionRead)).toBe(makeCommerceQuantityResolutionServices);
      // The factory refuses a scope without a seller before it touches the transaction.
      const transaction: ScopedTransactionExecutor = Object.create(null);
      const { legalEntityId: _seller, ...withoutSeller } = scope;
      const failure = yield* makeCommerceQuantityResolutionServices(
        transaction,
        withoutSeller,
        'composition-revision-1',
      ).pipe(Effect.flip);
      expect(Schema.is(OperationContextUnavailable)(failure)).toBe(true);
      expect(failure).toMatchObject({
        code: 'operation_context_unavailable',
        reason: expect.any(String),
      });
      // The fail-closed default of the Catalog port, used wherever no Catalog adapter is supplied.
      const catalog = unavailableCommerceQuantityCatalogPort();
      const unavailable = yield* catalog
        .resolveCurrentSelections({ lines: [], observedAt: request.at, tenantId })
        .pipe(Effect.flip);
      expect(unavailable.code).toBe('catalog_selection_unavailable');
    }),
  );
});

it('declares one scope-wide capability and keeps no per-record permission plan', () => {
  // One declaration cannot branch per Guest/Retail/Counterparty subject, so the branch rule moved into
  // the owner facts; here the payload names no Counterparty the overlay could check, so the read keeps
  // its single scope-wide capability and declares no owner facts (O62.4, O67-Q1).
  expect(commerceQuantityResolutionRead.descriptor.accessDeclaration).toMatchObject({
    key: 'commerce.customer-context.commerce-quantity.resolve',
    kind: 'read',
    selectors: [],
  });
  expect(commerceQuantityResolutionRead.descriptor.accessOwnerFacts).toBeUndefined();
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('commits the registered Quantity load before asking Catalog or opening the policy transaction', () =>
    Effect.gen(function* committedQuantity() {
      const { readKey } = commerceQuantityResolutionRead.descriptor;
      const executor: ScopedTransactionExecutor = Object.assign(Object.create(null), {
        invoke: () => Effect.die('the initial transaction must not be used by a resolution'),
      });
      const load = yield* getReadStages(commerceQuantityResolutionRead)(request, {
        readKey,
        scope,
        transaction: () =>
          Effect.fail(
            new OperationContextUnavailable({ code: 'operation_context_unavailable', reason: 'policy unavailable' }),
          ),
      });
      const finish = yield* getReadServiceFactory(commerceQuantityResolutionRead)(
        executor,
        scope,
        'composition-revision-1',
      ).pipe(Effect.flatMap(load), insideDatabaseTransaction(readKey));
      // There is no active Catalog lease and no policy database in this test: only finish can report that failure.
      expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(finish))).toBe(true);
    }),
  );
});
