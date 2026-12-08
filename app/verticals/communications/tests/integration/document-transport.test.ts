import { NodeCrypto } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import { CommunicationRequestIdSchema } from '../../shared/communication-intake.ts';
import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { intentDocumentPins } from '../../src/database/schema.ts';
import { approvedMessageTypes } from '../../src/domain/catalog/approved-registry.ts';
import { processIntentHandoff, requireRedeliveryWhenRetryDue } from '../../src/handoff/process-intent-handoff.ts';
import { fixtureRecovery } from '../unit/support/catalog-fixtures.ts';
import { privacyNotAllowed } from '../unit/support/privacy-fixtures.ts';
import { ORIGINAL_ADDRESS } from '../unit/support/recipient-fixtures.ts';
import { assetRef, LINK_CANARY, openLinkOf } from '../support/document-owner-double.ts';
import { documentType, documentWorld } from '../support/document-world.spec.ts';
import { intentIdAt, scopedIn } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { communicationRequest, originalRecipient } from '../support/intake-fixtures.ts';
import { decided } from '../support/intake-world.ts';
import { nativeServices } from '../support/persistence.fixture.ts';
import { attemptsOf, kindOf } from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, sentText, variablesOf } from '../support/resend-adapter-world.ts';
import type { ProviderSide } from '../support/resend-adapter-world.ts';

/**
 * [#1680, #1606/#1608] What a document-bearing message really puts on the wire: the REAL pre-handoff step, the REAL pin and
 * routines on native PostgreSQL and the REAL Messaging Adapter, over a counting TEST DOUBLE of the provider's HTTP side.
 * The document owner is a LABELLED DOUBLE (no owner publishes one, no Core Media byte exists and no approved production type
 * declares a document), as are the recipient, Privacy and release owners. So this proves what Ontos would send for an owner's
 * answer, never that a real Asset is stored, authorized or openable: the live document evidence is NOT_RUN.
 */

const SentSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const accepting = () => providerAnswering(200, { id: 'provider-message-1' });

/** The provider refuses the first request for its rate limit and accepts every later one. */
const rateLimitedThenAccepting = (): ProviderSide => {
  let asked = 0;
  return (request) => {
    asked += 1;
    return asked === 1 ? providerAnswering(429, { name: 'rate_limit_exceeded' })(request) : accepting()(request);
  };
};

const answerLost: ProviderSide = (request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
    }),
  );

const stepOnWire = (
  world: World,
  adapter: ReturnType<typeof resendAdapter>,
  intentId: typeof MessageIntentIdSchema.Type,
) =>
  processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
    Effect.provide(
      Layer.mergeAll(
        world.portsFor(world.types),
        adapter.deployed(variablesOf(senderOf(world.tenantId))),
        NodeCrypto.layer,
      ),
    ),
  );

/** One message naming `documents`, decided, with the adapter of one deployment over `provider`. */
const messageNaming = Effect.fn('DocumentTransportTest.message')(function* message(options: {
  readonly attachment?: boolean;
  readonly documents?: readonly string[];
  readonly provider?: ProviderSide;
}) {
  const base = documentType({ recovery: fixtureRecovery(3) });
  const types = [
    options.attachment === true
      ? documentType({
          documents: {
            ...documentType().documents,
            attachment: { approvalKey: 'fixture.rule.attachment', kind: 'APPROVED' },
          },
          recovery: fixtureRecovery(3),
        })
      : base,
  ];
  const world = yield* documentWorld(types);
  world.documents.assign('doc-1', assetRef('asset-1'));
  world.documents.assign('doc-2', assetRef('asset-2'));
  const run = yield* world.runner.submit(
    world.tenantId,
    communicationRequest({
      bindings: [originalRecipient('customer-1')],
      documents: (options.documents ?? ['doc-1']).map((documentId) =>
        options.attachment === true ? { documentId, form: 'ATTACHMENT' as const } : { documentId },
      ),
      occurrenceId: 'fixture-occurrence-1',
      tenantId: world.tenantId,
    }),
  );
  const result = decided(run);
  const intentId = yield* intentIdAt(result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : []);
  const adapter = resendAdapter(options.provider ?? accepting());
  return {
    adapter,
    intentId,
    requestId: CommunicationRequestIdSchema.make(result.requestId),
    /** One delivery of the step, with the adapter built anew as a restarted worker builds it. */
    step: () => stepOnWire(world, adapter, intentId),
    world,
  };
});

const wireOf = (adapter: ReturnType<typeof resendAdapter>) =>
  adapter.requests.map((request) => Schema.decodeUnknownSync(SentSchema)(sentText(request)));

const pinnedAssets = (world: World, intentId: string) =>
  world
    .read((tx) => tx.select().from(intentDocumentPins).where(eq(intentDocumentPins.intentId, intentId)))
    .pipe(Effect.map((rows) => rows.map(({ assetId, form }) => `${form}:${assetId}`).toSorted()));

const reasonsOf = (processing: Effect.Success<ReturnType<typeof stepOnWire>>) =>
  processing.kind === 'STOPPED' ? processing.reasons.map(({ category }) => category) : [kindOf(processing)];

