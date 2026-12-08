import {
  CreateNonHumanPrincipalPayloadSchema,
  IssueManagedApiKeyPayloadSchema,
  ManagedApiKeyIssueResponseSchema,
  ManagedApiKeyListPayloadSchema,
  ManagedApiKeyListResponseSchema,
  PrincipalMutationResponseSchema,
  RegisterIntegrationWorkloadsPayloadSchema,
  RegisterIntegrationWorkloadsResponseSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient, HttpClientResponse } from 'effect/http';

import { SkuLookupRequestSchema, SkuLookupResponseSchema } from '../../verticals/catalog/shared/apis/sku-lookup.ts';
import {
  VariantHistoryRequestSchema,
  VariantHistoryResponseSchema,
} from '../../verticals/catalog/shared/apis/variant-history.ts';
import {
  CreateCartDraftPayloadSchema,
  CreateCartDraftResultSchema,
} from '../../verticals/commerce-cart/shared/actions/create-cart-draft.ts';
import {
  InitializePopulationAuthorityPayloadSchema,
  InitializePopulationAuthorityResultSchema,
} from '../../verticals/commerce-cart/shared/actions/initialize-population-authority.ts';
import {
  TemplateRevisionListRequestSchema,
  TemplateRevisionListResponseSchema,
} from '../../verticals/communications/shared/apis/template-revision-list.ts';
import {
  PrepareTemplateRevisionPayloadSchema,
  PrepareTemplateRevisionResultSchema,
  TemplateScopeSchema,
} from '../../verticals/communications/shared/template-revision.ts';
import {
  portalAuthCopyPreparePayloads,
  portalAuthDefaultCopy,
} from '../../verticals/communications/src/domain/catalog/portal-auth-copy-draft.ts';
import {
  ConfigurePaymentMethodEnablementPayloadSchema,
  ConfigurePaymentMethodEnablementResultSchema,
} from '../../verticals/payment/shared/actions/configure-payment-method-enablement.ts';
import {
  ReadPromotionsRequestSchema,
  ReadPromotionsResponseSchema,
} from '../../verticals/promotion/shared/apis/read-promotions.ts';
import {
  CreatePromotionDraftPayloadSchema,
  CreatePromotionDraftResultSchema,
} from '../../verticals/promotion/shared/resources/promotion.ts';
import {
  ManageSymmyRoutesPayloadSchema,
  ManageSymmyRoutesResultSchema,
} from '../../verticals/symmy-integration/shared/actions/manage-symmy-routes.ts';
import {
  SymmyCompanyRoutesRequestSchema,
  SymmyCompanyRoutesResponseSchema,
} from '../../verticals/symmy-integration/shared/apis/symmy-company-routes.ts';
import { resetChildEnvironment, resetEnvironment } from '../siampark/reset-configuration.mts';
import { akrosDemoLegalEntityId, demoId, demoTenantId } from './fixture-ids.mts';
import { validateLocalFixtureTarget } from './local-demo-fixtures.mts';
import { localCommerceActionKey, localCommerceProducts } from './local-commerce-catalog-fixtures.mts';
import { localCommerceCoreAdmin, localCommerceOperator, openCommerceSession } from './local-commerce-flow-shell.mts';
import { connectSeedClient, DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

export const commerceFlowFixtureScope = { legalEntityId: akrosDemoLegalEntityId, tenantId: demoTenantId };
const catalogFixtureNamespace = 'local-commerce-catalog-v1';
const symmyIdentityNamespace = 'local-commerce-flow.symmy';
const reason = 'Local demo: Akros workshop fixtures v1';
const fail = (message: string) => new DemoSeedError({ reason: message });

export const promotionDraft = (marketId: string) =>
  Schema.decodeUnknownEffect(CreatePromotionDraftPayloadSchema)({
    meaning: {
      activation: 'AUTOMATIC',
      benefit: { kind: 'PERCENTAGE', percentage: '10' },
      displayName: 'Víkend v dílně – 10 % na košík',
      effectivePeriod: { from: '2027-01-15T00:00:00.000Z', to: '2027-01-18T00:00:00.000Z' },
      eligibility: {
        commercialScopes: [
          {
            channelId: 'B2C',
            marketId,
            sellingLegalEntityId: akrosDemoLegalEntityId,
          },
        ],
      },
      family: 'AUTOMATIC_CART',
      target: 'MERCHANDISE_CART',
    },
    promotionId: demoId('commerce.promotion.promotion', 'akros-workshop-weekend-v1'),
    reason,
  });

const seedPromotion = (client: SeedClient, marketId: string) =>
  Effect.gen(function* reconcilePromotion() {
    const payload = yield* promotionDraft(marketId);
    const read = client.call(
      'promotion',
      '/reads/read-promotions',
      ReadPromotionsRequestSchema,
      { promotionId: payload.promotionId },
      ReadPromotionsResponseSchema,
    );
    if ((yield* read).promotions.length === 0) {
      yield* client.call(
        'promotion',
        '/promotion/actions/create-promotion-draft',
        CreatePromotionDraftPayloadSchema,
        payload,
        CreatePromotionDraftResultSchema,
        true,
      );
    }
    const stored = (yield* read).promotions.find(({ promotionId }) => promotionId === payload.promotionId);
    if (stored?.status !== 'DRAFT' || stored.technicalVersion !== 1) {
      return yield* fail('Promotion fixture no longer matches the original draft; existing promotion was not changed.');
    }
    return stored.promotionId;
  });

const findTemplateDraft = (
  client: SeedClient,
  payload: typeof PrepareTemplateRevisionPayloadSchema.Type,
  digest: string,
) =>
  Effect.gen(function* findDraft() {
    const { language, messageType } = payload;
    let cursor: typeof TemplateRevisionListRequestSchema.Type.cursor;
    do {
      const page = yield* client.call(
        'communications',
        '/reads/template-revision-list',
        TemplateRevisionListRequestSchema,
        cursor === undefined ? { language, messageType } : { cursor, language, messageType },
        TemplateRevisionListResponseSchema,
      );
      const match = page.items.find(
        ({ contentDigest, preparedReason }) => contentDigest === digest && preparedReason === reason,
      );
      if (match !== undefined) {
        if (match.lifecycleState !== 'draft') {
          return yield* fail('Communications fixture is no longer a draft; existing revision was not changed.');
        }
        return match.revisionId;
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return null;
  });

const seedTemplate = (client: SeedClient, payload: typeof PrepareTemplateRevisionPayloadSchema.Type) =>
  Effect.gen(function* reconcileTemplate() {
    const copy = portalAuthDefaultCopy.find(
      ({ language, messageType }) => language === payload.language && messageType === payload.messageType,
    );
    if (copy === undefined) {
      return yield* fail('Canonical verification template copy is missing.');
    }
    const read = findTemplateDraft(client, payload, copy.contentDigest);
    const existing = yield* read;
    if (existing !== null) {
      return existing;
    }
    const created = yield* client.call(
      'communications',
      '/communications/actions/prepare-template-revision',
      PrepareTemplateRevisionPayloadSchema,
      payload,
      PrepareTemplateRevisionResultSchema,
      true,
    );
    if ((yield* read) !== created.revisionId) {
      return yield* fail('Communications draft readback does not match the Action result.');
    }
    return created.revisionId;
  });

const seedTemplates = (client: SeedClient) =>
  Effect.gen(function* reconcileTemplates() {
    const scope = yield* Schema.decodeUnknownEffect(TemplateScopeSchema)({
      kind: 'legal-entity',
      legalEntityId: akrosDemoLegalEntityId,
    });
    const payloads = yield* portalAuthCopyPreparePayloads({ reason, scope });
    return yield* Effect.forEach(
      payloads.filter(({ messageType }) => messageType.endsWith('.verify-email-message')),
      (payload) => seedTemplate(client, payload),
    );
  });

type ShellSession = Effect.Success<ReturnType<typeof openCommerceSession>>;
type CartEntry = (typeof CreateCartDraftPayloadSchema.Encoded.entries)[number];

const catalogModule = 'commerce.catalog';
const readCatalogSelection = (client: SeedClient, operator: ShellSession, composition: URL, sku: string) =>
  Effect.gen(function* observeCatalogSelection() {
    const request = yield* Schema.decodeUnknownEffect(SkuLookupRequestSchema)({ code: sku });
    const lookup = yield* client.call(
      'catalog',
      '/reads/sku-lookup',
      SkuLookupRequestSchema,
      request,
      SkuLookupResponseSchema,
    );
    if (
      !('target' in lookup) ||
      lookup.state !== 'CURRENT' ||
      lookup.target.kind !== 'VARIANT' ||
      lookup.target.tenantId !== demoTenantId ||
      lookup.target.variantId !== demoId(catalogFixtureNamespace, `variant:${sku}`)
    ) {
      return yield* fail(`Catalog fixture ${sku} is not current. Run local-commerce-catalog-fixtures first.`);
    }
    const historyRequest = yield* Schema.decodeUnknownEffect(VariantHistoryRequestSchema)({
      reference: {
        resourceRef: {
          moduleId: catalogModule,
          resourceId: lookup.target.variantId,
          resourceType: 'commerce.catalog.variant',
          tenantId: demoTenantId,
        },
        revision: 1,
      },
    });
    const history = yield* operator.tenantCall(
      'catalog',
      '/reads/variant-history',
      VariantHistoryRequestSchema,
      historyRequest,
      VariantHistoryResponseSchema,
      composition,
    );
    return {
      productRef: {
        moduleId: catalogModule,
        resourceId: history.productId,
        resourceType: 'commerce.catalog.product',
        tenantId: demoTenantId,
      },
      variantRef: history.reference.resourceRef,
    } satisfies CartEntry['selection'];
  });

export const cartFixturePayload = (
  catalog: { readonly products: readonly Pick<CartEntry['selection'], 'productRef' | 'variantRef'>[] },
  unitRef: (typeof CreateCartDraftPayloadSchema.Encoded.entries)[number]['quantity']['unitRef'],
) =>
  Schema.decodeUnknownEffect(
    CreateCartDraftPayloadSchema.check(Schema.makeFilter(({ entries }) => entries.length > 0)),
  )({
    entries: catalog.products.map(({ productRef, variantRef }) => ({
      kind: 'ADD',
      quantity: { amount: '1', unitRef },
      selection: { productRef, variantRef },
    })),
  });

const initializeCart = (operator: ShellSession, composition: URL) =>
  Effect.gen(function* initializePopulation() {
    const authority = yield* operator.tenantCall(
      'commerce-cart',
      '/commerce-cart/actions/initialize-population-authority',
      InitializePopulationAuthorityPayloadSchema,
      {},
      InitializePopulationAuthorityResultSchema,
      composition,
      demoId('local-commerce-flow.tenant-cart', 'initialize-population-authority'),
    );
    if (authority.tenantId !== demoTenantId) {
      return yield* fail('Cart population authority returned a different tenant.');
    }
    return yield* Effect.void;
  });

const seedCart = (client: SeedClient, cart: typeof CreateCartDraftPayloadSchema.Type) =>
  Effect.gen(function* populateCart() {
    const { cart: stored } = yield* client.call(
      'commerce-cart',
      '/commerce-cart/actions/create-cart-draft',
      CreateCartDraftPayloadSchema,
      cart,
      CreateCartDraftResultSchema,
      true,
    );
    if (
      stored.status !== 'OPEN' ||
      stored.legalEntityId !== akrosDemoLegalEntityId ||
      stored.cartRef.tenantId !== demoTenantId ||
      stored.entries.length !== cart.entries.length ||
      !cart.entries.every(({ quantity, selection }) =>
        stored.entries.some(
          (entry) =>
            entry.selection.variantRef?.resourceId === selection.variantRef?.resourceId &&
            entry.selection.productRef.resourceId === selection.productRef.resourceId &&
            entry.quantity.amount === quantity.amount &&
            entry.quantity.unitRef.resourceId === quantity.unitRef.resourceId,
        ),
      )
    ) {
      return yield* fail('Cart owner did not return the expected Akros draft with both real fixture selections.');
    }
    return stored.cartRef.resourceId;
  });

const seedPayment = (client: SeedClient, customerConfigurationId: string) =>
  Effect.gen(function* configureDeferredInvoice() {
    const payment = yield* Schema.decodeUnknownEffect(ConfigurePaymentMethodEnablementPayloadSchema)({
      customerConfigurationId,
      enabled: true,
      method: 'DEFERRED_INVOICE',
      reason,
    });
    const result = yield* client.call(
      'payment',
      '/payment/actions/configure-payment-method-enablement',
      ConfigurePaymentMethodEnablementPayloadSchema,
      payment,
      ConfigurePaymentMethodEnablementResultSchema,
      true,
    );
    if (
      !result.enabled ||
      result.method !== payment.method ||
      result.customerConfigurationId !== payment.customerConfigurationId
    ) {
      return yield* fail('Payment owner did not return the requested offline enablement.');
    }
    return result.customerConfigurationId;
  });

const ensureSymmyKey = (
  admin: ShellSession,
  principalId: typeof PrincipalMutationResponseSchema.Type.principalId & string,
) =>
  Effect.gen(function* ensureManagedKey() {
    let offset = 0;
    for (;;) {
      const page = yield* admin
        .post('/auth/identity/api-keys/managed/list', ManagedApiKeyListPayloadSchema, {
          limit: 100,
          offset,
          scope: 'tenant-managed',
        })
        .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(ManagedApiKeyListResponseSchema)));
      const principal = page.items.find((item) => item.principalId === principalId);
      if (principal !== undefined) {
        if (principal.principalStatus !== 'active' || principal.integrationKind !== 'symmy') {
          return yield* fail('Symmy fixture principal is not an active Symmy integration.');
        }
        if (principal.key !== null) {
          if (!principal.key.enabled || principal.key.bindingStatus !== 'active') {
            return yield* fail('Symmy fixture key was disabled; not replacing admin-managed state.');
          }
          return yield* Effect.void;
        }
        break;
      }
      if (page.nextOffset === null) {
        return yield* fail('Core managed-key list did not show the newly created Symmy integration.');
      }
      offset = page.nextOffset;
    }
    // Route enrollment verifies an active binding. The one-time local secret is neither persisted nor used by the seed.
    const issued = yield* admin
      .post(
        '/auth/identity/api-keys/managed',
        IssueManagedApiKeyPayloadSchema,
        { name: 'Local Akros Symmy reader', principalId, scope: 'tenant-managed' },
        demoId(symmyIdentityNamespace, `key:${principalId}`),
      )
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(ManagedApiKeyIssueResponseSchema)));
    if (!issued.enabled) {
      return yield* fail('Core did not enable the local Symmy API-key binding.');
    }
    return yield* Effect.void;
  });

