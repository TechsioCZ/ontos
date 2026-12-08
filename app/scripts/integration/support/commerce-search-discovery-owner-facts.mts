import { constNull, constVoid } from 'effect/Function';
import { randomUUID } from 'node:crypto';

import {
  AccessWorkloadBindingIdSchema,
  makeAccessWorkloadBindingDrizzleStore,
} from '@app/core-runtime/access/enforcement';
import { PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { DATABASE_POOLS, makeCoreDatabase } from '@app/core-runtime/db/client';
import { stageScopeOf } from '@app/core-runtime/install/stage-context-bootstrap';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { Config, DateTime, Effect, Match, Option, Redacted, Schema } from 'effect';
import type { HttpApiGroup } from 'effect/http-api';
import { HttpApi, HttpApiSchema } from 'effect/http-api';
import { expect } from 'effect-rstest';

import {
  CreateApplicabilityBindingResultSchema,
  CreateRuleResultSchema,
} from '../../../verticals/assortment/shared/actions/policy-administration.ts';
import { CreateProductResultSchema } from '../../../verticals/catalog/shared/actions/create-product.ts';
import { CreateProductCategoryResultSchema } from '../../../verticals/catalog/shared/actions/create-product-category.ts';
import { ConfirmVariantCombinationResultSchema } from '../../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import { GovernVariantAxesResultSchema } from '../../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import { SetProductLocalizedFactsResultSchema } from '../../../verticals/catalog/shared/actions/set-product-localized-facts.ts';
import { UpdateProductResultSchema } from '../../../verticals/catalog/shared/actions/update-product.ts';
import {
  CreateMarketResultSchema,
  StorefrontAssociationResultSchema,
} from '../../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import type { makeNativeSearchIngress } from './commerce-search-storefront-oauth-native-hosts.mts';

import { WorkloadKeySchema } from '../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { GovernDiscoveryAuthorityResultSchema } from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { RequestSearchProjectionWorkResultSchema } from '../../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';

import { CreateProductCategoryActionApi } from '../../../verticals/catalog/shared/apis/create-product-category-action.ts';
import { CreateProductActionApi } from '../../../verticals/catalog/shared/apis/create-product-action.ts';
import { GovernVariantAxesActionApi } from '../../../verticals/catalog/shared/apis/govern-variant-axes-action.ts';
import { ConfirmVariantCombinationActionApi } from '../../../verticals/catalog/shared/apis/confirm-variant-combination-action.ts';
import { SetProductLocalizedFactsActionApi } from '../../../verticals/catalog/shared/apis/set-product-localized-facts-action.ts';
import { UpdateProductActionApi } from '../../../verticals/catalog/shared/apis/update-product-action.ts';
import { AssignSkuActionApi } from '../../../verticals/catalog/shared/apis/assign-sku-action.ts';
import { GovernDiscoveryAuthorityActionApi } from '../../../verticals/catalog/shared/apis/govern-discovery-authority-action.ts';
import { CreateRuleActionApi } from '../../../verticals/assortment/shared/apis/create-rule-action.ts';
import { CreateApplicabilityBindingActionApi } from '../../../verticals/assortment/shared/apis/create-applicability-binding-action.ts';
import { CreateMarketActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/create-market-action.ts';
import { AssociateStorefrontActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/associate-storefront-action.ts';
import { AssignSkuResultSchema } from '../../../verticals/catalog/shared/actions/assign-sku.ts';
import { lookupDiscoveryExpectedFacts } from './commerce-search-discovery-expected.mts';

type Ingress = Effect.Success<ReturnType<typeof makeNativeSearchIngress>>;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const declaredErrors = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) => {
  const schemas = new Map<number, readonly Schema.Top[]>();
  HttpApi.reflect(api, {
    onEndpoint: ({ errors }) => {
      for (const [status, contracts] of errors) {
        schemas.set(status, contracts);
      }
    },
    onGroup: constVoid,
  });
  return schemas;
};
const actionApis = {
  'assign-sku': declaredErrors(AssignSkuActionApi),
  'associate-storefront': declaredErrors(AssociateStorefrontActionApi),
  'confirm-variant-combination': declaredErrors(ConfirmVariantCombinationActionApi),
  'create-applicability-binding': declaredErrors(CreateApplicabilityBindingActionApi),
  'create-market': declaredErrors(CreateMarketActionApi),
  'create-product': declaredErrors(CreateProductActionApi),
  'create-product-category': declaredErrors(CreateProductCategoryActionApi),
  'create-rule': declaredErrors(CreateRuleActionApi),
  'govern-discovery-authority': declaredErrors(GovernDiscoveryAuthorityActionApi),
  'govern-variant-axes': declaredErrors(GovernVariantAxesActionApi),
  'set-product-localized-facts': declaredErrors(SetProductLocalizedFactsActionApi),
  'update-product': declaredErrors(UpdateProductActionApi),
};
const problemFields = Schema.Struct({ _tag: Schema.String, code: Schema.optionalKey(Schema.String) });
const decodeProblemFields = Schema.decodeUnknownOption(Schema.fromJsonString(problemFields));

export const decodeDiscoveryOwnerResponse = <A, I, RD, RE>(
  action: keyof typeof actionApis | 'request-search-projection-work',
  response: Response,
  schema: Schema.Codec<A, I, RD, RE>,
) =>
  Effect.gen(function* decodeResponse() {
    const failure = (category: string) =>
      new Error(`Discovery fixture ${action}: HTTP ${response.status} (${category})`);
    const text = yield* Effect.tryPromise(async () => await response.text()).pipe(
      Effect.mapError(() => failure('unreadable')),
    );
    if (response.ok) {
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema), { onExcessProperty: 'error' })(text).pipe(
        Effect.mapError(() => failure('invalid success body')),
      );
    }
    let category = 'unknown problem';
    const fields = decodeProblemFields(text);
    if (action !== 'request-search-projection-work' && Option.isSome(fields)) {
      const recognized = actionApis[action].get(response.status)?.some((error) => {
        const body = HttpApiSchema.isWithHeaders(error) ? error.schema : error;
        return Option.isSome(
          Schema.decodeUnknownOption(Schema.fromJsonString(Schema.toEncoded(body)), {
            onExcessProperty: 'error',
          })(text),
        );
      });
      if (recognized === true) {
        category = [fields.value._tag, fields.value.code].filter((part) => part !== undefined).join('/');
      }
    }
    return yield* Effect.fail(failure(category));
  });

