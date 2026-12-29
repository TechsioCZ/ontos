import { OpenSelectionPopulationResponseSchema } from '@app/commerce-cart-contracts/open-selection-population';
import {
  cartOpenSelectionPopulationDelegationSubject,
  verifyCartPopulation,
} from '../../api/cart-open-selection-population.ts';
import { TestClock } from 'effect/testing';
import { webCryptoDigestFixture } from '@app/core-runtime/testing/webcrypto-digest';
import { WebCrypto } from 'effect/crypto';
import { NodeCrypto } from '@effect/platform-node';
import { TrustedPrincipalContextSchema, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { preserveSystemPrincipalContextTrust } from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { Layer, DateTime, Effect, Fiber, Match, Option, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { getActionServiceFactory } from '../../../../packages/core-runtime/src/actions/definition.ts';

import {
  CartOpenSelectionPopulationEvidenceSchema,
  CartOpenSelectionPopulationService,
  CartOpenSelectionPopulationUnavailable,
  cartOpenSelectionPopulationForScope,
  readCartOpenSelectionPopulation,
} from '../../shared/domain/catalog-open-selection-population.ts';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { setProductAttributeValuesAction } from '../../src/actions/set-product-attribute-values.action.ts';
import { catalogOpenSelectionImpactForScope } from '../../src/persistence/catalog-open-selection-impact.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:open-selection-test:run:1',
    authMethod: 'system',
    principalId: '22222222-2222-4222-8222-222222222222',
    tenantId,
  }),
  correlationId: 'open-selection-test',
};
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'commerce.catalog.variant',
  tenantId,
} as const;
const selection = Schema.decodeUnknownSync(CatalogSelectionSchema)({ productRef, variantRef });
const foreignTenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const foreignSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef: { ...productRef, tenantId: foreignTenantId },
  variantRef: { ...variantRef, tenantId: foreignTenantId },
});
const decodePopulation = Schema.decodeUnknownSync(CartOpenSelectionPopulationEvidenceSchema);
const population = (selections: readonly { readonly selection: typeof selection; readonly selectionId: string }[]) => ({
  read: () =>
    Effect.succeed(
      decodePopulation({
        complete: true,
        observedAt: '2026-09-18T12:00:00.000Z',
        revisionToken: 'cart-population-1',
        selections,
        tenantId,
      }),
    ),
});
const untouchedTransaction = {
  select: () => {
    throw new Error('must not infer population from private rows');
  },
};
const assertionScope = (subject: GatewayDelegationSubject) =>
  Match.value(subject).pipe(
    Match.tag('Assertion', ({ scope: subjectScope }) => subjectScope),
    Match.orElse(() => {}),
  );
const registeredAssertionFields = (subject: GatewayDelegationSubject) =>
  Match.value(subject).pipe(
    Match.tag(
      'RegisteredAssertion',
      ({ declarationKey, operationRequirementKey, recoveryRequestHash, scope: subjectScope }) => ({
        declarationKey,
        operationRequirementKey,
        recoveryRequestHash,
        scope: subjectScope,
      }),
    ),
    Match.orElse(() => {}),
  );