describe('a document message on the wire of the composed Messaging Adapter (#1680)', () => {
  it.live('sends the authorized link of the pinned Asset to the original address, and no bytes or attachment', () =>
    Effect.gen(function* link() {
      const { adapter, intentId, step, world } = yield* messageNaming({ documents: ['doc-1', 'doc-2'] });
      expect(kindOf(yield* step())).toBe('HANDED_OFF');
      yield* step();
      const [attempt] = yield* attemptsOf(world, intentId);
      const [sent, ...others] = wireOf(adapter);
      expect(others).toEqual([]);
      // the whole request: these fields and no other, so nothing carries a byte of a document
      expect(Object.keys(sent ?? {}).toSorted()).toEqual(['from', 'html', 'subject', 'tags', 'text', 'to']);
      expect(sent?.['to']).toEqual([ORIGINAL_ADDRESS]);
      const text = String(sent?.['text']);
      expect(text).toContain(openLinkOf('asset-1', attempt?.attemptId ?? 'none'));
      expect(text).toContain(openLinkOf('asset-2', attempt?.attemptId ?? 'none'));
      expect(text.split(LINK_CANARY)).toHaveLength(3);
      expect(yield* pinnedAssets(world, intentId)).toEqual(['LINK:asset-1', 'LINK:asset-2']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an owner that names another Asset before the retry gets no second request, and the pin stays', () =>
    Effect.gen(function* changed() {
      const { adapter, intentId, step, world } = yield* messageNaming({ provider: rateLimitedThenAccepting() });
      yield* step();
      world.documents.assign('doc-1', assetRef('asset-9'));
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_PIN_NOT_CURRENT']);
      yield* step();
      expect(adapter.requests).toHaveLength(1);
      expect(adapter.requests.map(sentText).join('')).not.toContain('asset-9');
      expect(yield* pinnedAssets(world, intentId)).toEqual(['LINK:asset-1']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a proven non-acceptance with a rule retries the same pinned Asset under a new idempotency key', () =>
    Effect.gen(function* retried() {
      const { adapter, intentId, step, world } = yield* messageNaming({ provider: rateLimitedThenAccepting() });
      yield* step();
      expect(kindOf(yield* step())).toBe('HANDED_OFF');
      const [first, second] = yield* attemptsOf(world, intentId);
      const texts = wireOf(adapter).map((sent) => String(sent['text']));
      expect(texts).toHaveLength(2);
      expect(texts[1]).toBe(texts[0]?.replaceAll(first?.attemptId ?? 'none', second?.attemptId ?? 'none'));
      expect(adapter.requests.map(({ headers }) => headers['idempotency-key'])).toEqual([
        `ontos-production-attempt-${first?.attemptId ?? ''}`,
        `ontos-production-attempt-${second?.attemptId ?? ''}`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  const LOSSES: readonly (readonly [string, (world: World) => void, string])[] = [
    [
      'the document owner now forbids it',
      (world) => {
        world.documents.assign('doc-1', assetRef('asset-1'), { disclosure: 'FORBIDDEN' });
      },
      'DOCUMENT_OWNER_FORBIDDEN',
    ],
    [
      'Media is unavailable',
      (world) => {
        world.documents.assign('doc-1', assetRef('asset-1'), { media: 'UNAVAILABLE' });
      },
      'DOCUMENT_MEDIA_UNAVAILABLE',
    ],
    [
      'the document owner cannot be asked',
      (world) => {
        world.documents.setOutage(true);
      },
      'DOCUMENT_OWNER_UNAVAILABLE',
    ],
    [
      'Privacy is withdrawn while the owner prepares the link',
      (world) => {
        world.documents.afterNextResolve(
          Effect.sync(() => {
            world.privacy.answers.set('customer-1', privacyNotAllowed());
          }),
        );
      },
      'PRIVACY_NOT_ALLOWED',
    ],
  ];

  it.live.each(LOSSES)('%s: nothing reaches the provider', ([, lose, category]) =>
    Effect.gen(function* lost() {
      const { adapter, intentId, step, world } = yield* messageNaming({});
      lose(world);
      expect(reasonsOf(yield* step())).toEqual([category]);
      expect(adapter.requests).toEqual([]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an approved attachment is not supported: no request, and no link is put in its place', () =>
    Effect.gen(function* attachment() {
      const { adapter, intentId, step, world } = yield* messageNaming({ attachment: true });
      expect(reasonsOf(yield* step())).toEqual(['DOCUMENT_ATTACHMENT_UNSUPPORTED']);
      expect(adapter.requests).toEqual([]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
      expect(yield* pinnedAssets(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live(
    'an approved attachment stops as unsupported before the owner is asked, also while the owner is down (T3-36)',
    () =>
      Effect.gen(function* attachmentWhileOwnerDown() {
        const { adapter, intentId, step, world } = yield* messageNaming({ attachment: true });
        world.documents.setOutage(true);
        const processing = yield* step();
        expect(processing).toMatchObject({
          kind: 'STOPPED',
          reasons: [{ category: 'DOCUMENT_ATTACHMENT_UNSUPPORTED', proven: true }],
        });
        // never an owner outage that Core would be asked to redeliver
        yield* requireRedeliveryWhenRetryDue(processing);
        expect(world.documents.asked).toEqual([]);
        expect(adapter.requests).toEqual([]);
        expect(yield* attemptsOf(world, intentId)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a lost provider answer leaves the document message unknown with one request and one owner evaluation', () =>
    Effect.gen(function* unknown() {
      const { adapter, intentId, step, world } = yield* messageNaming({ provider: answerLost });
      yield* step();
      world.documents.assign('doc-1', assetRef('asset-9'));
      expect(kindOf(yield* step())).toBe('SKIPPED:RECONCILIATION_REQUIRED');
      expect(adapter.requests).toHaveLength(1);
      // the owner is asked three times in one evaluation: when the message is composed, as the last question of the
      // preparation and in the final reading after the begin, right before the call permit
      expect(world.documents.asked).toHaveLength(3);
      expect(yield* pinnedAssets(world, intentId)).toEqual(['LINK:asset-1']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.effect('no approved production message type declares a document, so no live document scenario exists', () =>
    Effect.sync(() => {
      expect(approvedMessageTypes.length).toBeGreaterThan(0);
      expect(approvedMessageTypes.filter((type) => type.documents !== undefined)).toEqual([]);
    }),
  );
});