const seedSymmy = (client: SeedClient, admin: ShellSession) =>
  Effect.gen(function* enrollSymmyReadRoute() {
    const { principalId } = yield* admin
      .post(
        '/auth/identity/principals',
        CreateNonHumanPrincipalPayloadSchema,
        { displayName: 'Local demo — Akros Symmy reader', integrationKind: 'symmy', kind: 'integration' },
        demoId(symmyIdentityNamespace, 'create-integration'),
      )
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(PrincipalMutationResponseSchema)));
    if (principalId === undefined) {
      return yield* fail('Core create-non-human-principal returned no Symmy principal.');
    }
    yield* ensureSymmyKey(admin, principalId);
    yield* admin.selectCompany;
    const workloadKey = 'commerce.catalog.symmy-product-read';
    const payload = yield* Schema.decodeUnknownEffect(RegisterIntegrationWorkloadsPayloadSchema)({
      principalId,
      workloadKeys: [workloadKey],
    });
    const binding = yield* admin
      .post(
        '/auth/identity/integration-workloads',
        RegisterIntegrationWorkloadsPayloadSchema,
        payload,
        demoId(symmyIdentityNamespace, `register:${principalId}`),
      )
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(RegisterIntegrationWorkloadsResponseSchema)));
    if (
      binding.legalEntityId !== akrosDemoLegalEntityId ||
      binding.principalId !== principalId ||
      !binding.workloads.some((workload) => workload.workloadKey === workloadKey)
    ) {
      return yield* fail('Core did not register the read-only Symmy workload for Akros.');
    }
    const symmy = yield* Schema.decodeUnknownEffect(ManageSymmyRoutesPayloadSchema)({
      changes: [
        {
          kind: 'enable',
          routeKey: 'adminProducts',
          settings: {
            source: {
              issuerId: 'local-demo-symmy',
              sourceNamespace: 'akros-workshop-demo',
            },
          },
        },
      ],
      integrationPrincipalId: principalId,
      reason,
    });
    const result = yield* client.call(
      'symmy-integration',
      '/symmy-integration/actions/manage-symmy-routes',
      ManageSymmyRoutesPayloadSchema,
      symmy,
      ManageSymmyRoutesResultSchema,
      true,
    );
    const route = result.routes.find(({ routeKey }) => routeKey === 'adminProducts');
    const snapshot = yield* client.call(
      'symmy-integration',
      '/reads/symmy-company-routes',
      SymmyCompanyRoutesRequestSchema,
      { integrationPrincipalId: symmy.integrationPrincipalId },
      SymmyCompanyRoutesResponseSchema,
    );
    if (route === undefined || !snapshot.routes.some(({ active, routeId }) => active && routeId === route.routeId)) {
      return yield* fail('Symmy read-only product route was not active on owner readback.');
    }
    return route.routeId;
  });

