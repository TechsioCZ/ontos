import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { NodeCrypto } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { ConfigProvider, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { runCatalogDocumentDisclosure } from '../../../catalog/src/api/catalog-document-disclosure.read.ts';
import { catalogMediaAssignments, catalogMediaAssignmentSets, products } from '../../../catalog/src/database/schema.ts';
import { CatalogDocumentAssetCheck } from '../../../catalog/src/integrations/core-media-document-bytes.ts';
import { catalogDocumentDisclosureReadsForScope } from '../../../catalog/src/persistence/catalog-document-reads.ts';
import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { intentDocumentPins } from '../../src/database/schema.ts';
import { processIntentHandoff } from '../../src/handoff/process-intent-handoff.ts';
import { catalogDocumentOwnerLayer } from '../../src/integrations/catalog-document-owner.ts';
import type { CatalogDocumentOwnerTransport } from '../../src/integrations/catalog-document-owner.ts';
import { underOwnerCall, workerOwnerCall } from '../../src/integrations/owner-call.ts';
import { OWNER_ASK_CONSUMERS } from '../../src/handoff/requirement-keys.ts';
import { fixtureRecovery } from '../unit/support/catalog-fixtures.ts';
import { documentPolicyOf, documentType, documentWorld } from '../support/document-world.spec.ts';
import { intentIdAt, scopedIn } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { communicationRequest, originalRecipient } from '../support/intake-fixtures.ts';
import { decided } from '../support/intake-world.ts';
import { nativeServices, nextId } from '../support/persistence.fixture.ts';
import { attemptsOf, kindOf } from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, sentText, variablesOf } from '../support/resend-adapter-world.ts';
import type { ProviderSide } from '../support/resend-adapter-world.ts';

/**
 * [#1791] A document message whose document owner is Catalog: the REAL Communications adapter, the REAL Catalog decision
 * over REAL Catalog assignments, and the REAL pre-handoff step, pin and Messaging Adapter, on native PostgreSQL. The
 * substitutes are the network edge between the two modules (the gateway assertion is sealed here, as Core seals it), Core
 * Media's answer about each asset (its real answer is proven in the Shell's `core-media-e2e-document-download`), the
 * recipient, Privacy and release owners, and the provider's HTTP side.
 */

const LINK_BASE = 'https://shell.example.test/api';
const REVISION = 'a'.repeat(64);

const sealedHandoffScope = (tenantId: string) =>
  Effect.gen(function* seal() {
    const workload = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: yield* nextId,
      bindingIncarnation: yield* nextId,
      declarationKey: 'commerce.catalog.catalog-document-disclosure.read',
      entrypointKey: 'commerce.catalog.api.catalog-document-disclosure',
      jobKey: 'internal-1791-communications',
      legalEntityScope: 'optional',
      originalOwnerBindingIncarnation: yield* nextId,
      originalPrincipalId: yield* nextId,
      originalWorkloadBindingIncarnation: yield* nextId,
      originalWorkloadKey: 'communications.core.request-source',
      runReference: yield* nextId,
      schemaVersion: '2',
      sourceAppId: 'communications',
      sourceBuildMarker: 'internal-test-source',
      sourceMode: 'worker',
      workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF,
      workloadKey: 'commerce.catalog.communications-document-disclosure',
    });
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:internal-1791-communications:run:1',
      authMethod: 'system',
      principalId: yield* nextId,
      tenantId,
    });
    return trustVerifiedGatewayPrincipalContext(
      // sealed together: the seal is on the object itself, so nothing can be added to it afterwards
      { ...principal, correlationId: 'catalog-document-owner-test' },
      REVISION,
      { assertion: Redacted.make('test-only-redeemed-token'), audience: 'catalog' },
      undefined,
      workload,
    );
  });

/** Catalog's own table reads, each question in its own real transaction. */
const assignmentsOf = (world: World, scope: Effect.Success<ReturnType<typeof sealedHandoffScope>>) => ({
  assignment: (assignmentId: string) =>
    world.database
      .inTenant(world.tenantId, (transaction) =>
        catalogDocumentDisclosureReadsForScope(transaction, scope).assignment(assignmentId),
      )
      .pipe(Effect.orDie),
});

