#!/usr/bin/env node
/**
 * Noninteractive stage release bootstrap; run after migrations and Symmy's original enrollment,
 * before publication: `node scripts/demo/symmy-demo-source-policies.mts`.
 *
 * Existing product routes keep their enrolled language on boot. Run with --upgrade-product-locale only
 * after outstanding imports and retained admissions are settled, before comparing the new shop sources.
 * Environment: ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage, DATABASE_ADMIN_URL and DATABASE_URL.
 * The admin login must read the enrolled routes and SET ROLE ontos_runtime. The latter is the
 * existing session-scoped owner writer, not a new principal, API key or workload. No HTTP services,
 * composition publication, operator cookies, input plans or SKU lists are required.
 *
 * Existing owner records supply the backend, unit, locations and commercial dimensions. Existing
 * per-key price authority supplies dimensions only on the first upgrade; subsequent releases also
 * read standing policies, so retiring the old grants does not remove bootstrap input.
 * All policy creation uses Inventory's domain operation and Pricing's governed domain operation.
 * A single transaction rolls back both owners on any conflict; neither owner overwrites a policy.
 * Replaces product/stock source enrollment under the native enrollment locks and outstanding-work
 * fence, records the change, and lets the database publish its execution gate. Only the stock
 * route retired by the legacy-scope migration is automatically reactivated.
 */
