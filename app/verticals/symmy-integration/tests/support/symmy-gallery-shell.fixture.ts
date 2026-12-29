import { CatalogMediaCurrentResponseSchema } from '@app/catalog/api/catalog-media-current';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import {
  GatewayContextResponseSchema,
  GatewayDelegatedContextRequestSchema,
  shellGatewayContextContract,
} from '@app/shared-contracts';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { sha256 } from '@noble/hashes/sha2.js';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Config, ConfigProvider, Effect, Layer, Option, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { SymmyOwnerReceiptSchema, SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyExecutionJob } from '../../shared/domain/symmy-job-execution.ts';
import { symmyIntegrationRelations } from '../../src/db/schema.ts';
import { symmyMediaAssetStore } from '../../src/persistence/symmy-media-asset-store.ts';
import { assignCatalogMediaOperation } from '../../src/persistence/symmy-product-media-plan.ts';
import { createProductOperation } from '../../src/persistence/symmy-product-plan.ts';
import type { SymmyEffectAdapterInput, SymmyMediaAssets } from '../../src/services/symmy-effect-adapters.service.ts';
import { fetchSymmyImage, SymmyImageFetch } from '../../src/services/symmy-image-fetch.service.ts';
import { symmyJobWorkerUnavailable } from '../../src/services/symmy-job-worker-error.ts';
import { SymmyMediaAdapters } from '../../src/services/symmy-media-adapters.registry.ts';
import { SymmyMediaAdaptersLive } from '../../src/services/symmy-media-adapters.ts';
import { SymmyMediaUploadsLive } from '../../src/services/symmy-media-upload.service.ts';
import { galleryCompositionRevision, withGalleryWorkerClaim } from './symmy-gallery-claim.fixture.ts';

const fixtureEnrollment = defineDatabaseIdentityEnrollment([]);
const imageSource = 'https://images.example.test/data/';
const imageUrl = `${imageSource}a.png`;
const productRefOf = (tenantId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId: '20000000-0000-4000-8000-000000000001',
    resourceType: 'commerce.catalog.product',
    tenantId,
  }) as const;

const inTenant = <A, E>(tenantId: string, run: (transaction: ScopedTransactionExecutor) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* runTenantTransaction() {
      const platform = yield* Layer.build(Layer.merge(NodeServices.layer, Reactivity.layer));
      return yield* Config.Redacted('DATABASE_URL').pipe(
        Effect.flatMap((url) => PgClient.makeClient({ url })),
        Effect.flatMap((client) =>
          makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(
            Effect.provideService(PgClient.PgClient, client),
          ),
        ),
        Effect.flatMap((database) =>
          database.transaction((transaction) =>
            installOperationalScope(
              transaction,
              {
                ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
                  authBindingId: crypto.randomUUID(),
                  authContextRef: 'better-auth-api-key:module-asset-adapter',
                  authMethod: 'api_key',
                  principalId: crypto.randomUUID(),
                  tenantId,
                }),
                audience: 'symmy-integration',
                correlationId: 'module-asset-adapter',
              },
              fixtureEnrollment,
            ).pipe(Effect.flatMap(run)),
          ),
        ),
        Effect.provideContext(platform),
      );
    }),
  ).pipe(
    // The adapter under test runs with its deployment's configuration only; the database is the run's.
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()),
  );

/** The mapping the job worker hands the adapter: the real routines, each call in its own transaction. */
const mediaAssetsOf = (tenantId: string): SymmyMediaAssets => ({
  lookup: (key) =>
    inTenant(tenantId, (transaction) => symmyMediaAssetStore(transaction).lookup(key)).pipe(
      Effect.mapError(symmyJobWorkerUnavailable),
    ),
  record: (record) =>
    inTenant(tenantId, (transaction) => symmyMediaAssetStore(transaction).record(record)).pipe(
      Effect.mapError(symmyJobWorkerUnavailable),
    ),
});

const workerContext = (tenantId: string) =>
  attestOutboxWorkerHandlerContext({
    actorPrincipalId: '10000000-0000-4000-8000-000000000006',
    attemptNumber: 1,
    claimId: 'claim:module-assets',
    compositionRevision: galleryCompositionRevision,
    consumerModuleKey: 'integration.symmy',
    deliveryId: '10000000-0000-4000-8000-000000000010',
    domainEventId: '10000000-0000-4000-8000-000000000011',
    legalEntityScope: 'forbidden',
    messageId: '10000000-0000-4000-8000-000000000012',
    originatorInvocationId: '10000000-0000-4000-8000-000000000013',
    producerModuleKey: 'integration.symmy',
    tenantId,
    tenantSequenceNo: 1n,
    topic: 'integration.symmy.job-admitted.v1',
    workerKey: 'integration.symmy.execute-symmy-job',
  });

