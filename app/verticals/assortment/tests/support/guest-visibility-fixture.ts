import { randomUUID } from 'node:crypto';

import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { registerTestGatewayScopeGrant } from '@app/core-runtime/testing/gateway-scope-grant';
import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { Clock, DateTime, Effect, Option, Ref, Schema } from 'effect';

import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import type { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
  EndApplicabilityBindingPayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import {
  AssortmentCatalogSelectorSchema,
  AssortmentCommercialScopeSchema,
  AssortmentTrustedCommerceContextSchema,
  CatalogProductRefSchema,
} from '../../shared/domain/decision-contracts.ts';
import type { CatalogProductRef } from '../../shared/domain/decision-contracts.ts';
import {
  assortmentMeaningFingerprint,
  assortmentPolicyPersistenceForScope,
  bindingRef,
  ruleRevisionRef,
} from '../../src/services/policy-administration.service.ts';

const bindingStartedAt = '2020-01-01T00:00:00.000Z';
const catalogModule = 'commerce.catalog';
const productType = 'commerce.catalog.product';
const fixtureReason = 'Guest visibility fixture';

export interface GuestVisibilityDatabases {
  /** The administrative login, which writes policy as the owner's own persistence does. */
  readonly admin: TestDatabaseFromClient<typeof coreRelations>;
  /**
   * What a read under test needs besides its login: the administrative client seeds the Core identity a gateway scope
   * grant names, and the Shell issuer login registers that grant. Without it the fixture only writes policy.
   */
  readonly gateway?: {
    readonly admin: PgClient.PgClient;
    readonly issuer: PgClient.PgClient;
  };
  /** The Assortment request login, as the Assortment BFF connects: its scope comes only from a redeemed grant. */
  readonly runtime: TestDatabaseFromClient<typeof coreRelations>;
}

const gatewayAudience = 'assortment';

/** A registered gateway scope grant and the trusted scope that redeems it. */
interface SealedGrant {
  readonly expiresAtMillis: number;
  readonly scope: OperationalScope;
}
/** Re-register a grant this long before it expires, so no read under test outlives its scope. */
const grantRenewalMillis = 60_000;

type ScopedOperation<Value, Failure, Requirements> = (
  transaction: ScopedTransactionExecutor,
) => Effect.Effect<Value, Failure, Requirements>;

const installed = <Value, Failure, Requirements>(
  scope: OperationalScope,
  transaction: Parameters<typeof installOperationalScope>[0],
  operation: ScopedOperation<Value, Failure, Requirements>,
) => installOperationalScope(transaction, scope).pipe(Effect.flatMap(operation));

const transactionsOf =
  (database: GuestVisibilityDatabases['admin'], scope: OperationalScope) =>
  <Value, Failure, Requirements>(operation: ScopedOperation<Value, Failure, Requirements>) =>
    database.transaction((transaction) =>
      // A write a reader held back fails here instead of hanging the test that expects it to proceed.
      transaction
        .execute(sql`set local lock_timeout = '10s'`)
        .pipe(Effect.orDie, Effect.andThen(installed(scope, transaction, operation))),
    );

interface GuestRuleBinding {
  /** Stored Channel id; the canonical spelling is `B2C`. */
  readonly channel?: string;
  /** Binds the Rule to this one Counterparty instead of everyone. */
  readonly counterpartyId?: string;
  readonly effect: 'ALLOW' | 'DENY';
  readonly effectiveFrom?: string;
  /** A row stored before writes validated reference identities, in whatever spelling it was given. */
  readonly legacy?: boolean;
  readonly market?: string;
  /** The decision the Rule governs; VISIBILITY unless stated. */
  readonly purpose?: 'PURCHASE' | 'VISIBILITY';
  readonly selector?:
    | { readonly categoryId: string }
    | { readonly packageOptionId: string }
    | { readonly productId: string; readonly resourceType?: string }
    | { readonly variantId: string }
    | undefined;
  readonly storefront?: string;
}

/** Identities a composed proof already owns; each one left out is isolated and random. */
export interface GuestVisibilityIdentities {
  readonly legalEntityId?: string;
  readonly marketId?: string;
  readonly storefrontApplicationId?: string;
  readonly tenantId?: string;
}

/**
 * One isolated Tenant and Seller. Every read under test runs through `asRuntime`: as the Assortment request login, under
 * the scope a gateway scope grant for this Tenant, Seller and principal establishes in the database.
 */
export const guestVisibilityFixture = (
  databases: GuestVisibilityDatabases,
  identities: GuestVisibilityIdentities = {},
) => {
  const tenantId = identities.tenantId ?? randomUUID();
  const legalEntityId = identities.legalEntityId ?? randomUUID();
  const principalId = randomUUID();
  const scope = {
    authBindingId: randomUUID(),
    authContextRef: `better-auth-api-key:${randomUUID()}`,
    authMethod: 'api_key',
    correlationId: randomUUID(),
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: 'guest-shop',
  } satisfies OperationalScope;
  const marketId = identities.marketId ?? randomUUID();
  const storefrontApplicationId = identities.storefrontApplicationId ?? randomUUID();

  const asOwnerWriter = transactionsOf(databases.admin, scope);

  /** The Core identity a gateway scope grant names: an active Tenant, principal and Seller. */
  const seedCoreIdentity = (admin: PgClient.PgClient) =>
    Effect.all(
      [
        admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
          values (${tenantId}::uuid, ${`guest-visibility-${tenantId}`}, 'Guest visibility fixture', 'active', 'cs')
          on conflict do nothing`,
        admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
          values (${principalId}::uuid, ${tenantId}::uuid, 'human', 'Guest visibility fixture', 'active')
          on conflict do nothing`,
        admin`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${legalEntityId}::uuid, ${tenantId}::uuid, 'Guest visibility seller', 'CZ', ${legalEntityId}, 'active')
          on conflict do nothing`,
      ],
      { concurrency: 1, discard: true },
    );
  const grant = Ref.makeUnsafe(Option.none<SealedGrant>());
  const sealedScope = Effect.gen(function* sealedScope() {
    const { gateway } = databases;
    if (gateway === undefined) {
      return yield* Effect.die(new Error('A read under test needs the Assortment request login and its grant'));
    }
    const now = yield* Clock.currentTimeMillis;
    const current = yield* Ref.get(grant);
    if (Option.isSome(current) && current.value.expiresAtMillis - grantRenewalMillis > now) {
      return current.value.scope;
    }
    yield* seedCoreIdentity(gateway.admin);
    const registered = yield* registerTestGatewayScopeGrant(gateway.issuer, {
      audience: gatewayAudience,
      legalEntityId,
      principalId,
      tenantId,
    }).pipe(Effect.provide(NodeCrypto.layer));
    const trusted = trustVerifiedGatewayPrincipalContext(scope, 'c'.repeat(64), {
      assertion: registered.assertion,
      audience: gatewayAudience,
    });
    yield* Ref.set(grant, Option.some({ expiresAtMillis: registered.expiresAtEpochSeconds * 1000, scope: trusted }));
    return trusted;
  }).pipe(Effect.orDie);
  const asRuntime = <Value, Failure, Requirements>(operation: ScopedOperation<Value, Failure, Requirements>) =>
    sealedScope.pipe(Effect.flatMap((trusted) => transactionsOf(databases.runtime, trusted)(operation)));

  /** The request login under a grant without a Selling Legal Entity, as a Tenant-scoped read is installed. */
  const asTenantRuntime = <Value, Failure, Requirements>(operation: ScopedOperation<Value, Failure, Requirements>) =>
    Effect.gen(function* tenantScoped() {
      const { gateway } = databases;
      if (gateway === undefined) {
        return yield* Effect.die(new Error('A read under test needs the Assortment request login and its grant'));
      }
      yield* seedCoreIdentity(gateway.admin).pipe(Effect.orDie);
      const registered = yield* registerTestGatewayScopeGrant(gateway.issuer, {
        audience: gatewayAudience,
        principalId,
        tenantId,
      }).pipe(Effect.provide(NodeCrypto.layer), Effect.orDie);
      // A Tenant-scoped grant names neither a Seller nor the Storefront that is bound to one.
      const { legalEntityId: _seller, trustedStorefrontId: _storefront, ...tenantScope } = scope;
      const trusted = trustVerifiedGatewayPrincipalContext(tenantScope, 'c'.repeat(64), {
        assertion: registered.assertion,
        audience: gatewayAudience,
      });
      return yield* transactionsOf(databases.runtime, trusted)(operation);
    });

  const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
    moduleId,
    resourceId,
    resourceType,
    tenantId,
  });
  const productRef = (productId: string): CatalogProductRef =>
    Schema.decodeSync(CatalogProductRefSchema)(ref(catalogModule, productType, productId));
  const sellingLegalEntityRef = ref('core.identity', 'core.identity.legal-entity', legalEntityId);
  const marketRef = (id: string) => ref('commerce.market-catalog', 'commerce.market-catalog.market', id);
  const storefrontRef = (id: string) =>
    ref('commerce.storefront-registry', 'commerce.storefront-registry.storefront-application', id);
  const channelRef = (id: string) => ref('commerce.channel', 'commerce.channel.channel', id);

  const trustedContext = (operationTime: DateTime.Utc) =>
    Schema.decodeSync(AssortmentTrustedCommerceContextSchema)({
      channelRef: channelRef('B2C'),
      commerceMarketRef: marketRef(marketId),
      operationTime: DateTime.formatIso(operationTime),
      sellingLegalEntityRef,
      storefrontRef: storefrontRef(storefrontApplicationId),
      tenantId,
    });

  const selectorOf = (selector: GuestRuleBinding['selector']) => {
    if (selector === undefined) {
      return { kind: 'ALL' };
    }
    if ('categoryId' in selector) {
      return {
        categoryRef: ref(catalogModule, 'commerce.catalog.product-category', selector.categoryId),
        kind: 'CATEGORY',
      };
    }
    if ('variantId' in selector) {
      return { kind: 'VARIANT', variantRef: ref(catalogModule, 'commerce.catalog.variant', selector.variantId) };
    }
    if ('packageOptionId' in selector) {
      return {
        kind: 'PACKAGE_OPTION',
        packageOptionRef: ref(catalogModule, 'commerce.catalog.package-option', selector.packageOptionId),
      };
    }
    return {
      kind: 'PRODUCT',
      productRef: ref(catalogModule, selector.resourceType ?? productType, selector.productId),
    };
  };

  /** A Rule with its first Revision and one Current SHARED Binding. */
  const bind = Effect.fn('GuestVisibilityFixture.bind')(function* bind(binding: GuestRuleBinding) {
    const selector = Schema.decodeUnknownSync(AssortmentCatalogSelectorSchema)(selectorOf(binding.selector));
    const decodedRule = Schema.decodeUnknownSync(CreateRulePayloadSchema)({
      effect: binding.effect,
      provenanceRef: 'guest-visibility:rule',
      purpose: binding.purpose ?? 'VISIBILITY',
      reason: fixtureReason,
      selector: binding.legacy === true ? { kind: 'ALL' } : selector,
      stableCode: `guest.${randomUUID()}`,
    });
    const rule = binding.legacy === true ? { ...decodedRule, selector } : decodedRule;
    const created = yield* asOwnerWriter((transaction) =>
      assortmentPolicyPersistenceForScope(transaction, scope).createRule({
        ...rule,
        actionInvocationId: randomUUID(),
        actorPrincipalId: principalId,
        tenantId,
      }),
    );
    if (!('initialRuleRevisionId' in created)) {
      return yield* Effect.die(new Error('Expected a new Assortment Rule'));
    }
    const baseScope = { channelRef: channelRef(binding.channel ?? 'B2C'), sellingLegalEntityRef };
    const marketScope =
      binding.market === undefined ? baseScope : { ...baseScope, commerceMarketRef: marketRef(binding.market) };
    const commercialScope =
      binding.storefront === undefined
        ? marketScope
        : { ...marketScope, storefrontRef: storefrontRef(binding.storefront) };
    const decodedInput = Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
      audience:
        binding.counterpartyId === undefined
          ? { kind: 'SHARED' }
          : {
              kind: 'SUBJECT',
              subject: {
                counterpartyRef: ref('party.registry', 'party.registry.counterparty', binding.counterpartyId),
                kind: 'COUNTERPARTY',
              },
            },
      commercialScope:
        binding.legacy === true ? { channelRef: channelRef('B2C'), sellingLegalEntityRef } : commercialScope,
      effectiveFrom: binding.effectiveFrom ?? bindingStartedAt,
      provenanceRef: 'guest-visibility:binding',
      reason: fixtureReason,
      ruleRevisionRef: ruleRevisionRef(tenantId, created.initialRuleRevisionId, 1),
    });
    const input =
      binding.legacy === true
        ? {
            ...decodedInput,
            commercialScope: Schema.decodeUnknownSync(AssortmentCommercialScopeSchema)(commercialScope),
          }
        : decodedInput;
    const bound = yield* asOwnerWriter((transaction) =>
      assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
        ...input,
        actionInvocationId: randomUUID(),
        actorPrincipalId: principalId,
        legalEntityId,
        tenantId,
      }),
    );
    if (!('bindingId' in bound)) {
      return yield* Effect.die(new Error('Expected a new Assortment Binding'));
    }
    return {
      bindingId: bound.bindingId,
      /** Ends the Binding in the past, through the owner's own End command. */
      end: () => {
        const endedAt = '2020-02-01T00:00:00.000Z';
        const end = Schema.decodeUnknownSync(EndApplicabilityBindingPayloadSchema)({
          applicabilityBindingRef: bindingRef(tenantId, bound.bindingId),
          effectiveAt: endedAt,
          expectedBasisFingerprint: assortmentMeaningFingerprint({
            bindingKind: 'SHARED',
            channelResourceId: baseScope.channelRef.resourceId,
            customerGroupResourceId: null,
            effectiveFrom: bindingStartedAt,
            marketResourceId: binding.market ?? null,
            ruleRevisionId: created.initialRuleRevisionId,
            storefrontResourceId: binding.storefront ?? null,
            subjectKind: null,
            subjectResourceId: null,
          }),
          provenanceRef: 'guest-visibility:end',
          reason: fixtureReason,
        });
        return asOwnerWriter((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, scope).endBinding({
            ...end,
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            legalEntityId,
            tenantId,
          }),
        );
      },
    };
  });

  return {
    asRuntime,
    asTenantRuntime,
    bind,
    legalEntityId,
    marketId,
    productRef,
    scope,
    storefrontApplicationId,
    tenantId,
    trustedContext,
  };
};

export type GuestVisibilityFixture = ReturnType<typeof guestVisibilityFixture>;