import { CoreSearchStaffWritersLive } from '../../packages/core-runtime/src/search/structured/persistence-write.ts';
import { catalogStaffSearchDeployment } from '../../verticals/catalog/src/staff-search.registrations.ts';
import { productUnitStaffIndexUnit } from '../../verticals/catalog/src/search/product-unit.staff-index.ts';
import { CreateProductUnitPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-unit.ts';
import type { ProductUnitMutationOutcome } from '../../verticals/catalog/src/persistence/product-unit-persistence.ts';
import { productUnitPersistenceForScope } from '../../verticals/catalog/src/persistence/product-unit-persistence.ts';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { isDeepStrictEqual } from 'node:util';
import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Cause, Config, Console, Context, DateTime, Effect, Exit, Layer, Match, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { Reactivity } from 'effect/reactivity';

import { defineDatabaseIdentityEnrollment } from '../../packages/core-runtime/src/db/database-identity-manifest.ts';
import { stableUuid } from '../../packages/core-runtime/src/access/catalog/stable-id.ts';
import type { CoreTransaction } from '../../packages/core-runtime/src/db/types.ts';
import { coreRelations } from '../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../packages/core-runtime/src/operations/transaction-time.ts';
import { stageScopeOf } from '../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import { DefineSourceProvisioningPolicyPayloadSchema } from '../../verticals/inventory/shared/actions/define-source-provisioning-policy.ts';
import { ExternalStockCorrelationLifecycle } from '../../verticals/inventory/src/services/external-stock-correlation-lifecycle.service.ts';
import type { ExternalStockCorrelationPersistence } from '../../verticals/inventory/shared/domain/external-stock-correlation.ts';
import type { SourceProvisioningCorrelationEstablishment } from '../../verticals/inventory/src/services/source-provisioning.service.ts';
import { externalStockCorrelationPersistenceForScope } from '../../verticals/inventory/src/persistence/external-stock-correlation-repository.ts';
import { inventoryBackendConfigurationPersistenceForScope } from '../../verticals/inventory/src/persistence/inventory-backend-configuration-repository.ts';
import { sourceProvisioningPolicyPersistenceForScope } from '../../verticals/inventory/src/persistence/source-provisioning-repository.ts';
import { stockLocationPersistenceForScope } from '../../verticals/inventory/src/persistence/stock-location-repository.ts';
import { recordSourceProvisioningPolicy } from '../../verticals/inventory/src/services/source-provisioning.service.ts';
import { ExternalPriceSourcePolicyTermsSchema } from '../../verticals/pricing/shared/domain/external-price-source-policy.ts';
import { applyManageExternalPriceSourcePolicy } from '../../verticals/pricing/src/actions/manage-external-price-source-policy.action.ts';
import { externalPriceSourceAuthorityForScope } from '../../verticals/pricing/src/persistence/external-price-source-authority-persistence.ts';
import { SymmyPriceSourceSchema } from '../../verticals/symmy-integration/shared/domain/symmy-price-list-batch.ts';
import { SymmyInventorySourceSchema } from '../../verticals/symmy-integration/shared/domain/symmy-stock-batch.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../verticals/symmy-integration/shared/domain/symmy-job-execution.ts';
import {
  provisionStockItemOperation,
  readinessOperations,
} from '../../verticals/symmy-integration/src/persistence/symmy-product-plan.ts';
import { SymmyJobLifecyclePolicyRefSchema } from '../../verticals/symmy-integration/shared/domain/symmy-job-notification.ts';
import type {
  SymmyRouteEnrollmentRequest,
  SymmyRouteEnrollmentRequestSchema,
  symmyRouteEnrollmentLockKey,
} from '../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts';

const symmyIssuerId = 'symmy-akros';
export const symmyDemoPolicyScope = {
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  namespace: 'akros-erp',
  principalId: '90620f06-db0a-41ae-be48-4866258f6ea0',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
} as const;
export const symmyDemoStockSourceRouteId = stableUuid('ontos:stage:akros-symmy:source-stock-route:v1');
export const symmyDemoStockSourceRetention = {
  governanceLegalEntityId: symmyDemoPolicyScope.legalEntityId,
  policyId: 'akros-symmy-stock-source-v1',
  retentionMs: 2_592_000_000,
  revision: 'v1',
  routeId: symmyDemoStockSourceRouteId,
  targetLegalEntityId: null,
  tenantId: symmyDemoPolicyScope.tenantId,
} as const;
const enrollment = defineDatabaseIdentityEnrollment([]);
const openDatabase = makeWithDefaults({ relations: coreRelations });
const uuid = Schema.String.check(Schema.isUUID());
const text = Schema.String.check(Schema.isMinLength(1));
const RouteSchema = Schema.Struct({
  active: Schema.Boolean,
  change_token: Schema.Int,
  fixture_plan: Schema.Struct({
    inventoryBackendId: Schema.optionalKey(text.pipe(Schema.brand('SymmyDemoInventoryBackendId'))),
    priceSource: Schema.optionalKey(SymmyPriceSourceSchema),
  }),
  legal_entity_id: Schema.OptionFromNullOr(uuid),
  lifecycle_policy: Schema.Unknown,
  mapping_version: text,
  route_id: uuid,
  route_key: text,
  route_revision: text,
});
// Stored legacy plans are records until inventorySource is installed and stockScope is removed.
// Decoding the current plan schema before that upgrade rejects previously enrolled stock routes.
const RouteConfigurationSchema = Schema.Record(Schema.String, Schema.Unknown);
const LegacyStockScopeMarkerSchema = Schema.Struct({ stockScope: Schema.OptionFromOptionalKey(Schema.Unknown) });
const catalogModule = 'commerce.catalog';
const productUnitType = 'commerce.catalog.product-unit';
const inventoryModule = 'commerce.inventory';
const BackendSchema = Schema.Struct({
  backend_id: text,
  configuration_id: uuid,
  customer_configuration_id: text,
});
const LocationSchema = Schema.Struct({
  external_scope: text,
  external_value: text,
  stock_location_id: uuid,
});
const UnitSchema = Schema.Struct({ unit_id: uuid });
export const SymmyDemoPriceDimensionSchema = Schema.Struct({
  channel_id: Schema.Literals(['B2C', 'B2B']),
  currency_code: text,
  effective_from: text,
  market_id: text,
  unit_id: uuid,
  unit_quantity: text,
});
const routes = [
  '1a24b716-0542-40d5-8906-c78554b7436d',
  '042ef863-a837-48d6-81de-59a239148312',
  '9e355544-4242-4704-a9d3-0ef0832fc328',
  '3276fa39-f868-4be3-942c-501a6996a74a',
] as const;

export class SymmyDemoSourcePolicyFailure extends Schema.TaggedError<SymmyDemoSourcePolicyFailure>()(
  'SymmyDemoSourcePolicyFailure',
  { reason: Schema.String },
) {}
const fail = (reason: string) => new SymmyDemoSourcePolicyFailure({ reason });
export const requireSymmyDemoStage = (environment: string) =>
  environment === 'stage'
    ? Effect.void
    : Effect.fail(fail('Symmy demo source policies require the stage deployment environment'));
const only = <A,>(values: readonly A[], reason: string) =>
  values.length === 1 && values[0] !== undefined ? Effect.succeed(values[0]) : Effect.fail(fail(reason));

/** Validate native authority without attempting to re-enroll the exchange's separately approved operations.
 * This projection is validation-only: the complete original configuration is what we compare and persist.
 */
export const validateSymmyDemoSourceEnrollment = (request: SymmyRouteEnrollmentRequest) =>
  Effect.gen(function* validate() {
    const { SymmyRouteEnrollmentRequestSchema, symmyRouteInventoryOf, symmyRouteRequestRefusals } =
      yield* Effect.promise(
        async () => await import('../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts'),
      );
    const demoEffects = request.configuration.items.flatMap((item) =>
      item.effects.filter(({ operation }) => operation.moduleId === 'demo.merchandise'),
    );
    let nativeRequest = request;
    if (demoEffects.length > 0) {
      const { SYMMY_DEMO_EXCHANGE_PRODUCTS_ROUTE, symmyDemoExchangeRouteOperations } = yield* Effect.promise(
        async () => await import('./symmy-demo-exchange-authority.mts'),
      );
      const approved = symmyDemoExchangeRouteOperations('productsBatch');
      if (
        request.routeKey !== 'productsBatch' ||
        request.routeId !== SYMMY_DEMO_EXCHANGE_PRODUCTS_ROUTE ||
        request.tenantId !== symmyDemoPolicyScope.tenantId ||
        request.principalId !== symmyDemoPolicyScope.principalId ||
        request.legalEntityId !== symmyDemoPolicyScope.legalEntityId ||
        request.routeCode !== undefined ||
        request.configuration.sourceRouteId === undefined ||
        request.configuration.items.some(
          ({ source }) =>
            source.issuerId !== symmyIssuerId || source.sourceNamespace !== symmyDemoPolicyScope.namespace,
        ) ||
        demoEffects.some(
          (effect) =>
            !approved.some((addition) =>
              isDeepStrictEqual(effect, { effectKey: addition.effectKey, operation: addition.operation }),
            ),
        ) ||
        new Set(demoEffects.map(({ effectKey }) => effectKey)).size !== demoEffects.length
      ) {
        return yield* fail(
          'Source-policy replay refuses demo operations outside the exact approved AKROS exchange enrollment',
        );
      }
      nativeRequest = yield* Schema.decodeUnknownEffect(SymmyRouteEnrollmentRequestSchema)({
        ...request,
        configuration: {
          ...request.configuration,
          items: request.configuration.items.map((item) => ({
            ...item,
            effects: item.effects.filter(({ operation }) => operation.moduleId !== 'demo.merchandise'),
          })),
        },
      });
    }
    const inventory = symmyRouteInventoryOf(nativeRequest.routeKey);
    if (!Option.isOption(inventory) || Option.isNone(inventory)) {
      return yield* fail('The native owner does not support this declared source route');
    }
    if (symmyRouteRequestRefusals(nativeRequest, inventory.value).length > 0) {
      return yield* fail('Native Symmy route validation refused source-policy enrollment');
    }
    return yield* Effect.void;
  });

/** Replaces the old finite stock scope, never copying an ERP item key into the new enrollment. */
export const symmyDemoInventoryConfiguration = (
  original: typeof RouteConfigurationSchema.Type,
  inventorySource: typeof SymmyInventorySourceSchema.Type,
  products: boolean,
) =>
  Effect.gen(function* sourceConfiguration() {
    const { stockScope: _legacyScope, ...fields } =
      yield* Schema.decodeUnknownEffect(RouteConfigurationSchema)(original);
    const configuration = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      ...fields,
      inventoryBackendId: inventorySource.issuer.backendId,
      inventorySource,
    });
    if (!products) {
      const [first] = configuration.items;
      return yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        ...configuration,
        items: [
          {
            effects: [
              {
                effectKey: 'source-stock-import',
                operation: {
                  entrypointKey: 'commerce.inventory.import-source-assertion',
                  moduleId: inventoryModule,
                  schemaVersion: '1',
                },
              },
              {
                effectKey: 'source-stock-resolution',
                operation: {
                  entrypointKey: 'commerce.inventory.api.source-stock-position-resolution',
                  moduleId: inventoryModule,
                  schemaVersion: '1',
                },
              },
            ],
            itemKey: 'source-stock',
            source: { ...first.source, entityKind: 'STOCK', sourceRecordId: 'source-stock' },
          },
        ],
      });
    }
    if (
      configuration.items.some((item) =>
        item.effects.some((effect) => effect.operation.entrypointKey === provisionStockItemOperation.entrypointKey),
      )
    ) {
      return configuration;
    }
    const product = configuration.items.find((item) => item.source.entityKind === 'PRODUCT');
    if (product === undefined) {
      return yield* fail('The product route has no PRODUCT enrollment to provision stock under');
    }
    return yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      ...configuration,
      items: configuration.items.map((item) =>
        item === product
          ? {
              ...item,
              effects: [
                ...item.effects,
                {
                  effectKey: 'source-stock-provision',
                  operation: provisionStockItemOperation,
                },
              ],
            }
          : item,
      ),
    });
  });