const reason = 'Native Storefront Search acceptance fixture';
const evidenceRefs = ['fixture:catalog-merchant-source'];
const effectiveFrom = '2020-01-01T00:00:00.000Z';
const capabilityKeys = [
  'commerce.assortment.applicability-binding.create',
  'commerce.assortment.applicability-binding.customer-subject',
  'commerce.assortment.applicability-binding.policy-detail',
  'commerce.assortment.rule.create',
  'commerce.catalog.assortment-product-classification-v1.read',
  'commerce.catalog.assortment-product-current.read',
  'commerce.catalog.discovery-authority.govern',
  'commerce.catalog.product-category.create',
  'commerce.catalog.product-category-classification.read',
  'commerce.catalog.product-localized-facts.set',
  'commerce.catalog.product.create',
  'commerce.catalog.product.update',
  'commerce.catalog.sku.assign',
  'commerce.catalog.variant-axes.govern',
  'commerce.catalog.variant-combination.confirm',
  'commerce.market-catalog.market.create',
  'commerce.market-catalog.market-catalog.read',
  'commerce.market-catalog.storefront-association.create',
  'commerce.storefront-registry.current-storefront-application.read',
  'commerce.storefront-registry.storefront-application.read-current',
  'core.identity.system-workload-enrollment.change',
];