/** The network between the modules, replaced: the question reaches the real Catalog decision in its own transaction. */
const catalogEdge = (world: World) => {
  const state = { asked: 0, down: false, dropped: 0, unreadable: new Set<string>() };
  const transport: CatalogDocumentOwnerTransport = (request) =>
    Effect.gen(function* ask() {
      state.asked += 1;
      if (state.down) {
        return yield* Effect.fail({ status: 503 });
      }
      const scope = yield* sealedHandoffScope(world.tenantId);
      const standIn = makeExecutionStandIn(
        {},
        {
          answers: {},
          operationAt: DateTime.makeUnsafe('2026-12-10T00:00:00.000Z'),
          services: () => assignmentsOf(world, scope),
        },
      );
      const { result } = yield* runCatalogDocumentDisclosure(request, {
        access: {},
        call: standIn.call,
        execution: {
          compositionRevision: REVISION,
          identity: RequestExecutionSchema.make({ via: 'person' }),
          operationKey: 'commerce.catalog.api.catalog-document-disclosure',
          owningModuleKey: 'commerce.catalog',
        },
        readKey: 'commerce.catalog.api.catalog-document-disclosure',
        scope,
        transaction: standIn.transaction,
      });
      if (state.dropped > 0) {
        state.dropped -= 1;
        return yield* Effect.fail({ status: 504 });
      }
      return result;
    }).pipe(
      Effect.provideService(CatalogDocumentAssetCheck, ({ resourceId }) =>
        Effect.succeed(!state.unreadable.has(resourceId)),
      ),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_DOCUMENT_LINK_BASE_URL: LINK_BASE }),
      ),
      Effect.mapError(() => ({ status: 503 })),
      Effect.provide(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer)),
    );
  return { state, transport };
};

/** One Catalog product with one document assignment per asset. */
const catalogDocuments = Effect.fn('CatalogDocumentOwnerTest.seed')(function* seed(world: World, count: number) {
  const productId = yield* nextId;
  const assignmentSetId = yield* nextId;
  const documents = yield* Effect.forEach(
    Array.from({ length: count }, (_value, position) => position),
    (position) => Effect.all({ assetId: nextId, documentId: nextId, position: Effect.succeed(position + 1) }),
  );
  const { tenantId } = world;
  yield* world.database.inTenant(tenantId, (transaction) =>
    Effect.gen(function* insert() {
      yield* transaction.insert(products).values({
        createdByActionInvocationId: yield* nextId,
        createdByPrincipalId: yield* nextId,
        productId,
        tenantId,
      });
      yield* transaction
        .insert(catalogMediaAssignmentSets)
        .values({ assignmentSetId, currentRevision: 1, productId, tenantId });
      yield* transaction.insert(catalogMediaAssignments).values(
        documents.map(({ assetId, documentId, position }) => ({
          assignmentId: documentId,
          assignmentSetId,
          currentRevision: 1,
          ownerModuleId: 'core.media',
          ownerResourceId: assetId,
          ownerResourceType: 'core.media.asset',
          ownerTenantId: tenantId,
          position,
          purpose: 'manual',
          resourceKind: 'DOCUMENT',
          state: 'ACTIVE',
          tenantId,
        })),
      );
    }),
  );
  const change = (documentId: string, values: Partial<typeof catalogMediaAssignments.$inferInsert>) =>
    world.database.inTenant(tenantId, (transaction) =>
      transaction
        .update(catalogMediaAssignments)
        // Catalog changes an assignment only as its next revision
        .set({ ...values, currentRevision: 2 })
        .where(eq(catalogMediaAssignments.assignmentId, documentId)),
    );
  return { change, documents };
});

/** The delivery of the handoff worker, as the outbox hands it to the worker that asks the owners. */
const handoffCall = workerOwnerCall(
  {
    attemptNumber: 1,
    claimId: 'claim-1',
    compositionRevision: REVISION,
    consumerModuleKey: 'communications.core',
    deliveryId: 'delivery-1',
    domainEventId: 'event-1',
    legalEntityScope: 'forbidden',
    messageId: 'message-1',
    producerModuleKey: 'communications.core',
    tenantId: 'catalog-document-owner-test',
    tenantSequenceNo: 1n,
    topic: 'communications.core.message-handoff-requested.v1',
    workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF,
  },
  OWNER_ASK_CONSUMERS.PREPARE_HANDOFF,
);

const stepOnWire = (
  world: World,
  adapter: ReturnType<typeof resendAdapter>,
  transport: CatalogDocumentOwnerTransport,
  intentId: typeof MessageIntentIdSchema.Type,
) =>
  processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
    underOwnerCall(handoffCall),
    Effect.provide(
      Layer.mergeAll(
        world.portsFor(world.types),
        catalogDocumentOwnerLayer({ checkTimeout: '10 seconds' }, transport),
        adapter.deployed(variablesOf(senderOf(world.tenantId))),
        NodeCrypto.layer,
      ),
    ),
  );

const rateLimitedThenAccepting = (): ProviderSide => {
  let asked = 0;
  return (request) => {
    asked += 1;
    return asked === 1
      ? providerAnswering(429, { name: 'rate_limit_exceeded' })(request)
      : providerAnswering(200, { id: 'provider-message-1' })(request);
  };
};