const UPGRADE_LANGUAGE = 'upgrade-product-locale';
const ProductLocaleModeSchema = Schema.Literals(['boot', UPGRADE_LANGUAGE]);
type ProductLocaleMode = typeof ProductLocaleModeSchema.Type;

/** Standing demo approval covers one axis-free, untyped ACTIVE Product, never unsupported structured variants. */
export const symmyDemoCatalogReadinessConfiguration = (
  original: typeof RouteConfigurationSchema.Type,
  inventorySource: typeof SymmyInventorySourceSchema.Type,
  mode: ProductLocaleMode = UPGRADE_LANGUAGE,
) =>
  Effect.gen(function* catalogReadinessConfiguration() {
    const configuration = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)(original);
    const products = configuration.items.filter(({ source }) => source.entityKind === 'PRODUCT');
    const product = yield* only(products, 'Catalog readiness requires exactly one approved PRODUCT source template');
    if (
      inventorySource.unitRef.tenantId !== symmyDemoPolicyScope.tenantId ||
      inventorySource.issuer.backendId !== configuration.inventoryBackendId ||
      inventorySource.namespace !== symmyDemoPolicyScope.namespace ||
      product.source.issuerId !== symmyIssuerId ||
      product.source.sourceNamespace !== symmyDemoPolicyScope.namespace ||
      !isDeepStrictEqual(configuration.inventorySource, inventorySource)
    ) {
      return yield* fail('Catalog readiness is restricted to the approved AKROS Inventory source and its exact Unit');
    }
    const catalogReadiness = {
      divisible: false,
      kind: 'AXIS_FREE_UNTYPED',
      locale: 'cs',
      unitRef: inventorySource.unitRef,
    } as const;
    if (
      configuration.catalogReadiness !== undefined &&
      !isDeepStrictEqual(configuration.catalogReadiness, catalogReadiness) &&
      // Only the previous AKROS policy mislabeled the untagged ERP name. A different Unit or rule is not ours.
      !isDeepStrictEqual(configuration.catalogReadiness, { ...catalogReadiness, locale: 'en' })
    ) {
      return yield* fail('An existing different Catalog readiness policy is never overwritten');
    }
    const additions = readinessOperations.flatMap((operation, index) =>
      product.effects.some((effect) => isDeepStrictEqual(effect.operation, operation))
        ? []
        : [{ effectKey: `source-catalog-readiness-${index}`, operation }],
    );
    return yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      ...configuration,
      // Language is part of the persisted execution contract. Do not migrate a running import by booting a host.
      catalogReadiness:
        mode === 'boot' && configuration.catalogReadiness !== undefined
          ? configuration.catalogReadiness
          : catalogReadiness,
      items: configuration.items.map((item) =>
        item === product
          ? {
              ...item,
              effects: [...item.effects, ...additions],
            }
          : item,
      ),
    });
  });

/** A commercial key admits only one source policy. Both endpoints must use the list writer's policy. */
export const symmyDemoProductPriceConfiguration = (
  products: typeof SymmyFixtureExecutionPlanSchema.Type,
  lists: typeof SymmyFixtureExecutionPlanSchema.Type,
) =>
  Effect.gen(function* productPriceConfiguration() {
    const base = products.priceSource;
    const group = lists.priceSource;
    if (
      base === undefined ||
      group === undefined ||
      products.pricingSourceSystem === undefined ||
      !isDeepStrictEqual(products.pricingSourceSystem, lists.pricingSourceSystem) ||
      base.mapping.mappingContractVersion !== group.mapping.mappingContractVersion ||
      lists.items.some(
        ({ source }) => source.issuerId !== symmyIssuerId || source.sourceNamespace !== symmyDemoPolicyScope.namespace,
      )
    ) {
      return yield* fail('Class prices require the same AKROS pricing source system and mapping version');
    }
    const groupPolicy = { mapping: group.mapping, sourceAuthority: group.sourceAuthority };
    if (base.groupPolicy !== undefined && !isDeepStrictEqual(base.groupPolicy, groupPolicy)) {
      return yield* fail('An existing different class-price policy is never overwritten');
    }
    const price = yield* only(
      products.items.filter(({ source }) => source.entityKind === 'PRICE'),
      'Expected one product PRICE enrollment',
    );
    const operation = {
      entrypointKey: 'pricing.price-group-catalog.api.price-group-source-associations',
      moduleId: 'pricing.price-group-catalog',
      schemaVersion: '1',
    };
    const hasRead = products.items.some(({ effects }) =>
      effects.some((effect) => isDeepStrictEqual(effect.operation, operation)),
    );
    return yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      ...products,
      items: products.items.map((item) =>
        item === price && !hasRead
          ? { ...item, effects: [...item.effects, { effectKey: 'list-source-read', operation }] }
          : item,
      ),
      priceSource: { ...base, groupPolicy },
    });
  });

/** Products own the base policy; both routes share the group policy. */
export const symmyDemoPricePolicies = (
  sources: readonly {
    readonly coverage: 'NO_GROUP' | 'ANY_PRICE_GROUP';
    readonly source: typeof SymmyPriceSourceSchema.Type;
  }[],
  dimensions: readonly (typeof SymmyDemoPriceDimensionSchema.Type)[],
) =>
  Effect.gen(function* pricePolicies() {
    const policies: (typeof ExternalPriceSourcePolicyTermsSchema.Type)[] = [];
    const seen = new Set<string>();
    for (const { coverage, source } of sources) {
      for (const dimension of dimensions) {
        const policy = yield* Schema.decodeUnknownEffect(ExternalPriceSourcePolicyTermsSchema)({
          authority: source.sourceAuthority,
          commercialScope: {
            channelId: dimension.channel_id,
            marketId: dimension.market_id,
            sellingLegalEntityId: symmyDemoPolicyScope.legalEntityId,
          },
          currencyCode: dimension.currency_code,
          effectivePeriod: { effectiveFrom: dimension.effective_from },
          mapping: source.mapping,
          priceGroupCoverage: { kind: coverage },
          unitBasis: {
            quantity: dimension.unit_quantity,
            unitRef: {
              moduleId: catalogModule,
              resourceId: dimension.unit_id,
              resourceType: productUnitType,
              tenantId: symmyDemoPolicyScope.tenantId,
            },
          },
        });
        const identity = yield* Schema.encodeEffect(Schema.fromJsonString(ExternalPriceSourcePolicyTermsSchema))(
          policy,
        );
        if (!seen.has(identity)) {
          seen.add(identity);
          policies.push(policy);
        }
      }
    }
    if (policies.length === 0) {
      return yield* fail(
        'No enrolled price mapping or existing commercial dimensions; source policies were not guessed',
      );
    }
    return policies;
  });

