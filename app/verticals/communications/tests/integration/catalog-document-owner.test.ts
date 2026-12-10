import { CatalogDocumentDisclosureResponseSchema } from '@app/catalog-customer-product-contracts/catalog-document-disclosure';
import { NodeCrypto } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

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
 * [#1791] A document message whose document owner is Catalog: the REAL Communications adapter, pre-handoff step, pin and
 * Messaging Adapter on native PostgreSQL. Catalog is a double that answers in its public contract; its real decision over
 * real Catalog rows runs in Catalog's `catalog-document-disclosure-postgres`, and Core Media's real answer in the Shell's
 * `core-media-e2e-document-download`. The other substitutes are the recipient, Privacy and release owners and the
 * provider's HTTP side.
 */

const LINK_BASE = 'https://shell.example.test/api';
const REVISION = 'a'.repeat(64);

const linkOf = (assetId: string) => `${LINK_BASE}/core/media/assets/${assetId}/content`;

/** One document per asset; the double keeps which asset each document holds now. */
const catalogDouble = Effect.fn('CatalogDocumentOwnerTest.catalog')(function* double(world: World, count: number) {
  const documents = yield* Effect.forEach(Array.from({ length: count }), () =>
    Effect.all({ assetId: nextId, documentId: nextId }),
  );
  const state = {
    asked: 0,
    assetOf: new Map(documents.map(({ assetId, documentId }) => [documentId, assetId])),
    down: false,
    dropped: 0,
    unreadable: new Set<string>(),
  };
  const answerFor = (request: Parameters<CatalogDocumentOwnerTransport>[0]) => {
    const assetId = state.assetOf.get(request.documentRef.resourceId);
    if (assetId === undefined) {
      return { status: 'FORBIDDEN' } as const;
    }
    if (state.unreadable.has(assetId)) {
      return { status: 'MEDIA_UNAVAILABLE' } as const;
    }
    return {
      assetRef: {
        moduleId: 'core.media',
        resourceId: assetId,
        resourceType: 'core.media.asset',
        tenantId: world.tenantId,
      },
      attemptId: request.attemptId,
      link: linkOf(assetId),
      recipientRef: request.recipientRef,
      revision: 1,
      status: 'APPROVED',
    } as const;
  };
  const transport: CatalogDocumentOwnerTransport = (request) =>
    Effect.suspend(() => {
      state.asked += 1;
      if (state.down) {
        return Effect.fail({ status: 503 });
      }
      if (state.dropped > 0) {
        state.dropped -= 1;
        return Effect.fail({ status: 504 });
      }
      return Schema.encodeEffect(CatalogDocumentDisclosureResponseSchema)(answerFor(request)).pipe(
        Effect.mapError(() => ({ status: 500 })),
      );
    });
  return { documents, state, transport };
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
  const catalog = yield* catalogDouble(world, count);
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
  return {
    adapter,
    catalog,
    intentId,
    step: () => stepOnWire(world, adapter, catalog.transport, intentId),
    world,
  };
});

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
      catalog.state.assetOf.delete(catalog.documents[1]?.documentId ?? '');
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_OWNER_FORBIDDEN']);
      expect(adapter.requests).toEqual([]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('one of two assets Core Media no longer hands Catalog stops the whole message', () =>
    Effect.gen(function* unreadable() {
      const { adapter, catalog, intentId, step, world } = yield* messageNaming(2);
      catalog.state.unreadable.add(catalog.documents[1]?.assetId ?? '');
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_MEDIA_UNAVAILABLE']);
      expect(adapter.requests).toEqual([]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an unavailable Catalog sends nothing, and the same intent goes out once Catalog answers again', () =>
    Effect.gen(function* outage() {
      const { adapter, catalog, step } = yield* messageNaming(1);
      catalog.state.down = true;
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_OWNER_UNAVAILABLE']);
      expect(adapter.requests).toEqual([]);
      catalog.state.down = false;
      expect(kindOf(yield* step())).toBe('HANDED_OFF');
      expect(adapter.requests).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a lost Catalog answer sends nothing, and the retry asks again and sends once', () =>
    Effect.gen(function* lost() {
      const { adapter, catalog, step } = yield* messageNaming(1);
      catalog.state.dropped = 1;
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
      catalog.state.assetOf.set(first?.documentId ?? '', replacement);
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_PIN_NOT_CURRENT']);
      expect(adapter.requests).toHaveLength(1);
      expect(adapter.requests.map(sentText).join('')).not.toContain(replacement);
      expect(yield* pinnedAssets(world, intentId)).toEqual([first?.assetId]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
