import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import {
  GatewayContextResponseSchema,
  GatewayDelegatedContextRequestSchema,
  shellGatewayContextContract,
} from '@app/shared-contracts';
import { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Effect, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { SymmyCatalogPricingInventoryReceiptSchema } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import { SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyExecutionJob } from '../../shared/domain/symmy-job-execution.ts';
import { setSourceProductVisibilityOperation } from '../../src/persistence/symmy-product-visibility-plan.ts';
import { SymmyAssortmentAdapters, SymmyAssortmentAdaptersLive } from '../../src/services/symmy-assortment-adapters.ts';
import type { SymmyEffectAdapterInput } from '../../src/services/symmy-effect-adapters.service.ts';
import { symmyWorkerCompositionRevision, withSymmyWorkerClaim } from '../support/symmy-worker-claim.fixture.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '10000000-0000-4000-8000-000000000009';
const executorId = '10000000-0000-4000-8000-000000000003';
const invocationId = '10000000-0000-4000-8000-000000000004';
const effectId = '10000000-0000-4000-8000-000000000002';
const itemId = '10000000-0000-4000-8000-000000000005';
const productId = '20000000-0000-4000-8000-000000000001';
const authContextRef = 'job:integration.symmy.execute-symmy-job:run:10000000-0000-4000-8000-000000000010';
const parent = { effectKey: 'product-create', itemKey: 'product-0' };
const scopes = [
  { channelId: 'B2C', offered: true },
  { channelId: 'B2B', offered: false },
];

const context = attestOutboxWorkerHandlerContext({
  actorPrincipalId: '10000000-0000-4000-8000-000000000006',
  attemptNumber: 1,
  claimId: 'claim:visibility',
  compositionRevision: symmyWorkerCompositionRevision,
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

const effectOf = (
  fields: Readonly<Record<string, typeof Schema.Json.Type>>,
  operation: {
    readonly entrypointKey: string;
    readonly moduleId: string;
    readonly schemaVersion: string;
  },
) =>
  Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    itemId,
    ...fields,
    ref: {
      effectId,
      mappingVersion: 'mapping-1',
      occurrence: {
        occurrenceId: 'occurrence-1',
        record: {
          entityKind: 'PRODUCT',
          issuerId: 'erp',
          route: { integrationRouteId: 'route', tenantId },
          sourceNamespace: 'erp',
          sourceRecordId: 'product:sku:P-1',
        },
      },
      operation,
      routeRevision: 'route-1',
    },
  });

const visibilityEffect = effectOf(
  {
    dependsOn: [parent],
    effectKey: 'product-visibility',
    intent: { _tag: 'AssortmentProductVisibility', parent, scopes, sourceRef: 'erp/erp' },
  },
  setSourceProductVisibilityOperation,
);

const productRef = Schema.decodeUnknownSync(ProductRefSchema)({
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const productReceipt = Schema.decodeUnknownSync(SymmyCatalogPricingInventoryReceiptSchema)({
  _tag: 'ProductCreated',
  actionInvocationId: invocationId,
  initialVariantRef: {
    moduleId: 'commerce.catalog',
    resourceId: '20000000-0000-4000-8000-000000000002',
    resourceType: 'commerce.catalog.variant',
    tenantId,
  },
  productRef,
});
const parentDependency: SymmyExecutionJob['effects'][number] & { readonly itemKey: string } = {
  effect: effectOf(
    { effectKey: parent.effectKey },
    { entrypointKey: 'commerce.catalog.create-product', moduleId: 'commerce.catalog', schemaVersion: '2' },
  ),
  itemKey: parent.itemKey,
  outcome: Option.some(
    Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
      effectId,
      owner: 'commerce.catalog',
      status: 'accepted_change',
    }),
  ),
  ownerReceipt: Option.some(productReceipt),
  state: 'settled',
  version: 1,
};

const gatewayRequest = Schema.decodeUnknownSync(Schema.fromJsonString(GatewayDelegatedContextRequestSchema));
const gatewayResponse = Schema.encodeUnknownSync(GatewayContextResponseSchema);

interface Peer {
  readonly bodies: { readonly body: unknown; readonly path: string }[];
  readonly changed: boolean;
}
const answer = (peer: Peer, path: string, text: string): Response => {
  if (path === shellGatewayContextContract.issueDelegatedGatewayContextPath) {
    const request = gatewayRequest(text);
    return Response.json(
      gatewayResponse({
        apiBaseUrl: `/${request.audience}-api`,
        compositionRevision: request.compositionRevision,
        expiresAt: 1_700_000_300,
        machineContext: {
          authContextRef,
          bindingIncarnation: '10000000-0000-4000-8000-000000000008',
          principalId: executorId,
        },
        token: 'visibility-attempt',
      }),
    );
  }
  peer.bodies.push({ body: JSON.parse(text), path });
  return Response.json({ sourceEffectSettlement: { changed: peer.changed, key: effectId } });
};

const configuration = ConfigProvider.fromEnvRecord({
  ONTOS_GATEWAY_MODULE_API_KEY: 'internal-module-key',
  ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
});

const harness = (changed = true) => {
  const peer: Peer = { bodies: [], changed };
  const requests: unknown[] = [];
  const invocations: string[] = [];
  const fetchPeer: typeof globalThis.fetch = (url, init) => {
    const request = new Request(url, init);
    return request.text().then((text) => answer(peer, new URL(request.url).pathname, text));
  };
  const input: SymmyEffectAdapterInput = {
    canExecuteNewEffects: true,
    context,
    dependencies: [parentDependency],
    effect: visibilityEffect,
    legalEntityId,
    readOriginalActionInvocation: () => Effect.succeed(Option.none()),
    recordInvocationId: (id) =>
      Effect.sync(() => {
        invocations.push(id);
      }),
    recordOwnerReceipt: () => Effect.die('A visibility statement keeps no receipt'),
    recordOwnerRequest: (request) =>
      Effect.sync(() => {
        requests.push(request);
      }),
    recordResolvedEffect: () => Effect.die('A visibility statement is not rewritten'),
  };
  const adapter = Effect.gen(function* selectAdapter() {
    const { adapters } = yield* SymmyAssortmentAdapters;
    return Option.getOrThrow(Option.fromUndefinedOr(adapters[0]));
  });
  const run = <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) =>
    program.pipe(
      withSymmyWorkerClaim(context),
      Effect.provide(SymmyAssortmentAdaptersLive),
      Effect.provide(NodeCrypto.layer),
      Effect.provideService(ConfigProvider.ConfigProvider, configuration),
      Effect.provideService(FetchHttpClient.Fetch, fetchPeer),
    );
  return { adapter, input, invocations, peer, requests, run };
};