interface EnrollmentOwner {
  readonly symmyRouteEnrollmentLockKey: typeof symmyRouteEnrollmentLockKey;
  readonly SymmyRouteEnrollmentRequestSchema: typeof SymmyRouteEnrollmentRequestSchema;
}

export const symmyCatalogWriters = CoreSearchStaffWritersLive({
  registrations: catalogStaffSearchDeployment,
  writerModuleKey: productUnitStaffIndexUnit.writerModuleKey,
});
const requireCreated = Match.type<ProductUnitMutationOutcome>().pipe(
  Match.tag('created', () => Effect.void),
  Match.orElse(() => fail('Catalog refused a reviewed stock unit')),
);
const reviewedUnits = [
  ['m', true],
  ['m2', true],
  ['m3', true],
  ['kg', true],
  ['l', true],
  ['cm', true],
  ['gr', true],
  ['tab', false],
  ['rol', false],
  ['sada', false],
  ['pár', false],
  ['bal', false],
  ['Pal.', false],
] as const;

const establishStockUnits = (transaction: CoreTransaction) =>
  Effect.gen(function* seedStockUnits() {
    const { principalId, tenantId } = symmyDemoPolicyScope;
    yield* transaction.execute(sql`select pg_advisory_xact_lock(hashtext('symmy-stock-units'), hashtext(${tenantId}))`);
    const scope = yield* stageScopeOf({ principalId, tenantId });
    const scoped = yield* installOperationalScope(transaction, scope, enrollment);
    const catalog = productUnitPersistenceForScope(scoped, scope);
    return yield* Effect.forEach(
      reviewedUnits,
      ([code, divisible]) =>
        Effect.gen(function* establishUnit() {
          const [existing] = yield* transaction
            .execute(
              sql`select unit_id from catalog.product_units where tenant_id=${tenantId}::uuid and code=${code} and lifecycle_state='ACTIVE' for share`,
              'objects',
            )
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(UnitSchema))));
          const payload = yield* Schema.decodeUnknownEffect(CreateProductUnitPayloadSchema)({
            code,
            evidenceRefs: [`symmy:akros:stock-unit:${code}`],
            label: code,
            reason: 'Reviewed AKROS stock unit',
            rule: { rounding: 'HALF_UP', step: divisible ? '0.000001' : '1' },
            unitRef: {
              moduleId: catalogModule,
              resourceId: existing?.unit_id ?? stableUuid(`${tenantId}:stock-unit:${code}`),
              resourceType: productUnitType,
              tenantId,
            },
          });
          if (existing === undefined) {
            const created = yield* catalog.create({
              actionInvocationId: stableUuid(`${tenantId}:create-stock-unit:${code}`),
              payload,
              principalId: scope.principalId,
            });
            yield* requireCreated(created);
          }
          return { code, divisible, unitRef: payload.unitRef };
        }),
      { concurrency: 1 },
    );
  });

// Staff search authenticates the session login, not SET ROLE. Commit the reusable Catalog units
// under the runtime login before the administrator atomically enrolls the policies and routes.
export const CatalogRuntime = Context.Service<Effect.Success<typeof openDatabase>>('SymmyDemo.CatalogRuntime');
const seedCatalogUnits = CatalogRuntime.pipe(Effect.flatMap((database) => database.transaction(establishStockUnits)));

