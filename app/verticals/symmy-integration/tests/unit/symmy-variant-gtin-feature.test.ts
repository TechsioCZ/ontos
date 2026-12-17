import { createHash } from 'node:crypto';

import { Array as EffectArray, DateTime, Effect, Match, Option, Order, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ManageSymmyRoutesPayloadSchema } from '../../shared/actions/manage-symmy-routes.ts';
import { encodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyProductRowsSchema } from '../../shared/domain/symmy-product-batch.ts';
import type { SymmyRouteEnrollmentRefused } from '../../src/ops/symmy-route-enrollment-refused.ts';
import { SymmyRouteReferenceSchema } from '../../src/ops/symmy-route-enrollment.ts';
import {
  prepareSymmyVariantGtinFeature,
  symmyVariantGtinBindingDelta,
} from '../../src/ops/symmy-variant-gtin-feature.ts';
import { buildSymmyProductPlan, confirmGtinOperation } from '../../src/persistence/symmy-product-plan.ts';
import { variantGtinContractsFixture, variantGtinRouteFixture } from '../support/variant-gtin-route.fixture.ts';

const feature = {
  expectedChangeToken: 99,
  kind: 'enable-variant-gtin',
  nextRouteRevision: 'v6',
  routeId: '11111111-1111-4111-8111-111111111111',
  routeKey: 'productsBatch',
};
const payload = (changes: readonly unknown[]) => ({
  changes,
  integrationPrincipalId: '22222222-2222-4222-8222-222222222222',
  reason: 'Enable native variant GTIN on the reviewed current Product route',
});
const decode = Schema.decodeUnknownResult(ManageSymmyRoutesPayloadSchema);

describe('standalone native variant GTIN feature contract', () => {
  it('accepts only a physical Product route, current token and explicit next revision', () => {
    expect(Result.isSuccess(decode(payload([feature])))).toBe(true);
  });

  it('does not accept settings, route codes, owner operations, candidate data or targets', () => {
    for (const extra of [
      { settings: {} },
      { routeCode: 'source-code' },
      { operations: [] },
      { gtin: '4006381333931' },
      { target: {} },
    ]) {
      expect(Result.isFailure(decode(payload([{ ...feature, ...extra }])))).toBe(true);
    }
  });

  it('rejects mixed batches and every other route kind', () => {
    expect(Result.isFailure(decode(payload([feature, feature])))).toBe(true);
    expect(
      Result.isFailure(
        decode(payload([feature, { expectedChangeToken: 1, kind: 'disable', routeKey: 'adminProducts' }])),
      ),
    ).toBe(true);
    expect(Result.isFailure(decode(payload([{ ...feature, routeKey: 'adminProducts' }])))).toBe(true);
  });
});

const scope = {
  legalEntityId: '44444444-4444-4444-8444-444444444444',
  principalId: '22222222-2222-4222-8222-222222222222',
  routeId: feature.routeId,
  tenantId: '33333333-3333-4333-8333-333333333333',
};
const current = variantGtinRouteFixture(scope);
const reference = Schema.decodeUnknownSync(SymmyRouteReferenceSchema)({ ...scope, routeKey: 'productsBatch' });
const contracts = variantGtinContractsFixture();
type Preparation = Parameters<typeof prepareSymmyVariantGtinFeature>[0];
const prepare = (changes: Partial<Preparation> = {}) =>
  prepareSymmyVariantGtinFeature({
    contracts,
    current,
    expectedChangeToken: 99,
    nextRouteRevision: 'v6',
    reference,
    ...changes,
  });
const configuration = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema);
const isGtinIntent = (intent: ReturnType<typeof configuration>['items'][number]['effects'][number]['intent']) =>
  Match.value(intent).pipe(
    Match.when({ _tag: 'CatalogProductDependentEffect', request: { _tag: 'ConfirmVariantGtin' } }, () => true),
    Match.orElse(() => false),
  );
const codes = <A>(attempt: Effect.Effect<A, SymmyRouteEnrollmentRefused>) =>
  Effect.flip(attempt).pipe(Effect.map((error) => error.refusals.map((refusal) => refusal.code)));