describe('Catalog open-selection impact', () => {
  it('relays human requests and forwards a registered Catalog workload under the declared Cart read', () => {
    const humanScope = {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: '11111111-2222-4333-8444-555555555555',
        authContextRef: 'synthetic-session',
        authMethod: 'session',
        principalId: '22222222-2222-4222-8222-222222222222',
        tenantId,
      }),
      correlationId: 'open-selection-test',
    };
    expect(
      assertionScope(
        cartOpenSelectionPopulationDelegationSubject(humanScope, {
          after: Option.none(),
          pageSize: Option.none(),
          tenantId,
        }),
      ),
    ).toBe(humanScope);
    const workloadPrincipal = trustVerifiedGatewayPrincipalContext(
      Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authContextRef: 'job:integration.symmy.execute-symmy-job:run:open-selection-workload',
        authMethod: 'system',
        principalId: '55555555-5555-4555-8555-555555555555',
        tenantId,
      }),
      'a'.repeat(64),
      { assertion: Redacted.make('signed-source-assertion'), audience: 'catalog' },
      undefined,
      {
        admissionInvocationId: '66666666-6666-4666-8666-666666666666',
        bindingIncarnation: '77777777-7777-4777-8777-777777777777',
        declarationKey: 'commerce.catalog.variant-axes.govern',
        entrypointKey: 'commerce.catalog.govern-variant-axes',
        jobKey: 'integration.symmy.execute-symmy-job',
        legalEntityScope: 'optional',
        originalOwnerBindingIncarnation: '88888888-8888-4888-8888-888888888888',
        originalPrincipalId: '55555555-5555-4555-8555-555555555555',
        originalWorkloadBindingIncarnation: '99999999-9999-4999-8999-999999999999',
        originalWorkloadKey: 'commerce.catalog.symmy-product-import',
        runReference: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        schemaVersion: '1',
        sourceAppId: 'symmy-integration',
        sourceBuildMarker: 'b'.repeat(64),
        sourceMode: 'admission',
        workloadKey: 'commerce.catalog.symmy-product-import',
      },
    );
    const workloadScope = preserveSystemPrincipalContextTrust(workloadPrincipal, {
      ...workloadPrincipal,
      correlationId: 'open-selection-test',
    });
    const forwarded = cartOpenSelectionPopulationDelegationSubject(workloadScope, {
      after: Option.none(),
      pageSize: Option.none(),
      tenantId,
    });
    expect(registeredAssertionFields(forwarded)).toMatchObject({
      declarationKey: 'commerce.cart.open-selection-population-v2.read',
      operationRequirementKey: 'commerce.catalog.requirement.govern-variant-axes-open-selection-population',
      scope: workloadScope,
    });
    expect(registeredAssertionFields(forwarded)?.recoveryRequestHash).toBeUndefined();
  });

  it.effect('binds the deployment-provided Cart owner to the operation scope and preserves an absent binding', () =>
    Effect.gen(function* deploymentBinding() {
      expect(Option.isNone(yield* cartOpenSelectionPopulationForScope(scope))).toBe(true);
      const received: { readonly scope: unknown; readonly tenantId: string }[] = [];
      const owner = {
        read: (input: { readonly scope: unknown; readonly tenantId: string }) => {
          received.push(input);
          return population([]).read();
        },
      };
      const bound = yield* cartOpenSelectionPopulationForScope(scope).pipe(
        Effect.provideService(CartOpenSelectionPopulationService, owner),
      );
      expect(Option.isSome(bound)).toBe(true);
      if (Option.isNone(bound)) {
        return;
      }
      yield* bound.value.read({ tenantId });
      expect(received).toEqual([{ scope, tenantId }]);
    }),
  );

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('fails closed without a durable complete population source', () =>
      Effect.gen(function* rejectUnprovenPopulation() {
        // @ts-expect-error The deliberately unused transaction has no full Drizzle methods.
        const service = catalogOpenSelectionImpactForScope(untouchedTransaction, scope);
        const result = yield* Effect.flip(service.assess(productRef));
        expect(result.code).toBe('catalog_open_selection_impact_unavailable');
      }),
    );

    suite.effect('proceeds when the injected Cart owner population is complete and references no open selection', () =>
      Effect.gen(function* provenClear() {
        // @ts-expect-error The deliberately unused transaction is never read for a clear population.
        const service = catalogOpenSelectionImpactForScope(untouchedTransaction, scope, population([]));
        const result = yield* service.assess(productRef);
        expect(result).toBeUndefined();
      }),
    );

    suite.effect('injects the public Cart service into an affected Attribute Action factory', () =>
      Effect.gen(function* actionFactoryBinding() {
        const port = population([]);
        const snapshot = yield* makeApplicationCompositionSnapshotFixture(
          ['catalog'],
          ultramodernApiMarker.buildMarker,
        );
        const services = yield* getActionServiceFactory(setProductAttributeValuesAction)(
          // @ts-expect-error The impact check over an empty population never reads Catalog persistence.
          untouchedTransaction,
          scope,
          snapshot.composition.revision,
        ).pipe(Effect.provideService(CartOpenSelectionPopulationService, port));
        expect(yield* services.assessOpenSelectionImpact(productRef)).toBeUndefined();
      }),
    );

    suite.effect('rejects a Cart population attested for another Tenant', () =>
      Effect.gen(function* wrongTenantPopulation() {
        const service = catalogOpenSelectionImpactForScope(
          // @ts-expect-error The transaction is never reached when the owner attestation is foreign.
          untouchedTransaction,
          scope,
          {
            read: ({ tenantId: requestedTenantId }) =>
              Effect.succeed({
                complete: true,
                observedAt: '2026-09-18T12:00:00.000Z',
                revisionToken: `cart-population-for-${requestedTenantId}`,
                selections: [],
                tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              }),
          },
        );
        const failure = yield* service.assess(productRef).pipe(Effect.flip);
        expect(failure.code).toBe('catalog_open_selection_impact_unavailable');
      }),
    );
  });

  it.effect('rejects a complete population containing a Selection from another Tenant', () =>
    Effect.gen(function* foreignInnerSelection() {
      const failure = yield* readCartOpenSelectionPopulation(
        {
          read: () =>
            Effect.succeed({
              complete: true,
              observedAt: '2026-09-18T12:00:00.000Z',
              revisionToken: 'cart-population-with-foreign-selection',
              selections: [{ selection: foreignSelection, selectionId: 'foreign-selection' }],
              tenantId,
            }),
        },
        tenantId,
      ).pipe(Effect.flip);
      expect(failure.code).toBe('cart_open_selection_population_unavailable');
    }),
  );

  it.effect('rejects a complete population containing duplicate Selection identities', () =>
    Effect.gen(function* duplicateSelectionIds() {
      const failure = yield* readCartOpenSelectionPopulation(
        {
          read: () =>
            Effect.succeed({
              complete: true,
              observedAt: '2026-09-18T12:00:00.000Z',
              revisionToken: 'cart-population-with-duplicates',
              selections: [
                { selection, selectionId: 'duplicate-selection' },
                { selection, selectionId: 'duplicate-selection' },
              ],
              tenantId,
            }),
        },
        tenantId,
      ).pipe(Effect.flip);
      expect(failure.code).toBe('cart_open_selection_population_unavailable');
    }),
  );

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('blocks an impact write when an open selection references the Product', () =>
      Effect.gen(function* referencedProduct() {
        const service = catalogOpenSelectionImpactForScope(
          // @ts-expect-error The transaction is reached only through the injected Catalog evidence reader.
          untouchedTransaction,
          scope,
          population([{ selection, selectionId: 'cart-selection-1' }]),
          () => Effect.succeed({ evidence: { kind: 'NOT_FOUND', requested: selection } }),
        );
        const result = yield* Effect.flip(service.assess(productRef));
        expect(result.code).toBe('catalog_open_selection_impact_unavailable');
      }),
    );

    suite.effect('fails closed when the injected Cart owner read is unavailable', () =>
      Effect.gen(function* ownerUnavailable() {
        const service = catalogOpenSelectionImpactForScope(
          // @ts-expect-error The transaction is never reached when the owner read fails.
          untouchedTransaction,
          scope,
          {
            read: () =>
              Effect.fail(
                new CartOpenSelectionPopulationUnavailable({
                  code: 'cart_open_selection_population_unavailable',
                  reason: 'Cart is unavailable',
                }),
              ),
          },
        );
        const result = yield* Effect.flip(service.assess(productRef));
        expect(result.code).toBe('catalog_open_selection_impact_unavailable');
      }),
    );
  });
});

