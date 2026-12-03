import { ProductDetailRequestSchema } from '@app/catalog-selection-contracts/product-detail';
import { extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';
import { GatewayDelegationSourceError } from '@app/shared-contracts/gateway-context-server';
import { ConfigProvider, Effect, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { productTitleCatalogSourceForWorker } from '../../src/services/product-title-catalog-source.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

// This object deliberately has no Core attestation or active worker execution lease.
it.effect('both Catalog source calls require the native worker lease before attempting HTTP', () =>
  Effect.gen(function* conditionalCatalogSource() {
    const [subscription] = extractVerticalRuntimeSafeDescriptors(commerceSearchRegistration).outboxSubscriptions;
    if (subscription === undefined) {
      throw new Error('Search worker subscription is missing');
    }
    const tenantId = '82000000-0000-4000-8000-000000000001';
    const catalog = productTitleCatalogSourceForWorker({
      attemptNumber: 1,
      claimId: 'unverified-claim',
      compositionRevision: 'a'.repeat(64),
      consumerModuleKey: subscription.consumerModuleKey,
      deliveryId: '82000000-0000-4000-8000-000000000002',
      domainEventId: '82000000-0000-4000-8000-000000000003',
      legalEntityScope: 'forbidden',
      messageId: '82000000-0000-4000-8000-000000000004',
      producerModuleKey: subscription.producerModuleKey,
      tenantId,
      tenantSequenceNo: 1n,
      topic: subscription.topic,
      workerKey: subscription.workerKey,
    });
    const detail = yield* Schema.decodeUnknownEffect(ProductDetailRequestSchema)({
      locale: 'cs',
      productRef: {
        moduleId: 'commerce.catalog',
        resourceId: '82000000-0000-4000-8000-000000000005',
        resourceType: 'commerce.catalog.product',
        tenantId,
      },
    });
    let requests = 0;
    const outcomes = yield* Effect.all([catalog.inventory({ kind: 'root', limit: 1 }), catalog.product(detail)]).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({
          ONTOS_GATEWAY_MODULE_API_KEY: 'fixture-only',
          ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
        }),
      ),
      Effect.provideService(FetchHttpClient.Fetch, async () => {
        requests += 1;
        return new Response(null, { status: 500 });
      }),
    );
    expect(requests).toBe(0);
    for (const outcome of outcomes) {
      const cause = 'cause' in outcome ? outcome.cause : undefined;
      expect(Schema.is(GatewayDelegationSourceError)(cause) && cause.reason).toBe(
        'Conditional worker delegation requires its exact active operation lease',
      );
    }
  }),
);
