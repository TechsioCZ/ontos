import { MoveProductCategoryActionConflictProblemSchema } from '@app/catalog/api/move-product-category-action';
import { RenameProductCategoryActionConflictProblemSchema } from '@app/catalog/api/rename-product-category-action';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import {
  GatewayContextResponseSchema,
  GatewayDelegatedContextRequestSchema,
  shellGatewayContextContract,
} from '@app/shared-contracts';
import { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Effect, Match, Option, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import type { SymmyCategoryIntentSchema } from '../../shared/domain/symmy-category-intents.ts';
import { SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyExecutionJob,
  SymmyOwnerReceipt,
  SymmyPinnedEffect,
} from '../../shared/domain/symmy-job-execution.ts';
import {
  createCategoryOperation,
  moveCategoryOperation,
  reactivateCategoryOperation,
  renameCategoryOperation,
} from '../../src/persistence/symmy-category-plan.ts';
import { SymmyCategoryAdapters, SymmyCategoryAdaptersLive } from '../../src/services/symmy-category-adapters.ts';
import type { SymmyEffectAdapterInput } from '../../src/services/symmy-effect-adapters.service.ts';
import { symmyWorkerCompositionRevision, withSymmyWorkerClaim } from '../support/symmy-worker-claim.fixture.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const executorId = '10000000-0000-4000-8000-000000000003';
const invocationId = '10000000-0000-4000-8000-000000000004';
const effectId = '10000000-0000-4000-8000-000000000002';
const authContextRef = 'job:integration.symmy.execute-symmy-job:run:10000000-0000-4000-8000-000000000010';

const context = attestOutboxWorkerHandlerContext({
  actorPrincipalId: '10000000-0000-4000-8000-000000000006',
  attemptNumber: 1,
  claimId: 'claim:category',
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

const ref = (resourceId: string) =>
  Schema.decodeUnknownSync(ProductCategoryRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  });
const parentRef = ref('20000000-0000-4000-8000-000000000001');
const childRef = ref('20000000-0000-4000-8000-000000000002');
const sourceCorrelation = {
  issuerId: 'erp',
  mappingRevision: 'mapping-1',
  recordId: 'category:child',
  recordNamespace: 'erp',
  routeScope: 'route',
};
const createPayload = {
  hidden: false,
  name: 'Child',
  position: 0,
  reason: 'Symmy category import',
  sourceCorrelation,
};
const parentReference = { effectKey: 'category-create', itemKey: 'category-1' };

interface EffectFields {
  readonly effectKey?: string;
  readonly itemId?: string;
}
const effectOf = (
  operation: SymmyPinnedEffect['ref']['operation'],
  intent: typeof SymmyCategoryIntentSchema.Encoded,
  fields: EffectFields = {},
) =>
  Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    effectKey: fields.effectKey ?? 'category-effect',
    intent,
    itemId: fields.itemId ?? '10000000-0000-4000-8000-000000000005',
    ref: {
      effectId,
      mappingVersion: 'mapping-1',
      occurrence: {
        occurrenceId: 'occurrence-1',
        record: {
          entityKind: 'CATEGORY',
          issuerId: 'erp',
          route: { integrationRouteId: 'route', tenantId },
          sourceNamespace: 'erp',
          sourceRecordId: 'category:child',
        },
      },
      operation,
      routeRevision: 'route-1',
    },
  });

const acceptedOutcome = Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
  effectId,
  owner: 'commerce.catalog',
  status: 'accepted_change',
});
const parentDependency = (
  receipt?: SymmyOwnerReceipt,
): SymmyExecutionJob['effects'][number] & { readonly itemKey: string } => ({
  effect: effectOf(
    createCategoryOperation,
    { _tag: 'CatalogCategoryCreate', payload: createPayload },
    { effectKey: 'category-create', itemId: '10000000-0000-4000-8000-000000000007' },
  ),
  itemKey: 'category-1',
  outcome: Option.some(acceptedOutcome),
  ownerReceipt: Option.fromNullishOr(receipt),
  state: 'settled',
  version: 1,
});

interface Peer {
  readonly bodies: { readonly body: unknown; readonly path: string }[];
  changed: boolean;
  refused: boolean;
}
const peerOf = (): Peer => ({ bodies: [], changed: true, refused: false });