export const seedLocalCommerceFlow = Effect.gen(function* seedLocalCommerce() {
  const environment = resetChildEnvironment(yield* resetEnvironment);
  const { composition, shellOrigin } = yield* validateLocalFixtureTarget(environment);
  const target = { ...commerceFlowFixtureScope, shellUrl: shellOrigin };
  const password = yield* Config.Redacted('ONTOS_DEMO_PASSWORD').pipe(
    Config.withDefault(Redacted.make('password1234')),
  );
  const client = yield* Effect.acquireRelease(
    connectSeedClient(target, localCommerceOperator, password, localCommerceActionKey),
    (session) => Effect.ignore(session.signOut),
  );
  const stages = [
    [
      'Promotion',
      seedPromotion(client, demoId(catalogFixtureNamespace, 'market-cz')).pipe(Effect.map((id) => `draft ${id}`)),
    ],
    ['Communications', seedTemplates(client).pipe(Effect.map((ids) => `inactive drafts ${ids.join(', ')}`))],
    [
      'Payment',
      seedPayment(client, `${catalogFixtureNamespace}:${akrosDemoLegalEntityId}`).pipe(
        Effect.map((id) => `${id}: deferred invoice enabled (no payment created)`),
      ),
    ],
    [
      'Symmy',
      Effect.gen(function* enrollLocalSymmy() {
        const admin = yield* openCommerceSession(shellOrigin, password, localCommerceCoreAdmin);
        return `read-only product route ${yield* seedSymmy(client, admin)} (no sync admitted)`;
      }),
    ],
    [
      'Cart',
      Effect.gen(function* createLocalCart() {
        const operator = yield* openCommerceSession(shellOrigin, password, localCommerceOperator);
        yield* initializeCart(operator, composition);
        yield* Console.log('Cart: tenant population authority initialized.');
        const products = [];
        for (const { sku } of localCommerceProducts) {
          products.push(yield* readCatalogSelection(client, operator, composition, sku));
        }
        const cart = yield* cartFixturePayload(
          { products },
          {
            moduleId: catalogModule,
            resourceId: demoId(catalogFixtureNamespace, 'unit-piece'),
            resourceType: 'commerce.catalog.product-unit',
            tenantId: demoTenantId,
          },
        );
        return `open draft ${yield* seedCart(client, cart)}`;
      }),
    ],
  ] as const;
  const failures = [];
  for (const [owner, seed] of stages) {
    const result = yield* Effect.result(seed);
    if (Result.isFailure(result)) {
      const detail = Schema.is(DemoSeedError)(result.failure) ? result.failure.reason : String(result.failure);
      failures.push(owner);
      yield* Console.error(`${owner}: ${detail}`);
    } else {
      yield* Console.log(`${owner}: ${result.success}`);
    }
  }
  yield* Console.log(
    'Commerce order not seeded: commerce-cart/finalize-cart-candidate needs a buyer-owned purchase approval request; commerce-order/prepare-order-commitment also requires the owner quotation and tax candidate.',
  );
  if (failures.length > 0) {
    return yield* fail(`Local commerce fixtures failed: ${failures.join(', ')}.`);
  }
  return yield* Effect.void;
});

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    seedLocalCommerceFlow.pipe(
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      Effect.provide(NodeServices.layer),
      Effect.tapError((failure) => Console.error(Schema.is(DemoSeedError)(failure) ? failure.reason : String(failure))),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
