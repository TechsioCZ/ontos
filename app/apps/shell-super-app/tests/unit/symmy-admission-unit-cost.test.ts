import { createHash } from 'node:crypto';

import {
  buildApplicationCompositionCatalog,
  defineTenantModuleEntrypoint,
  LegalEntityContext,
  OperationalScopeResolver,
  OperationContextUnavailable,
  PrincipalResolver,
} from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { SymmyRouteContextRequestSchema } from '@app/symmy-integration/api/symmy-route-context';
import { SymmyGroupCustomerRowsSchema, SymmyStockRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { SourceStockPositionResolutionRequestSchema } from '@app/inventory/api/source-stock-position-resolution';
import { NodeCrypto } from '@effect/platform-node';
import {
  Context,
  Array as EffectArray,
  Clock,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Schema,
} from 'effect';
import { FetchHttpClient, HttpServerRequest } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { decodeJwt, exportJWK, generateKeyPair } from 'jose';

import { ApiKeyService } from '../../api/auth/api-key-service.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { GatewayNativeEvidenceLive } from '../../api/auth/gateway-native-evidence.service.ts';
import { GatewayNativeRoutePolicy } from '../../api/auth/gateway-native-route-policy.ts';
import { PlatformWorkloadKeyAdmission } from '../../api/auth/platform-workload-key-admission.ts';
import { StorefrontClientAdmission } from '../../api/auth/storefront-client/admission.ts';
import { admitSymmyIngress } from '../../api/index.ts';
import { ShellInstalledModuleCatalog } from '../../api/modules/installed-module-catalog.ts';
import { asSymmyAdmissionUnit, asSymmyBackgroundRun } from '../../api/symmy/admission-unit.ts';
import { SymmyClientIdempotencyKeySchema } from '../../api/symmy/contract.ts';
import { mapSymmyCustomersBatchRequest } from '../../api/symmy/customers-batch-public-contract.ts';
import { SymmyCustomersBatchRequestSchema } from '../../api/symmy/customers-batch-request-contract.ts';
import { makeSymmyGovernedDispatch } from '../../api/symmy/governed-dispatch.ts';
import {
  copySymmyProductsToMerchandise,
  makeSymmyCopyProcess,
  SymmyCopyProcess,
} from '../../api/symmy/merchandise-copy.ts';
import { symmyNativeRoutePolicy } from '../../api/symmy/native-evidence-policy.ts';
import { mapSymmyPriceListPricesBatchRequest } from '../../api/symmy/price-lists-prices-batch-public-contract.ts';
import { SymmyPriceListPricesBatchRequestSchema } from '../../api/symmy/price-lists-prices-batch-request-contract.ts';
import { mapSymmyProductsBatchRequest } from '../../api/symmy/products-batch-public-contract.ts';
import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import type { SymmyIngressDispatch } from '../../api/symmy/transport.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeShellTestAccessGate } from '../support/access-decision-double.ts';
import { capturingScopeGrantRegistrar, scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { makeApiKeyServiceDouble, makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';
import { enrolledModuleCredentials } from '../support/module-credential-enrolment.ts';
import { makeStorefrontClientAdmissionDouble } from '../support/storefront-client-admission-double.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '66666666-6666-4666-8666-666666666666';
const jobId = '77777777-7777-4777-8777-777777777777';
const principalId = '40000000-0000-4000-8000-000000000001';
const authBindingId = '10000000-0000-4000-8000-000000000001';
const apiKey = 'synthetic-symmy-unit-key';
const buildMarker = 'unit-cost-build';
/** What the owner names a key it holds a saved admission of by. */
const keyDigest = (key: string) => createHash('sha256').update(key).digest('hex');

const ref = (moduleId: string, kind: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${kind}`,
  tenantId,
});
const unitRef = ref('commerce.catalog', 'product-unit', '33333333-3333-4333-8333-333333333333');
const priceGroupRef = ref('pricing.price-group-catalog', 'price-group', '33333333-3333-4333-8333-333333333334');
const stockLocationRef = ref('commerce.inventory', 'stock-location', '55555555-5555-4555-8555-555555555555');
const inventorySource = {
  customerConfigurationId: 'configuration',
  externalScope: 'erp-stock',
  issuer: { backendId: 'erp-backend', backendKind: 'external_business_system' },
  locations: [{ locationKey: 'warehouse-1', stockLocationRef }],
  namespace: 'erp-items',
  policyRef: ref('commerce.inventory', 'source-provisioning-policy', '44444444-4444-4444-8444-444444444444'),
  unitRef,
};
const priceReadSourceSystem = { ownerModuleId: 'integration.symmy', sourceSystemRef: 'erp-prices' };

const operation = (moduleId: string, name: string) => ({
  entrypointKey: `${moduleId}.${name}`,
  moduleId,
  schemaVersion: '1',
});
const associationRead = operation('pricing.price-group-catalog', 'api.price-group-source-associations');
const stockRead = operation('commerce.inventory', 'api.source-stock-position-resolution');
const scheduleRead = operation('commerce.pricing', 'api.price-schedule');
const sourcePricesRead = operation('commerce.pricing', 'api.price-group-source-prices');
const profileRead = operation('commerce.customer-context', 'api.customer-profile-source');
const productPageRead = operation('commerce.catalog', 'api.catalog-source-product-page');
const shopImport = operation('demo.merchandise', 'import-source-catalog');
/** What each route enrolls, as the route-context owner answers it. */
const routeOperations = new Map([
  ['adminProducts', [productPageRead]],
  ['customerGroupCustomersBatch', [profileRead]],
  ['customersBatch', [operation('party.registry', 'create-party')]],
  ['inventoryStockBatch', [stockRead]],
  ['priceListPricesBatch', [associationRead]],
  ['priceLists', [associationRead, scheduleRead, sourcePricesRead]],
  ['priceListsBatchUpsert', [operation('pricing.price-group-catalog', 'create-price-group')]],
  ['productsBatch', [associationRead, shopImport]],
]);

const publishing = (appId: string, moduleId: string, reads: readonly string[], actions: readonly string[] = []) => {
  const contract = makeModuleContractFixture({ appId, buildMarker, moduleId });
  return {
    ...contract,
    manifest: {
      ...contract.manifest,
      publicSurface: {
        ...contract.manifest.publicSurface,
        actions: actions.map((actionKey) => ({
          accessWorkload: {
            reason: 'Exact integration admission',
            workloads: [
              moduleId === shopImport.moduleId ? `${moduleId}.symmy-catalog-import` : 'integration.symmy-admit',
            ],
          },
          actionKey,
          auditProfile: 'standard',
          entrypoint: defineTenantModuleEntrypoint({
            access: 'write',
            authorization: { kind: 'protected' },
            entrypointKey: actionKey,
            moduleKey: moduleId,
            role: 'action',
          }),
          idempotency: 'required',
          legalEntityScope: 'optional',
          owningModuleId: moduleId,
          schemaVersion: '1',
        })),
        api:
          reads.length === 0
            ? []
            : [{ key: `${moduleId}.api.unit`, operationKeys: reads.map((_, index) => `read${index}.execute`) }],
        operationContracts: reads.map((entrypointKey, index) => ({
          apiKey: `${moduleId}.api.unit`,
          entrypoint: defineTenantModuleEntrypoint({
            access: 'read',
            authorization: { kind: 'protected' },
            entrypointKey,
            moduleKey: moduleId,
            role: 'api',
          }),
          operationKey: `read${index}.execute`,
          schemaVersion: '1',
        })),
      },
    },
  };
};

const problem = (tag: string, status: number) =>
  Response.json(
    { _tag: tag, detail: 'Refused by the owner double.', status, title: 'Refused', type: 'about:blank' },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );
/** The parts of an owner request its double answers from. */
const OwnerRequestSchema = Schema.Struct({
  furtherRows: Schema.optionalKey(
    Schema.Array(Schema.Struct({ itemKey: SourceStockPositionResolutionRequestSchema.fields.itemKey })),
  ),
  itemKey: Schema.optionalKey(SourceStockPositionResolutionRequestSchema.fields.itemKey),
  limit: Schema.optionalKey(Schema.Number),
  offset: Schema.optionalKey(Schema.Number),
  replayIdempotencyKey: SymmyRouteContextRequestSchema.fields.replayIdempotencyKey,
  routeKey: Schema.optionalKey(SymmyRouteContextRequestSchema.fields.routeKey),
});
type OwnerRequest = typeof OwnerRequestSchema.Type;
const SignedReplaySchema = Schema.Struct({
  routeScope: Schema.optionalKey(Schema.Struct({ replayIdempotencyDigest: Schema.optionalKey(Schema.String) })),
});

const resolvedPosition = (itemKey: string) => {
  const suffix = itemKey.replaceAll(/\D/gu, '').padStart(12, '0');
  return {
    _tag: 'RESOLVED',
    policyRef: inventorySource.policyRef,
    positionRef: ref('commerce.inventory', 'stock-position', `88888888-8888-4888-8888-${suffix}`),
    stockItemRef: ref('commerce.inventory', 'stock-item', `99999999-9999-4999-8999-${suffix}`),
    stockLocationRef,
    unitRef,
  };
};
/** Inventory answers the first row and, beside it, every further row of the same read. */
const stockPositions = ({ furtherRows = [], itemKey }: OwnerRequest) =>
  Response.json({
    ...resolvedPosition(itemKey ?? ''),
    furtherResolutions: furtherRows.map((row) => resolvedPosition(row.itemKey)),
  });
const associationPage = ({ limit, offset }: OwnerRequest) =>
  Response.json({
    associations: [
      {
        priceGroupRef,
        sourceCorrelation: { issuer: 'erp', mappingVersion: 'v1', namespace: 'erp', recordKey: 'VO', routeId },
      },
    ],
    count: 1,
    limit,
    offset,
  });

/** The products Catalog holds of the route's source, each with one Variant. */
const SHOP_PRODUCTS = 9;
const catalogProducts = ({ offset = 0 }: OwnerRequest) => {
  const at = '2026-11-20T10:00:00.000Z';
  const source = { issuerId: 'erp', mappingRevision: 'v1', recordNamespace: 'erp', routeScope: routeId };
  const items = EffectArray.makeBy(SHOP_PRODUCTS, (index) => {
    const productRef = ref('commerce.catalog', 'product', `33333333-3333-4333-8333-00000000000${index}`);
    const variantId = `44444444-4444-4444-8444-00000000000${index}`;
    const variantRef = ref('commerce.catalog', 'variant', variantId);
    return {
      entityKind: 'PRODUCT',
      localizedDescriptions: [],
      localizedNames: [],
      originalActionInvocationId: `99999999-9999-4999-8999-00000000000${index}`,
      product: {
        catalogReady: true,
        createdAt: at,
        lifecycle: 'ACTIVE',
        name: `Product ${index}`,
        productRef,
        revision: 1,
        updatedAt: at,
        variants: [{ lifecycle: 'ACTIVE', productRef, variantId, variantRef }],
      },
      source: { ...source, recordId: `product:erpId:P-${index}` },
      variantId,
      variantSources: [
        { sku: `SKU-${index}`, source: { ...source, recordId: `variant:variantId:P-${index}-V` }, variantId },
      ],
    };
  });
  return Response.json({ count: SHOP_PRODUCTS, items: items.slice(offset) });
};

interface WorldState {
  /** The owner answers a saved key's route context only after the first stock position another unit read. */
  answerSavedKeysLate: boolean;
  /** The owner answers no route context before the test releases them. */
  holdRouteContexts: boolean;
  /** Core's reads of the verified key's principal answer only once this many of them wait at the same time. */
  identityReadsAtOnce: number;
  /** The products import route still names the shop's import. */
  importEnrolled: boolean;
  /** The API key the auth store holds is still accepted. */
  keyActive: boolean;
  /** When that key ends (epoch ms), or null when it has no end. */
  keyExpiresAt: number | null;
  /** Runs when the shop took a write. */
  onShopWrite: () => void;
  /** The routes no longer enrolled; a retired one is answered only for a key with a saved admission. */
  readonly retiredRoutes: Set<string>;
  /** The unit keys the admission owner holds a saved admission of. */
  readonly savedKeys: Set<string>;
  scopeUnavailable: boolean;
  /** Whether this route context stops in the middle of its body: its headers arrive, and nothing closes it. */
  stopsRouteContext: () => boolean;
  storefrontClient: boolean;
  /** The key's principal still holds its Symmy workload. */
  workloadActive: boolean;
}

const answerRouteContext = (
  state: WorldState,
  { replayIdempotencyKey: key, routeKey = 'productsBatch' }: OwnerRequest,
) => {
  const savedFirst = routeKey === 'inventoryStockBatch' || routeKey === 'customerGroupCustomersBatch';
  // A job route answers its enrollment for every key while it is enrolled; the others answer a saved key first.
  const retired = state.retiredRoutes.has(routeKey);
  const replayed = key !== undefined && state.savedKeys.has(key) && (savedFirst || retired) ? key : null;
  if (retired && replayed === null) {
    return problem('SymmyRouteContextForbiddenProblem', 403);
  }
  const enrolled = (routeOperations.get(routeKey) ?? []).filter((name) => state.importEnrolled || name !== shopImport);
  const route = {
    allowedOwnerOperations: replayed === null ? enrolled : [],
    issuerId: 'erp',
    legalEntityId,
    mappingVersion: 'v1',
    routeId,
    routeRevision: 'r1',
    sourceEntityKind: 'CUSTOMER',
    sourceMappingVersion: 'v1',
    sourceNamespace: 'erp',
    sourceRouteId: routeId,
    sourceRouteRevision: 'r1',
    tenantId,
  };
  if (replayed !== null) {
    return Response.json({ ...route, replayIdempotencyDigest: keyDigest(replayed) });
  }
  if (routeKey === 'inventoryStockBatch') {
    return Response.json({ ...route, inventorySource });
  }
  return Response.json(routeKey === 'priceLists' ? { ...route, priceReadSourceSystem } : route);
};
const answerOwner = (state: WorldState, name: string, request: OwnerRequest): Response =>
  Match.value(name).pipe(
    Match.when('admit-symmy-job', () => Response.json({ jobId, phase: 'admitted' })),
    Match.when('admit-symmy-sync', () => {
      const effectId = '99999999-9999-4999-8999-999999999999';
      const effects = [{ effectId, owner: 'commerce.inventory', status: 'accepted_change' }];
      return Response.json({ items: [{ effects, itemId: '99999999-9999-4999-8999-999999999998' }] });
    }),
    Match.when('catalog-source-product-page', () => catalogProducts(request)),
    Match.when('customer-profile-source', () => Response.json({ _tag: 'ABSENT' })),
    Match.when('import-source-catalog', () => {
      state.onShopWrite();
      return Response.json({
        entityIds: ['native'],
        revision: 1,
        sourceUpsert: { outcome: 'UPDATED', productId: 'native' },
      });
    }),
    Match.when('price-group-source-associations', () => associationPage(request)),
    Match.when('price-schedule', () => problem('PriceScheduleNotFoundProblem', 404)),
    Match.when('source-stock-position-resolution', () => stockPositions(request)),
    Match.when('symmy-route-context', () => answerRouteContext(state, request)),
    Match.orElse(() => problem('UnknownOperationProblem', 500)),
  );

const ingressRequest = (method: 'GET' | 'POST') =>
  HttpServerRequest.fromWeb(
    new Request('https://shell.test/api/symmy/v1/products', { headers: { 'x-api-key': apiKey }, method }),
  );

/**
 * The real Symmy ingress admission (`admitSymmyIngress`), issuer and route proof over counted doubles of what they
 * call: the auth and Core stores, and the owners behind the relay. The owners redeem every assertion once, as
 * `verifyAndRedeem` does, and answer 401 to a repeated one.
 */
const makeWorld = Effect.fn('SymmyUnitCostTest.world')(function* makeWorld() {
  const state: WorldState = {
    answerSavedKeysLate: false,
    holdRouteContexts: false,
    identityReadsAtOnce: 1,
    importEnrolled: true,
    keyActive: true,
    keyExpiresAt: null,
    onShopWrite: () => {},
    retiredRoutes: new Set(),
    savedKeys: new Set(),
    scopeUnavailable: false,
    stopsRouteContext: () => false,
    storefrontClient: false,
    workloadActive: true,
  };
  const calls: {
    readonly claims: ReturnType<typeof decodeJwt>;
    readonly operation: string;
    readonly routeKey: string | undefined;
  }[] = [];
  const redeemed = new Set<string>();
  /** The requests of the route contexts that stopped. */
  const stopped: AbortSignal[] = [];
  const counted = { companyChecks: 0, keyVerifications: 0, nativeTransactions: 0 };
  const firstStockRead = Promise.withResolvers<true>();
  const routesReleased = Promise.withResolvers<true>();
  const ownerFetch: typeof fetch = async (input, init) => {
    const incoming = new Request(input, init);
    const name = new URL(incoming.url).pathname.split('/').at(-1) ?? '';
    const claims = decodeJwt((incoming.headers.get('authorization') ?? '').slice('Bearer '.length));
    const nonce = claims.jti ?? '';
    if (redeemed.has(nonce)) {
      return problem('SymmyRouteContextAuthenticationProblem', 401);
    }
    redeemed.add(nonce);
    const request = Schema.decodeUnknownSync(OwnerRequestSchema)(await incoming.json());
    calls.push({ claims, operation: name, routeKey: request.routeKey });
    if (state.holdRouteContexts && name === 'symmy-route-context') {
      await routesReleased.promise;
    }
    if (name === 'source-stock-position-resolution') {
      firstStockRead.resolve(true);
    }
    if (state.answerSavedKeysLate && state.savedKeys.has(request.replayIdempotencyKey ?? '')) {
      await firstStockRead.promise;
    }
    const answer = answerOwner(state, name, request);
    if (name !== 'symmy-route-context' || !state.stopsRouteContext()) {
      return answer;
    }
    stopped.push(incoming.signal);
    const whole = await answer.text();
    const body = new ReadableStream({
      start: (reply) => reply.enqueue(new TextEncoder().encode(whole.slice(0, 10))),
    });
    return new Response(body, { headers: answer.headers });
  };

  const { privateKey } = yield* Effect.promise(() => generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }));
  const jwk = yield* Effect.promise(() => exportJWK(privateKey));
  const snapshot = yield* makeCompositionSnapshot([
    publishing(
      'symmy-integration',
      'integration.symmy',
      ['integration.symmy.api.symmy-sync-admission', 'integration.symmy.api.symmy-route-context'],
      ['integration.symmy.admit-symmy-job', 'integration.symmy.admit-symmy-sync'],
    ),
    publishing('catalog', productPageRead.moduleId, [productPageRead.entrypointKey]),
    publishing('commerce-customer-context', profileRead.moduleId, [profileRead.entrypointKey]),
    publishing('inventory', stockRead.moduleId, [stockRead.entrypointKey]),
    publishing('merchandise', shopImport.moduleId, [], [shopImport.entrypointKey]),
    publishing('price-group-catalog', associationRead.moduleId, [associationRead.entrypointKey]),
    publishing('pricing', scheduleRead.moduleId, [scheduleRead.entrypointKey, sourcePricesRead.entrypointKey]),
  ]);
  const { revision } = snapshot.composition;
  const installed = {
    ...(yield* buildApplicationCompositionCatalog(snapshot.composition)),
    composition: snapshot.composition,
  };
  const connection = testSqlConnection((statement) => {
    if (statement.includes('as "originalWorkloadKey"')) {
      counted.nativeTransactions += 1;
      return Effect.succeed([
        {
          bindingIncarnation: '90000000-0000-4000-8000-000000000002',
          originalWorkloadBindingIncarnation: '90000000-0000-4000-8000-000000000003',
          originalWorkloadKey: 'integration.symmy-admit',
          principalId: '90000000-0000-4000-8000-000000000001',
        },
      ]);
    }
    if (statement.includes('from core.principals p')) {
      counted.nativeTransactions += 1;
      return Effect.succeed(state.workloadActive ? [{ principal_id: principalId }] : []);
    }
    return Effect.succeed([]);
  });
  const database = Layer.effect(CoreDatabase, testCoreDatabase.pipe(Effect.map((executor) => ({ executor })))).pipe(
    Layer.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
  );
  const grants = capturingScopeGrantRegistrar();
  let nonces = 0;
  const issuer = makeGatewayIssuerLayer({
    currentTimeSeconds: Effect.succeed(1_700_000_000),
    generateJti: Effect.sync(() => {
      nonces += 1;
      return `60000000-0000-4000-8000-${String(nonces).padStart(12, '0')}`;
    }),
    loadAdmission: Effect.succeed({
      audiences: new Map(installed.contracts.map(({ deployment }) => [deployment.appId, deployment.buildMarker])),
      revision,
    }),
    loadConfig: Effect.succeed({
      issuer: 'https://shell.test',
      privateJwk: {
        alg: 'EdDSA',
        crv: 'Ed25519',
        d: jwk.d ?? '',
        kid: 'unit-cost',
        kty: 'OKP',
        use: 'sig',
        x: jwk.x ?? '',
      },
    }),
  }).pipe(Layer.provide(scopeGrantRegistrarLayer(grants.registrar)));
  const together = yield* Deferred.make<true>();
  let waiting = 0;
  const identityRead = Effect.suspend(() => {
    waiting += 1;
    return waiting >= state.identityReadsAtOnce ? Deferred.succeed(together, true) : Deferred.await(together);
  });
  const services = (yield* Layer.build(
    Layer.mergeAll(
      GatewayNativeEvidenceLive.pipe(Layer.provide(database)),
      issuer,
      NodeCrypto.layer,
      enrolledModuleCredentials([]),
    ),
  )).pipe(
    Context.add(GatewayNativeRoutePolicy, symmyNativeRoutePolicy),
    Context.add(LegalEntityContext, {
      listActiveForTenant: () => Effect.succeed([{ legalEntityId, legalName: 'Unit company' }]),
      validateSelection: () =>
        Effect.sync(() => {
          counted.companyChecks += 1;
          return { legalEntityId, legalName: 'Unit company' };
        }),
    }),
    Context.add(ShellInstalledModuleCatalog, { load: Effect.succeed(installed) }),
    Context.add(FetchHttpClient.Fetch, ownerFetch),
    Context.add(AccessDecisionGate, makeShellTestAccessGate()),
    Context.add(
      StorefrontClientAdmission,
      makeStorefrontClientAdmissionDouble({
        isStorefrontClient: () => identityRead.pipe(Effect.map(() => state.storefrontClient)),
      }),
    ),
    Context.add(OperationalScopeResolver, {
      resolve: (input) =>
        identityRead.pipe(
          Effect.andThen(
            state.scopeUnavailable
              ? Effect.fail(
                  new OperationContextUnavailable({ code: 'operation_context_unavailable', reason: 'Core is down' }),
                )
              : Effect.succeed({ ...input.principal, correlationId: input.correlationId }),
          ),
        ),
    }),
    Context.add(PlatformWorkloadKeyAdmission, { admit: () => Effect.asVoid(identityRead) }),
    Context.add(
      ApiKeyService,
      makeApiKeyServiceDouble({
        verify: () =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => {
              counted.keyVerifications += 1;
              return state.keyActive && (state.keyExpiresAt === null || state.keyExpiresAt > now)
                ? Effect.succeed({ expiresAt: state.keyExpiresAt, providerKeyId: 'unit-cost-key' })
                : Effect.fail({
                    _tag: 'ApiKeyCredentialInvalidError' as const,
                    code: 'api_key_invalid' as const,
                    reason: 'The key is revoked or has ended',
                  });
            }),
          ),
      }),
    ),
    Context.add(
      PrincipalResolver,
      makePrincipalResolverDouble({
        resolveBetterAuthApiKey: () =>
          Effect.succeed({
            authBindingId,
            displayName: 'Symmy caller',
            principalId,
            principalKind: 'integration',
            tenantId,
          }),
      }),
    ),
  );
  const reset = Effect.sync(() => {
    calls.length = 0;
    grants.inputs.length = 0;
    Object.assign(counted, { companyChecks: 0, keyVerifications: 0, nativeTransactions: 0 });
  });
  return {
    /** Admits the caller as the ingress does, then forgets that cost: it is paid once per HTTP request. */
    admit: (endpoint: string, method: 'GET' | 'POST' = 'POST') =>
      admitSymmyIngress(apiKey, ingressRequest(method), endpoint).pipe(
        Effect.tap(() => reset),
        Effect.provideService(HttpServerRequest.HttpServerRequest, ingressRequest(method)),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ONTOS_GATEWAY_MODULE_BINDINGS: '[]' }),
        ),
      ),
    calls,
    /** What the units cost since the caller was admitted. */
    context: services,
    cost: () => ({
      companyChecks: counted.companyChecks,
      httpRequests: calls.length,
      keyVerifications: counted.keyVerifications,
      mints: grants.inputs.length,
      nativeTransactions: counted.nativeTransactions,
    }),
    releaseRouteContexts: () => {
      routesReleased.resolve(true);
    },
    state,
    stopped,
  };
});

/** The transport admits the units of one request this many at a time. */
const UNIT_ADMISSION_CONCURRENCY = 6;
const UNITS = 12;
const STOCK_ROWS = 8;
const dispatch = makeSymmyGovernedDispatch(Effect.succeed('unit-cost-correlation'));
const requestKey = Schema.decodeUnknownSync(SymmyClientIdempotencyKeySchema)('unit-cost-request');
const unitKey = (index: number) => Schema.decodeUnknownSync(SymmyClientIdempotencyKeySchema)(`unit-${index}`);
const part = (index: number) => ({
  idempotencyKey: unitKey(index),
  requestPart: { bodyDigest: keyDigest('unit-cost-body'), index, of: UNITS, requestKey },
});
type Submitted = Parameters<SymmyIngressDispatch['submit']>[0]['request'];
type Applied = Parameters<SymmyIngressDispatch['apply']>[0]['request'];

const productsUnit = Effect.fn('SymmyUnitCostTest.products')(function* productsUnit(
  index: number,
  codes: readonly string[],
) {
  const prices = codes.map((priceGroupCode) => ({ amount: '10', currencyCode: 'CZK', priceGroupCode }));
  const products = yield* mapSymmyProductsBatchRequest(
    yield* Schema.decodeUnknownEffect(SymmyProductsBatchRequestSchema)({
      products: [
        {
          identifier: { type: 'erpId', value: `product-${index}` },
          lifecycle: 'ACTIVE',
          name: `Product ${index}`,
          variants: [{ identifier: { type: 'variantId', value: `variant-${index}` }, prices, sku: `sku-${index}` }],
        },
      ],
    }),
  );
  return { ...part(index), products, route: 'productsBatch' } satisfies Submitted;
});
const customersUnit = (index: number): Submitted => ({
  ...part(index),
  customers: mapSymmyCustomersBatchRequest(
    Schema.decodeUnknownSync(SymmyCustomersBatchRequestSchema)({
      customers: [{ businessName: 'Firma', customerId: `customer-${index}`, kind: 'ORGANIZATION' }],
    }),
  ),
  route: 'customersBatch',
});
const revise = (suffix: number) => ({
  amount: '30',
  currencyCode: 'CZK',
  expectedRevision: { revision: 1, revisionId: '44444444-4444-4444-8444-444444444444' },
  operation: 'REVISE',
  priceRef: {
    moduleId: 'commerce.pricing',
    resourceId: `33333333-3333-4333-8333-${String(suffix).padStart(12, '0')}`,
    resourceType: 'commerce.pricing.price',
    tenantId,
  },
});
const define = (suffix: number) => ({
  amount: '30',
  commercialScope: { channelId: 'B2B', marketId: 'cz-market' },
  currencyCode: 'CZK',
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  operation: 'DEFINE',
  productRef: { ...unitRef, resourceType: 'commerce.catalog.product' },
  unitBasis: { quantity: '1', unitRef },
  variantRef: {
    ...unitRef,
    resourceId: `33333333-3333-4333-8333-${String(suffix).padStart(12, '0')}`,
    resourceType: 'commerce.catalog.variant',
  },
});
const pricesUnit = (index: number, price: (suffix: number) => object, prices = 1): Submitted => ({
  ...part(index),
  priceBatch: mapSymmyPriceListPricesBatchRequest(
    Schema.decodeUnknownSync(SymmyPriceListPricesBatchRequestSchema)({
      priceGroupRef,
      prices: EffectArray.makeBy(prices, (row) => price(index * prices + row + 1)),
    }),
  ),
  route: 'priceListPricesBatch',
});
const stockUnit = (index: number, rows = STOCK_ROWS): Applied => ({
  idempotencyKey: unitKey(index),
  route: 'inventoryStockBatch',
  stock: Schema.decodeUnknownSync(SymmyStockRowsSchema)(
    EffectArray.makeBy(rows, (row) => ({
      businessObservedAt: '2026-01-01T10:00:00.000Z',
      itemKey: `item-${index * rows + row + 1}`,
      locationKey: 'warehouse-1',
      quantity: { amount: '10', unitRef },
      revision: '1',
      sourceReference: `item-${index * rows + row + 1}`,
    })),
  ),
});
const membershipUnit = (index: number): Submitted => ({
  ...part(index),
  code: 'wholesale',
  groupCustomers: Schema.decodeUnknownSync(SymmyGroupCustomerRowsSchema)([{ customerId: `customer-${index}` }]),
  route: 'customerGroupCustomersBatch',
});
type World = Effect.Success<ReturnType<typeof makeWorld>>;
/** Admits the units of one HTTP request as the transport does: under one admission, six at a time. */
const submitAll = (world: World, requests: readonly Submitted[]) =>
  Effect.gen(function* submitUnits() {
    const admission = yield* world.admit(requests[0]?.route ?? 'productsBatch');
    yield* Effect.forEach(requests, (request) => dispatch.submit({ admission, request }), {
      concurrency: UNIT_ADMISSION_CONCURRENCY,
    });
    return world.cost();
  }).pipe(Effect.provideContext(world.context));
const applyAll = (world: World, requests: readonly Applied[]) =>
  Effect.gen(function* applyUnits() {
    const admission = yield* world.admit('inventoryStockBatch');
    yield* Effect.forEach(requests, (request) => dispatch.apply({ admission, request }), {
      concurrency: UNIT_ADMISSION_CONCURRENCY,
    });
    return world.cost();
  }).pipe(Effect.provideContext(world.context));

const indexes = EffectArray.makeBy(UNITS, (index) => index);
const productUnits = (codes: readonly string[]) =>
  Effect.forEach(indexes, (index) => productsUnit(index, codes), { concurrency: 1 });

/**
 * The statements one verified key costs in the Shell's stores: the key, the module enrolment, the principal, its
 * storefront workload (with its scope), its platform workload (with its scope) and its operational scope.
 */
const SQL_PER_KEY_VERIFICATION = 8;
/** A native evidence transaction sets its scope and asks one question; a company check asks one. */
const SQL_PER_NATIVE_TRANSACTION = 2;
type Cost = ReturnType<World['cost']>;
const sqlStatements = (cost: Cost) =>
  cost.keyVerifications * SQL_PER_KEY_VERIFICATION +
  cost.nativeTransactions * SQL_PER_NATIVE_TRANSACTION +
  cost.companyChecks;

/** What EVERY unit cost at 3aab9a6290e, counted by this file against that commit. Each mint is one signature. */
const BEFORE_PER_UNIT = {
  customers: { companyChecks: 2, httpRequests: 2, keyVerifications: 2, mints: 2, nativeTransactions: 2 },
  priceDefine: { companyChecks: 4, httpRequests: 4, keyVerifications: 4, mints: 4, nativeTransactions: 5 },
  priceRevise: { companyChecks: 8, httpRequests: 7, keyVerifications: 8, mints: 8, nativeTransactions: 10 },
  products: { companyChecks: 2, httpRequests: 2, keyVerifications: 2, mints: 2, nativeTransactions: 2 },
  productsNamingOneList: { companyChecks: 4, httpRequests: 4, keyVerifications: 4, mints: 4, nativeTransactions: 5 },
  stockOf8Rows: { companyChecks: 18, httpRequests: 18, keyVerifications: 18, mints: 18, nativeTransactions: 26 },
} satisfies Record<string, Cost>;
/** What each further unit costs now, and what the first one pays once for all: proving the route with its owner. */
const AFTER_PER_UNIT = {
  customers: { companyChecks: 1, httpRequests: 1, keyVerifications: 1, mints: 1, nativeTransactions: 1 },
  priceDefine: { companyChecks: 2, httpRequests: 2, keyVerifications: 2, mints: 2, nativeTransactions: 3 },
  // A REVISE is read under the price list read route, which no admission checks again: every unit proves it itself.
  priceRevise: { companyChecks: 5, httpRequests: 4, keyVerifications: 4, mints: 5, nativeTransactions: 7 },
  products: { companyChecks: 1, httpRequests: 1, keyVerifications: 1, mints: 1, nativeTransactions: 1 },
  // The list a product names belongs to the route that creates lists: its proof is shared by the request, and every
  // unit still verifies the key and mints its own assertion for it.
  productsNamingOneList: { companyChecks: 3, httpRequests: 2, keyVerifications: 3, mints: 3, nativeTransactions: 4 },
  // The context of a stock key is its own, so every stock unit proves its route once, and Inventory resolves all of
  // its rows in one read: the route, the positions and the admission.
  stockOf8Rows: { companyChecks: 3, httpRequests: 3, keyVerifications: 2, mints: 3, nativeTransactions: 4 },
} satisfies Record<keyof typeof BEFORE_PER_UNIT, Cost>;
const ROUTE_PROOF: Cost = { companyChecks: 1, httpRequests: 1, keyVerifications: 0, mints: 1, nativeTransactions: 1 };
const requestCost = (unit: Cost, provenRoutes: number): Cost => ({
  companyChecks: unit.companyChecks * UNITS + ROUTE_PROOF.companyChecks * provenRoutes,
  httpRequests: unit.httpRequests * UNITS + ROUTE_PROOF.httpRequests * provenRoutes,
  keyVerifications: unit.keyVerifications * UNITS,
  mints: unit.mints * UNITS + ROUTE_PROOF.mints * provenRoutes,
  nativeTransactions: unit.nativeTransactions * UNITS + ROUTE_PROOF.nativeTransactions * provenRoutes,
});

it.effect('proves the route of a request once for its units and mints every unit its own assertions', () =>
  Effect.gen(function* unitCosts() {
    // The owners of this world redeem an assertion once, so none of these requests shares one.
    const counted = {
      customers: yield* submitAll(yield* makeWorld(), indexes.map(customersUnit)),
      priceDefine: yield* submitAll(
        yield* makeWorld(),
        indexes.map((index) => pricesUnit(index, define)),
      ),
      priceRevise: yield* submitAll(
        yield* makeWorld(),
        indexes.map((index) => pricesUnit(index, revise)),
      ),
      products: yield* submitAll(yield* makeWorld(), yield* productUnits([])),
      productsNamingOneList: yield* submitAll(yield* makeWorld(), yield* productUnits(['VO'])),
      stockOf8Rows: yield* applyAll(
        yield* makeWorld(),
        indexes.map((index) => stockUnit(index)),
      ),
    };
    expect(counted).toEqual({
      customers: requestCost(AFTER_PER_UNIT.customers, 1),
      priceDefine: requestCost(AFTER_PER_UNIT.priceDefine, 1),
      priceRevise: requestCost(AFTER_PER_UNIT.priceRevise, 1),
      products: requestCost(AFTER_PER_UNIT.products, 1),
      productsNamingOneList: requestCost(AFTER_PER_UNIT.productsNamingOneList, 2),
      stockOf8Rows: requestCost(AFTER_PER_UNIT.stockOf8Rows, 0),
    });
    // The SQL statements of one unit, before and after.
    expect(Object.entries(BEFORE_PER_UNIT).map(([name, before]) => [name, sqlStatements(before)])).toEqual([
      ['customers', 22],
      ['priceDefine', 46],
      ['priceRevise', 92],
      ['products', 22],
      ['productsNamingOneList', 46],
      ['stockOf8Rows', 214],
    ]);
    expect(Object.entries(AFTER_PER_UNIT).map(([name, after]) => [name, sqlStatements(after)])).toEqual([
      ['customers', 11],
      ['priceDefine', 24],
      ['priceRevise', 51],
      ['products', 11],
      ['productsNamingOneList', 35],
      ['stockOf8Rows', 27],
    ]);
  }),
);

it.effect('resolves every key of a retired route to its own saved admission, and refuses a key without one', () =>
  Effect.gen(function* retiredRoute() {
    const world = yield* makeWorld();
    world.state.retiredRoutes.add('customersBatch');
    for (const index of indexes) {
      world.state.savedKeys.add(unitKey(index));
    }
    const units = indexes.map(customersUnit);
    yield* submitAll(world, units);
    // No unit is admitted with the context, or the digest, of another unit's key.
    const digests = world.calls.flatMap(({ claims, operation: name }) =>
      name === 'admit-symmy-job'
        ? [Schema.decodeUnknownSync(SignedReplaySchema)(claims).routeScope?.replayIdempotencyDigest]
        : [],
    );
    expect(digests).toHaveLength(UNITS);
    expect(new Set(digests)).toEqual(new Set(indexes.map((index) => keyDigest(unitKey(index)))));
    expect(world.calls.filter(({ operation: name }) => name === 'symmy-route-context')).toHaveLength(UNITS);

    world.state.savedKeys.delete(unitKey(UNITS - 1));
    expect(yield* submitAll(world, units).pipe(Effect.flip)).toMatchObject({ status: 403 });
  }),
);

it.effect('admits the rest of a stock request whose first units an earlier attempt already admitted', () =>
  Effect.gen(function* partlyAdmittedStock() {
    const world = yield* makeWorld();
    world.state.savedKeys.add(unitKey(1));
    // The saved unit selects its context while the others read their rows: they keep reading under their own.
    world.state.answerSavedKeysLate = true;
    const rows = 32;
    yield* applyAll(
      world,
      indexes.map((index) => stockUnit(index, rows)),
    );
    const operations = world.calls.map(({ operation: name }) => name);
    expect(operations.filter((name) => name === 'admit-symmy-sync')).toHaveLength(UNITS);
    // The saved unit is answered from what it saved: it reads no position.
    // Every other unit reads all of its rows in one Inventory read.
    expect(operations.filter((name) => name === 'source-stock-position-resolution')).toHaveLength(UNITS - 1);
  }),
);

it.effect('issues every membership unit after the first its own assertion for the customers route', () =>
  Effect.gen(function* membershipUnits() {
    const world = yield* makeWorld();
    yield* submitAll(world, indexes.map(membershipUnit));
    expect(world.calls.filter(({ operation: name }) => name === 'admit-symmy-job')).toHaveLength(UNITS);
  }),
);

it.effect('verifies the key and its workload for every unit, however recently the route was proven', () =>
  Effect.gen(function* revokedBetweenUnits() {
    const world = yield* makeWorld();
    yield* Effect.gen(function* revoke() {
      const admission = yield* world.admit('customersBatch');
      yield* dispatch.submit({ admission, request: customersUnit(0) });
      world.state.workloadActive = false;
      expect(yield* dispatch.submit({ admission, request: customersUnit(1) }).pipe(Effect.flip)).toMatchObject({
        status: 403,
      });
      Object.assign(world.state, { keyActive: false, workloadActive: true });
      expect(yield* dispatch.submit({ admission, request: customersUnit(2) }).pipe(Effect.flip)).toMatchObject({
        status: 401,
      });
    }).pipe(Effect.provideContext(world.context));
    expect(world.calls.map(({ operation: name }) => name)).toEqual(['symmy-route-context', 'admit-symmy-job']);
  }),
);

it.effect('proves a route again after the budget of its request, and for every call outside a unit', () =>
  Effect.gen(function* provenRouteLifetime() {
    const world = yield* makeWorld();
    const proofs = () => world.calls.filter(({ operation: name }) => name === 'symmy-route-context').length;
    yield* Effect.gen(function* lifetimes() {
      const admission = yield* world.admit('productsBatch');
      const { acquireOwnerAssertion, acquireRouteAssertion } = admission;
      const read = acquireOwnerAssertion({ audience: 'price-group-catalog' });
      const select = acquireRouteAssertion({ routeKey: 'productsBatch' });
      yield* asSymmyAdmissionUnit(
        Effect.gen(function* oneUnit() {
          yield* select;
          yield* TestClock.adjust('29 seconds');
          yield* read;
          expect(proofs()).toBe(1);
          yield* TestClock.adjust('1 second');
          yield* read;
          expect(proofs()).toBe(2);
          // A company the proven route does not name is refused, not widened.
          expect(
            yield* acquireOwnerAssertion({ audience: 'price-group-catalog', legalEntityId }).pipe(Effect.flip),
          ).toMatchObject({ status: 403 });
        }),
      );
      // A unit starts with no selection, so it cannot read under the route another unit proved.
      expect(
        yield* asSymmyAdmissionUnit(acquireOwnerAssertion({ audience: 'inventory' })).pipe(Effect.flip),
      ).toMatchObject({ status: 403 });
      // Neither a call outside any unit nor a background copy, which keeps its own selection, reuses a proof.
      const threeCalls = select.pipe(Effect.andThen(read), Effect.andThen(read));
      for (const run of [threeCalls, asSymmyBackgroundRun(threeCalls)]) {
        const before = proofs();
        yield* run;
        expect(proofs()).toBe(before + 3);
      }
    }).pipe(Effect.provideContext(world.context));
  }),
);

/** The two mints of one products page: its route with the integration, then Catalog under that route. */
const readPage = (admission: Effect.Success<ReturnType<World['admit']>>) =>
  admission
    .acquireRouteAssertion({ routeKey: 'adminProducts' })
    .pipe(Effect.andThen(admission.acquireOwnerAssertion({ audience: 'catalog' })));

it.effect('verifies the key of a read request once, and again for every write and after five seconds', () =>
  Effect.gen(function* readRequestCaller() {
    const world = yield* makeWorld();
    const verifications = () => world.cost().keyVerifications;
    yield* Effect.gen(function* reads() {
      const read = yield* world.admit('adminProducts', 'GET');
      yield* readPage(read);
      expect(verifications()).toBe(0);
      // A storefront copy the read started writes under a write route: its key is verified for every call.
      yield* asSymmyBackgroundRun(read.acquireRouteAssertion({ routeKey: 'productsBatch' }));
      expect(verifications()).toBe(1);
      // The key is revoked: a write route refuses at once, the next request at its admission.
      world.state.keyActive = false;
      expect(yield* read.acquireRouteAssertion({ routeKey: 'productsBatch' }).pipe(Effect.flip)).toMatchObject({
        status: 401,
      });
      expect(yield* world.admit('adminProducts', 'GET').pipe(Effect.flip)).toMatchObject({ status: 401 });
      // The read request itself does not outlive five seconds on the caller it was admitted with.
      yield* TestClock.adjust('5 seconds');
      expect(yield* readPage(read).pipe(Effect.flip)).toMatchObject({ status: 401 });
      world.state.keyActive = true;
      const write = yield* world.admit('productsBatch');
      yield* readPage(write);
      expect(verifications()).toBe(2);
    }).pipe(Effect.provideContext(world.context));
  }),
);

/** What a mint answered: the status of its refusal, or that it was served. */
const outcomeOf = <A, E, R>(mint: Effect.Effect<A, E, R>) =>
  mint.pipe(Effect.match({ onFailure: (refusal) => refusal, onSuccess: () => 'served' as const }));

it.effect('refuses a revoked key at once in the background reads a read request left behind', () =>
  Effect.gen(function* backgroundReads() {
    const world = yield* makeWorld();
    yield* Effect.gen(function* reads() {
      const read = yield* world.admit('adminProducts', 'GET');
      yield* readPage(read);
      // The copy selected its read route while the key was active; the key is revoked before its next owner read.
      const ownerRead = yield* asSymmyBackgroundRun(
        Effect.gen(function* copyRead() {
          yield* read.acquireRouteAssertion({ routeKey: 'adminProducts' });
          world.state.keyActive = false;
          return yield* outcomeOf(read.acquireOwnerAssertion({ audience: 'catalog' }));
        }),
      );
      const routeRead = yield* asSymmyBackgroundRun(
        outcomeOf(read.acquireRouteAssertion({ routeKey: 'adminProducts' })),
      );
      // The copy's watch of its jobs asks the integration outside any unit, under the route the request selected.
      const jobRead = yield* outcomeOf(read.acquireOwnerAssertion({ audience: 'symmy-integration' }));
      expect({ jobRead, ownerRead, routeRead }).toMatchObject({
        jobRead: { status: 401 },
        ownerRead: { status: 401 },
        routeRead: { status: 401 },
      });
    }).pipe(Effect.provideContext(world.context));
  }),
);

/** The copy logs each refused call with its stack; the first one loads the source map of the bundle, for seconds. */
const LOGGING_TEST_MS = 60_000;

it.effect(
  'proves every shop write of a copy anew, and writes nothing more once its route or import is retired',
  () =>
    Effect.gen(function* retiredDuringCopy() {
      const copyIn = Effect.fn('SymmyUnitCostTest.copy')(function* copyIn(world: World) {
        const admission = yield* world.admit('productsBatch');
        const result = yield* copySymmyProductsToMerchandise(
          admission,
          new Set(EffectArray.makeBy(SHOP_PRODUCTS, (index) => `P-${index}`)),
        );
        const count = (matches: (call: (typeof world.calls)[number]) => boolean) => world.calls.filter(matches).length;
        return {
          proofs: count(({ routeKey }) => routeKey === 'productsBatch'),
          result,
          writes: count(({ operation: name }) => name === 'import-source-catalog'),
        };
      });
      const run = (world: World) =>
        copyIn(world).pipe(
          Effect.provideService(SymmyCopyProcess, makeSymmyCopyProcess()),
          Effect.provideContext(world.context),
        );
      const enrolled = yield* run(yield* makeWorld());
      expect(enrolled.result).toMatchObject({ outcomes: { UPDATED: SHOP_PRODUCTS } });
      expect(enrolled.writes).toBe(SHOP_PRODUCTS);
      expect(enrolled.proofs).toBeGreaterThanOrEqual(SHOP_PRODUCTS);
      // The operator acts right after the first write, with the clock standing still: every proof is still young.
      const retire = [
        (state: WorldState) => state.retiredRoutes.add('productsBatch'),
        (state: WorldState) => Object.assign(state, { importEnrolled: false }),
      ];
      for (const act of retire) {
        const world = yield* makeWorld();
        world.state.onShopWrite = () => {
          act(world.state);
        };
        const { proofs, result, writes } = yield* run(world);
        // Only the writes proved before the retirement, at most the four in flight, reach the shop.
        expect(writes).toBeLessThanOrEqual(4);
        expect(result).toMatchObject({ outcomes: { FAILED: SHOP_PRODUCTS - writes, UPDATED: writes } });
        expect(proofs).toBeGreaterThanOrEqual(SHOP_PRODUCTS);
      }
    }),
  LOGGING_TEST_MS,
);

it.effect(
  'ends a copy whose route proof stops in its reply without writing, and leaves the proofs of a request as they are',
  () =>
    Effect.gen(function* stoppedProof() {
      const world = yield* makeWorld();
      const writes = () => world.calls.filter(({ operation: name }) => name === 'import-source-catalog').length;
      const aborted = () => world.stopped.map((signal) => signal.aborted);
      yield* Effect.gen(function* copies() {
        const admission = yield* world.admit('productsBatch');
        const copy = copySymmyProductsToMerchandise(
          admission,
          new Set(EffectArray.makeBy(SHOP_PRODUCTS, (index) => `P-${index}`)),
        );
        /** Runs it while the proof numbered `last` stops, until just before the limit and then past it. */
        const across = Effect.fnUntraced(function* across<Result, Failure>(
          run: Effect.Effect<Result, Failure>,
          last: number,
        ) {
          let proofs = 0;
          world.stopped.length = 0;
          world.state.stopsRouteContext = () => {
            proofs += 1;
            return proofs === last;
          };
          const fiber = yield* run.pipe(Effect.exit, Effect.forkChild);
          yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => world.stopped.length === 1 }));
          yield* TestClock.adjust('29 seconds');
          const before = aborted();
          yield* TestClock.adjust('2 seconds');
          return { after: aborted(), before, fiber };
        });
        // The first proof of a copy: it reads and writes nothing.
        const first = yield* across(copy, 1);
        expect([first.before, first.after]).toEqual([[false], [true]]);
        expect(Exit.isFailure(yield* Fiber.join(first.fiber))).toBe(true);
        expect(world.calls.map(({ operation: name }) => name)).toEqual(['symmy-route-context']);
        // Any later one ends the same, also that of the write itself: no unproved write reaches the shop.
        world.state.stopsRouteContext = () => false;
        const before = world.calls.length;
        expect(yield* copy).toMatchObject({ outcomes: { UPDATED: SHOP_PRODUCTS } });
        const proofs = world.calls.slice(before).filter(({ operation: name }) => name === 'symmy-route-context').length;
        const written = writes();
        const last = yield* across(copy, proofs);
        expect([last.before, last.after]).toEqual([[false], [true]]);
        expect(yield* yield* Fiber.join(last.fiber)).toMatchObject({
          outcomes: { FAILED: 1, UPDATED: SHOP_PRODUCTS - 1 },
        });
        expect(writes()).toBe(written + SHOP_PRODUCTS - 1);
        // A request has the budget of its own: its proof is not ended by this limit.
        const own = yield* across(
          asSymmyAdmissionUnit(admission.acquireRouteAssertion({ routeKey: 'productsBatch' })),
          1,
        );
        expect([own.before, own.after]).toEqual([[false], [false]]);
        yield* Fiber.interrupt(own.fiber);
        expect(aborted()).toEqual([true]);
      }).pipe(Effect.provideService(SymmyCopyProcess, makeSymmyCopyProcess()), Effect.provideContext(world.context));
    }),
  LOGGING_TEST_MS,
);

it.effect('proves the price list read route once per price unit, so a retired one serves no later unit', () =>
  Effect.gen(function* borrowedReadRoute() {
    const world = yield* makeWorld();
    const proofsOf = (key: string) => world.calls.filter(({ routeKey }) => routeKey === key).length;
    yield* submitAll(
      world,
      indexes.map((index) => pricesUnit(index, revise, 3)),
    );
    expect(world.calls.filter(({ operation: name }) => name === 'price-schedule')).toHaveLength(3 * UNITS);
    expect(proofsOf('priceLists')).toBe(UNITS);
    yield* Effect.gen(function* retireBetweenUnits() {
      const admission = yield* world.admit('priceListPricesBatch');
      yield* dispatch.submit({ admission, request: pricesUnit(0, revise) });
      world.state.retiredRoutes.add('priceLists');
      expect(yield* dispatch.submit({ admission, request: pricesUnit(1, revise) }).pipe(Effect.flip)).toMatchObject({
        status: 403,
      });
    }).pipe(Effect.provideContext(world.context));
    expect(world.calls.filter(({ operation: name }) => name === 'price-schedule')).toHaveLength(1);
  }),
);

/** Submits two units at once and moves the clock while the owner still holds the route answer both wait for. */
const submitAcross = Effect.fn('SymmyUnitCostTest.submitAcross')(function* submitAcross(world: World, wait: number) {
  world.state.holdRouteContexts = true;
  const admission = yield* world.admit('customersBatch');
  const units = yield* Effect.forEach(
    [0, 1],
    (index) => dispatch.submit({ admission, request: customersUnit(index) }).pipe(Effect.result),
    { concurrency: 2 },
  ).pipe(Effect.forkChild);
  yield* Effect.yieldNow.pipe(
    Effect.repeat({ until: () => world.cost().keyVerifications === 2 && world.calls.length === 1 }),
  );
  yield* TestClock.adjust(wait);
  world.releaseRouteContexts();
  return yield* Fiber.join(units);
});

it.effect('mints nothing for a key that ended while its unit waited, and verifies that key only once', () =>
  Effect.gen(function* endedWhileWaiting() {
    const KEY_ENDS_AT = 10_000;
    const ended = { _tag: 'Failure', failure: { status: 401 } };
    const scenarios = [
      // One millisecond before its end the key still serves both units.
      { calls: ['symmy-route-context', 'admit-symmy-job', 'admit-symmy-job'], retired: false, wait: KEY_ENDS_AT - 1 },
      { calls: ['symmy-route-context'], retired: false, wait: KEY_ENDS_AT },
      // The second unit learns that it must ask for its own key: it asks nothing with a key that ended.
      { calls: ['symmy-route-context'], retired: true, wait: KEY_ENDS_AT },
    ];
    for (const { calls, retired, wait } of scenarios) {
      const world = yield* makeWorld();
      world.state.keyExpiresAt = (yield* Clock.currentTimeMillis) + KEY_ENDS_AT;
      if (retired) {
        world.state.retiredRoutes.add('customersBatch');
        world.state.savedKeys.add(unitKey(0)).add(unitKey(1));
      }
      const results = yield* submitAcross(world, wait).pipe(Effect.provideContext(world.context));
      expect(world.calls.map(({ operation: name }) => name)).toEqual(calls);
      expect(world.cost().keyVerifications).toBe(2);
      if (wait >= KEY_ENDS_AT) {
        expect(results).toMatchObject([ended, ended]);
      }
    }
  }),
);

it.effect('reads what a verified key may do at once and still refuses for the first reason', () =>
  Effect.gen(function* identityReads() {
    const world = yield* makeWorld();
    // Each read waits for the other two: one after another they would never answer.
    world.state.identityReadsAtOnce = 3;
    yield* world.admit('productsBatch').pipe(Effect.provideContext(world.context));
    Object.assign(world.state, { scopeUnavailable: true, storefrontClient: true });
    expect(yield* world.admit('productsBatch').pipe(Effect.provideContext(world.context), Effect.flip)).toMatchObject({
      status: 403,
    });
    world.state.storefrontClient = false;
    expect(yield* world.admit('productsBatch').pipe(Effect.provideContext(world.context), Effect.flip)).toMatchObject({
      status: 503,
    });
  }),
);