it.effect('does not release Catalog evidence on an unavailable Cart material hash', () =>
  Effect.gen(function* verifyOutage() {
    const digest = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
    const response = yield* Schema.decodeUnknownEffect(Schema.toType(OpenSelectionPopulationResponseSchema))({
      complete: true,
      digest,
      entries: [],
      generation: '1',
      observedAt: DateTime.makeUnsafe('2026-09-18T12:00:00.000Z'),
      owner: 'commerce.cart',
      protocol: 'CART_OPEN_SELECTION_POPULATION.v1',
      revisionToken: `cart:v1:${tenantId}:1:${digest}`,
      scope: 'TENANT_ALL_DURABLE_OPEN_PRINCIPAL_CART_SELECTIONS',
      selectionCount: 0,
      tenantId,
    });
    expect((yield* verifyCartPopulation(response, tenantId)).revisionToken).toBe(response.revisionToken);
    for (const host of [
      webCryptoDigestFixture(() => Promise.reject(new Error('private digest failure'))),
      webCryptoDigestFixture(() => Promise.withResolvers<ArrayBuffer>().promise),
    ]) {
      const fiber = yield* verifyCartPopulation(response, tenantId).pipe(
        Effect.provideContext(yield* Layer.build(WebCrypto.layer(host))),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust('5 seconds');
      expect(yield* Fiber.join(fiber)).toMatchObject({
        code: 'cart_open_selection_population_unavailable',
      });
    }
  }),
);