const readDemoSourcePolicyInputs = (
  transaction: CoreTransaction,
  enrollmentOwner: EnrollmentOwner,
  additionalUnits: Effect.Success<typeof seedCatalogUnits>,
) =>
  Effect.gen(function* readPolicyInputs() {
    const { legalEntityId, namespace, principalId, tenantId } = symmyDemoPolicyScope;
    const { symmyRouteEnrollmentLockKey, SymmyRouteEnrollmentRequestSchema } = enrollmentOwner;
    yield* transaction.execute(
      sql`select pg_advisory_xact_lock(hashtext('symmy-demo-source-policies'), hashtext(${tenantId}))`,
    );
    for (const routeKey of ['productsBatch', 'inventoryStockBatch', 'priceListPricesBatch'] as const) {
      const lock = symmyRouteEnrollmentLockKey({
        principalId: yield* Schema.decodeUnknownEffect(SymmyRouteEnrollmentRequestSchema.fields.principalId)(
          principalId,
        ),
        routeKey,
        tenantId: yield* Schema.decodeUnknownEffect(SymmyRouteEnrollmentRequestSchema.fields.tenantId)(tenantId),
      });
      yield* transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    }
    const enrolled = yield* transaction
      .execute(
        sql`select route_id, route_key, legal_entity_id, fixture_plan, active, change_token,
        route_revision, mapping_version, lifecycle_policy from symmy_integration.job_routes
        where tenant_id = ${tenantId}::uuid and principal_id = ${principalId}::uuid
        and route_id in (${routes[0]}::uuid, ${routes[1]}::uuid, ${routes[2]}::uuid, ${routes[3]}::uuid)
        order by route_id for update`,
        'objects',
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(RouteSchema))));
    if (
      enrolled.length !== routes.length ||
      enrolled.some((route) =>
        route.route_key === 'inventoryStockBatch'
          ? Option.isSome(route.legal_entity_id)
          : Option.getOrUndefined(route.legal_entity_id) !== legalEntityId,
      )
    ) {
      return yield* fail('The four declared Symmy demo routes must already be enrolled in their original scopes');
    }
    const stock = yield* only(
      enrolled.filter((route) => route.route_key === 'inventoryStockBatch'),
      'The declared stock route is absent or ambiguous',
    );
    const backendId = stock.fixture_plan.inventoryBackendId;
    if (backendId === undefined) {
      return yield* fail('The enrolled stock route has no backend identity');
    }
    const backendRows = yield* transaction
      .execute(
        sql`select configuration_id, customer_configuration_id, backend_id from inventory.backend_configurations
        where tenant_id = ${tenantId}::uuid and backend_kind = 'external_business_system' and backend_id = ${backendId}
        for update`,
        'objects',
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(BackendSchema))));
    const backend = yield* only(
      backendRows,
      'The enrolled Inventory backend must have exactly one selected configuration',
    );
    const locations = yield* transaction
      .execute(
        sql`select external_scope, external_value, stock_location_id from inventory.external_stock_correlations
        where tenant_id = ${tenantId}::uuid and customer_configuration_id = ${backend.customer_configuration_id}
        and issuer_backend_kind = 'external_business_system' and issuer_backend_id = ${backendId}
        and namespace = ${namespace} and identifier_kind = 'LOCATION'
        and lifecycle_state = 'CURRENT' and effective_to is null order by external_value for share`,
        'objects',
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(LocationSchema))));
    const externalScope = yield* only(
      [...new Set(locations.map((row) => row.external_scope))],
      'Existing source LOCATION correlations must identify one external scope',
    );
    const encodedUnits = yield* Schema.encodeEffect(
      Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            code: text,
            divisible: Schema.Boolean,
            unitRef: CreateProductUnitPayloadSchema.fields.unitRef,
          }),
        ),
      ),
    )(additionalUnits);
    const units = yield* transaction
      .execute(
        sql`select distinct item.stock_unit_resource_id as unit_id from inventory.stock_items item
        join inventory.external_stock_correlations correlation
          on correlation.tenant_id=item.tenant_id and correlation.stock_item_id=item.stock_item_id
        where item.tenant_id = ${tenantId}::uuid and item.lifecycle_state = 'CURRENT'
          and correlation.customer_configuration_id=${backend.customer_configuration_id}
          and correlation.issuer_backend_kind='external_business_system'
          and correlation.issuer_backend_id=${backendId} and correlation.namespace=${namespace}
          and correlation.external_scope=${externalScope} and correlation.identifier_kind='ITEM'
          and correlation.lifecycle_state='CURRENT' and correlation.effective_to is null
          and not exists (select 1 from jsonb_array_elements(${encodedUnits}::jsonb) u
            where u #>> '{unitRef,resourceId}' = item.stock_unit_resource_id::text)
        union select unit_resource_id from inventory.source_provisioning_policies
          where tenant_id=${tenantId}::uuid and owner_configuration_id=${backend.configuration_id}::uuid`,
        'objects',
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(UnitSchema))));
    const unit = yield* only(units, 'Existing demo stock must have exactly one unit; no default unit is invented');
    const input = yield* Schema.decodeUnknownEffect(DefineSourceProvisioningPolicyPayloadSchema)({
      additionalUnits,
      customerConfigurationId: backend.customer_configuration_id,
      externalScope,
      locations: locations.map((row) => ({
        locationKey: row.external_value,
        stockLocationRef: {
          moduleId: inventoryModule,
          resourceId: row.stock_location_id,
          resourceType: 'commerce.inventory.stock-location',
          tenantId,
        },
      })),
      namespace,
      ownerConfigurationRef: {
        moduleId: inventoryModule,
        resourceId: backend.configuration_id,
        resourceType: 'commerce.inventory.inventory-backend-configuration',
        tenantId,
      },
      unitRef: {
        moduleId: catalogModule,
        resourceId: unit.unit_id,
        resourceType: productUnitType,
        tenantId,
      },
    });
    // Seal the existing singleton policy once under the administrative migration identity. The owner
    // operation below must still adopt every term exactly or the enclosing transaction rolls back.
    yield* transaction.execute(sql`update inventory.source_provisioning_policies
      set additional_units=${encodedUnits}::jsonb
      where tenant_id=${tenantId}::uuid and owner_configuration_id=${backend.configuration_id}::uuid
        and unit_resource_id=${unit.unit_id}::uuid and additional_units is null`);
    // Only dimensions, never Product/Variant ids or an enumerated list of external item keys.
    const dimensions = yield* transaction
      .execute(
        sql`select channel_id, market_id, currency_code, unit_id,
        trim_scale(unit_quantity::numeric)::text as unit_quantity, min(effective_from) as effective_from
      from (
        select exact_identity_key #>> '{commercialScope,channelId}' as channel_id,
          exact_identity_key #>> '{commercialScope,marketId}' as market_id,
          exact_identity_key ->> 'currencyCode' as currency_code,
          exact_identity_key #>> '{unitBasis,unitRef,resourceId}' as unit_id,
          exact_identity_key #>> '{unitBasis,quantity}' as unit_quantity,
          to_char(effective_from at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as effective_from
        from pricing.external_price_source_authority_grants grant_row
        where tenant_id = ${tenantId}::uuid and legal_entity_id = ${legalEntityId}::uuid
          -- A standing policy fixes its dimension's start; a later grant (e.g. a staff ERP edit backdated to 2020)
          -- must not move it, or the re-derived policy overlaps the stored one and the bootstrap conflicts.
          and not exists (select 1 from pricing.external_price_source_policies policy
            where policy.tenant_id = grant_row.tenant_id and policy.legal_entity_id = grant_row.legal_entity_id
              and policy.channel_id = grant_row.exact_identity_key #>> '{commercialScope,channelId}'
              and policy.market_id = grant_row.exact_identity_key #>> '{commercialScope,marketId}'
              and policy.currency_code = grant_row.exact_identity_key ->> 'currencyCode'
              and policy.unit_id::text = grant_row.exact_identity_key #>> '{unitBasis,unitRef,resourceId}'
              and policy.unit_quantity = (grant_row.exact_identity_key #>> '{unitBasis,quantity}')::numeric)
        union all
        select channel_id, market_id, currency_code, unit_id::text, unit_quantity::text,
          to_char(effective_from at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        from pricing.external_price_source_policies
        where tenant_id = ${tenantId}::uuid and legal_entity_id = ${legalEntityId}::uuid
      ) dimensions group by channel_id, market_id, currency_code, unit_id, unit_quantity::numeric`,
        'objects',
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SymmyDemoPriceDimensionSchema))));
    const writer = yield* only(
      enrolled.filter((route) => route.active && route.route_key === 'priceListPricesBatch'),
      'Expected one active price-list price writer',
    );
    const listConfiguration = yield* transaction
      .execute(
        sql`select fixture_plan from symmy_integration.job_routes
      where tenant_id=${tenantId}::uuid and route_id=${writer.route_id}::uuid`,
        'objects',
      )
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ fixture_plan: SymmyFixtureExecutionPlanSchema })])),
        ),
        Effect.map(([row]) => row.fixture_plan),
      );
    const sources = enrolled.flatMap((route) =>
      route.fixture_plan.priceSource === undefined
        ? []
        : [
            {
              coverage: route.route_key === 'productsBatch' ? ('NO_GROUP' as const) : ('ANY_PRICE_GROUP' as const),
              source: route.fixture_plan.priceSource,
            },
          ],
    );
    const policies = yield* symmyDemoPricePolicies(sources, dimensions);
    const products = yield* only(
      enrolled.filter((route) => route.active && route.route_key === 'productsBatch'),
      'Expected one active products writer',
    );
    const defaults = products.fixture_plan.priceSource?.defaults;
    const source = listConfiguration.priceSource;
    if (
      source === undefined ||
      defaults === undefined ||
      Number(defaults.unitBasis.quantity) !== 1 ||
      defaults.unitBasis.unitRef.tenantId !== tenantId
    ) {
      return yield* fail('Expected one enrolled product sales unit for list prices');
    }
    if (source.defaults !== undefined && !isDeepStrictEqual(source.defaults, defaults)) {
      return yield* fail('A different list price default is never overwritten');
    }
    return {
      enrolled,
      input,
      listConfiguration: { ...listConfiguration, priceSource: { ...source, defaults } },
      policies,
    };
  });

