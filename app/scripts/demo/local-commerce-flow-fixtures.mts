import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, FileSystem, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import {
  CreateCartDraftPayloadSchema,
  CreateCartDraftResultSchema,
} from '../../verticals/commerce-cart/shared/actions/create-cart-draft.ts';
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
import { demoId, demoTenantId, eshopDemoLegalEntityId } from './fixture-ids.mts';
import { validateLocalFixtureTarget } from './local-demo-fixtures.mts';
import { seedCheckpointDirectory, seedWriteCheckpoint } from './seed-checkpoint.mts';
import { connectSeedClient, DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

export const commerceFlowFixtureScope = { legalEntityId: eshopDemoLegalEntityId, tenantId: demoTenantId };
const reason = 'Local demo: Kavárna Doma sample fixtures v1';
const fail = (message: string) => new DemoSeedError({ reason: message });

export const promotionDraft = Schema.decodeUnknownEffect(CreatePromotionDraftPayloadSchema)({
  meaning: {
    activation: 'AUTOMATIC',
    benefit: { kind: 'PERCENTAGE', percentage: '10' },
    displayName: 'Ochutnávkový víkend – 10 % na košík',
    effectivePeriod: { from: '2027-01-15T00:00:00.000Z', to: '2027-01-18T00:00:00.000Z' },
    eligibility: {
      commercialScopes: [
        {
          channelId: 'B2C',
          marketId: demoId('commerce.market-catalog.market', 'kavarna-cz'),
          sellingLegalEntityId: eshopDemoLegalEntityId,
        },
      ],
    },
    family: 'AUTOMATIC_CART',
    target: 'MERCHANDISE_CART',
  },
  promotionId: demoId('commerce.promotion.promotion', 'kavarna-tasting-weekend-v1'),
  reason,
});

const seedPromotion = (client: SeedClient) =>
  Effect.gen(function* reconcilePromotion() {
    const payload = yield* promotionDraft;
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
      legalEntityId: eshopDemoLegalEntityId,
    });
    const payloads = yield* portalAuthCopyPreparePayloads({ reason, scope });
    return yield* Effect.forEach(
      payloads.filter(({ messageType }) => messageType.endsWith('.verify-email-message')),
      (payload) => seedTemplate(client, payload),
    );
  });

const optionalText = (key: string) => Config.String(key).pipe(Config.withDefault(''));
export const seedLocalCommerceFlow = Effect.gen(function* seedLocalCommerce() {
  const environment = resetChildEnvironment(yield* resetEnvironment);
  const { shellOrigin } = yield* validateLocalFixtureTarget(environment);
  const target = { ...commerceFlowFixtureScope, shellUrl: shellOrigin };
  const email = yield* Config.String('ONTOS_LOCAL_COMMERCE_OPERATOR_EMAIL').pipe(
    Config.withDefault('eshop@kavarna.demo'),
  );
  const password = yield* Config.Redacted('ONTOS_DEMO_PASSWORD').pipe(
    Config.withDefault(Redacted.make('password1234')),
  );
  const cartEntry = yield* optionalText('ONTOS_LOCAL_COMMERCE_CART');
  const paymentConfiguration = yield* optionalText('ONTOS_LOCAL_COMMERCE_PAYMENT_CONFIGURATION_ID');
  const symmyPrincipal = yield* optionalText('ONTOS_LOCAL_COMMERCE_SYMMY_PRINCIPAL_ID');
  const cart =
    cartEntry === ''
      ? undefined
      : yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            CreateCartDraftPayloadSchema.check(Schema.makeFilter(({ entries }) => entries.length > 0)),
          ),
        )(cartEntry);
  const payment =
    paymentConfiguration === ''
      ? undefined
      : yield* Schema.decodeUnknownEffect(ConfigurePaymentMethodEnablementPayloadSchema)({
          customerConfigurationId: paymentConfiguration,
          enabled: true,
          method: 'DEFERRED_INVOICE',
          reason,
        });
  const symmy =
    symmyPrincipal === ''
      ? undefined
      : yield* Schema.decodeUnknownEffect(ManageSymmyRoutesPayloadSchema)({
          changes: [
            {
              kind: 'enable',
              routeKey: 'adminProducts',
              settings: {
                source: {
                  issuerId: 'local-demo-symmy',
                  sourceNamespace: 'kavarna-doma-demo',
                },
              },
            },
          ],
          integrationPrincipalId: symmyPrincipal,
          reason,
        });
  const fs = yield* FileSystem.FileSystem;
  const checkpoint = seedWriteCheckpoint(
    fs,
    seedCheckpointDirectory(target, `.scratch/demo-seed/${environment.ONTOS_DEMO_DATABASE_NAME}`),
  );
  const client = yield* Effect.acquireRelease(connectSeedClient(target, email, password, checkpoint), (session) =>
    Effect.ignore(session.signOut),
  );

  yield* Console.log(`Promotion draft: ${yield* seedPromotion(client)}`);
  yield* Console.log(`Communications drafts (not activated): ${(yield* seedTemplates(client)).join(', ')}`);
  if (cart === undefined) {
    yield* Console.log(
      'Cart not seeded: create-cart-draft needs ONTOS_LOCAL_COMMERCE_CART and tenant-wide initialize-population-authority.',
    );
  } else {
    const result = yield* client.call(
      'commerce-cart',
      '/commerce-cart/actions/create-cart-draft',
      CreateCartDraftPayloadSchema,
      cart,
      CreateCartDraftResultSchema,
      true,
    );
    if (
      result.cart.status !== 'OPEN' ||
      result.cart.entries.length !== cart.entries.length ||
      result.cart.legalEntityId !== target.legalEntityId ||
      result.cart.cartRef.tenantId !== target.tenantId
    ) {
      return yield* fail('Cart owner did not return the expected open, populated draft.');
    }
    yield* Console.log(`Open cart draft: ${result.cart.cartRef.resourceId}`);
  }
  if (payment === undefined) {
    yield* Console.log(
      'Payment not seeded: configure-payment-method-enablement needs ONTOS_LOCAL_COMMERCE_PAYMENT_CONFIGURATION_ID.',
    );
  } else {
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
    yield* Console.log(
      `Payment configuration ${result.customerConfigurationId}: deferred invoice enabled (no payment created).`,
    );
  }
  if (symmy === undefined) {
    yield* Console.log(
      'Symmy not seeded: manage-symmy-routes needs ONTOS_LOCAL_COMMERCE_SYMMY_PRINCIPAL_ID and its company workload grants.',
    );
  } else {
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
    yield* Console.log(`Symmy read-only product route: ${route.routeId} (no sync admitted).`);
  }
  yield* Console.log(
    'Commerce order not seeded: prepare-order-commitment needs a buyer-authorized finalized request and its owner evidence; merchandise orders do not count.',
  );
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