const gatewayRequest = Schema.decodeUnknownSync(Schema.fromJsonString(GatewayDelegatedContextRequestSchema));
const gatewayResponse = Schema.encodeUnknownSync(GatewayContextResponseSchema);
const answer = (peer: Peer, path: string, text: string): Response => {
  if (path === shellGatewayContextContract.issueDelegatedGatewayContextPath) {
    const request = gatewayRequest(text);
    const proven = Match.value(request.subject).pipe(
      Match.tag('RegisteredRecovery', (subject) => ({
        recovery: {
          originalActionInvocationId: invocationId,
          originalActionKey: subject.originalActionKey,
          originalAuthContextRef: authContextRef,
          originalIdempotencyKey: subject.originalIdempotencyKey,
          originalPrincipalId: subject.originalPrincipalId,
          originalRequestHash: subject.originalRequestHash,
          requestHash: subject.requestHash,
        },
      })),
      Match.orElse(() => ({})),
    );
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
        token: 'category-attempt',
        ...proven,
      }),
    );
  }
  peer.bodies.push({ body: JSON.parse(text), path });
  if (peer.refused) {
    const schema = path.includes('/rename-product-category')
      ? RenameProductCategoryActionConflictProblemSchema
      : MoveProductCategoryActionConflictProblemSchema;
    const problem = schema.make({
      code: 'category_revision_conflict',
      detail: 'Revision changed',
      status: 409,
      title: 'Conflict',
      type: 'https://ontos.dev/problems/category-revision-conflict',
    });
    return Response.json(Schema.encodeSync(schema)(problem), {
      headers: { 'content-type': 'application/problem+json' },
      status: 409,
    });
  }
  return Response.json({
    category: {
      categoryRef: childRef,
      hidden: false,
      lifecycle: 'ACTIVE',
      name: 'Child',
      position: 0,
      revision: 1,
    },
    changed: peer.changed,
    hierarchyRevision: 1,
  });
};

const configuration = ConfigProvider.fromEnvRecord({
  ONTOS_GATEWAY_MODULE_API_KEY: 'internal-module-key',
  ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
});

const harness = (effect: SymmyPinnedEffect, peer: Peer = peerOf()) => {
  const receipts: SymmyOwnerReceipt[] = [];
  const resolved: SymmyPinnedEffect[] = [];
  const invocations: string[] = [];
  const fetchPeer: typeof globalThis.fetch = (url, init) => {
    const request = new Request(url, init);
    return request.text().then((text) => answer(peer, new URL(request.url).pathname, text));
  };
  const input: SymmyEffectAdapterInput = {
    canExecuteNewEffects: true,
    context,
    dependencies: [],
    effect,
    readOriginalActionInvocation: () =>
      Effect.succeed(Option.some({ actionInvocationId: invocationId, status: 'succeeded' })),
    recordInvocationId: (id) =>
      Effect.sync(() => {
        invocations.push(id);
      }),
    recordOwnerReceipt: (receipt) =>
      Effect.sync(() => {
        receipts.push(receipt);
      }),
    recordOwnerRequest: () => Effect.void,
    recordResolvedEffect: (value) =>
      Effect.sync(() => {
        resolved.push(value);
      }),
  };
  const adapter = Effect.gen(function* selectAdapter() {
    const { adapters } = yield* SymmyCategoryAdapters;
    return Option.getOrThrow(
      Option.fromUndefinedOr(
        adapters.find(({ operation }) => operation.entrypointKey === effect.ref.operation.entrypointKey),
      ),
    );
  });
  const run = <Value, Failure>(
    program: Effect.Effect<Value, Failure, SecureRandom.SecureRandom | SymmyCategoryAdapters>,
  ) =>
    program.pipe(
      withSymmyWorkerClaim(context),
      Effect.provide(SymmyCategoryAdaptersLive),
      Effect.provide(NodeCrypto.layer),
      Effect.provideService(ConfigProvider.ConfigProvider, configuration),
      Effect.provideService(FetchHttpClient.Fetch, fetchPeer),
    );
  const execute = (changes: Partial<Pick<SymmyEffectAdapterInput, 'dependencies'>> = {}) =>
    run(adapter.pipe(Effect.flatMap((selected) => selected.execute({ ...input, ...changes }))));
  return { adapter, execute, input, invocations, peer, receipts, resolved, run };
};

