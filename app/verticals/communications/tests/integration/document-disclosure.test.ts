import { findPostgresFailure } from '@app/core-runtime';

import { and, eq, sql } from 'drizzle-orm';
import { Layer, DateTime, Effect, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { CommunicationRequestIdSchema } from '../../shared/communication-intake.ts';
import { intentDocumentPins } from '../../src/database/schema.ts';
import {
  workerBeginAttemptRoutine,
  workerFinishAttemptRoutine,
  workerPinDocumentRoutine,
} from '../../src/persistence/communications-routines.ts';
import { attemptIdOf } from '../../src/domain/intake/identity.ts';
import { projectMessageHistoryItem } from '../../src/history/message-history-projection.ts';
import { DocumentStopReasonSchema, stopIsProven } from '../../src/domain/documents/disclosure.ts';
import type { DocumentStopReason } from '../../src/domain/documents/disclosure.ts';
import { fixtureRecovery, fixtureType } from '../unit/support/catalog-fixtures.ts';
import { privacyNotAllowed } from '../unit/support/privacy-fixtures.ts';
import { assetRef, foreignAssetRef, openLinkOf } from '../support/document-owner-double.ts';
import { documentPolicyOf, documentType, documentWorld } from '../support/document-world.spec.ts';
import { historyOf, intentHistoryOf, intentIdAt } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { communicationRequest, handoffDouble, originalRecipient } from '../support/intake-fixtures.ts';
import { decided, intakeWorld } from '../support/intake-world.ts';
import { adminClient, makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { answers, attemptsOf, kindOf, recoveriesOf, stepWith, stopsOf } from '../support/recovery-world.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1409] The document disclosure of the pre-handoff step, on native PostgreSQL as the runtime role and through the REAL scoped
 * routines. No document owner publishes a Read Communications may call, and Core Media's Reads admit no Communications caller:
 * the owner is the LABELLED DOUBLE of the
 * port, so these tests prove how Communications ASKS, pins and stops, never that a real Media Asset is stored or authorized.
 * The Messaging Adapter is a labelled double too and records every call, so "nothing was submitted" is a measured fact.
 */
const setup = (types: readonly ReturnType<typeof fixtureType>[]) => documentWorld(types);
/** A world whose approved text has no slot at all, for a message or a type that carries no document. */
const plainSetup = (types: readonly ReturnType<typeof fixtureType>[]) =>
  makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database, { types })));

const policy = documentPolicyOf;
const linkType = documentType;
const recoverableLinkType = () => linkType({ recovery: fixtureRecovery(3) });

type NamedDocument = NonNullable<Parameters<typeof communicationRequest>[0]['documents']>[number];

/** One request that names `documents`, decided through the public intake. */
const decideWith = Effect.fn('DocumentDisclosureTest.decideWith')(function* decideRequest(
  world: World,
  documents: readonly NamedDocument[],
  occurrenceId = 'fixture-occurrence-1',
) {
  const run = yield* world.runner.submit(
    world.tenantId,
    communicationRequest({
      bindings: [originalRecipient('customer-1')],
      documents,
      occurrenceId,
      tenantId: world.tenantId,
    }),
  );
  const result = decided(run);
  const intents = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
  return { intentId: yield* intentIdAt(intents), requestId: CommunicationRequestIdSchema.make(result.requestId) };
});

const pinsOf = (world: World, intentId: string) =>
  world.read((tx) =>
    tx
      .select()
      .from(intentDocumentPins)
      .where(and(eq(intentDocumentPins.tenantId, world.tenantId), eq(intentDocumentPins.intentId, intentId))),
  );

/** The provider refuses the first attempt (a temporary refusal) and accepts every later one. */
const refusedThenAccepted = () => {
  let answered = 0;
  return handoffDouble(() => {
    const answer = answered === 0 ? answers.rateLimited : answers.accepted;
    answered += 1;
    return answer();
  });
};

const stoppedReasons = (processing: Effect.Success<ReturnType<typeof stepWith>>) =>
  processing.kind === 'STOPPED'
    ? processing.reasons.map(({ category, proven }) => `${category}:${String(proven)}`)
    : [];

