import { randomUUID } from 'node:crypto';

import { DECISION_REASON_CODES } from '@app/core-runtime/access/decision/contract';
import { GatewayContextResponseSchema } from '@app/shared-contracts';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { Config, Effect, Redacted, Schema } from 'effect';
import { expect } from 'effect-rstest';

import {
  CreateApplicabilityBindingResultSchema,
  CreateRuleResultSchema,
} from '../../../verticals/assortment/shared/actions/policy-administration.ts';
import { CreateProductCategoryActionForbiddenProblemSchema } from '../../../verticals/catalog/shared/apis/create-product-category-action.ts';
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
import { RebuildProductTitleProjectionResultSchema } from '../../../verticals/commerce-search/shared/actions/rebuild-product-title-projection.ts';
import type { makeNativeSearchIngress } from './commerce-search-storefront-oauth-native-hosts.mts';

type Ingress = Effect.Success<ReturnType<typeof makeNativeSearchIngress>>;
const categoryCreatePath = '/catalog-api/catalog/actions/create-product-category';
const safeDenialReasons = new Set<string>([
  ...DECISION_REASON_CODES,
  'deny.actor_forbidden',
  'deny.actor_subject_invalid',
  'deny.actor_unbound',
  'deny.workload_unbound',
]);
const reason = 'Native Storefront Search acceptance fixture';
const evidenceRefs = ['fixture:catalog-merchant-source'];
const languageTag = 'cs';
const effectiveFrom = '2020-01-01T00:00:00.000Z';
const capabilityKeys = [
  'commerce.assortment.applicability-binding.create',
  'commerce.assortment.applicability-binding.customer-subject',
  'commerce.assortment.applicability-binding.policy-detail',
  'commerce.assortment.rule.create',
  'commerce.catalog.assortment-product-classification-v1.read',
  'commerce.catalog.product-category.create',
  'commerce.catalog.product-category-classification.read',
  'commerce.catalog.product-localized-facts.set',
  'commerce.catalog.product.create',
  'commerce.catalog.product.update',
  'commerce.catalog.variant-axes.govern',
  'commerce.catalog.variant-combination.confirm',
  'commerce.market-catalog.market.create',
  'commerce.market-catalog.storefront-association.create',
  'commerce.search.product-title-projection.rebuild',
  'commerce.storefront-registry.current-storefront-application.read',
];

const decodeResponse = <A, I, RD, RE>(response: Response, schema: Schema.Codec<A, I, RD, RE>) =>
  Effect.tryPromise(async () => await response.text()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
  );
const describeCategoryDenial = (response: Response) =>
  decodeResponse(response, CreateProductCategoryActionForbiddenProblemSchema).pipe(
    Effect.match({
      onFailure: () => ' (unrecognized forbidden response)',
      onSuccess: ({ code, reasons }) => {
        const safeReasons = (reasons ?? []).map((value) => (safeDenialReasons.has(value) ? value : '[redacted]'));
        return ` (${code}; reasons: ${safeReasons.join(', ') || 'none'})`;
      },
    }),
  );
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

export const prepareGovernedDiscovery = Effect.fn('CommerceSearchStorefrontOAuth.ownerActions')(
  function* prepareGovernedDiscovery(
    ingress: Ingress,
    scope: {
      readonly legalEntityId: string;
      readonly storefrontAppId: string;
      readonly tenantId: string;
    },
  ) {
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
    const session = yield* shell.fixtureHumanSession();
    const invoke = <A, I, RD, RE>(input: {
      readonly audience: string;
      readonly legalEntity?: true;
      readonly path: string;
      readonly payload: Schema.Json;
      readonly result: Schema.Codec<A, I, RD, RE>;
    }) =>
      Effect.gen(function* invokeActualOwner() {
        const origin = ownerOrigins.get(input.audience);
        if (origin === undefined) {
          return yield* Effect.die(new Error('Missing governed Action owner'));
        }
        const gatewayScope = { audience: input.audience, compositionRevision };
        const gatewayBody = input.legalEntity === true ? { ...gatewayScope, legalEntityId } : gatewayScope;
        const gatewayJson = yield* encodeJson(gatewayBody);
        const payloadJson = yield* encodeJson(input.payload);
        const gateway = yield* Effect.tryPromise(
          async () =>
            await fetch(`${shell.baseUrl}/shell-super-app-api/auth/gateway-context`, {
              body: gatewayJson,
              headers: {
                'content-type': 'application/json',
                cookie: Redacted.value(session.cookie),
                origin: session.origin,
              },
              method: 'POST',
            }),
        );
        expect(gateway.status, `${input.path} gateway status`).toBe(200);
        const authority = yield* decodeResponse(gateway, GatewayContextResponseSchema);
        const response = yield* Effect.tryPromise(
          async () =>
            await fetch(`${origin}${input.path}`, {
              body: payloadJson,
              headers: {
                authorization: `Bearer ${authority.token}`,
                'content-type': 'application/json',
                'idempotency-key': randomUUID(),
                'x-correlation-id': randomUUID(),
                'x-ontos-composition-revision': compositionRevision,
              },
              method: 'POST',
            }),
        );
        const denial =
          input.path === categoryCreatePath && response.status === 403 ? yield* describeCategoryDenial(response) : '';
        expect(response.ok, `${input.path} owner status ${response.status}${denial}`).toBe(true);
        return yield* decodeResponse(response, input.result);
      });
    const catalog = <A, I, RD, RE>(action: string, payload: Schema.Json, result: Schema.Codec<A, I, RD, RE>) =>
      invoke({ audience: 'catalog', path: `/catalog-api/catalog/actions/${action}`, payload, result });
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
        yield* catalog(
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
        return productRef;
      });
    const permittedTitle = 'Horní hrnek - viditelný';
    const hiddenTitle = 'Horní hrnek - skrytý';
    const permitted = yield* product(permittedTitle);
    const hidden = yield* product(hiddenTitle);
    const sellingLegalEntityRef = {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    };
    const market = <A, I, RD, RE>(action: string, payload: Schema.Json, result: Schema.Codec<A, I, RD, RE>) =>
      invoke({
        audience: 'commerce-market-catalog',
        legalEntity: true,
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
        const rule = yield* invoke({
          audience: 'assortment',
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
        yield* invoke({
          audience: 'assortment',
          legalEntity: true,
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
              sellingLegalEntityRef,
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
    const systemPrincipalId = randomUUID();
    const workload = 'commerce.search.product-title-projection';
    yield* ingress.realm
      .admin`insert into core.principals (tenant_id, principal_id, kind, status, display_name, system_workload_key)
      values (${tenantId}, ${systemPrincipalId}, 'system', 'active', 'Search projection builder', ${workload})`;
    yield* ingress.realm.admin`insert into core.access_workload_bindings
      (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
      values (${randomUUID()}, ${randomUUID()}, ${tenantId}, ${systemPrincipalId}, ${workload}, 'active')`;
    const rebuild = yield* invoke({
      audience: 'commerce-search',
      path: '/commerce-search-api/actions/rebuild-product-title-projection',
      payload: { languageTag },
      result: RebuildProductTitleProjectionResultSchema,
    });
    expect(rebuild.status).toBe('QUEUED');
    return { hidden, hiddenTitle, languageTag, permitted, permittedTitle, requestId: rebuild.requestId, session };
  },
);
