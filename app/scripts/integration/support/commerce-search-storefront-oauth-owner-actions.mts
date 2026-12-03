import { randomUUID } from 'node:crypto';

import { DECISION_REASON_CODES } from '@app/core-runtime/access/decision/contract';
import {
  AccessWorkloadBindingIdSchema,
  makeAccessWorkloadBindingDrizzleStore,
} from '@app/core-runtime/access/enforcement';
import { PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { stageScopeOf } from '@app/core-runtime/install/stage-context-bootstrap';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { RequestSchemaProblemSchema } from '@app/shared-contracts/problem-details';
import { Config, DateTime, Effect, Option, Redacted, Schema, SchemaAST } from 'effect';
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
import { RebuildProductTitleProjectionResultSchema } from '../../../verticals/commerce-search/shared/actions/rebuild-product-title-projection.ts';
import { CreateApplicabilityBindingActionApi } from '../../../verticals/assortment/shared/apis/create-applicability-binding-action.ts';
import { CreateRuleActionApi } from '../../../verticals/assortment/shared/apis/create-rule-action.ts';
import { ConfirmVariantCombinationActionApi } from '../../../verticals/catalog/shared/apis/confirm-variant-combination-action.ts';
import { CreateProductCategoryActionApi } from '../../../verticals/catalog/shared/apis/create-product-category-action.ts';
import { CreateProductActionApi } from '../../../verticals/catalog/shared/apis/create-product-action.ts';
import { GovernVariantAxesActionApi } from '../../../verticals/catalog/shared/apis/govern-variant-axes-action.ts';
import { SetProductLocalizedFactsActionApi } from '../../../verticals/catalog/shared/apis/set-product-localized-facts-action.ts';
import { UpdateProductActionApi } from '../../../verticals/catalog/shared/apis/update-product-action.ts';
import { AssociateStorefrontActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/associate-storefront-action.ts';
import { CreateMarketActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/create-market-action.ts';
import {
  RebuildProductTitleProjectionActionApi,
  RebuildProductTitleProjectionActionForbiddenProblemSchema,
} from '../../../verticals/commerce-search/shared/apis/rebuild-product-title-projection-action.ts';
import { rebuildProductTitleProjectionAction } from '../../../verticals/commerce-search/src/actions/rebuild-product-title-projection.action.ts';
import { productTitleProjectionWorkload } from '../../../verticals/commerce-search/src/workers/product-title-catalog-workload-calls.ts';
import type { makeNativeSearchIngress } from './commerce-search-storefront-oauth-native-hosts.mts';

type Ingress = Effect.Success<ReturnType<typeof makeNativeSearchIngress>>;
const ownerActionProblems = new Map<string, ReadonlySet<Schema.Top>>([
  [
    'create-applicability-binding',
    CreateApplicabilityBindingActionApi.groups.createApplicabilityBindingAction.endpoints.execute.error,
  ],
  ['create-rule', CreateRuleActionApi.groups.createRuleAction.endpoints.execute.error],
  [
    'confirm-variant-combination',
    ConfirmVariantCombinationActionApi.groups.confirmVariantCombinationAction.endpoints.execute.error,
  ],
  [
    'create-product-category',
    CreateProductCategoryActionApi.groups.createProductCategoryAction.endpoints.execute.error,
  ],
  ['create-product', CreateProductActionApi.groups.createProductAction.endpoints.execute.error],
  ['govern-variant-axes', GovernVariantAxesActionApi.groups.governVariantAxesAction.endpoints.execute.error],
  [
    'set-product-localized-facts',
    SetProductLocalizedFactsActionApi.groups.setProductLocalizedFactsAction.endpoints.execute.error,
  ],
  ['update-product', UpdateProductActionApi.groups.updateProductAction.endpoints.execute.error],
  ['associate-storefront', AssociateStorefrontActionApi.groups.associateStorefrontAction.endpoints.execute.error],
  ['create-market', CreateMarketActionApi.groups.createMarketAction.endpoints.execute.error],
  [
    'rebuild-product-title-projection',
    RebuildProductTitleProjectionActionApi.groups.rebuildProductTitleProjectionAction.endpoints.execute.error,
  ],
]);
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
  'commerce.catalog.assortment-product-current.read',
  'commerce.catalog.product-category.create',
  'commerce.catalog.product-category-classification.read',
  'commerce.catalog.product-localized-facts.set',
  'commerce.catalog.product.create',
  'commerce.catalog.product.update',
  'commerce.catalog.variant-axes.govern',
  'commerce.catalog.variant-combination.confirm',
  'commerce.market-catalog.market.create',
  'commerce.market-catalog.market-catalog.read',
  'commerce.market-catalog.storefront-association.create',
  'commerce.storefront-registry.current-storefront-application.read',
  'commerce.storefront-registry.storefront-application.read-current',
];

const decodeResponse = <A, I, RD, RE>(response: Response, schema: Schema.Codec<A, I, RD, RE>) =>
  Effect.tryPromise(async () => await response.text()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
  );
const ProblemSummarySchema = Schema.Struct({
  _tag: Schema.String,
  code: Schema.optionalKey(Schema.String),
  reasons: Schema.optionalKey(Schema.Array(Schema.String)),
  status: Schema.Number,
});

const isDeclaredLiteral = (ast: SchemaAST.AST, field: string, value: string): boolean => {
  const type = SchemaAST.isObjects(ast) ? ast.propertySignatures.find(({ name }) => name === field)?.type : undefined;
  if (type === undefined) {
    return false;
  }
  const members = SchemaAST.isUnion(type) ? type.types : [type];
  return members.some((member) => SchemaAST.isLiteral(member) && member.literal === value);
};

const summarizeProblem = (path: string, status: number, body: Schema.Json): string => {
  const schemas = ownerActionProblems.get(path.slice(path.lastIndexOf('/') + 1));
  for (const schema of [...(schemas ?? []), RequestSchemaProblemSchema]) {
    const decoded = Schema.decodeUnknownOption(Schema.make<Schema.Codec<unknown>>(schema.ast))(body);
    if (Option.isNone(decoded) || !Schema.is(ProblemSummarySchema)(decoded.value)) {
      continue;
    }
    const { _tag, code, reasons, status: declaredStatus } = decoded.value;
    if (declaredStatus === status && isDeclaredLiteral(schema.ast, '_tag', _tag)) {
      const safeCode = code !== undefined && isDeclaredLiteral(schema.ast, 'code', code) ? `; code: ${code}` : '';
      const safeReasons = [...new Set(reasons)].filter((reasonCode) => safeDenialReasons.has(reasonCode));
      const reasonSummary = safeReasons.length === 0 ? '' : `; reasons: ${safeReasons.join(', ')}`;
      return ` (${_tag}${safeCode}${reasonSummary})`;
    }
  }
  return ' (unrecognized Problem Details)';
};

const describeOwnerFailure = (path: string, response: Response) =>
  decodeResponse(response, Schema.Json).pipe(
    Effect.match({
      onFailure: () => ' (unrecognized Problem Details)',
      onSuccess: (body) => summarizeProblem(path, response.status, body),
    }),
  );
const describeAssortmentPersistence = (path: string, child: Effect.Effect<string>) =>
  child.pipe(
    Effect.map((output) => {
      const marker =
        /assortment-policy-db-failure action=(?:create-rule|create-applicability-binding) stage=(?:rule-replay|rule-revision-replay|rule-code|rule-insert|revision-insert|binding-replay|binding-rule-revision|binding-rule-lock|binding-rule-retirement|binding-insert) sqlstate=(?:[0-9A-Z]{5}|none)\b/gu;
      const action = path.slice(path.lastIndexOf('/') + 1);
      const latest = [...output.matchAll(marker)].findLast(([line]) => line.includes(` action=${action} stage=`))?.[0];
      return latest === undefined ? '' : ` (${latest})`;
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
    const setupKey = yield* shell.issueFixtureSetupActorKey();
    yield* ingress.realm.admin`insert into core.principal_auth_bindings
      (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
      values (${tenantId}, ${staff.principalId}, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth',
        'api_key', ${setupKey.providerKeyId}, 'active')`;
    yield* setupKey.acknowledgeBinding;
    const session = yield* shell.fixtureHumanSession();
    const invoke = <A, I, RD, RE>(input: {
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
        const problem = response.ok ? '' : yield* describeOwnerFailure(input.path, response);
        const assortmentDiagnostic = ingress.ownerDiagnostics.get('assortment');
        const persistence =
          response.status === 503 && input.gateway.audience === 'assortment' && assortmentDiagnostic !== undefined
            ? yield* describeAssortmentPersistence(input.path, assortmentDiagnostic)
            : '';
        expect(response.ok, `${input.path} owner status ${response.status}${problem}${persistence}`).toBe(true);
        return yield* decodeResponse(response, input.result);
      });
    const catalog = <A, I, RD, RE>(action: string, payload: Schema.Json, result: Schema.Codec<A, I, RD, RE>) =>
      invoke({ gateway: { audience: 'catalog' }, path: `/catalog-api/catalog/actions/${action}`, payload, result });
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
    const systemPrincipalId = randomUUID();
    const workload = productTitleProjectionWorkload;
    yield* ingress.realm
      .admin`insert into core.principals (tenant_id, principal_id, kind, status, display_name, system_workload_key)
      values (${tenantId}, ${systemPrincipalId}, 'system', 'active', 'Search projection builder', ${workload})`;
    yield* ingress.realm.admin`insert into core.access_workload_bindings
      (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
      values (${randomUUID()}, ${randomUUID()}, ${tenantId}, ${systemPrincipalId}, ${workload}, 'active')`;
    const rebuildPath =
      RebuildProductTitleProjectionActionApi.groups.rebuildProductTitleProjectionAction.endpoints.execute.path;
    const audience = 'commerce-search';
    const searchOrigin = ownerOrigins.get(audience);
    const [workloadKey] = rebuildProductTitleProjectionAction.descriptor.accessWorkload?.workloads ?? [];
    if (searchOrigin === undefined || workloadKey !== workload) {
      return yield* Effect.fail(new Error('Missing native Search workload contract'));
    }
    const payload = yield* encodeJson({ languageTag });
    const requestRebuild = (token: string) =>
      Effect.tryPromise(
        async () =>
          await fetch(`${searchOrigin}/commerce-search-api${rebuildPath}`, {
            body: payload,
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              'idempotency-key': randomUUID(),
              'x-correlation-id': randomUUID(),
              'x-ontos-composition-revision': compositionRevision,
            },
            method: 'POST',
          }),
      ).pipe(Effect.mapError(() => new Error('Search rebuild owner transport failed')));
    const assertDenied = (response: Response) =>
      Effect.gen(function* assertRebuildDenied() {
        expect(response.status).toBe(403);
        const problem = yield* decodeResponse(response, RebuildProductTitleProjectionActionForbiddenProblemSchema);
        expect(['action_permission_denied', 'product_title_projection_workload_required']).toContain(problem.code);
      });
    const human = yield* shell.issueFixtureSetupGateway({ audience });
    yield* assertDenied(yield* requestRebuild(human.token));

    const issuerOptions = { audience, compositionRevision };
    const integrationRebuild = () =>
      issueApiKeyGatewayContext(issuerOptions, {
        apiKey: ingress.legacyKey,
        baseUrl: `${shell.baseUrl}/shell-super-app-api`,
        requestCorrelation: randomUUID(),
      }).pipe(
        Effect.mapError(() => new Error('Shell did not issue the Search integration assertion')),
        Effect.flatMap(({ token }) => requestRebuild(token)),
      );
    yield* assertDenied(yield* integrationRebuild());

    const database = yield* makeCoreDatabase({
      ...ingress.database.admin,
      maxConnections: 1,
    });
    const store = makeAccessWorkloadBindingDrizzleStore(database);
    const ownerScope = yield* stageScopeOf(staff);
    const registerBinding = Effect.fn('CommerceSearchStorefrontOAuth.enrollRebuildIntegration')(
      function* enrollRebuildIntegration() {
        const bindingId = AccessWorkloadBindingIdSchema.make(randomUUID());
        yield* store
          .registerBindings(ownerScope, {
            bindings: [
              {
                bindingId,
                createdAt: yield* DateTime.nowAsDate,
                incarnation: AccessWorkloadBindingIdSchema.make(randomUUID()),
                principalId: PrincipalIdSchema.make(ingress.integration.principalId),
                tenantId: TenantIdSchema.make(ownerScope.tenantId),
                workloadKey,
              },
            ],
          })
          .pipe(Effect.mapError(() => new Error('Search integration enrollment failed')));
        return bindingId;
      },
    );
    const revoked = yield* registerBinding();
    yield* store
      .revokeBinding(ownerScope, { bindingId: revoked, revokedAt: yield* DateTime.nowAsDate })
      .pipe(Effect.mapError(() => new Error('Search integration enrollment revocation failed')));
    const [revokedBinding] = yield* ingress.realm.admin<{ readonly status: string }>`
      select status from core.access_workload_bindings
      where tenant_id = ${tenantId} and principal_id = ${ingress.integration.principalId}
        and workload_key = ${workloadKey} and binding_id = ${revoked}`;
    expect(revokedBinding?.status).toBe('revoked');
    yield* assertDenied(yield* integrationRebuild());
    const [before] = yield* ingress.realm.admin<{ readonly count: number }>`
      select count(*)::int as count from core.domain_events
      where tenant_id = ${tenantId} and event_type = 'commerce.search.product-title-projection-rebuild-requested.v1'`;
    expect(before?.count).toBe(0);
    yield* registerBinding();
    const response = yield* integrationRebuild();
    const problem = response.ok ? '' : yield* describeOwnerFailure(rebuildPath, response);
    expect(response.ok, `Search integration rebuild returned ${response.status}${problem}`).toBe(true);
    const rebuild = yield* decodeResponse(response, RebuildProductTitleProjectionResultSchema);
    const [invocation] = yield* ingress.realm.admin<{ readonly principal_id: string }>`
      select principal_id from core.action_invocations where tenant_id = ${tenantId}
        and action_invocation_id = ${rebuild.requestId} and status = 'succeeded'`;
    expect(invocation?.principal_id).toBe(ingress.integration.principalId);
    expect(rebuild.status).toBe('QUEUED');
    return { hidden, hiddenTitle, languageTag, permitted, permittedTitle, requestId: rebuild.requestId, session };
  },
);