const establishDemoStockCorrelation = (
  persistence: ExternalStockCorrelationPersistence,
  request: Parameters<SourceProvisioningCorrelationEstablishment['establish']>[0],
) =>
  Effect.scoped(
    Effect.gen(function* establishCorrelation() {
      const lifecycleContext = yield* Layer.build(
        ExternalStockCorrelationLifecycle.layer(persistence, {
          makeCorrelationId: () => request.correlationResourceId,
        }),
      );
      const lifecycle = Context.get(lifecycleContext, ExternalStockCorrelationLifecycle);
      return yield* lifecycle.establish(request.input);
    }),
  );

const establishDemoOwnerPolicies = (
  transaction: CoreTransaction,
  input: typeof DefineSourceProvisioningPolicyPayloadSchema.Type,
  policies: readonly (typeof ExternalPriceSourcePolicyTermsSchema.Type)[],
) =>
  Effect.gen(function* establishOwnerPolicies() {
    const { legalEntityId, principalId, tenantId } = symmyDemoPolicyScope;
    // The installation's canonical scope mechanism, under the already-enrolled session-scoped writer.
    yield* transaction.execute(sql`set local role ontos_runtime`);
    const inventoryScope = yield* stageScopeOf({ principalId, tenantId });
    const inventoryTransaction = yield* installOperationalScope(transaction, inventoryScope, enrollment);
    const correlations = externalStockCorrelationPersistenceForScope(inventoryTransaction, inventoryScope);
    const inventory = yield* recordSourceProvisioningPolicy(
      {
        configurations: inventoryBackendConfigurationPersistenceForScope(inventoryTransaction, inventoryScope),
        correlations: {
          current: correlations,
          lifecycle: {
            establish: (request) => establishDemoStockCorrelation(correlations, request),
          },
        },
        locations: stockLocationPersistenceForScope(inventoryTransaction, inventoryScope),
        policies: sourceProvisioningPolicyPersistenceForScope(inventoryTransaction, inventoryScope),
      },
      { input, tenantId },
    );
    const pricingScope = yield* stageScopeOf({ legalEntityId, principalId, tenantId });
    const pricingTransaction = yield* installOperationalScope(transaction, pricingScope, enrollment);
    const persistence = yield* externalPriceSourceAuthorityForScope(pricingTransaction, pricingScope);
    const prices = [];
    for (const policy of policies) {
      prices.push(
        yield* applyManageExternalPriceSourcePolicy(
          {
            intent: 'ESTABLISH',
            policy,
            reason: 'Stage AKROS Symmy source-level policy bootstrap; no per-SKU grants',
            verificationRef: 'ontos:stage:akros-symmy:source-policies:v1',
          },
          {
            legalEntityId: pricingScope.legalEntityId,
            tenantId: pricingScope.tenantId,
            trustedOperationAt: yield* DateTime.nowAsDate,
          },
          persistence,
        ).pipe(
          // Hotfix: an overlapping standing policy already covers these keys; log its terms and keep going.
          Effect.catchTag('ExternalPriceSourcePolicyConflict', (conflict) =>
            Console.error(
              `[symmy-demo-source-policies] ${conflict.code} kept the standing policy: ${policy.authority.sourceAuthorityRef} ${policy.commercialScope.channelId}/${
                policy.commercialScope.marketId
              } ${policy.currencyCode} x${policy.unitBasis.quantity} ${policy.priceGroupCoverage.kind} from ${
                policy.effectivePeriod.effectiveFrom
              }`,
            ).pipe(Effect.as({ intent: 'ESTABLISH' as const, outcome: 'KEPT_STANDING' as const })),
          ),
        ),
      );
    }
    const inventorySource = yield* Schema.decodeUnknownEffect(SymmyInventorySourceSchema)(inventory.policy);
    // Route writes belong to the administrative enrollment login, never the owner runtime writer.
    yield* transaction.execute(sql`reset role`);
    return { inventory, inventorySource, prices };
  }).pipe(withTrustedClock(transaction));

const prepareDemoSourceRoute = (
  transaction: CoreTransaction,
  route: typeof RouteSchema.Type,
  inventorySource: typeof SymmyInventorySourceSchema.Type,
  enrollmentOwner: EnrollmentOwner,
  mode: ProductLocaleMode,
  listConfiguration: typeof SymmyFixtureExecutionPlanSchema.Type,
) =>
  Effect.gen(function* prepareSourceRoute() {
    const { principalId, tenantId } = symmyDemoPolicyScope;
    const { SymmyRouteEnrollmentRequestSchema } = enrollmentOwner;
    const rawRows = yield* transaction.execute(
      sql`select fixture_plan from symmy_integration.job_routes
      where tenant_id = ${tenantId}::uuid and route_id = ${route.route_id}::uuid`,
      'objects',
    );
    const raw = yield* only(
      yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            fixture_plan: RouteConfigurationSchema,
          }),
        ),
      )(rawRows),
      'The locked source route disappeared',
    );
    let configuration =
      route.route_key === 'priceListPricesBatch'
        ? listConfiguration
        : yield* symmyDemoInventoryConfiguration(
            raw.fixture_plan,
            inventorySource,
            route.route_key === 'productsBatch',
          );
    if (route.route_key === 'productsBatch') {
      configuration = yield* symmyDemoCatalogReadinessConfiguration(configuration, inventorySource, mode);
      configuration = yield* symmyDemoProductPriceConfiguration(configuration, listConfiguration);
      if (configuration.catalogReadiness?.locale === 'en') {
        yield* Console.log(
          '[symmy-demo-source-policies] product locale still en; separate cs enrollment required before storefront cutover',
        );
      }
    }
    const legacyStock =
      route.route_key === 'inventoryStockBatch' &&
      !route.active &&
      Option.isSome((yield* Schema.decodeUnknownEffect(LegacyStockScopeMarkerSchema)(raw.fixture_plan)).stockScope);
    const retained = legacyStock
      ? yield* transaction.execute(
          sql`select 1 from symmy_integration.sync_admissions
          where tenant_id=${tenantId}::uuid and route_id=${route.route_id}::uuid
            and retention_receipt is null limit 1`,
          'objects',
        )
      : [];
    const rollover = retained.length > 0;
    if (rollover) {
      configuration = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        ...configuration,
        sourceMappingVersion: configuration.sourceMappingVersion ?? route.mapping_version,
        sourceRouteId: configuration.sourceRouteId ?? route.route_id,
        sourceRouteRevision: configuration.sourceRouteRevision ?? route.route_revision,
      });
    }
    const targetRouteId = rollover ? symmyDemoStockSourceRouteId : route.route_id;
    const lifecyclePolicy = rollover
      ? { policyId: symmyDemoStockSourceRetention.policyId, revision: symmyDemoStockSourceRetention.revision }
      : route.lifecycle_policy;
    const requestInput = {
      configuration,
      lifecyclePolicy,
      mappingVersion: route.mapping_version,
      principalId,
      routeId: targetRouteId,
      routeKey: route.route_key,
      routeRevision: route.route_revision,
      tenantId,
    };
    const request = yield* Schema.decodeUnknownEffect(SymmyRouteEnrollmentRequestSchema)(
      Option.match(route.legal_entity_id, {
        onNone: () => requestInput,
        onSome: (legalEntityId) => ({ ...requestInput, legalEntityId }),
      }),
    );
    yield* validateSymmyDemoSourceEnrollment(request);
    const encoded = yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(configuration);
    return { configuration, encoded, legacyStock, lifecyclePolicy, raw, rollover, route, targetRouteId };
  });