const adapterInput = (tenantId: string, routeId: string) => {
  const parent = { effectKey: 'product-create', itemKey: 'product-0' };
  const effect = (
    operation: typeof assignCatalogMediaOperation | typeof createProductOperation,
    effectKey: string,
    effectId: string,
  ) => ({
    effectKey,
    itemId: '10000000-0000-4000-8000-000000000005',
    ref: {
      effectId,
      mappingVersion: 'mapping-1',
      occurrence: {
        occurrenceId: 'occurrence-1',
        record: {
          entityKind: 'PRODUCT',
          issuerId: 'erp',
          route: { integrationRouteId: routeId, tenantId },
          sourceNamespace: 'erp',
          sourceRecordId: 'product:sku',
        },
      },
      operation,
      routeRevision: 'route-1',
    },
  });
  const dependency: SymmyExecutionJob['effects'][number] & { readonly itemKey: string } = {
    effect: Schema.decodeUnknownSync(SymmyPinnedEffectSchema)(
      effect(createProductOperation, parent.effectKey, '10000000-0000-4000-8000-000000000007'),
    ),
    itemKey: parent.itemKey,
    outcome: Option.none(),
    ownerReceipt: Option.some(
      Schema.decodeUnknownSync(SymmyOwnerReceiptSchema)({
        _tag: 'ProductCreated',
        actionInvocationId: '10000000-0000-4000-8000-000000000004',
        initialVariantRef: {
          moduleId: 'commerce.catalog',
          resourceId: '20000000-0000-4000-8000-000000000002',
          resourceType: 'commerce.catalog.variant',
          tenantId,
        },
        productRef: productRefOf(tenantId),
      }),
    ),
    state: 'settled',
    version: 1,
  };
  return {
    canExecuteNewEffects: true,
    context: workerContext(tenantId),
    dependencies: [dependency],
    effect: Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...effect(assignCatalogMediaOperation, 'product-gallery', '10000000-0000-4000-8000-000000000002'),
      intent: { _tag: 'CatalogProductGallery', images: [imageUrl], parent, sources: [imageSource] },
    }),
    legalEntityId: '10000000-0000-4000-8000-000000000009',
    mediaAssets: mediaAssetsOf(tenantId),
    readOriginalActionInvocation: () => Effect.succeed(Option.none()),
    recordInvocationId: () => Effect.void,
    recordOwnerReceipt: () => Effect.void,
    recordOwnerRequest: () => Effect.void,
    recordResolvedEffect: () => Effect.void,
  } satisfies SymmyEffectAdapterInput;
};

const gatewayRequest = Schema.decodeUnknownSync(Schema.fromJsonString(GatewayDelegatedContextRequestSchema));
const command = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      assignmentId: Schema.String.pipe(Schema.brand('CatalogMediaAssignmentId')),
      resourceRef: Schema.optionalKey(Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('MediaAssetId')) })),
    }),
  ),
);

/** Catalog's gallery of one product and the gateway issuance, as far as the adapter asks them. */
const catalogOf = (tenantId: string) => {
  const gallery: { readonly assetId: string; readonly assignmentId: string }[] = [];
  let revision = 0;
  const current = () => {
    const target = productRefOf(tenantId);
    const ordered = gallery.map(({ assetId, assignmentId }, index) => ({
      assignment: {
        assignmentId,
        assignmentRevision: 1,
        order: index + 1,
        purpose: 'GALLERY',
        resourceRef: {
          moduleId: 'core.media',
          resourceId: assetId,
          resourceType: 'core.media.asset',
          tenantId,
        },
        target,
      },
      ownerAvailability: 'UNVERIFIED' as const,
    }));
    return Schema.encodeSync(CatalogMediaCurrentResponseSchema)(
      Schema.decodeUnknownSync(Schema.toType(CatalogMediaCurrentResponseSchema))({
        illustrativeFallback: false,
        main: Option.fromUndefinedOr(ordered[0]),
        ordered,
        setRevision: revision,
        source: 'PRODUCT',
        target,
      }),
    );
  };
  const answer = (path: string, text: string): Response => {
    if (path === shellGatewayContextContract.issueDelegatedGatewayContextPath) {
      const request = gatewayRequest(text);
      return Response.json(
        Schema.encodeUnknownSync(GatewayContextResponseSchema)({
          apiBaseUrl: `/${request.audience}-api`,
          compositionRevision: request.compositionRevision,
          expiresAt: 4_000_000_000,
          machineContext: {
            authContextRef: 'job:integration.symmy.execute-symmy-job:run:10000000-0000-4000-8000-000000000010',
            bindingIncarnation: '10000000-0000-4000-8000-000000000008',
            principalId: '10000000-0000-4000-8000-000000000014',
          },
          token: 'module-asset-adapter',
        }),
      );
    }
    if (path.endsWith('/catalog-media-current')) {
      return Response.json(current());
    }
    const { assignmentId, resourceRef } = command(text);
    if (path.endsWith('/remove-catalog-media')) {
      gallery.splice(
        gallery.findIndex((row) => row.assignmentId === assignmentId),
        1,
      );
    } else {
      gallery.push({ assetId: resourceRef?.resourceId ?? '', assignmentId });
    }
    revision += 1;
    return Response.json({ assignmentId, setRevision: revision });
  };
  return { answer, assets: () => gallery.map(({ assetId }) => assetId) };
};