describe('Symmy Assortment adapter', () => {
  it.effect('states the configured scopes for the Product its root effect answered', () =>
    Effect.gen(function* statesScopes() {
      for (const [changed, status] of [
        [true, 'accepted_change'],
        [false, 'accepted_no_change'],
      ] as const) {
        const h = harness(changed);
        const outcome = yield* h.run(h.adapter.pipe(Effect.flatMap((adapter) => adapter.execute(h.input))));
        expect(outcome).toEqual({ effectId, owner: 'commerce.assortment', status });
        expect(h.requests).toHaveLength(1);
        expect(h.peer.bodies).toEqual([
          {
            body: {
              productId,
              reason: 'Symmy product visibility import',
              scopes,
              sourceEffectId: effectId,
              sourceRef: 'erp/erp',
            },
            path: expect.stringContaining('/assortment/actions/set-source-product-visibility'),
          },
        ]);
      }
    }),
  );

  it.effect('recovers a committed statement from what Core holds about it, without another write', () =>
    Effect.gen(function* recoversStatement() {
      const h = harness();
      const recovered = (sourceEffectOutcome?: 'changed' | 'unchanged') =>
        h.run(
          h.adapter.pipe(
            Effect.flatMap((adapter) =>
              adapter.recover({
                ...h.input,
                originalAuthContextRef: authContextRef,
                originalExecutorPrincipalId: executorId,
                originalRequestHash: 'a'.repeat(64),
                readOriginalActionInvocation: () =>
                  Effect.succeed(
                    Option.some(
                      sourceEffectOutcome === undefined
                        ? { actionInvocationId: invocationId, status: 'succeeded' }
                        : { actionInvocationId: invocationId, sourceEffectOutcome, status: 'succeeded' },
                    ),
                  ),
              }),
            ),
          ),
        );
      expect(yield* recovered('unchanged')).toEqual({
        outcome: { effectId, owner: 'commerce.assortment', status: 'accepted_no_change' },
        status: 'settled',
      });
      expect(yield* recovered('changed')).toEqual({
        outcome: { effectId, owner: 'commerce.assortment', status: 'accepted_change' },
        status: 'settled',
      });
      expect(yield* recovered()).toEqual({ status: 'unavailable' });
      expect(h.peer.bodies).toEqual([]);
      expect(h.invocations).toEqual([invocationId, invocationId]);
    }),
  );
});