const encodeRouteConfiguration = Schema.encodeEffect(Schema.fromJsonString(SymmyFixtureExecutionPlanSchema));

type PreparedSourceRoute = Effect.Success<ReturnType<typeof prepareDemoSourceRoute>>;

const replaceDemoSourceRoute = (transaction: CoreTransaction, prepared: PreparedSourceRoute) =>
  Effect.gen(function* replaceSourceRoute() {
    const { tenantId } = symmyDemoPolicyScope;
    const { configuration, encoded, legacyStock, raw, route } = prepared;
    const same = isDeepStrictEqual(raw.fixture_plan, encoded);
    if (same && route.active) {
      return { outcome: 'UNCHANGED', routeId: route.route_id };
    }
    if (!route.active && !legacyStock) {
      return yield* fail('An inactive route not retired by the legacy stock migration is never reactivated');
    }
    const configurationJson = yield* encodeRouteConfiguration(configuration);
    const [{ extension }] = yield* transaction
      .execute(
        sql`select active and coalesce(symmy_integration.is_unit_extension(route_key, fixture_plan, ${configurationJson}::jsonb), false) as extension
        from symmy_integration.job_routes where tenant_id=${tenantId}::uuid and route_id=${route.route_id}::uuid`,
        'objects',
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ extension: Schema.Boolean })]))));
    // Same outstanding-work fence as native enrollment; row locks stop concurrent admissions.
    const outstanding = yield* transaction.execute(
      sql`
      select 1 as present from symmy_integration.import_jobs j
      join symmy_integration.job_effects e on e.tenant_id=j.tenant_id and e.job_id=j.job_id
      where j.tenant_id=${tenantId}::uuid and j.route_id=${route.route_id}::uuid and e.state <> 'settled'
      and not exists (select 1 from symmy_integration.job_retention_tombstones t
        where t.tenant_id=j.tenant_id and t.job_id=j.job_id)
      union all
      select 1 from symmy_integration.sync_admissions a
      where a.tenant_id=${tenantId}::uuid and a.route_id=${route.route_id}::uuid and a.retention_receipt is null
      limit 1`,
      'objects',
    );
    if (!extension && outstanding.length > 0) {
      return yield* fail(
        'Incompatible source route change with outstanding jobs/admissions: only adding stock units without changing issuer, scope or operations preserves execution authority',
      );
    }
    const updated = yield* transaction
      .execute(
        sql`update symmy_integration.job_routes
      set fixture_plan=${configurationJson}::jsonb, active=true
      where tenant_id=${tenantId}::uuid and route_id=${route.route_id}::uuid and change_token=${route.change_token}
      returning change_token, active, fixture_plan`,
        'objects',
      )
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({
                active: Schema.Boolean,
                change_token: Schema.Int,
                fixture_plan: RouteConfigurationSchema,
              }),
            ),
          ),
        ),
      );
    const changed = yield* only(updated, 'The locked source route changed concurrently');
    if (!changed.active || !isDeepStrictEqual(changed.fixture_plan, encoded)) {
      return yield* fail('The stored source route did not match its source-policy enrollment');
    }
    const enrollmentReason =
      route.route_key === 'productsBatch'
        ? 'Stage-approved AKROS AXIS_FREE_UNTYPED Catalog readiness, class prices and Inventory source policy enrollment'
        : 'Stage-approved AKROS stock and price-list source defaults';
    yield* transaction.execute(sql`insert into symmy_integration.route_enrollment_records
      (change, change_token, legal_entity_id, previous_change_token, previous_revision,
        reason, route_id, route_key, route_revision, stated_operator_ref, tenant_id)
      values ('replace', ${changed.change_token}, ${Option.getOrNull(route.legal_entity_id)}::uuid, ${route.change_token},
        ${route.route_revision}, ${
          extension
            ? 'Compatible AKROS stock unit extension; existing admissions retain pinned plans and execution epoch'
            : enrollmentReason
        },
        ${route.route_id}::uuid, ${route.route_key}, ${route.route_revision},
        'ontos:stage:akros-symmy:source-policies:v1', ${tenantId}::uuid)`);
    return { outcome: 'REPLACED', routeId: route.route_id };
  });

