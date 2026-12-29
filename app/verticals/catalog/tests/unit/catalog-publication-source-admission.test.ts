import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type { CatalogPublicationSourceResponse } from '@app/catalog-selection-contracts/catalog-publication-source';
import { RequestExecutionSchema, callOkSchema } from '@app/core-runtime/sdk';
import { coreOperations } from '@app/core-runtime/sdk/core';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  catalogPublicationSourceCalls,
  readCatalogPublicationSourceAnswer,
  runCatalogPublicationSource,
} from '../../src/api/catalog-publication-source.read.ts';

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const tenantId = uuid('b1000000');
const principalId = uuid('b2000000');
const ownerReads = 'commerce.channel-publication.owner-reads';
const jobKey = 'commerce.channel-publication.refresh';

const systemScope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${uuid('b3000000')}`,
  authMethod: 'system',
  correlationId: 'publication-source-admission',
  principalId,
  tenantId,
};

const workloadScope = (claim: { readonly sourceAppId?: string; readonly workloadKey?: string } = {}) =>
  trustVerifiedGatewayPrincipalContext(
    systemScope,
    'a'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: uuid('b4000000'),
      bindingIncarnation: uuid('b5000000'),
      declarationKey: 'commerce.catalog.catalog-publication-source.read',
      entrypointKey: 'commerce.catalog.api.catalog-publication-source',
      jobKey,
      legalEntityScope: 'forbidden',
      originalOwnerBindingIncarnation: uuid('b6000000'),
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: uuid('b7000000'),
      originalWorkloadKey: ownerReads,
      runReference: uuid('b3000000'),
      schemaVersion: '1',
      sourceAppId: 'channel-publication',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: jobKey,
      workloadKey: ownerReads,
      ...claim,
    }),
  );

/** The scope Core builds for a call another module relays for an API client, as a storefront's is. */
const relayed = (appId: string) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...systemScope,
      authBindingId: 'c9000000-0000-4000-8000-000000000000',
      authContextRef: 'better-auth-api-key:storefront',
      authMethod: 'api_key',
    },
    'a'.repeat(64),
    undefined,
    { appId, buildMarker: `${appId}-build`, principalId },
  );

const answer: CatalogPublicationSourceResponse = {
  basis: { discoveryEpoch: '1', discoveryIncarnation: uuid('b8000000'), publicationEpoch: '1', tenantId },
  kind: 'category_known',
  observedAt: '2026-12-13T00:00:00.000000Z',
};

const admitted = (scope: OperationalScope, storefrontClientAdmitted = true) =>
  readCatalogPublicationSourceAnswer({ categoryId: uuid('b9000000'), kind: 'category' }, scope, {
    read: () => Effect.succeed(answer),
    storefrontClientAdmitted,
  }).pipe(Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'admitted' as const }));

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('admits a person, Availability’s relay and Channel Publication’s enrolled owner-reads worker only', () =>
    Effect.gen(function* publicationAdmission() {
      expect(yield* admitted({ ...systemScope, authMethod: 'session' })).toBe('admitted');
      expect(yield* admitted(workloadScope())).toBe('admitted');
      // Availability relays the builder's question: the Shell keeps its workload and names the relaying app as source.
      expect(yield* admitted(workloadScope({ sourceAppId: 'availability' }))).toBe('admitted');
      expect(yield* admitted(relayed('availability'))).toBe('admitted');
      // a relayed key Core did not select as an enrolled storefront client is no storefront client
      expect(yield* admitted(relayed('availability'), false)).toBe('ReadPermissionDenied');
      for (const refused of [
        relayed('commerce-search'),
        systemScope,
        { ...systemScope, authMethod: 'api_key' as const },
        workloadScope({ workloadKey: 'commerce.search.catalog-projection' }),
        workloadScope({ sourceAppId: 'commerce-search' }),
      ]) {
        expect(yield* admitted(refused)).toBe('ReadPermissionDenied');
      }
    }),
  );

  suite.effect('asks Core Media what is published for the Storefront Application the publisher names (#1730)', () =>
    Effect.gen(function* applicationNamed() {
      const resource = {
        moduleId: 'core.media' as const,
        resourceId: uuid('c1000000'),
        resourceType: 'core.media.asset' as const,
        tenantId,
      };
      const storefrontApplicationId = uuid('c2000000');
      const media: CatalogPublicationSourceResponse = {
        basis: { discoveryEpoch: '1', discoveryIncarnation: uuid('b8000000'), publicationEpoch: '1', tenantId },
        kind: 'media',
        media: { representation: 'EXACT_VARIANT', resources: [resource] },
        observedAt: '2026-12-13T00:00:00.000000Z',
      };
      const standIn = makeExecutionStandIn(catalogPublicationSourceCalls, {
        answers: {
          publicUse: () =>
            Effect.succeed(
              callOkSchema(coreOperations.assetPublicUse.response).make({
                value: Schema.decodeUnknownSync(coreOperations.assetPublicUse.response)({
                  entries: [{ publicId: uuid('c3000000'), resourceRef: resource }],
                }),
              }),
            ),
        },
        operationAt: DateTime.makeUnsafe('2026-12-13T00:00:00Z'),
        services: () => ({ read: () => Effect.succeed(media), storefrontClientAdmitted: false }),
      });
      yield* runCatalogPublicationSource(
        {
          kind: 'media',
          selection: { productId: uuid('c4000000'), variantId: uuid('c5000000') },
          storefrontApplicationId,
        },
        {
          access: {},
          call: standIn.call,
          execution: {
            compositionRevision: 'composition-revision-1',
            identity: RequestExecutionSchema.make({ via: 'person' }),
            operationKey: 'commerce.catalog.api.catalog-publication-source',
            owningModuleKey: 'commerce.catalog',
          },
          readKey: 'commerce.catalog.api.catalog-publication-source',
          scope: { ...systemScope, authMethod: 'session' },
          transaction: standIn.transaction,
        },
      );
      expect(standIn.steps.flatMap((step) => (step.kind === 'call' ? [step.input] : []))).toEqual([
        { mediaAssetRefs: [resource], storefrontApplicationId },
      ]);
    }),
  );
});
