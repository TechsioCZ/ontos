import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
/*
 * Owner facts of the Cart acceptance world (E29, #1906): what a Cart and its owners need beside the Products, prices and
 * stock the Storefront proofs already seed. Every fact is written by the owner's own persistence or routine, and every
 * one has a Read of its owner (or a table state) that the proof asks, so a seed is never believed on its own word.
 *
 * - Catalog: the tax category of a Product, through Catalog's own fixture and attribute-value persistence.
 * - TAX: the Seller VAT Regime Declaration of a company and the Tax Rules of the Launch predicate, through TAX's own
 *   services.
 * - Customer Context: the Cart grants of a Retail profile (recorded by its enrollment bootstrap, revoked by the owner's
 *   routine) and of a Counterparty Buyer (`grant_access`, `revoke_access`).
 */
import { randomUUID } from 'node:crypto';

import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { DeclareSellerVatRegimePayloadSchema } from '../../../../verticals/tax/shared/actions/seller-vat-regime-declaration.ts';
import { cartPopulationService } from '../../../../verticals/commerce-cart/tests/support/cart-world-owner-services.ts';
import { CreateTaxRulePayloadSchema } from '../../../../packages/tax-contracts/src/actions/tax-governance.ts';
import {
  readCatalogTaxCategory,
  catalogRelations,
} from '../../../../verticals/catalog/tests/support/cart-world-owner-services.ts';
import {
  sellerVatRegimeDeclarationsForScope,
  taxGovernedReadsForScope,
  taxRuleGovernancePersistenceForScope,
} from '../../../../verticals/tax/tests/support/cart-world-owner-services.ts';
import {
  declareTaxCategory,
  setTaxCategory,
} from '../../../../verticals/catalog/tests/support/tax-category.fixture.ts';
import { ApplicableTaxRuleSetRequestContractSchema } from '../../../../packages/tax-contracts/src/domain/tax-governed-read-contracts.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../../packages/core-runtime/src/operations/transaction-time.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { CatalogDatabase } from './commerce-storefront-cart-catalog-database.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { assortmentPolicyOf } from './commerce-storefront-products.ts';
import { seedDisplayPrices } from './commerce-storefront-price.ts';
import { customerConfigurationId, seedStock } from './commerce-storefront-availability.ts';
import type { WorldOptions } from './commerce-storefront-world.ts';
import { grantCounterpartyPermission } from './commerce-storefront-customer.ts';

const purchasingContextKey = 'ZDI0LWNvbXBvc2VkLXB1cmNoYXNpbmctY29udGV4dCE=';

/** The world options of the Cart: the owners it declares, and TAX unless a proof leaves it out. */
export const cartWorldOptions = (withTax: boolean, realPortalRoles = false, promotion = false): WorldOptions => ({
  availability: { customerConfigurationId, purchasingContextKey },
  cart: { tax: withTax },
  paymentTerms: true,
  pricing: { promotion, purchasingContextKey, relay: true },
  realPortalRoles,
  routeDeadlineMillis: 60_000,
});

export const CZ_STANDARD_CLASSIFICATION = 'cz-standard-goods';
const RETAIL_CATALOG_REVISION = 'retail-portal-permission-catalog.v2';

class CoreDatabase extends Context.Service<CoreDatabase, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/shell-super-app/tests/support/commerce-storefront-cart-fixtures/CoreDatabase',
) {}

const clientOf = (connectionString: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(connectionString) }).pipe(Layer.provide(Reactivity.layer))).pipe(
    Effect.map((client) => Context.get(client, PgClient.PgClient)),
  );

const coreDatabaseOf = Effect.fn(function* coreDatabaseOf(connectionString: string) {
  const client = yield* clientOf(connectionString);
  const database = yield* Layer.build(layerTestDatabaseFromClient(CoreDatabase, client, coreRelations));
  return Context.get(database, CoreDatabase);
});

const catalogDatabaseOf = Effect.fn(function* catalogDatabaseOf(connectionString: string) {
  const client = yield* clientOf(connectionString);
  const database = yield* Layer.build(layerTestDatabaseFromClient(CatalogDatabase, client, catalogRelations));
  return Context.get(database, CatalogDatabase);
});

const scopeOf = (input: { readonly legalEntityId?: string; readonly principalId: string; readonly tenantId: string }) =>
  ({
    authContextRef: `job:cart-fixtures:${randomUUID()}`,
    authMethod: 'system',
    correlationId: randomUUID(),
    ...input,
  }) satisfies OperationalScope;