describe('Symmy category adapters', () => {
  it.effect('answers a row nothing is written to without any owner call', () =>
    Effect.gen(function* keepsRows() {
      for (const [verdict, status] of [
        ['CONFLICT', 'conflict'],
        ['UNRESOLVED', 'unresolved'],
      ] as const) {
        const h = harness(effectOf(createCategoryOperation, { _tag: 'CatalogCategoryKeep', verdict }));
        const outcome = yield* h.execute();
        expect(outcome).toEqual({ effectId, owner: 'commerce.catalog', status });
        expect(h.peer.bodies).toEqual([]);
      }
    }),
  );

  it.effect('answers a row Catalog reads as sent from the owner, as a conflict once its revision moved', () =>
    Effect.gen(function* fencesKeptRow() {
      for (const [refused, status] of [
        [false, 'accepted_no_change'],
        [true, 'conflict'],
      ] as const) {
        const peer = peerOf();
        peer.changed = false;
        peer.refused = refused;
        const h = harness(
          effectOf(renameCategoryOperation, {
            _tag: 'CatalogCategoryRename',
            payload: {
              categoryRef: childRef,
              expectedRevision: 1,
              name: 'Child',
              reason: 'Symmy category import',
            },
          }),
          peer,
        );
        const outcome = yield* h.execute();
        expect(outcome).toEqual({ effectId, owner: 'commerce.catalog', status });
        expect(h.peer.bodies.map(({ path }) => path)).toEqual([expect.stringContaining('/rename-product-category')]);
      }
    }),
  );

  it.effect('creates a child under the parent its create receipt names and keeps its own receipt', () =>
    Effect.gen(function* createsChild() {
      const h = harness(
        effectOf(createCategoryOperation, {
          _tag: 'CatalogCategoryCreateUnderParent',
          parent: parentReference,
          payload: createPayload,
        }),
      );
      const outcome = yield* h.execute({
        dependencies: [parentDependency({ _tag: 'CategoryCreated', categoryRef: parentRef })],
      });
      expect(outcome).toEqual({ effectId, owner: 'commerce.catalog', status: 'accepted_change' });
      expect(h.resolved.map(({ intent }) => intent)).toEqual([
        { _tag: 'CatalogCategoryCreate', payload: { ...createPayload, parentRef } },
      ]);
      expect(h.peer.bodies).toEqual([
        { body: { ...createPayload, parentRef }, path: expect.stringContaining('/create-product-category') },
      ]);
      expect(h.receipts).toEqual([{ _tag: 'CategoryCreated', categoryRef: childRef }]);
      expect(h.invocations).toEqual([invocationId]);
    }),
  );

  it.effect('writes nothing under a parent that left no receipt', () =>
    Effect.gen(function* requiresReceipt() {
      const h = harness(
        effectOf(createCategoryOperation, {
          _tag: 'CatalogCategoryCreateUnderParent',
          parent: parentReference,
          payload: createPayload,
        }),
      );
      const failed = yield* h.execute({ dependencies: [parentDependency()] }).pipe(Effect.flip);
      expect(failed).toMatchObject({ code: 'symmy_job_worker_invalid' });
      expect(h.resolved).toEqual([]);
      expect(h.peer.bodies).toEqual([]);
    }),
  );

  it.effect('reactivates a retired category on its own owner action', () =>
    Effect.gen(function* reactivates() {
      const reactivate = harness(
        effectOf(reactivateCategoryOperation, {
          _tag: 'CatalogCategoryReactivate',
          payload: { categoryRef: childRef, expectedRevision: 3, reason: 'Symmy category import' },
        }),
      );
      expect(yield* reactivate.execute()).toEqual({
        effectId,
        owner: 'commerce.catalog',
        status: 'accepted_change',
      });
      expect(reactivate.peer.bodies[0]?.path).toContain('/reactivate-product-category');
    }),
  );

  it.effect('rewrites and moves a held category on its own owner action', () =>
    Effect.gen(function* rewritesAndMoves() {
      const rename = harness(
        effectOf(renameCategoryOperation, {
          _tag: 'CatalogCategoryRename',
          payload: {
            categoryRef: childRef,
            expectedRevision: 4,
            hidden: false,
            name: 'Child',
            position: 1,
            reason: 'Symmy category import',
          },
        }),
      );
      expect(yield* rename.execute()).toEqual({
        effectId,
        owner: 'commerce.catalog',
        status: 'accepted_change',
      });
      expect(rename.peer.bodies[0]?.path).toContain('/rename-product-category');
      expect(rename.receipts).toEqual([]);

      const peer = { ...peerOf(), changed: false };
      const move = harness(
        effectOf(moveCategoryOperation, {
          _tag: 'CatalogCategoryMove',
          payload: { categoryRef: childRef, expectedRevision: 2, reason: 'Symmy category import' },
        }),
        peer,
      );
      expect(yield* move.execute()).toEqual({
        effectId,
        owner: 'commerce.catalog',
        status: 'accepted_no_change',
      });
      expect(move.peer.bodies[0]?.path).toContain('/move-product-category');

      move.peer.refused = true;
      expect(yield* move.execute()).toEqual({
        effectId,
        owner: 'commerce.catalog',
        status: 'conflict',
      });
    }),
  );

  it.effect('reads a committed create back and keeps its receipt', () =>
    Effect.gen(function* recoversCreate() {
      const h = harness(effectOf(createCategoryOperation, { _tag: 'CatalogCategoryCreate', payload: createPayload }));
      const committed = {
        ...h.input,
        originalAuthContextRef: authContextRef,
        originalExecutorPrincipalId: executorId,
        originalRequestHash: 'a'.repeat(64),
      };
      const recovered = yield* h.run(h.adapter.pipe(Effect.flatMap((adapter) => adapter.recover(committed))));
      expect(recovered).toEqual({
        outcome: { effectId, owner: 'commerce.catalog', status: 'accepted_change' },
        status: 'settled',
      });
      expect(h.peer.bodies.map(({ path }) => path)).toEqual([
        expect.stringContaining('/create-product-category-recovery'),
      ]);
      expect(h.receipts).toEqual([{ _tag: 'CategoryCreated', categoryRef: childRef }]);
    }),
  );
});