const sqlStateOf = (failure: Parameters<typeof findPostgresFailure>[0]) =>
  Option.match(findPostgresFailure(failure), { onNone: () => 'none', onSome: ({ code }) => code });

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a message type without documents is exactly what it always was (#1409)',
  (suite) => {
    suite.effect('a request that names no document never asks the owner, pins nothing and hands off no document', () =>
      Effect.gen(function* noDocuments() {
        for (const type of [fixtureType(), fixtureType({ documents: policy() })]) {
          const world = yield* plainSetup([type]);
          const handoff = handoffDouble();
          const { intentId } = yield* decideWith(world, []);
          expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
          expect(handoff.calls).toHaveLength(1);
          expect(handoff.calls[0]?.documents).toEqual([]);
          expect(world.documents.asked).toEqual([]);
          expect(yield* pinsOf(world, intentId)).toEqual([]);
        }
      }),
    );

    suite.effect('a document named for a type that approved none is a proven stop, never silently dropped', () =>
      Effect.gen(function* notApproved() {
        const world = yield* plainSetup([fixtureType()]);
        const handoff = handoffDouble();
        const { intentId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
        const processing = yield* stepWith(world, handoff, intentId);
        expect(stoppedReasons(processing)).toEqual(['DOCUMENT_NOT_APPROVED_FOR_TYPE:true']);
        expect(handoff.calls).toEqual([]);
        expect(world.documents.asked).toEqual([]);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a document-bearing type end to end through the worker (#1409)',
  (suite) => {
    suite.effect(
      'a LINK is the default: the owner approves, the exact Asset is pinned and handed off as a reference only',
      () =>
        Effect.gen(function* link() {
          const world = yield* setup([linkType()]);
          world.documents.assign('doc-1', assetRef('asset-1'));
          const handoff = handoffDouble();
          const { intentId, requestId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
          expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
          expect(handoff.calls[0]?.documents).toEqual([
            {
              assetRef: assetRef('asset-1'),
              classification: 'fixture.classification.customer',
              documentRef: {
                moduleId: 'fixture.documents',
                resourceId: 'doc-1',
                resourceType: 'fixture.documents.document',
              },
              form: 'LINK',
              position: 0,
              recipientScope: 'ORIGINAL_RECIPIENT',
              revision: 1,
            },
          ]);
          // the recipient and Privacy gates were asked in the SAME evaluation, before the owner and before the handoff
          expect(world.privacy.queries.length).toBeGreaterThan(0);
          // composing, the last question of the preparation, and the final reading before the call permit
          expect(world.documents.asked).toEqual([
            { kind: 'resolve', subject: 'LINK:doc-1' },
            { kind: 'resolve', subject: 'LINK:doc-1' },
            { kind: 'resolve', subject: 'LINK:doc-1' },
          ]);
          expect(yield* pinsOf(world, intentId)).toMatchObject([
            {
              assetId: 'asset-1',
              assetModule: 'core.media',
              assetType: 'core.media.asset',
              form: 'LINK',
              position: 0,
              revision: 1,
            },
          ]);
          // the document list carries references only; the owner's link is in the body of this one attempt and nowhere else
          expect(JSON.stringify(handoff.calls[0]?.documents)).not.toMatch(/https?:|bytes|url/iu);
          const [attempt] = yield* attemptsOf(world, intentId);
          const body = openLinkOf('asset-1', attempt?.attemptId ?? 'none');
          expect(Redacted.value(handoff.calls[0]?.text ?? Redacted.make(''))).toContain(body);
          expect(Redacted.value(handoff.calls[0]?.html ?? Redacted.make(''))).toContain(body);
          expect(world.release.requests[0]?.ownerSlots).toEqual([]);
          expect((yield* intentHistoryOf(world, requestId)).history.summary.status).toBe('PROVIDER_ACCEPTED');
        }),
    );

    suite.effect(
      '[#1617] an ATTACHMENT the type and its owner approved still reaches no transport: the prepared input carries links only',
      () =>
        Effect.gen(function* attachment() {
          const world = yield* setup([linkType({ documents: policy(true) })]);
          world.documents.assign('doc-1', assetRef('asset-1'));
          const handoff = handoffDouble();
          const { intentId, requestId } = yield* decideWith(world, [{ documentId: 'doc-1', form: 'ATTACHMENT' }]);
          expect(stoppedReasons(yield* stepWith(world, handoff, intentId))).toEqual([
            'DOCUMENT_ATTACHMENT_UNSUPPORTED:true',
          ]);
          // neither dropped nor turned into a link: nothing is bound, submitted, pinned, attempted or released
          expect([handoff.bound, handoff.calls, world.release.requests]).toEqual([[], [], []]);
          expect(yield* pinsOf(world, intentId)).toEqual([]);
          expect(yield* attemptsOf(world, intentId)).toEqual([]);
          expect((yield* historyOf(world, requestId)).feed.messages[0]).toMatchObject({
            attention: 'FAILURE',
            reason: 'DOCUMENT_ATTACHMENT_UNSUPPORTED',
          });
          // no transport carries an attachment, so its owner is never asked (T3-36)
          expect(world.documents.asked).toEqual([]);
          // a type that approved only the link never discloses an attachment, and never even asks the owner
          const linkOnly = yield* setup([linkType()]);
          linkOnly.documents.assign('doc-1', assetRef('asset-1'));
          const refused = handoffDouble();
          const second = yield* decideWith(linkOnly, [{ documentId: 'doc-1', form: 'ATTACHMENT' }]);
          expect(stoppedReasons(yield* stepWith(linkOnly, refused, second.intentId))).toEqual([
            'ATTACHMENT_NOT_APPROVED_FOR_TYPE:true',
          ]);
          expect(refused.calls).toEqual([]);
          expect(linkOnly.documents.asked).toEqual([]);
        }),
    );

    suite.effect(
      '[#1634] an attachment that stops a Technical Retry is the recovery evaluation of the earlier attempt',
      () =>
        Effect.gen(function* attachmentOnRetry() {
          const world = yield* setup([linkType({ documents: policy(true), recovery: fixtureRecovery(3) })]);
          world.documents.assign('doc-1', assetRef('asset-1'));
          const handoff = handoffDouble();
          const { intentId, requestId } = yield* decideWith(world, [{ documentId: 'doc-1', form: 'ATTACHMENT' }]);
          // no path of this release begins an attempt for an attachment, so the earlier refused attempt is recorded through
          // the scoped routines themselves, as a release that could submit attachments would have left it
          const attemptId = yield* attemptIdOf(intentId, 1);
          yield* world.database.inTenant(world.tenantId, (transaction) =>
            transaction
              .invoke(workerBeginAttemptRoutine, [intentId, attemptId, 1])
              .pipe(
                Effect.andThen(
                  transaction.invoke(workerFinishAttemptRoutine, [
                    attemptId,
                    'REJECTED',
                    { kind: 'REJECTED', reason: 'rate_limited' },
                  ]),
                ),
              ),
          );
          expect(stoppedReasons(yield* stepWith(world, handoff, intentId))).toEqual([
            'DOCUMENT_ATTACHMENT_UNSUPPORTED:true',
          ]);
          expect(yield* recoveriesOf(world, intentId)).toMatchObject([
            { code: 'DOCUMENT_ATTACHMENT_UNSUPPORTED', outcome: 'STOPPED', proven: true },
          ]);
          expect([handoff.bound, handoff.calls]).toEqual([[], []]);
          expect(yield* attemptsOf(world, intentId)).toHaveLength(1);
          expect((yield* historyOf(world, requestId)).feed.messages[0]).toMatchObject({
            reason: 'DOCUMENT_ATTACHMENT_UNSUPPORTED',
          });
        }),
    );

    suite.effect(
      'the Current recipient and Privacy gates come first: a message they stop never reaches the document owner',
      () =>
        Effect.gen(function* gatesFirst() {
          const world = yield* setup([linkType({ documents: policy(true) })]);
          world.documents.assign('doc-1', assetRef('asset-1'));
          const handoff = handoffDouble();
          const { intentId } = yield* decideWith(world, [{ documentId: 'doc-1', form: 'ATTACHMENT' }]);
          // Privacy changed after the decision: the step asks it again NOW
          world.privacy.answers.set('customer-1', privacyNotAllowed());
          const processing = yield* stepWith(world, handoff, intentId);
          expect(processing.kind).toBe('STOPPED');
          expect(stoppedReasons(processing).some((reason) => reason.startsWith('DOCUMENT_'))).toBe(false);
          expect(world.documents.asked).toEqual([]);
          expect(handoff.calls).toEqual([]);
        }),
    );
  },
);

interface StopCase {
  readonly assign?: Parameters<World['documents']['assign']>[2] & { readonly asset?: ReturnType<typeof assetRef> };
  readonly document?: Partial<NamedDocument>;
  readonly outage?: boolean;
  readonly reason: DocumentStopReason;
  readonly type?: ReturnType<typeof fixtureType>;
}

const STOP_CASES: readonly StopCase[] = [
  { document: { moduleId: 'fixture.other-module' }, reason: 'DOCUMENT_OWNER_MISMATCH' },
  { document: { classification: 'fixture.classification.other' }, reason: 'DOCUMENT_CLASSIFICATION_MISMATCH' },
  { document: { recipientScope: 'ANOTHER_RECIPIENT' }, reason: 'DOCUMENT_RECIPIENT_SCOPE_MISMATCH' },
  { assign: { asset: foreignAssetRef('foreign-1') }, reason: 'DOCUMENT_ASSET_NOT_CORE_MEDIA' },
  { assign: { disclosure: 'FORBIDDEN' }, reason: 'DOCUMENT_OWNER_FORBIDDEN' },
  { assign: { claimedRevision: 2 }, reason: 'DOCUMENT_REVISION_NOT_CURRENT' },
  { assign: { media: 'UNAVAILABLE' }, reason: 'DOCUMENT_MEDIA_UNAVAILABLE' },
  { outage: true, reason: 'DOCUMENT_OWNER_UNAVAILABLE' },
  { assign: { link: 'NONE' }, reason: 'DOCUMENT_OWNER_UNAVAILABLE' },
  // the owner echoes what it prepared for: another recipient or attempt is detected and never reaches the transport
  { assign: { preparedFor: { recipientRef: assetRef('another-recipient') } }, reason: 'DOCUMENT_RECIPIENT_MISMATCH' },
  { assign: { preparedFor: { attemptId: 'another-attempt' } }, reason: 'DOCUMENT_OWNER_UNAVAILABLE' },
  {
    reason: 'DOCUMENT_FORM_UNSUPPORTED',
    // a link policy that names no body slot
    type: documentType({ documents: { ...documentPolicyOf(), linkSlot: 'fixture_other_slot' } }),
  },
];

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'every document stop reason is truthful, closed and visible to the source (#1409)',
  (suite) => {
    it('lists the vocabulary: a policy mismatch is proven; an omitted link slot or a silent media or owner is not', () => {
      expect(DocumentStopReasonSchema.literals.filter((reason) => !stopIsProven(reason)).toSorted()).toEqual([
        'DOCUMENT_LINK_SLOT_OMITTED',
        'DOCUMENT_MEDIA_UNAVAILABLE',
        'DOCUMENT_OWNER_UNAVAILABLE',
      ]);
    });

    for (const stopCase of STOP_CASES) {
      suite.effect(
        `stops with ${stopCase.reason} (case ${String(STOP_CASES.indexOf(stopCase))}), submits nothing and shows the reason in the history and the feed`,
        () =>
          Effect.gen(function* stops() {
            const world = yield* setup([stopCase.type ?? linkType()]);
            const { asset, ...overrides } = stopCase.assign ?? {};
            world.documents.assign('doc-1', asset ?? assetRef('asset-1'), overrides);
            world.documents.setOutage(stopCase.outage === true);
            const handoff = handoffDouble();
            const { intentId, requestId } = yield* decideWith(world, [{ documentId: 'doc-1', ...stopCase.document }]);
            const proven = stopIsProven(stopCase.reason);
            expect(stoppedReasons(yield* stepWith(world, handoff, intentId))).toEqual([
              `${stopCase.reason}:${String(proven)}`,
            ]);
            expect(handoff.calls).toEqual([]);
            expect(yield* pinsOf(world, intentId)).toEqual([]);
            // an unproven stop holds the message for a new evaluation; a proven one is a failure the source owner decides on
            const record = yield* intentHistoryOf(world, requestId);
            expect(record.history.summary.status).toBe(proven ? 'SUPPRESSED' : 'HELD_UNPROVEN');
            const history = yield* historyOf(world, requestId);
            const { feed, intents } = history;
            expect(feed.messages[0]?.attention).toBe(proven ? 'FAILURE' : 'NEEDS_REEVALUATION');
            // a stop BEFORE any attempt has no recovery evaluation: the feed still carries the stop's own closed code (#1409)
            expect(feed.messages[0]?.reason).toBe(stopCase.reason);
            expect(record.history.entries.flatMap(({ reasonCodes }) => reasonCodes)).toContain(stopCase.reason);
            // the Read is derived from the same facts: it lists the very reason the source is told, with the same attention
            const item = yield* Option.match(Option.fromNullishOr(intents[0]), {
              onNone: () => Effect.die('the request has one intent'),
              onSome: (intent) => projectMessageHistoryItem(history, intent, { includeEndpointMask: false }),
            });
            expect(item.headline.reasonCodes).toContain(stopCase.reason);
            expect(item.headline.attention).toBe(feed.messages[0]?.attention);
          }),
      );
    }

    suite.effect('an unavailable media or owner is recoverable by the next evaluation; a proven stop is final', () =>
      Effect.gen(function* recoverable() {
        const world = yield* setup([linkType()]);
        world.documents.assign('doc-1', assetRef('asset-1'), { media: 'UNAVAILABLE' });
        const handoff = handoffDouble();
        const { intentId, requestId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
        expect(stoppedReasons(yield* stepWith(world, handoff, intentId))).toEqual(['DOCUMENT_MEDIA_UNAVAILABLE:false']);
        world.documents.setOutage(true);
        expect(stoppedReasons(yield* stepWith(world, handoff, intentId))).toEqual(['DOCUMENT_OWNER_UNAVAILABLE:false']);
        expect(yield* stopsOf(world, intentId)).toHaveLength(2);
        expect(handoff.calls).toEqual([]);
        // the owner answers again: evaluation N+1 supersedes the unproven stops and the message goes out with its pin
        world.documents.setOutage(false);
        world.documents.assign('doc-1', assetRef('asset-1'));
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
        expect(handoff.calls).toHaveLength(1);
        expect((yield* intentHistoryOf(world, requestId)).history.summary.status).toBe('PROVIDER_ACCEPTED');
        // a proven stop is final whatever the owner says later
        const final = yield* setup([linkType()]);
        final.documents.assign('doc-1', assetRef('asset-1'));
        const second = yield* decideWith(final, [{ documentId: 'doc-1', moduleId: 'fixture.other-module' }]);
        expect(stoppedReasons(yield* stepWith(final, handoff, second.intentId))).toEqual([
          'DOCUMENT_OWNER_MISMATCH:true',
        ]);
        expect(kindOf(yield* stepWith(final, handoff, second.intentId))).toBe('SKIPPED:ALREADY_STOPPED');
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'two first evaluations that resolved different Assets never both go on (#1409)',
  (suite) => {
    suite.effect(
      'the first writer wins: the other evaluation stops with DOCUMENT_PIN_NOT_CURRENT and never adopts the stored pin',
      () =>
        Effect.gen(function* firstWriteRace() {
          const world = yield* setup([linkType()]);
          world.documents.assign('doc-1', assetRef('asset-1'));
          const handoff = handoffDouble();
          const { intentId, requestId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
          // between this evaluation's owner answer (asset-1) and its pin, a concurrent evaluation that resolved ANOTHER Asset pins first
          world.documents.afterNextResolve(
            world.database
              .inTenant(world.tenantId, (tx) =>
                tx.invoke(workerPinDocumentRoutine, [
                  intentId,
                  0,
                  'fixture.documents',
                  'fixture.documents.document',
                  'doc-1',
                  'fixture.classification.customer',
                  'LINK',
                  'core.media',
                  'core.media.asset',
                  'asset-2',
                  1,
                ]),
              )
              .pipe(Effect.orDie, Effect.asVoid),
          );
          expect(stoppedReasons(yield* stepWith(world, handoff, intentId))).toEqual(['DOCUMENT_PIN_NOT_CURRENT:true']);
          expect(handoff.calls).toEqual([]);
          // the stored pin is the first writer's, untouched
          expect(yield* pinsOf(world, intentId)).toMatchObject([{ assetId: 'asset-2' }]);
          const { feed } = yield* historyOf(world, requestId);
          expect(feed.messages[0]).toMatchObject({ attention: 'FAILURE', reason: 'DOCUMENT_PIN_NOT_CURRENT' });
        }),
    );

    suite.effect('two evaluations that resolved the SAME Asset both keep the one stored pin', () =>
      Effect.gen(function* sameAsset() {
        const world = yield* setup([linkType()]);
        world.documents.assign('doc-1', assetRef('asset-1'));
        const handoff = handoffDouble();
        const { intentId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
        world.documents.afterNextResolve(
          world.database
            .inTenant(world.tenantId, (tx) =>
              tx.invoke(workerPinDocumentRoutine, [
                intentId,
                0,
                'fixture.documents',
                'fixture.documents.document',
                'doc-1',
                'fixture.classification.customer',
                'LINK',
                'core.media',
                'core.media.asset',
                'asset-1',
                1,
              ]),
            )
            .pipe(Effect.orDie, Effect.asVoid),
        );
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
        expect(yield* pinsOf(world, intentId)).toHaveLength(1);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a Technical Retry hands off the SAME pinned Asset (#1409)',
  (suite) => {
    suite.effect('the owner confirms the pin again and the retry carries the very same link', () =>
      Effect.gen(function* samePin() {
        const world = yield* setup([recoverableLinkType()]);
        world.documents.assign('doc-1', assetRef('asset-1'));
        const handoff = refusedThenAccepted();
        const { intentId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
        yield* stepWith(world, handoff, intentId);
        yield* stepWith(world, handoff, intentId);
        expect(handoff.calls).toHaveLength(2);
        expect(handoff.calls[1]?.documents).toEqual(handoff.calls[0]?.documents);
        // every Current question was asked again, three times per attempt (the last after the begin), and still one pin exists
        expect(world.documents.asked).toHaveLength(6);
        expect(yield* pinsOf(world, intentId)).toHaveLength(1);
      }),
    );

    suite.effect(
      'an owner that now names ANOTHER Asset never repoints the message: the retry stops, the pin stays',
      () =>
        Effect.gen(function* repointed() {
          const world = yield* setup([recoverableLinkType()]);
          world.documents.assign('doc-1', assetRef('asset-1'));
          const handoff = handoffDouble(answers.rateLimited);
          const { intentId, requestId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
          yield* stepWith(world, handoff, intentId);
          // new bytes are a NEW Asset and a new request: the owner now resolves the document to another Asset
          world.documents.assign('doc-1', assetRef('asset-2'));
          expect(stoppedReasons(yield* stepWith(world, handoff, intentId))).toEqual(['DOCUMENT_PIN_NOT_CURRENT:true']);
          expect(handoff.calls).toHaveLength(1);
          expect(yield* pinsOf(world, intentId)).toMatchObject([{ assetId: 'asset-1' }]);
          expect(yield* recoveriesOf(world, intentId)).toMatchObject([
            { code: 'DOCUMENT_PIN_NOT_CURRENT', outcome: 'STOPPED', proven: true },
          ]);
          const { feed } = yield* historyOf(world, requestId);
          expect(feed.messages[0]).toMatchObject({ attention: 'FAILURE', reason: 'DOCUMENT_PIN_NOT_CURRENT' });
        }),
    );

    suite.effect('an owner outage at the retry only holds it: the next evaluation continues with the same pin', () =>
      Effect.gen(function* outage() {
        const world = yield* setup([recoverableLinkType()]);
        world.documents.assign('doc-1', assetRef('asset-1'));
        const handoff = refusedThenAccepted();
        const { intentId, requestId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
        yield* stepWith(world, handoff, intentId);
        world.documents.setOutage(true);
        expect(stoppedReasons(yield* stepWith(world, handoff, intentId))).toEqual(['DOCUMENT_OWNER_UNAVAILABLE:false']);
        expect(handoff.calls).toHaveLength(1);
        const { feed } = yield* historyOf(world, requestId);
        expect(feed.messages[0]).toMatchObject({
          attention: 'NEEDS_REEVALUATION',
          reason: 'DOCUMENT_OWNER_UNAVAILABLE',
        });
        world.documents.setOutage(false);
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
        expect(handoff.calls[1]?.documents).toEqual(handoff.calls[0]?.documents);
        expect(yield* pinsOf(world, intentId)).toHaveLength(1);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the pin table and its routine on PostgreSQL (#1409)',
  (suite) => {
    suite.effect('the first writer wins, nothing edits or removes a pin, and the runtime role can only read it', () =>
      Effect.gen(function* pins() {
        const world = yield* setup([linkType()]);
        world.documents.assign('doc-1', assetRef('asset-1'));
        const { intentId } = yield* decideWith(world, [{ documentId: 'doc-1' }]);
        const pin = (assetId: string, tenantId = world.tenantId) =>
          world.database.inTenant(world.tenantId, (tx) =>
            tx
              .select({
                result: sql<{
                  readonly outcome: string;
                  readonly pin?: { readonly assetRef: { resourceId: string } };
                }>`routine.result`,
              })
              .from(
                sql`communications.worker_pin_document(${tenantId}::uuid, ${intentId}::uuid, 0, 'fixture.documents', 'fixture.documents.document', 'doc-1', 'fixture.classification.customer', 'LINK', 'core.media', 'core.media.asset', ${assetId}, 1) as routine(result)`,
              ),
          );
        expect((yield* pin('asset-1'))[0]?.result).toMatchObject({
          outcome: 'PINNED',
          pin: { assetRef: { resourceId: 'asset-1' } },
        });
        // a second answer never replaces the stored one: the stored pin is what comes back
        expect((yield* pin('asset-2'))[0]?.result).toMatchObject({
          outcome: 'EXISTS',
          pin: { assetRef: { resourceId: 'asset-1' } },
        });
        expect(sqlStateOf(yield* Effect.flip(pin('asset-3', '99999999-9999-4999-8999-999999999999')))).toBe('42501');
        const admin = yield* adminClient;
        for (const mutation of [
          `update communications.intent_document_pins set asset_id = 'other' where tenant_id = '${world.tenantId}'`,
          `delete from communications.intent_document_pins where tenant_id = '${world.tenantId}'`,
        ]) {
          const failure = yield* Effect.flip(
            admin.withTransaction(
              Effect.gen(function* inOwnerScope() {
                yield* admin.unsafe(`select set_config('ontos.tenant_id', $1, true)`, [world.tenantId]);
                return yield* admin.unsafe(mutation);
              }),
            ),
          );
          expect(sqlStateOf(failure)).toBe('55000');
        }
        const pinnedAt = yield* DateTime.nowAsDate;
        const insert = world.database.inTenant(world.tenantId, (tx) =>
          tx.insert(intentDocumentPins).values({
            assetId: 'asset-9',
            assetModule: 'core.media',
            assetType: 'core.media.asset',
            classification: 'fixture.classification.customer',
            documentId: 'doc-9',
            documentModule: 'fixture.documents',
            documentType: 'fixture.documents.document',
            form: 'LINK',
            intentId,
            pinnedAt,
            position: 5,
            revision: 1,
            tenantId: world.tenantId,
          }),
        );
        expect(sqlStateOf(yield* Effect.flip(insert))).toBe('42501');
        expect(yield* pinsOf(world, intentId)).toHaveLength(1);
      }),
    );
  },
);