const inScope = <Value, Failure, Requirements>(
  database: TestDatabaseFromClient<typeof coreRelations>,
  scope: OperationalScope,
  operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
) =>
  database.transaction((transaction) =>
    installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(Effect.flatMap(operation))
      .pipe(withTrustedClock(transaction)),
  );

/**
 * The Cart population authority of a Tenant, installed by the Cart's own `initialize` routine (the one its Action
 * `initialize-population-authority` runs) under a system scope without a Legal Entity, as the Tenant's operator would.
 * Without it every Cart write answers `cart_authority_unavailable`.
 */
export const seedCartPopulationAuthority = Effect.fn(function* seedCartPopulationAuthority(
  accessCase: AccessAdminCase,
  input: { readonly tenantId: string },
) {
  const runtime = yield* coreDatabaseOf(accessCase.databases.runtime.connectionString);
  const scope = scopeOf({ principalId: randomUUID(), tenantId: input.tenantId });
  return yield* inScope(runtime, scope, (transaction) =>
    cartPopulationService(transaction, scope).pipe(Effect.flatMap((service) => service.initialize(randomUUID()))),
  );
});

/** The Catalog tax category of one Product, declared for its Product Type and stated through Catalog's persistence. */
export const seedTaxCategory = Effect.fn(function* seedTaxCategory(
  accessCase: AccessAdminCase,
  input: {
    readonly category?: string;
    readonly productId: string;
    readonly tenantId: string;
    readonly variantId: string;
  },
) {
  const admin = yield* catalogDatabaseOf(accessCase.databases.admin.connectionString);
  const runtime = yield* coreDatabaseOf(accessCase.databases.runtime.connectionString);
  const [assignment] = yield* accessCase.admin
    .unsafe<{ readonly product_type_id: string }>(
      `select product_type_id from catalog.product_type_assignments where product_id = '${input.productId}'`,
    )
    .pipe(Effect.orDie);
  const principalId = randomUUID();
  const product = {
    principalId,
    productId: input.productId,
    tenantId: input.tenantId,
    typeId: assignment?.product_type_id ?? '',
    variantId: input.variantId,
  };
  const definitionId = randomUUID();
  yield* declareTaxCategory(admin, product, definitionId);
  const scope = scopeOf({ principalId, tenantId: input.tenantId });
  const crypto = yield* Layer.build(NodeCrypto.layer);
  yield* inScope(runtime, scope, (transaction) =>
    setTaxCategory(transaction, scope, product, {
      attributeDefinitionId: definitionId,
      category: input.category ?? CZ_STANDARD_CLASSIFICATION,
    }).pipe(Effect.provideContext(crypto)),
  );
  return { definitionId };
});

/** What Catalog's own tax category Read states for the Variant. */
export const catalogTaxCategoryOf = Effect.fn(function* catalogTaxCategoryOf(
  accessCase: AccessAdminCase,
  input: { readonly productId: string; readonly tenantId: string; readonly variantId: string },
) {
  const runtime = yield* coreDatabaseOf(accessCase.databases.runtime.connectionString);
  const scope = scopeOf({ principalId: randomUUID(), tenantId: input.tenantId });
  const crypto = yield* Layer.build(NodeCrypto.layer);
  return yield* inScope(runtime, scope, (transaction) =>
    readCatalogTaxCategory(transaction, scope, {
      items: [{ productId: input.productId, variantId: input.variantId }],
    }).pipe(
      Effect.map(({ items }) => items[0]),
      Effect.provideContext(crypto),
    ),
  );
});

const effectiveFrom = '2026-01-01T00:00:00.000Z';

/**
 * The TAX state of the Cart acceptance world: a VAT payer seller with the Tax Rules of the Launch predicate (standard
 * 21 % and reduced 12 %), and a NON_PAYER seller that holds no rule. Each is written by TAX's own services; the
 * declarations are backdated, as an operator's merchant declaration is.
 */