interface GalleryDeployment {
  readonly imageOrigin: string;
  readonly moduleApiKey: string;
  /** The Shell base URL, API prefix included, as the worker is configured with it. */
  readonly shellBaseUrl: string;
}

const adapterRun = (
  input: SymmyEffectAdapterInput & { readonly context: NonNullable<SymmyEffectAdapterInput['context']> },
  catalog: ReturnType<typeof catalogOf>,
  { imageOrigin, moduleApiKey, shellBaseUrl }: GalleryDeployment,
) => {
  // The image host and the Shell's module asset routes are real; everything else is the stand-in above.
  const moduleAssetsPath = `${new URL(shellBaseUrl).pathname}/core/media/module-assets`;
  const peer: typeof globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const { origin, pathname } = new URL(request.url);
    if (origin === imageOrigin || pathname.startsWith(moduleAssetsPath)) {
      return await fetch(request);
    }
    return catalog.answer(pathname, await request.text());
  };
  const images = Layer.effect(
    SymmyImageFetch,
    HttpClient.HttpClient.pipe(
      Effect.map((client) => ({
        fetch: (url: string, sources: readonly string[]) =>
          fetchSymmyImage(
            client.pipe(
              HttpClient.mapRequest((request) =>
                HttpClientRequest.setUrl(request, `${imageOrigin}${new URL(request.url).pathname}`),
              ),
            ),
            url,
            sources,
          ),
      })),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
  const adapterServices = SymmyMediaAdaptersLive.pipe(
    Layer.provide(SymmyMediaUploadsLive),
    Layer.provide(images),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );
  return Effect.scopedWith((adapterScope) =>
    Effect.gen(function* runAdapter() {
      const services = yield* Layer.buildWithScope(adapterServices, adapterScope);
      return yield* Effect.gen(function* executeGallery() {
        yield* holdTestModuleCredentials({ 'symmy-integration': moduleApiKey });
        const { adapters } = yield* SymmyMediaAdapters;
        return yield* Option.getOrThrow(Option.fromUndefinedOr(adapters[0])).execute(input);
      }).pipe(withGalleryWorkerClaim(input.context), Effect.provideContext(services));
    }),
  ).pipe(
    Effect.provideService(FetchHttpClient.Fetch, peer),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ONTOS_SHELL_GATEWAY_BASE_URL: shellBaseUrl,
      }),
    ),
  );
};

/**
 * The gallery effect of one new product naming one image, run by the Symmy worker's adapter and upload client against
 * a real Shell, with the real mapping routines of the integration database. The image host is the loopback server
 * named (the fetch refuses loopback addresses by design), and Catalog and the gateway issuance are stand-ins.
 */
export const makeSymmyGalleryAgainstShell = (
  input: GalleryDeployment & { readonly routeId: string; readonly tenantId: string },
) => {
  const catalog = catalogOf(input.tenantId);
  const urlDigest = Hex.encode(sha256(new TextEncoder().encode(imageUrl)));
  return {
    assets: catalog.assets,
    mapped: inTenant(input.tenantId, (transaction) =>
      symmyMediaAssetStore(transaction).lookup({ routeId: input.routeId, urlDigest }),
    ),
    run: adapterRun(adapterInput(input.tenantId, input.routeId), catalog, input),
  };
};