const withEffect = (entityKind: string, operation = confirmGtinOperation) =>
  configuration({
    ...current.fixturePlan,
    items: current.fixturePlan?.items.map((item) =>
      item.source.entityKind === entityKind
        ? {
            ...item,
            effects: [...item.effects, { effectKey: 'preexisting-gtin', operation }],
          }
        : item,
    ),
  });

describe('append-only native GTIN feature preparation', () => {
  it.effect(
    'preserves the complete raw configuration and permits only the three scoped GTIN executor declarations',
    () =>
      Effect.gen(function* exactDelta() {
        const prepared = yield* prepare();
        expect(current.fixturePlan?.items.flatMap((item) => item.effects)).toHaveLength(14);
        expect(prepared.configuration).toMatchObject({
          retainedExtension: { names: ['first', 'second'], selected: false },
        });
        expect(prepared.configuration.items[0]).toMatchObject({ retainedItemMetadata: { keep: true } });
        expect(prepared.configuration.items[0].effects[0]).toMatchObject({ retainedMetadata: { order: [3, 1, 2] } });
        expect(prepared.configuration.items.flatMap((item) => item.effects)).toHaveLength(15);
        expect(prepared.changed).toBe(true);
        expect(prepared.request.routeRevision).toBe('v6');
        expect(prepared.configuration.sourceRouteRevision).toBe('v1');
        const added = prepared.configuration.items.find((item) => item.source.entityKind === 'VARIANT')?.effects.at(-1);
        expect(added?.operation).toEqual(confirmGtinOperation);
        expect(added?.intent).toBeUndefined();
        expect(added?.originalTarget).toBeUndefined();
        const inverse = {
          ...prepared.configuration,
          items: prepared.configuration.items.map((item) =>
            item.source.entityKind === 'VARIANT' ? { ...item, effects: item.effects.slice(0, -1) } : item,
          ),
        };
        expect(inverse).toEqual(current.fixturePlan);
        expect(current.fixtureIds).toEqual(['CUSTOM_APPROVED_FIXTURE', 'INTERNAL_C14']);
        expect(
          EffectArray.sort(
            prepared.executorDelta.map((binding) => `${binding.workloads[0]}:${String(binding.companyScoped)}`),
            Order.String,
          ),
        ).toEqual(
          EffectArray.sort(
            [
              'commerce.catalog.symmy-variant-gtin:false',
              'commerce.catalog.symmy-variant-gtin-read:true',
              'commerce.catalog.symmy-variant-gtin-recovery:false',
            ],
            Order.String,
          ),
        );
        const directDemo = prepared.afterPlan.bindings.filter((binding) =>
          binding.workloads.includes('demo.merchandise.symmy-catalog-import'),
        );
        expect(directDemo).toHaveLength(2);
        expect(directDemo.every((binding) => binding.identity === 'integration' && binding.companyScoped)).toBe(true);
      }),
  );

  it.effect('checks token before the already-enabled decision and leaves current-token no-op unchanged', () =>
    Effect.gen(function* strictNoop() {
      const enabled = { ...current, fixturePlan: withEffect('VARIANT') };
      expect(yield* codes(prepare({ current: enabled, expectedChangeToken: 98 }))).toEqual([
        'change_token_not_current',
      ]);
      const prepared = yield* prepare({ current: enabled });
      expect(prepared.changed).toBe(false);
      expect(prepared.configuration).toEqual(enabled.fixturePlan);
      expect(prepared.request.routeRevision).toBe('v5');
      expect(prepared.executorDelta).toEqual([]);
    }),
  );

  it.effect('validates all installed GTIN declarations before both an addition and an already-enabled no-op', () =>
    Effect.gen(function* installedGtinAuthority() {
      const baseline = yield* prepare();
      const existingWorkload = baseline.beforePlan.bindings.find(
        (binding) =>
          binding.identity === 'executor' &&
          !binding.companyScoped &&
          binding.workloads[0].startsWith('commerce.catalog.'),
      )?.workloads[0];
      expect(existingWorkload).toBeDefined();
      if (existingWorkload === undefined) {
        return yield* Effect.die('The fixture needs an existing Catalog receiver');
      }
      for (const change of [{ workloadKey: existingWorkload }, { legalEntityScope: 'forbidden' as const }]) {
        const altered = contracts.map((contract) => {
          if (contract.manifest.module.id === 'integration.symmy') {
            return {
              ...contract,
              manifest: {
                ...contract.manifest,
                registeredWorkloadCalls: contract.manifest.registeredWorkloadCalls?.map((call) =>
                  call.declarationKey === 'commerce.catalog.gtin-current.read' ? { ...call, ...change } : call,
                ),
              },
            };
          }
          if (contract.manifest.module.id !== 'commerce.catalog' || !('workloadKey' in change)) {
            return contract;
          }
          return {
            ...contract,
            manifest: {
              ...contract.manifest,
              publicSurface: {
                ...contract.manifest.publicSurface,
                operationContracts: contract.manifest.publicSurface.operationContracts?.map((operation) =>
                  operation.entrypoint.entrypointKey === 'commerce.catalog.api.gtin-current'
                    ? {
                        ...operation,
                        workloadCarrier: {
                          declarationKey: 'commerce.catalog.gtin-current.read',
                          workloads: [existingWorkload],
                        },
                      }
                    : operation,
                ),
              },
            },
          };
        });
        for (const row of [current, { ...current, fixturePlan: withEffect('VARIANT') }]) {
          expect(yield* codes(prepare({ contracts: altered, current: row }))).toContain('call_not_declared');
        }
      }
      return yield* Effect.void;
    }),
  );

  it.effect('refuses wrong physical identity, scope, principal, route kind or an inactive selector', () =>
    Effect.gen(function* exactSelector() {
      for (const row of [
        { ...current, routeId: '55555555-5555-4555-8555-555555555555' },
        { ...current, tenantId: '55555555-5555-4555-8555-555555555555' },
        { ...current, legalEntityId: '55555555-5555-4555-8555-555555555555' },
        { ...current, principalId: '55555555-5555-4555-8555-555555555555' },
        { ...current, routeKey: 'adminProducts' as const },
        { ...current, active: false },
      ]) {
        expect(yield* codes(prepare({ current: row }))).toEqual(['route_not_enrolled']);
      }
    }),
  );

  it.effect('refuses ambiguous Variant sources, duplicate or misplaced GTIN operations and unsupported versions', () =>
    Effect.gen(function* sourceAndOperationBounds() {
      const enabled = withEffect('VARIANT');
      const duplicate = configuration({
        ...enabled,
        items: enabled.items.map((item) =>
          item.source.entityKind === 'VARIANT'
            ? { ...item, effects: [...item.effects, { effectKey: 'second-gtin', operation: confirmGtinOperation }] }
            : item,
        ),
      });
      const ambiguous = configuration({
        ...current.fixturePlan,
        items: current.fixturePlan?.items.flatMap((item) =>
          item.source.entityKind === 'VARIANT' ? [item, { ...item, itemKey: 'second-variant' }] : [item],
        ),
      });
      const wrongVersion = configuration({
        ...enabled,
        items: enabled.items.map((item) => ({
          ...item,
          effects: item.effects.map((effect) =>
            effect.operation.entrypointKey === confirmGtinOperation.entrypointKey
              ? { ...effect, operation: { ...effect.operation, schemaVersion: '99' } }
              : effect,
          ),
        })),
      });
      for (const fixturePlan of [duplicate, ambiguous, withEffect('PRODUCT'), wrongVersion]) {
        expect((yield* codes(prepare({ current: { ...current, fixturePlan } }))).length).toBeGreaterThan(0);
      }
    }),
  );

  it.effect(
    'refuses unknown retained operations and missing or changed direct owner carriers independently of audit provenance',
    () =>
      Effect.gen(function* retainedAuthority() {
        const unknown = configuration({
          ...current.fixturePlan,
          items: current.fixturePlan?.items.map((item) => ({
            ...item,
            effects: item.effects.map((effect) =>
              effect.operation.entrypointKey === 'demo.merchandise.import-source-catalog'
                ? { ...effect, operation: { ...effect.operation, entrypointKey: 'demo.merchandise.unapproved-import' } }
                : effect,
            ),
          })),
        });
        expect(yield* codes(prepare({ current: { ...current, fixturePlan: unknown } }))).toContain(
          'operation_not_in_route_inventory',
        );
        expect(
          yield* codes(
            prepare({ contracts: contracts.filter((contract) => contract.manifest.module.id !== 'demo.merchandise') }),
          ),
        ).toContain('operation_not_published');
        const noCarrier = contracts.map((contract) =>
          contract.manifest.module.id === 'demo.merchandise'
            ? {
                ...contract,
                manifest: {
                  ...contract.manifest,
                  publicSurface: {
                    ...contract.manifest.publicSurface,
                    actions: contract.manifest.publicSurface.actions.map((action) => ({
                      ...action,
                      accessWorkload: { workloads: [] },
                    })),
                  },
                },
              }
            : contract,
        );
        expect(yield* codes(prepare({ contracts: noCarrier }))).toContain('operation_not_published');
      }),
  );

  it.effect('does not silently pin a fallback logical revision or accept an unchanged physical revision', () =>
    Effect.gen(function* revisionFences() {
      const { sourceRouteRevision: _logicalRevision, ...unpinned } = configuration(current.fixturePlan);
      expect(yield* codes(prepare({ current: { ...current, fixturePlan: configuration(unpinned) } }))).toEqual([
        'source_identity_differs_from_counterpart',
      ]);
      expect(yield* codes(prepare({ nextRouteRevision: 'v5' }))).toEqual(['revision_not_advanced']);
    }),
  );

  it.effect('ignores purpose text but refuses unrelated authority or external aliases of GTIN receivers', () =>
    Effect.gen(function* boundedAuthority() {
      const prepared = yield* prepare();
      expect(
        yield* symmyVariantGtinBindingDelta(
          prepared.beforePlan.bindings,
          prepared.beforePlan.bindings.map((binding) => ({ ...binding, purpose: 'different display text' })),
        ),
      ).toEqual([]);
      expect(
        yield* codes(
          symmyVariantGtinBindingDelta(prepared.beforePlan.bindings, [
            ...prepared.afterPlan.bindings,
            {
              companyScoped: false,
              identity: 'executor',
              purpose: 'unrelated',
              workloads: ['unrelated.receiver.write'],
            },
          ]),
        ),
      ).toEqual(['invalid_request']);
      expect(
        yield* codes(
          symmyVariantGtinBindingDelta(prepared.beforePlan.bindings, [
            ...prepared.afterPlan.bindings,
            {
              companyScoped: false,
              identity: 'integration',
              purpose: 'external alias of native GTIN confirmation',
              workloads: ['commerce.catalog.symmy-variant-gtin'],
            },
          ]),
        ),
      ).toEqual(['invalid_request']);
    }),
  );

  it.effect(
    'admits actual incoming variant GTIN only after the feature and does not change plans of rows without GTIN',
    () =>
      Effect.gen(function* actualIncomingMeaning() {
        const prepared = yield* prepare();
        const candidateJson = yield* encodeSymmyGtinCandidate('4006381333931');
        const rows = (gtin: boolean) => {
          const variant = { identifier: { type: 'variantId', value: 'SYNTHETIC-V1' }, localized: [], prices: [] };
          if (gtin) {
            Object.assign(variant, { gtin: { candidateJson, effectiveAt: '2026-01-01T00:00:00.000Z' } });
          }
          return Schema.decodeUnknownSync(SymmyProductRowsSchema)([
            {
              identifier: { type: 'erpId', value: 'SYNTHETIC-1' },
              lifecycle: 'ACTIVE',
              name: 'Synthetic product',
              unsupported: [],
              variants: [variant],
            },
          ]);
        };
        const build = (withGtin: boolean, template: typeof prepared.configuration) =>
          buildSymmyProductPlan({
            digest: (value) => Effect.succeed(createHash('sha256').update(value).digest('hex')),
            idempotencyKey: 'synthetic-native-gtin',
            legalEntityId: scope.legalEntityId,
            priceGroups: [],
            receivedAt: DateTime.makeUnsafe('2026-01-01T00:00:00.000Z'),
            route: { mappingVersion: 'map-v1', routeId: scope.routeId },
            rows: rows(withGtin),
            template,
            tenantId: scope.tenantId,
          });
        expect(Option.isNone(yield* build(true, prepared.beforeConfiguration))).toBe(true);
        const admitted = Option.getOrThrow(yield* build(true, prepared.configuration));
        expect(admitted.items.flatMap((item) => item.effects).some((effect) => isGtinIntent(effect.intent))).toBe(true);
        expect(yield* build(false, prepared.configuration)).toEqual(yield* build(false, prepared.beforeConfiguration));
      }),
  );
});