const messageNaming = Effect.fn('CatalogDocumentOwnerTest.message')(function* message(
  count: number,
  provider: ProviderSide = providerAnswering(200, { id: 'provider-message-1' }),
) {
  const types = [
    documentType({
      documents: { ...documentPolicyOf(), documentOwner: 'commerce.catalog' },
      recovery: fixtureRecovery(3),
    }),
  ];
  const world = yield* documentWorld(types);
  const catalog = yield* catalogDocuments(world, count);
  const run = yield* world.runner.submit(
    world.tenantId,
    communicationRequest({
      bindings: [originalRecipient('customer-1')],
      documents: catalog.documents.map(({ documentId }) => ({
        documentId,
        moduleId: 'commerce.catalog',
        resourceType: 'commerce.catalog.document-assignment',
      })),
      occurrenceId: 'fixture-occurrence-1',
      tenantId: world.tenantId,
    }),
  );
  const result = decided(run);
  const intentId = yield* intentIdAt(result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : []);
  const adapter = resendAdapter(provider);
  const edge = catalogEdge(world);
  return {
    adapter,
    catalog,
    edge,
    intentId,
    step: () => stepOnWire(world, adapter, edge.transport, intentId),
    world,
  };
});

const linkOf = (assetId: string) => `${LINK_BASE}/core/media/assets/${assetId}/content`;

const reasonsOf = (processing: Effect.Success<ReturnType<typeof stepOnWire>>) =>
  processing.kind === 'STOPPED' ? processing.reasons.map(({ category }) => category) : [kindOf(processing)];

const pinnedAssets = (world: World, intentId: string) =>
  world
    .read((tx) => tx.select().from(intentDocumentPins).where(eq(intentDocumentPins.intentId, intentId)))
    .pipe(Effect.map((rows) => rows.map(({ assetId }) => assetId).toSorted()));

describe('a document message whose owner is Catalog (#1791)', () => {
  it.live('puts the link of each exact Catalog asset on the wire and pins those assets', () =>
    Effect.gen(function* links() {
      const { adapter, catalog, intentId, step, world } = yield* messageNaming(2);
      expect(kindOf(yield* step())).toBe('HANDED_OFF');
      const text = adapter.requests.map(sentText).join('');
      const assetIds = catalog.documents.map(({ assetId }) => assetId);
      for (const assetId of assetIds) {
        expect(text).toContain(linkOf(assetId));
      }
      expect(yield* pinnedAssets(world, intentId)).toEqual(assetIds.toSorted());
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('one removed document of two stops the whole message and names no asset', () =>
    Effect.gen(function* removed() {
      const { adapter, catalog, intentId, step, world } = yield* messageNaming(2);
      yield* catalog.change(catalog.documents[1]?.documentId ?? '', { state: 'REMOVED' });
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_OWNER_FORBIDDEN']);
      expect(adapter.requests).toEqual([]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('one of two assets Core Media no longer hands Catalog stops the whole message', () =>
    Effect.gen(function* unreadable() {
      const { adapter, catalog, edge, intentId, step, world } = yield* messageNaming(2);
      edge.state.unreadable.add(catalog.documents[1]?.assetId ?? '');
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_MEDIA_UNAVAILABLE']);
      expect(adapter.requests).toEqual([]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an unavailable Catalog sends nothing, and the same intent goes out once Catalog answers again', () =>
    Effect.gen(function* outage() {
      const { adapter, edge, step } = yield* messageNaming(1);
      edge.state.down = true;
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_OWNER_UNAVAILABLE']);
      expect(adapter.requests).toEqual([]);
      edge.state.down = false;
      expect(kindOf(yield* step())).toBe('HANDED_OFF');
      expect(adapter.requests).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a lost Catalog answer sends nothing, and the retry asks again and sends once', () =>
    Effect.gen(function* lost() {
      const { adapter, edge, step } = yield* messageNaming(1);
      edge.state.dropped = 1;
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_OWNER_UNAVAILABLE']);
      expect(adapter.requests).toEqual([]);
      expect(kindOf(yield* step())).toBe('HANDED_OFF');
      expect(adapter.requests).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a retry of an intent whose Catalog document now holds another asset never repoints the pin', () =>
    Effect.gen(function* stale() {
      const { adapter, catalog, intentId, step, world } = yield* messageNaming(1, rateLimitedThenAccepting());
      yield* step();
      const [first] = catalog.documents;
      const replacement = yield* nextId;
      yield* catalog.change(first?.documentId ?? '', { ownerResourceId: replacement });
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_PIN_NOT_CURRENT']);
      expect(adapter.requests).toHaveLength(1);
      expect(adapter.requests.map(sentText).join('')).not.toContain(replacement);
      expect(yield* pinnedAssets(world, intentId)).toEqual([first?.assetId]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