export const seedTaxState = Effect.fn(function* seedTaxState(
  accessCase: AccessAdminCase,
  input: { readonly nonPayerCompanyId: string; readonly payerCompanyId: string; readonly tenantId: string },
) {
  const runtime = yield* coreDatabaseOf(accessCase.databases.runtime.connectionString);
  const principalId = randomUUID();
  const invocation = (legalEntityId: string) => ({
    actionInvocationId: randomUUID(),
    actorPrincipalId: principalId,
    legalEntityId,
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-02-01T00:00:00.000Z')),
    tenantId: input.tenantId,
  });
  const declare = Effect.fn(function* declare(legalEntityId: string, regime: 'NON_PAYER' | 'VAT_PAYER') {
    const scope = scopeOf({ legalEntityId, principalId, tenantId: input.tenantId });
    const payload = yield* Schema.decodeEffect(DeclareSellerVatRegimePayloadSchema)({
      effectiveFrom,
      expectedCurrentRevision: 0,
      reason: 'Merchant-declared backdated effect for the Cart acceptance world',
      regime,
    });
    return yield* inScope(runtime, scope, (transaction) =>
      sellerVatRegimeDeclarationsForScope(transaction, scope).declare({ ...payload, ...invocation(legalEntityId) }),
    );
  });
  const createRule = Effect.fn(function* createRule(stableCode: string, classification: string, ratePercent: string) {
    const scope = scopeOf({ legalEntityId: input.payerCompanyId, principalId, tenantId: input.tenantId });
    const payload = yield* Schema.decodeEffect(CreateTaxRulePayloadSchema)({
      initialRevision: {
        compositionKind: 'EXCLUSIVE',
        effectiveFrom,
        jurisdiction: 'CZ_DOMESTIC',
        ratePercent,
        taxClassificationCode: classification,
        treatmentCategory: 'TAXABLE',
      },
      meaningKind: 'VAT_RATE',
      provenanceRef: `cart-acceptance:${stableCode}`,
      reason: 'Czech VAT rate',
      stableCode,
    });
    return yield* inScope(runtime, scope, (transaction) =>
      taxRuleGovernancePersistenceForScope(transaction, scope).createTaxRule({
        ...payload,
        ...invocation(input.payerCompanyId),
      }),
    );
  });
  yield* declare(input.payerCompanyId, 'VAT_PAYER');
  yield* declare(input.nonPayerCompanyId, 'NON_PAYER');
  yield* createRule('cz.standard', CZ_STANDARD_CLASSIFICATION, '21');
  yield* createRule('cz.reduced', 'cz-reduced-food', '12');
});

/** TAX's own reads of the seeded state for one company: the declared regime and the applicable Tax Rule set. */
export const taxStateOf = Effect.fn(function* taxStateOf(
  accessCase: AccessAdminCase,
  input: { readonly at?: string; readonly legalEntityId: string; readonly tenantId: string },
) {
  const runtime = yield* coreDatabaseOf(accessCase.databases.runtime.connectionString);
  const scope = scopeOf({ legalEntityId: input.legalEntityId, principalId: randomUUID(), tenantId: input.tenantId });
  const at = input.at ?? '2026-06-01T00:00:00.000Z';
  const request = yield* Schema.decodeEffect(ApplicableTaxRuleSetRequestContractSchema)({
    jurisdiction: 'CZ_DOMESTIC',
    taxClassificationCode: CZ_STANDARD_CLASSIFICATION,
    taxRelevantTime: at,
  });
  const regime = yield* inScope(runtime, scope, (transaction) =>
    sellerVatRegimeDeclarationsForScope(transaction, scope).atInstant({
      instant: DateTime.makeUnsafe(at),
    }),
  );
  const rules = yield* inScope(runtime, scope, (transaction) =>
    taxGovernedReadsForScope(transaction, scope).applicableTaxRuleSet(request),
  );
  return { regime, rules };
});

/**
 * One purchasable Variant: its price, its stock and an Assortment rule that allows its PURCHASE (not only its display) for
 * the company, Market and Storefront application.
 */
export const seedPurchasable = Effect.fn(function* seedPurchasable(
  accessCase: AccessAdminCase,
  input: {
    readonly amount: string;
    readonly applicationId: string;
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly onHand: string;
    readonly productId: string;
    readonly storefrontAppId: string;
    readonly tenantId: string;
    readonly unitId: string;
    readonly variantId: string;
  },
) {
  const { productId, unitId, variantId, ...scope } = input;
  yield* seedDisplayPrices(accessCase, {
    currencyCode: 'CZK',
    legalEntityId: scope.legalEntityId,
    marketId: scope.marketId,
    tenantId: scope.tenantId,
    variants: [{ amount: scope.amount, productId, unitId, variantId }],
  });
  yield* seedStock(accessCase, {
    legalEntityId: scope.legalEntityId,
    marketId: scope.marketId,
    storefrontAppId: scope.storefrontAppId,
    tenantId: scope.tenantId,
    unitId,
    variants: [{ positions: [{ onHand: scope.onHand, shared: true }], productId, variantId }],
  });
  const bind = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: scope.legalEntityId,
    marketId: scope.marketId,
    storefrontApplicationId: scope.applicationId,
    tenantId: scope.tenantId,
  });
  yield* bind({ effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);
});