export const prepareDiscoveryOwnerFacts = Effect.fn('CommerceSearchDiscovery.ownerFacts')(
  function* prepareDiscoveryOwnerFacts(
    ingress: Ingress,
    fixture: { readonly id: string; readonly revision: number },
    scope: {
      readonly legalEntityId: string;
      readonly storefrontAppId: string;
      readonly tenantId: string;
    },
  ) {
    const facts = lookupDiscoveryExpectedFacts(fixture);
    if (facts === undefined) {
      return yield* Effect.fail(new Error('Unknown Discovery fixture revision'));
    }
    const { hiddenTitle, languageTag, permittedSku, permittedTitle } = facts.intent;
    const { legalEntityId, storefrontAppId, tenantId } = scope;
    const { compositionRevision, ownerOrigins, shell, staff } = ingress;
    yield* grantTestTenantRoleAccess({
      adminConnectionString: Redacted.make(ingress.database.admin.connectionString),
      holders: [{ capabilityKeys, principalId: staff.principalId }],
      legalEntityIds: [legalEntityId],
      spiceDb: yield* liveFixtureSpiceDb(
        yield* Config.all({
          SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
          SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
          SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
        }),
      ),
      tenantId,
    });
    const setupKey = yield* shell.issueFixtureSetupActorKey();
    yield* ingress.realm.admin`insert into core.principal_auth_bindings
      (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
      values (${tenantId}, ${staff.principalId}, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth',
        'api_key', ${setupKey.providerKeyId}, 'active')`;
    yield* setupKey.acknowledgeBinding;
    const session = yield* shell.fixtureHumanSession();
    const invoke = <A, I, RD, RE>(input: {
      readonly action: keyof typeof actionApis;
      readonly gateway: Parameters<typeof shell.issueFixtureSetupGateway>[0];
      readonly idempotencyKey?: string;
      readonly path: string;
      readonly payload: Schema.Json;
      readonly result: Schema.Codec<A, I, RD, RE>;
    }) =>
      Effect.gen(function* invokeActualOwner() {
        const origin = ownerOrigins.get(input.gateway.audience);
        if (origin === undefined) {
          return yield* Effect.die(new Error('Missing governed Action owner'));
        }
        const payloadJson = yield* encodeJson(input.payload);
        const authority = yield* shell.issueFixtureSetupGateway(input.gateway);
        const response = yield* Effect.tryPromise(
          async () =>
            await fetch(`${origin}${input.path}`, {
              body: payloadJson,
              headers: {
                authorization: `Bearer ${authority.token}`,
                'content-type': 'application/json',
                'idempotency-key': input.idempotencyKey ?? randomUUID(),
                'x-correlation-id': randomUUID(),
                'x-ontos-composition-revision': compositionRevision,
              },
              method: 'POST',
            }),
        );
        return yield* decodeDiscoveryOwnerResponse(input.action, response, input.result);
      });
    const catalog = <A, I, RD, RE>(
      action: keyof typeof actionApis,
      payload: Schema.Json,
      result: Schema.Codec<A, I, RD, RE>,
    ) =>
      invoke({
        action,
        gateway: { audience: 'catalog' },
        path: `/catalog-api/catalog/actions/${action}`,
        payload,
        result,
      });
    yield* catalog(
      'create-product-category',
      { name: 'Search acceptance category', reason },
      CreateProductCategoryResultSchema,
    );
    const product = (name: string) =>
      Effect.gen(function* publishActiveProduct() {
        const { product: draft } = yield* catalog('create-product', { name, reason }, CreateProductResultSchema);
        const { productRef } = draft;
        const [variant] = draft.variants;
        if (variant === undefined) {
          return yield* Effect.die(new Error('Catalog did not create its initial Variant'));
        }
        const axes = yield* catalog(
          'govern-variant-axes',
          {
            axes: [],
            classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
            expectedAxisRevision: 0,
            productRef,
            reason,
          },
          GovernVariantAxesResultSchema,
        );
        const confirmed = yield* catalog(
          'confirm-variant-combination',
          {
            evidenceRefs,
            expectedAxisRevision: axes.axisRevision,
            expectedVariantRevision: 1,
            productRef,
            reason,
            variantRef: variant.variantRef,
          },
          ConfirmVariantCombinationResultSchema,
        );
        yield* catalog(
          'set-product-localized-facts',
          {
            evidenceRefs,
            expectedRevision: 0,
            facts: { name },
            locale: languageTag,
            productRef,
            reason,
          },
          SetProductLocalizedFactsResultSchema,
        );
        const active = yield* catalog(
          'update-product',
          {
            expectedRevision: draft.revision,
            productRef,
            reason,
            targetLifecycle: 'ACTIVE',
          },
          UpdateProductResultSchema,
        );
        expect(active.product.lifecycle).toBe('ACTIVE');
        return { productRef, variantRef: confirmed.variant.variantRef };
      });
    const { productRef: permitted, variantRef: permittedVariant } = yield* product(permittedTitle);
    const { productRef: hidden } = yield* product(hiddenTitle);
    yield* catalog(
      'assign-sku',
      {
        code: permittedSku,
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId: permittedVariant.resourceId },
      },
      AssignSkuResultSchema,
    );
    yield* catalog(
      'govern-discovery-authority',
      {
        changes: [
          { field: 'SKU', use: 'LOOKUP' },
          { field: 'VARIANT_IDENTITY', use: 'DISPLAY' },
        ].map(({ field, use }) => ({
          decision: {
            effectiveFrom,
            revision: 1,
            state: 'GRANTED',
            target: {
              field,
              memberVariantId: permittedVariant.resourceId,
              resourceId: permittedVariant.resourceId,
              resourceType: permittedVariant.resourceType,
              scope: 'B2C_GUEST_DISCOVERY',
              tenantId,
            },
            use,
          },
          evidenceRefs,
          expectedRevision: 0,
          kind: 'FIELD_GRANT',
        })),
        reason,
      },
      GovernDiscoveryAuthorityResultSchema,
    );
    const sellingLegalEntityRef = {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    };
    const market = <A, I, RD, RE>(
      action: keyof typeof actionApis,
      payload: Schema.Json,
      result: Schema.Codec<A, I, RD, RE>,
    ) =>
      invoke({
        action,
        gateway: { audience: 'commerce-market-catalog', legalEntityId },
        path: `/commerce-market-catalog-api/commerce-market-catalog/actions/${action}`,
        payload,
        result,
      });
    const effectivePeriod = { startsAt: effectiveFrom };
    const created = yield* market(
      'create-market',
      {
        channels: ['B2C'],
        effectivePeriod,
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        lifecycle: 'ACTIVE',
        marketCode: 'SEARCH_ACCEPTANCE',
        marketId: randomUUID(),
        purpose: reason,
        reason,
        sellingLegalEntityRef,
        supportedLocales: [languageTag],
      },
      CreateMarketResultSchema,
    );
    yield* market(
      'associate-storefront',
      {
        associationId: randomUUID(),
        channel: 'B2C',
        effectivePeriod,
        expectedMarketDefinitionRevisionRef: created.definitionRevisionRef,
        marketRef: created.marketRef,
        provenance: { kind: 'CONFIGURATION_ACTION', reference: reason },
        reason,
        sellingLegalEntityRef,
        storefrontRef: { appId: storefrontAppId, tenantId },
      },
      StorefrontAssociationResultSchema,
    );

    const bindVisibility = (effect: 'ALLOW' | 'DENY', productRef: typeof permitted) =>
      Effect.gen(function* configureVisibility() {
        const createRule = invoke({
          action: 'create-rule',
          gateway: { audience: 'assortment' },
          idempotencyKey: randomUUID(),
          path: '/assortment-api/assortment/actions/create-rule',
          payload: {
            effect,
            provenanceRef: reason,
            purpose: 'VISIBILITY',
            reason,
            selector: { kind: 'PRODUCT', productRef },
            stableCode: `search-${effect.toLowerCase()}`,
          },
          result: CreateRuleResultSchema,
        });
        const rule = yield* createRule;
        if (effect === 'ALLOW') {
          const replay = yield* createRule;
          expect(replay).toEqual(rule);
        }
        yield* invoke({
          action: 'create-applicability-binding',
          gateway: { audience: 'assortment', legalEntityId },
          path: '/assortment-api/assortment/actions/create-applicability-binding',
          payload: {
            audience: { kind: 'SHARED' },
            commercialScope: {
              channelRef: {
                moduleId: 'commerce.channel',
                resourceId: 'B2C',
                resourceType: 'commerce.channel.channel',
                tenantId,
              },
              commerceMarketRef: created.marketRef,
              sellingLegalEntityRef,
              storefrontRef: {
                moduleId: 'commerce.storefront-registry',
                resourceId: storefrontAppId,
                resourceType: 'commerce.storefront-registry.storefront-application',
                tenantId,
              },
            },
            effectiveFrom,
            provenanceRef: reason,
            reason,
            ruleRevisionRef: rule.initialRuleRevisionRef,
          },
          result: CreateApplicabilityBindingResultSchema,
        });
      });
    yield* bindVisibility('ALLOW', permitted);
    yield* bindVisibility('DENY', hidden);
    const enrollment = { languageTag, marketId: created.marketRef.resourceId, storefrontAppId };
    return { enrollment, fixture, hidden, permitted, permittedVariant, session };
  },
);