const rolloverDemoStockRoute = (transaction: CoreTransaction, prepared: PreparedSourceRoute) =>
  Effect.gen(function* rolloverStockRoute() {
    const { principalId, tenantId } = symmyDemoPolicyScope;
    const { configuration, encoded, lifecyclePolicy, route, targetRouteId } = prepared;
    const freshRows = yield* transaction
      .execute(
        sql`select fixture_plan, active, change_token, principal_id, route_key,
        legal_entity_id, lifecycle_policy from symmy_integration.job_routes
      where tenant_id=${tenantId}::uuid and route_id=${targetRouteId}::uuid for update`,
        'objects',
      )
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({
                active: Schema.Boolean,
                change_token: Schema.Int,
                fixture_plan: RouteConfigurationSchema,
                legal_entity_id: Schema.OptionFromNullOr(uuid),
                lifecycle_policy: Schema.Unknown,
                principal_id: uuid,
                route_key: text,
              }),
            ),
          ),
        ),
      );
    if (freshRows.length > 0) {
      const fresh = yield* only(freshRows, 'The deterministic stock route is ambiguous');
      if (
        !fresh.active ||
        fresh.principal_id !== principalId ||
        fresh.route_key !== route.route_key ||
        Option.isSome(fresh.legal_entity_id) ||
        !isDeepStrictEqual(fresh.lifecycle_policy, lifecyclePolicy)
      ) {
        return yield* fail('The deterministic stock route already exists with different enrollment; no overwrite');
      }
      // The successor is an ordinary active route now: a changed plan passes the same compatibility and
      // outstanding-work rules as any other route.
      const current = yield* replaceDemoSourceRoute(transaction, {
        ...prepared,
        legacyStock: false,
        raw: { fixture_plan: fresh.fixture_plan },
        route: { ...route, active: true, change_token: fresh.change_token, route_id: targetRouteId },
      });
      return { ...current, retainedRouteId: route.route_id };
    }
    const incompatibleUnique = yield* transaction.execute(
      sql`select 1 from pg_constraint
      where conrelid='symmy_integration.job_routes'::regclass
        and conname='symmy_job_routes_scope_selector_uq' and contype='u'`,
      'objects',
    );
    if (incompatibleUnique.length > 0) {
      return yield* fail('Stock history rollover requires the native active-only selector uniqueness migration');
    }
    const configurationJson = yield* encodeRouteConfiguration(configuration);
    const lifecycleJson = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyJobLifecyclePolicyRefSchema))(
      yield* Schema.decodeUnknownEffect(SymmyJobLifecyclePolicyRefSchema)(lifecyclePolicy),
    );
    const inserted = yield* transaction
      .execute(
        sql`insert into symmy_integration.job_routes
      (active, fixture_ids, fixture_plan, legal_entity_id, lifecycle_policy, mapping_version,
        principal_id, route_code, route_id, route_key, route_revision, tenant_id)
      select true, fixture_ids, ${configurationJson}::jsonb, legal_entity_id,
        ${lifecycleJson}::jsonb, mapping_version, principal_id, route_code,
        ${targetRouteId}::uuid, route_key, route_revision, tenant_id
      from symmy_integration.job_routes
      where tenant_id=${tenantId}::uuid and route_id=${route.route_id}::uuid and not active
        and change_token=${route.change_token}
      returning change_token, active, fixture_plan`,
        'objects',
      )
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({
                active: Schema.Boolean,
                change_token: Schema.Int,
                fixture_plan: RouteConfigurationSchema,
              }),
            ),
          ),
        ),
      );
    const created = yield* only(inserted, 'The locked legacy stock route changed during rollover');
    if (!created.active || !isDeepStrictEqual(created.fixture_plan, encoded)) {
      return yield* fail('The fresh stock route failed its stored enrollment read-back');
    }
    yield* transaction.execute(sql`insert into symmy_integration.route_enrollment_records
      (change, change_token, legal_entity_id, previous_change_token, previous_revision,
        reason, route_id, route_key, route_revision, stated_operator_ref, tenant_id)
      values ('enroll', ${created.change_token}, null, null, null,
        'Stage-approved source-policy stock route; prior inactive route and all retained admissions preserved',
        ${targetRouteId}::uuid, ${route.route_key}, ${route.route_revision},
        'ontos:stage:akros-symmy:source-policies:v1', ${tenantId}::uuid)`);
    // The fresh route's retention is route data recorded with it, which the Symmy owner admits its writes against.
    const retention = symmyDemoStockSourceRetention;
    yield* transaction.execute(sql`insert into symmy_integration.route_retention_policies
      (tenant_id, route_id, policy_id, revision, governance_legal_entity_id, target_legal_entity_id, retention_ms)
      values (${retention.tenantId}::uuid, ${retention.routeId}::uuid, ${retention.policyId}, ${retention.revision},
        ${retention.governanceLegalEntityId}::uuid, null, ${retention.retentionMs})
      on conflict do nothing`);
    return { outcome: 'ENROLLED', retainedRouteId: route.route_id, routeId: targetRouteId };
  });

/** Stage-only, atomic and convergent; requires the existing administrative PgClient layer. */
const applySourcePolicies = (mode: ProductLocaleMode) =>
  Effect.gen(function* bootstrapSourcePolicies() {
    const environment = yield* Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT');
    yield* requireSymmyDemoStage(environment);
    const enrollmentOwner = yield* Effect.tryPromise({
      catch: () => fail('The native Symmy route enrollment module could not be loaded'),
      try: async () => await import('../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts'),
    });
    const additionalUnits = yield* seedCatalogUnits;
    const database = yield* openDatabase;
    return yield* database.transaction((transaction) =>
      Effect.gen(function* bootstrapTransaction() {
        const { enrolled, input, listConfiguration, policies } = yield* readDemoSourcePolicyInputs(
          transaction,
          enrollmentOwner,
          additionalUnits,
        );
        const { inventory, inventorySource, prices } = yield* establishDemoOwnerPolicies(transaction, input, policies);
        const routeOutcomes = [];
        for (const route of enrolled) {
          if (
            route.route_key !== 'productsBatch' &&
            route.route_key !== 'inventoryStockBatch' &&
            route.route_key !== 'priceListPricesBatch'
          ) {
            continue;
          }
          const prepared = yield* prepareDemoSourceRoute(
            transaction,
            route,
            inventorySource,
            enrollmentOwner,
            mode,
            listConfiguration,
          );
          routeOutcomes.push(
            yield* prepared.rollover
              ? rolloverDemoStockRoute(transaction, prepared)
              : replaceDemoSourceRoute(transaction, prepared),
          );
        }
        return {
          inventoryOutcome: inventory.outcome,
          inventorySource,
          pricePolicies: prices,
          routes: routeOutcomes,
          stockSourceRetention: symmyDemoStockSourceRetention,
        };
      }),
    );
  }).pipe(
    Effect.tapCause((cause) =>
      Console.error(
        `[symmy-demo-source-policies] ${Cause.pretty(cause).replaceAll(/postgres(?:ql)?:\/\/[^\s'"]+/giu, '<redacted-url>')}`,
      ),
    ),
    Effect.mapError((failure) =>
      Schema.is(SymmyDemoSourcePolicyFailure)(failure)
        ? failure
        : fail('Symmy demo source policy bootstrap failed; transaction rolled back (credentials withheld)'),
    ),
  );

export const bootstrapSymmyDemoSourcePolicies = applySourcePolicies('boot');
export const upgradeSymmyDemoProductLocale = applySourcePolicies(UPGRADE_LANGUAGE);

if (import.meta.main) {
  const admin = Layer.unwrap(
    Config.Redacted('DATABASE_ADMIN_URL').pipe(Effect.map((url) => PgClient.layer({ maxConnections: 1, url }))),
  ).pipe(Layer.provide(Reactivity.layer));
  const runtime = Layer.effect(CatalogRuntime, openDatabase).pipe(
    Layer.provide(
      Layer.unwrap(
        Config.Redacted('DATABASE_URL').pipe(Effect.map((url) => PgClient.layer({ maxConnections: 1, url }))),
      ),
    ),
    Layer.provide(Reactivity.layer),
  );
  const command = Command.make(
    'symmy-demo-source-policies',
    {
      upgrade: Flag.Boolean(UPGRADE_LANGUAGE).pipe(Flag.withDefault(false)),
    },
    ({ upgrade }) =>
      (upgrade ? upgradeSymmyDemoProductLocale : bootstrapSymmyDemoSourcePolicies).pipe(
        Effect.flatMap((result) => Console.log(result)),
        Effect.tapError((failure) => Console.error(`[symmy-demo-source-policies] failed: ${failure.reason}`)),
      ),
  ).pipe(Command.provide(Layer.merge(admin, runtime)));
  const exit = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, symmyCatalogWriters)),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