const RetailGrantSchema = Schema.Array(Schema.Struct({ transition: Schema.String }));

/** The state of one Retail Portal Permission of a binding: its latest transition, or `NONE`. */
export const retailGrantState = Effect.fn(function* retailGrantState(
  accessCase: AccessAdminCase,
  input: { readonly bindingId: string; readonly code: string },
) {
  const rows = yield* accessCase.admin
    .unsafe(
      `select transition from commerce_customer_context.retail_portal_permission_grant_transitions
       where retail_portal_profile_binding_id = '${input.bindingId}' and permission_code = '${input.code}'
       order by revision desc limit 1`,
    )
    .pipe(Effect.orDie);
  const [latest] = yield* Schema.decodeUnknownEffect(RetailGrantSchema)(rows).pipe(Effect.orDie);
  return latest?.transition ?? 'NONE';
});

/** Revokes one Cart permission of a Retail binding through the owner's own routine, as an administrator would. */
export const revokeRetailCartPermission = Effect.fn(function* revokeRetailCartPermission(
  accessCase: AccessAdminCase,
  input: {
    readonly actorPrincipalId: string;
    readonly bindingId: string;
    readonly code: 'retail.cart.prepare' | 'retail.cart.read';
    readonly legalEntityId: string;
    readonly tenantId: string;
  },
) {
  const [row] = yield* accessCase.admin
    .withTransaction(
      accessCase.admin
        .unsafe(
          `select set_config('ontos.tenant_id', '${input.tenantId}', true),
                  set_config('ontos.legal_entity_id', '${input.legalEntityId}', true)`,
        )
        .pipe(
          Effect.andThen(
            accessCase.admin.unsafe<{ readonly outcome: string }>(
              `select outcome from commerce_customer_context.mutate_retail_portal_permission(
                 '${input.tenantId}', '${input.legalEntityId}', '${input.bindingId}', '${input.code}', 1, 1, 'REVOKE',
                 '${RETAIL_CATALOG_REVISION}', 'Cart acceptance world', '${randomUUID()}', '${input.actorPrincipalId}')`,
            ),
          ),
        ),
    )
    .pipe(Effect.orDie);
  return row?.outcome;
});

/** Whether the Counterparty Buyer holds an ACTIVE grant of the permission, and its grant id. */
export const counterpartyGrantOf = Effect.fn(function* counterpartyGrantOf(
  accessCase: AccessAdminCase,
  input: { readonly code: string; readonly principalId: string; readonly tenantId: string },
) {
  const [row] = yield* accessCase.admin
    .unsafe<{ readonly grant_id: string; readonly lifecycle: string }>(
      `select counterparty_commerce_access_grant_id as grant_id, lifecycle
       from commerce_customer_context.counterparty_commerce_access_grants
       where tenant_id = '${input.tenantId}' and principal_id = '${input.principalId}'
         and permission_code = '${input.code}' order by recorded_at desc limit 1`,
    )
    .pipe(Effect.orDie);
  return row === undefined ? undefined : { grantId: row.grant_id, lifecycle: row.lifecycle };
});

/** Grants a Counterparty Buyer `counterparty.cart.read` through the owner's own `grant_access` routine. */
export const grantCounterpartyCartRead = (
  accessCase: AccessAdminCase,
  input: {
    readonly actorPrincipalId: string;
    readonly counterpartyId: string;
    readonly legalEntityId: string;
    readonly principalId: string;
    readonly tenantId: string;
  },
) => grantCounterpartyPermission(accessCase, { ...input, permissionCode: 'counterparty.cart.read' });

/** Revokes it through the owner's own `revoke_access` routine. */
export const revokeCounterpartyCartRead = Effect.fn(function* revokeCounterpartyCartRead(
  accessCase: AccessAdminCase,
  input: {
    readonly actorPrincipalId: string;
    readonly counterpartyId: string;
    readonly grantId: string;
    readonly legalEntityId: string;
    readonly principalId: string;
    readonly tenantId: string;
  },
) {
  yield* accessCase.admin
    .withTransaction(
      accessCase.admin
        .unsafe(
          `select set_config('ontos.tenant_id', '${input.tenantId}', true),
                  set_config('ontos.legal_entity_id', '${input.legalEntityId}', true)`,
        )
        .pipe(
          Effect.andThen(
            accessCase.admin.unsafe(
              `select operation_outcome from commerce_customer_context.revoke_access(
                 '${input.tenantId}', '${input.legalEntityId}', '${input.counterpartyId}', '${input.grantId}',
                 '${input.principalId}', 'counterparty.cart.read', null, '${input.actorPrincipalId}',
                 '${randomUUID()}', 'Cart acceptance world')`,
            ),
          ),
        ),
    )
    .pipe(Effect.orDie);
});