/** A real Shell integration origin must carry the seller scope, not a fixture-human assertion. */
export const enrollDiscoveryProjection = Effect.fn('CommerceSearchDiscovery.enroll')(
  function* enrollDiscoveryProjection(
    ingress: Ingress,
    enrollment: { readonly languageTag: string; readonly marketId: string; readonly storefrontAppId: string },
    legalEntityId: string,
  ) {
    const audience = 'commerce-search';
    const origin = ingress.ownerOrigins.get(audience);
    if (origin === undefined) {
      return yield* Effect.fail(new Error('Missing native Commerce Search owner'));
    }
    const database = yield* makeCoreDatabase(ingress.database.admin, { ...DATABASE_POOLS.operator, maxConnections: 1 });
    const ownerScope = yield* stageScopeOf(ingress.staff);
    const answer = yield* ingress.shell.changeFixtureSystemWorkloadEnrollment({
      idempotencyKey: randomUUID(),
      payload: {
        _tag: 'ENROLL',
        moduleKey: 'commerce.search',
        reason,
        workloadKey: 'commerce.search.run-search-projection-work',
      },
    });
    const enrolledPrincipal = Match.value(answer).pipe(
      Match.tag('ENROLLED', 'ALREADY_ENROLLED', ({ principalId, principalStatus }) =>
        principalStatus === 'active' ? principalId : null,
      ),
      Match.tag('ENDED', 'NOT_ENROLLED', constNull),
      Match.exhaustive,
    );
    if (enrolledPrincipal === null) {
      return yield* Effect.fail(new Error('Discovery system workload enrollment was not active'));
    }
    const workloads = [
      'commerce.search.discovery-projection',
      'commerce.assortment.discovery-build-facts',
      'commerce.customer-context.discovery-build-facts',
    ] as const;
    const store = makeAccessWorkloadBindingDrizzleStore(database);
    yield* Effect.forEach(
      workloads,
      (workloadKey) =>
        Effect.gen(function* verifyWorkload() {
          const holders = yield* ingress.realm.admin<{ readonly kind: string; readonly principal_id: string }>`
        select p.kind, p.principal_id from core.access_workload_bindings b
        join core.principals p on p.tenant_id = b.tenant_id and p.principal_id = b.principal_id
        where b.tenant_id = ${ownerScope.tenantId} and b.workload_key = ${workloadKey}
          and b.status = 'active' and p.status = 'active'`;
          const systemHolders = holders.filter(({ kind }) => kind === 'system');
          if (systemHolders.length !== 1 || systemHolders[0]?.principal_id !== enrolledPrincipal) {
            yield* Effect.fail(new Error('Discovery workload does not have exactly one active system holder'));
          }
          if (!holders.some(({ principal_id }) => principal_id === ingress.integration.principalId)) {
            yield* store.registerBindings(ownerScope, {
              bindings: [
                {
                  bindingId: AccessWorkloadBindingIdSchema.make(randomUUID()),
                  createdAt: yield* DateTime.nowAsDate,
                  incarnation: AccessWorkloadBindingIdSchema.make(randomUUID()),
                  principalId: PrincipalIdSchema.make(ingress.integration.principalId),
                  tenantId: TenantIdSchema.make(ownerScope.tenantId),
                  workloadKey: WorkloadKeySchema.make(workloadKey),
                },
              ],
            });
          }
        }),
      { discard: true },
    );
    const { compositionRevision, legacyKey, shell } = ingress;
    const { token } = yield* issueApiKeyGatewayContext(
      { audience, compositionRevision, legalEntityId },
      {
        apiKey: legacyKey,
        baseUrl: `${shell.baseUrl}/shell-super-app-api`,
        requestCorrelation: randomUUID(),
      },
    );
    const body = yield* encodeJson({ ...enrollment, kind: 'ENROLL' });
    const requestId = randomUUID();
    const response = yield* Effect.tryPromise(
      async () =>
        await fetch(`${origin}/commerce-search-api/commerce-search/actions/request-search-projection-work`, {
          body,
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'idempotency-key': requestId,
            'x-correlation-id': randomUUID(),
            'x-ontos-composition-revision': compositionRevision,
          },
          method: 'POST',
        }),
    );
    const result = yield* decodeDiscoveryOwnerResponse(
      'request-search-projection-work',
      response,
      RequestSearchProjectionWorkResultSchema,
    );
    const [invocation] = yield* ingress.realm.admin<{ readonly principal_id: string }>`
      select principal_id from core.action_invocations
      where tenant_id = ${ownerScope.tenantId} and action_invocation_id = ${result.requestId}
        and status = 'succeeded'`;
    if (invocation?.principal_id !== ingress.integration.principalId) {
      return yield* Effect.fail(new Error('Discovery enrollment did not record the enrolled integration origin'));
    }
    return result;
  },
);