/**
 * A Guest session Customer Context holds current, as its own issue Action records one (the price and availability Reads
 * verify it against that record): the storefront's workload is its actor.
 */
export const seedGuestSession = Effect.fn(function* seedGuestSession(
  accessCase: AccessAdminCase,
  input: {
    readonly legalEntityId: string;
    readonly storefrontAppId: string;
    readonly storefrontPrincipalId: string;
    readonly tenantId: string;
  },
) {
  const id = randomUUID();
  yield* accessCase.admin
    .unsafe(
      `insert into commerce_customer_context.guest_sessions
         (guest_session_id, tenant_id, legal_entity_id, storefront_app_id, issued_at, expires_at,
          action_invocation_id, actor_principal_id)
       values ('${id}', '${input.tenantId}', '${input.legalEntityId}', '${input.storefrontAppId}', now(),
               now() + interval '1 hour', gen_random_uuid(), '${input.storefrontPrincipalId}')`,
    )
    .pipe(Effect.orDie);
  return `ccc:guest-session:${id}`;
});

/**
 * The Commerce Quantity rule of the seller for the world's Market, in both Channels: an open envelope that applies to every
 * Selection, as an operator states it. Written through Customer Context's own `persist_commerce_quantity_rule_state`.
 */
export const seedCommerceQuantityRule = Effect.fn(function* seedCommerceQuantityRule(
  accessCase: AccessAdminCase,
  input: {
    readonly actorPrincipalId: string;
    /** Further Markets the same open envelope applies to (the state is written once, as one generation). */
    readonly additionalMarketIds?: readonly string[] | undefined;
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly tenantId: string;
    readonly unitId: string;
  },
) {
  const { actorPrincipalId, legalEntityId, marketId, tenantId, unitId } = input;
  const revision = (channelId: 'B2B' | 'B2C', commerceMarketId: string) => ({
    actionInvocationId: randomUUID(),
    actorPrincipalId,
    effectiveFrom,
    effectiveTo: null,
    field: 'COMMERCE_QUANTITY_RULE',
    idempotencyKey: `cart-world-quantity-${channelId}-${commerceMarketId}`,
    lifecycle: 'ACTIVE',
    reason: 'Cart acceptance world',
    revisionId: randomUUID(),
    scope: {
      channelId,
      commerceMarketId,
      kind: 'MARKET_CHANNEL_SELLER',
      sellingLegalEntityId: legalEntityId,
    },
    tenantId,
    value: {
      audience: 'SHARED',
      basis: {
        kind: 'PURCHASE_UNIT',
        unitRef: {
          moduleId: 'commerce.catalog',
          resourceId: unitId,
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        },
      },
      constraintMode: 'REPLACEABLE_ENVELOPE',
      envelope: { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' },
      kind: 'COMMERCE_QUANTITY_RULE',
      selector: { kind: 'ALL' },
    },
  });
  const payload = {
    completeness: {
      observedAt: effectiveFrom,
      ownerRevision: 'COMMERCE_QUANTITY_RULE:1',
      scope: {
        kind: 'EXACT_PREDICATE',
        predicateRef: 'commerce.customer-context.policy.commerce_quantity_rule.current',
      },
    },
    state: {
      commandReceipts: [{ fingerprint: 'generation-1', idempotencyKey: 'generation-1' }],
      field: 'COMMERCE_QUANTITY_RULE',
      generation: 1,
      lifecycleTransitions: [],
      revisions: [marketId, ...(input.additionalMarketIds ?? [])].flatMap((id) => [
        revision('B2C', id),
        revision('B2B', id),
      ]),
    },
  };
  yield* accessCase.admin
    .withTransaction(
      accessCase.admin
        .unsafe(
          `select set_config('ontos.tenant_id', '${tenantId}', true),
                  set_config('ontos.legal_entity_id', '${legalEntityId}', true)`,
        )
        .pipe(
          Effect.andThen(
            accessCase.admin.unsafe(
              `select * from commerce_customer_context.persist_commerce_quantity_rule_state(
                 '${tenantId}'::uuid, '${legalEntityId}'::uuid, 0::bigint, $1::jsonb)`,
              [JSON.stringify(payload)],
            ),
          ),
        ),
    )
    .pipe(Effect.orDie);
});
