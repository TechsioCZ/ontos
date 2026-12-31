import { and, eq } from 'drizzle-orm';
import { Layer, Effect, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { CommunicationRequestIdSchema } from '../../shared/communication-intake.ts';
import { intentDocumentPins } from '../../src/database/schema.ts';
import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { requireRedeliveryWhenRetryDue } from '../../src/handoff/process-intent-handoff.ts';
import { fixtureRecovery } from '../unit/support/catalog-fixtures.ts';
import { privacyIndeterminate, privacyNotAllowed, privacyUnavailable } from '../unit/support/privacy-fixtures.ts';
import { unusable } from '../unit/support/recipient-fixtures.ts';
import { diagnostics, rendered } from '../support/diagnostics.ts';
import { assetRef, LINK_CANARY, openLinkOf } from '../support/document-owner-double.ts';
import { activateDocumentText, documentType, documentWorld, LINK_SLOT } from '../support/document-world.spec.ts';
import { stepOver, historyOf, intentIdAt } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import {
  communicationRequest,
  faithfulReleaseOf,
  handoffDouble,
  originalRecipient,
} from '../support/intake-fixtures.ts';
import { decided, ownerAnswers, privacyAnswers } from '../support/intake-world.ts';
import { nativePlatform } from '../support/persistence.fixture.ts';
import { providerAnswering, resendAdapter, senderOf, sentText, variablesOf } from '../support/resend-adapter-world.ts';
import { answers, attemptsOf, kindOf, recoveriesOf, stepWith, stopsOf } from '../support/recovery-world.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1666 #1667 #1669] The document through the handoff, on native PostgreSQL as the runtime role and through the real step
 * and routines. The document owner (no owner publishes one), the source release, the recipient and Privacy owners and the
 * Messaging Adapter are LABELLED doubles: these tests prove what Communications asks, pins, hands over, stores and stops,
 * never that a real Media Asset is stored or authorized or that any message reaches a mailbox.
 */

const recoverable = () => documentType({ recovery: fixtureRecovery(3) });

type NamedDocument = NonNullable<Parameters<typeof communicationRequest>[0]['documents']>[number];

/** One request naming `documents` for one recipient, decided through the public intake. */
const decideWith = Effect.fn('DocumentHandoffTest.decideWith')(function* decideRequest(
  world: World,
  documents: readonly NamedDocument[] = [{ documentId: 'doc-1' }],
  recipient = 'customer-1',
) {
  const run = yield* world.runner.submit(
    world.tenantId,
    communicationRequest({
      bindings: [originalRecipient(recipient)],
      documents,
      occurrenceId: `fixture-occurrence-${recipient}`,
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

const bodyOf = (handoff: ReturnType<typeof handoffDouble>, call: number) =>
  Redacted.value(handoff.calls[call]?.text ?? Redacted.make(''));

const reasonsOf = (processing: Effect.Success<ReturnType<typeof stepWith>>) =>
  processing.kind === 'STOPPED'
    ? processing.reasons.map(({ category, proven }) => `${category}:${String(proven)}`)
    : [];

/** The provider refuses the first attempt for now and accepts every later one. */
const refusedThenAccepted = () => {
  let answered = 0;
  return handoffDouble(() => {
    answered += 1;
    return answered === 1 ? answers.rateLimited() : answers.accepted();
  });
};

const worldWith = Effect.fnUntraced(function* assigned(
  types: Parameters<typeof documentWorld>[0],
  recipients?: readonly string[],
) {
  const world = yield* documentWorld(types, recipients);
  world.documents.assign('doc-1', assetRef('asset-1'));
  return world;
});

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the exact document and form travel with the message (#1666)',
  (suite) => {
    suite.effect('a new Asset or a new active text never changes what a pinned message hands off', () =>
      Effect.gen(function* pinned() {
        const world = yield* worldWith([recoverable()]);
        const handoff = refusedThenAccepted();
        const { intentId } = yield* decideWith(world);
        yield* stepWith(world, handoff, intentId);
        // the approved text changes: the intent keeps the revision it was decided with
        yield* activateDocumentText(world, 'second text');
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
        expect(bodyOf(handoff, 1)).toContain('first text');
        expect(bodyOf(handoff, 1)).not.toContain('second text');
        expect(handoff.calls[1]?.template).toEqual(handoff.calls[0]?.template);
        expect(handoff.calls[1]?.documents).toEqual(handoff.calls[0]?.documents);
        expect(handoff.calls[1]?.recipientRef).toEqual(handoff.calls[0]?.recipientRef);
        expect(yield* pinsOf(world, intentId)).toMatchObject([{ assetId: 'asset-1', form: 'LINK', revision: 1 }]);
      }),
    );

    suite.effect(
      'a pinned text that does not carry the link slot stops the message instead of leaving the document out',
      () =>
        Effect.gen(function* noSlotInText() {
          // the type names a slot of its contract that the approved text does not carry
          const bare = yield* worldWith([
            documentType({
              documents: { ...documentType().documents, linkSlot: 'one_time_code' },
              placeholderContract: {
                placeholders: [
                  { kind: 'owner-rendered', name: 'one_time_code', required: false },
                  { kind: 'owner-rendered', name: LINK_SLOT, required: false },
                ],
              },
            }),
          ]);
          const handoff = handoffDouble();
          const { intentId } = yield* decideWith(bare);
          expect(reasonsOf(yield* stepWith(bare, handoff, intentId))).toEqual(['DOCUMENT_FORM_UNSUPPORTED:true']);
          expect([handoff.bound, handoff.calls, bare.documents.asked, bare.release.requests]).toEqual([[], [], [], []]);
          expect(yield* pinsOf(bare, intentId)).toEqual([]);
        }),
    );

    suite.effect('one stopped document of two stops the whole message: nothing is pinned, attempted or submitted', () =>
      Effect.gen(function* partial() {
        const world = yield* worldWith([documentType()]);
        world.documents.assign('doc-2', assetRef('asset-2'), { disclosure: 'FORBIDDEN' });
        const handoff = handoffDouble();
        const { intentId } = yield* decideWith(world, [{ documentId: 'doc-1' }, { documentId: 'doc-2' }]);
        expect(reasonsOf(yield* stepWith(world, handoff, intentId))).toEqual(['DOCUMENT_OWNER_FORBIDDEN:true']);
        expect([handoff.bound, handoff.calls]).toEqual([[], []]);
        expect(yield* pinsOf(world, intentId)).toEqual([]);
        expect(yield* attemptsOf(world, intentId)).toEqual([]);
      }),
    );

    suite.effect('the source owner is never asked for the link slot and cannot fill it itself', () =>
      Effect.gen(function* sourceCannotFill() {
        const world = yield* worldWith([documentType()]);
        world.release.state.answer = (request) =>
          Effect.succeed(
            ProtectedReleaseAnswer.Released({
              ...faithfulReleaseOf(request),
              ownerSlots: new Map([[LINK_SLOT, Redacted.make('https://source.invalid/another')]]),
            }),
          );
        const handoff = handoffDouble();
        const { intentId } = yield* decideWith(world);
        expect(reasonsOf(yield* stepWith(world, handoff, intentId))).toEqual(['CHANNEL_UNUSABLE:true']);
        expect(world.release.requests[0]?.ownerSlots).toEqual([]);
        expect(handoff.calls).toEqual([]);
      }),
    );

    suite.effect('the link is in the body of the attempt and in no stored row, history, log line or span', () =>
      Effect.gen(function* neverKept() {
        const world = yield* worldWith([recoverable()]);
        const handoff = refusedThenAccepted();
        const seen = diagnostics();
        const { intentId, requestId } = yield* decideWith(world);
        yield* seen.capture(stepWith(world, handoff, intentId));
        yield* seen.capture(stepWith(world, handoff, intentId));
        expect(handoff.calls).toHaveLength(2);
        expect(bodyOf(handoff, 1)).toContain(LINK_CANARY);
        const rows = yield* world.database.everyRowOf(world.tenantId, {
          schemas: ['communications'],
          tables: ['core.outbox_messages', 'core.audit_events', 'core.idempotency_records'],
        });
        expect(JSON.stringify(rows)).toContain('intent_document_pins');
        expect(JSON.stringify(rows)).not.toContain(LINK_CANARY);
        const history = yield* historyOf(world, requestId);
        expect(JSON.stringify(history)).not.toContain(LINK_CANARY);
        expect(rendered([seen.logs, seen.spans])).not.toContain(LINK_CANARY);
      }),
    );
  },
);

/** What an owner changes while the document owner is being asked, and the stop that must keep that owner's own meaning. */
const CHANGES: readonly (readonly [string, (world: World) => Effect.Effect<void>, string])[] = [
  [
    'Privacy now prohibits',
    (world) =>
      Effect.sync(() => {
        world.privacy.answers.set('customer-1', privacyNotAllowed());
      }),
    'PRIVACY_NOT_ALLOWED:true',
  ],
  [
    'Privacy can no longer establish',
    (world) =>
      Effect.sync(() => {
        world.privacy.answers.set('customer-1', privacyIndeterminate);
      }),
    'PRIVACY_INDETERMINATE:false',
  ],
  [
    'Privacy cannot be asked',
    (world) =>
      Effect.sync(() => {
        world.privacy.answers.set('customer-1', privacyUnavailable('OWNER_UNAVAILABLE'));
      }),
    'PRIVACY_AUTHORITY_UNAVAILABLE:false',
  ],
  [
    'the original endpoint is refused by its owner',
    (world) =>
      Effect.sync(() => {
        world.recipientAuthority.answers.set('contact-customer-1', unusable('PERMISSION_ABSENT'));
      }),
    'RECIPIENT_INVALID:true',
  ],
  [
    'the recipient owner cannot be asked',
    (world) =>
      Effect.sync(() => {
        world.recipientAuthority.answers.delete('contact-customer-1');
      }),
    'RECIPIENT_AUTHORITY_UNAVAILABLE:false',
  ],
];

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a disclosure needs every owner now, and each refusal keeps its own reason (#1667)',
  (suite) => {
    suite.effect.each(CHANGES)(
      '%s during preparation: nothing is prepared and the reason is that owner’s',
      ([, change, stop]) =>
        Effect.gen(function* changed() {
          const world = yield* worldWith([documentType()]);
          const handoff = handoffDouble();
          const { intentId, requestId } = yield* decideWith(world);
          world.documents.afterNextResolve(change(world));
          const processing = yield* stepWith(world, handoff, intentId);
          expect(reasonsOf(processing)).toEqual([stop]);
          expect(world.documents.asked).toHaveLength(1);
          // not sent, never a provider failure
          expect([handoff.bound, handoff.calls]).toEqual([[], []]);
          expect(yield* attemptsOf(world, intentId)).toEqual([]);
          expect(yield* pinsOf(world, intentId)).toEqual([]);
          expect((yield* stopsOf(world, intentId))[0]?.reasons).toMatchObject([{ category: stop.split(':')[0] }]);
          expect((yield* historyOf(world, requestId)).feed.messages[0]?.reason).not.toMatch(/^(?:DOCUMENT_|PROVIDER)/u);
          // only an owner that could not be asked is redelivered
          const delivery = yield* requireRedeliveryWhenRetryDue(processing).pipe(
            Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'done' }),
          );
          expect(delivery).toBe(stop.includes('AUTHORITY_UNAVAILABLE') ? 'OwnerUnavailableRetryDue' : 'done');
        }),
    );

    suite.effect(
      'two documents share one reading before, one after and a final one, and each has its own owner verdict',
      () =>
        Effect.gen(function* shared() {
          const world = yield* worldWith([documentType()]);
          world.documents.assign('doc-2', assetRef('asset-2'));
          const handoff = handoffDouble();
          const { intentId } = yield* decideWith(world, [{ documentId: 'doc-1' }, { documentId: 'doc-2' }]);
          const privacyBefore = world.privacy.queries.length;
          const recipientBefore = world.recipientAuthority.queries.length;
          expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
          expect(world.privacy.queries.length - privacyBefore).toBe(3);
          expect(world.recipientAuthority.queries.length - recipientBefore).toBe(3);
          // each document: once before preparation, once more after the release and once in the final reading before the permit
          expect(world.documents.asked.map(({ subject }) => subject)).toEqual([
            'LINK:doc-1',
            'LINK:doc-2',
            'LINK:doc-1',
            'LINK:doc-2',
            'LINK:doc-1',
            'LINK:doc-2',
          ]);
        }),
    );

    suite.effect('a document disclosed to one recipient is not disclosed to another who has the same address', () =>
      Effect.gen(function* sameAddress() {
        const world = yield* documentWorld([documentType()], ['customer-1', 'customer-2']);
        // both recipients' endpoints are the same address: only the recipient identity can tell them apart
        for (const [id, answer] of Object.entries(ownerAnswers(['customer-1', 'customer-2']))) {
          world.recipientAuthority.answers.set(id, answer);
        }
        for (const [id, answer] of Object.entries(privacyAnswers(['customer-1', 'customer-2']))) {
          world.privacy.answers.set(id, answer);
        }
        world.documents.assign('doc-1', assetRef('asset-1'), { onlyRecipient: 'customer-1' });
        const handoff = handoffDouble();
        const processed = yield* Effect.forEach(
          ['customer-1', 'customer-2'],
          (recipient) =>
            decideWith(world, [{ documentId: 'doc-1' }], recipient).pipe(
              Effect.flatMap(({ intentId }) => stepWith(world, handoff, intentId)),
            ),
          { concurrency: 1 },
        );
        // the allowed recipient is asked about three times (the last in the final reading), the refused one once
        expect(world.documents.queries.map(({ recipient }) => recipient.recipientRef.resourceId).toSorted()).toEqual([
          'customer-1',
          'customer-1',
          'customer-1',
          'customer-2',
        ]);
        expect(processed.map(kindOf).toSorted()).toEqual(['HANDED_OFF', 'STOPPED']);
        expect(processed.flatMap(reasonsOf)).toEqual(['DOCUMENT_OWNER_FORBIDDEN:true']);
        expect(handoff.calls.map(({ recipientRef }) => recipientRef.resourceId)).toEqual(['customer-1']);
      }),
    );
  },
);

type Change = (world: World) => Effect.Effect<void>;

/** The source release waits, and `change` happens meanwhile: after the document owner answered, before anything is bound. */
const whilePreparationWaits =
  (change: Change): Change =>
  (world) =>
    Effect.sync(() => {
      world.release.state.answer = (request) =>
        change(world).pipe(Effect.as(ProtectedReleaseAnswer.Released(faithfulReleaseOf(request))));
    });

const assigning =
  (
    ...[asset, overrides]: [Parameters<World['documents']['assign']>[1], Parameters<World['documents']['assign']>[2]?]
  ): Change =>
  (world) =>
    Effect.sync(() => {
      world.documents.assign('doc-1', asset, overrides);
    });

/** What the owner of document 1 changes after its first answer, and the stop the final question must give. */
const WITHDRAWN: readonly (readonly [string, Change, string])[] = [
  [
    'the right is withdrawn while the second document is resolved',
    (world) =>
      Effect.sync(() => {
        world.documents.afterNextResolve(assigning(assetRef('asset-1'), { disclosure: 'FORBIDDEN' })(world));
      }),
    'DOCUMENT_OWNER_FORBIDDEN:true',
  ],
  [
    'the right is withdrawn while preparation waits',
    whilePreparationWaits(assigning(assetRef('asset-1'), { disclosure: 'FORBIDDEN' })),
    'DOCUMENT_OWNER_FORBIDDEN:true',
  ],
  [
    'the owner can no longer be asked',
    whilePreparationWaits((world) =>
      Effect.sync(() => {
        world.documents.setOutage(true);
      }),
    ),
    'DOCUMENT_OWNER_UNAVAILABLE:false',
  ],
  [
    'the owner now names another Asset',
    whilePreparationWaits(assigning(assetRef('asset-9'))),
    'DOCUMENT_PIN_NOT_CURRENT:true',
  ],
  [
    'the owner now answers for another recipient',
    whilePreparationWaits(assigning(assetRef('asset-1'), { preparedFor: { recipientRef: assetRef('someone-else') } })),
    'DOCUMENT_RECIPIENT_MISMATCH:true',
  ],
  [
    'the owner now answers for another attempt',
    whilePreparationWaits(assigning(assetRef('asset-1'), { preparedFor: { attemptId: 'another-attempt' } })),
    'DOCUMENT_OWNER_UNAVAILABLE:false',
  ],
];

/** One message of two documents carried through the REAL Messaging Adapter, so a provider request is a counted fact. */
const twoDocumentsOverProvider = Effect.fnUntraced(function* run(change: Change) {
  const world = yield* worldWith([documentType()]);
  world.documents.assign('doc-2', assetRef('asset-2'));
  const adapter = resendAdapter(providerAnswering(200, { id: 'provider-message-documents' }));
  const { intentId } = yield* decideWith(world, [{ documentId: 'doc-1' }, { documentId: 'doc-2' }]);
  yield* change(world);
  const processing = yield* stepOver(world, adapter.deployed(variablesOf(senderOf(world.tenantId))), intentId);
  return { adapter, intentId, processing, world };
});

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the document owner is asked again at the final boundary (#1667, #1680 AC-D2)',
  (suite) => {
    suite.effect.each(WITHDRAWN)('%s: no provider request, no attempt, no pin', ([, change, stop]) =>
      Effect.gen(function* withdrawn() {
        const { adapter, intentId, processing, world } = yield* twoDocumentsOverProvider(change);
        // an outage stops each document of the two, with the same reason
        expect([...new Set(reasonsOf(processing))]).toEqual([stop]);
        expect(adapter.requests).toHaveLength(0);
        expect(yield* attemptsOf(world, intentId)).toEqual([]);
        expect(yield* pinsOf(world, intentId)).toEqual([]);
      }),
    );

    suite.effect('rights that still hold send one request, with the link of the final answer only', () =>
      Effect.gen(function* held() {
        const { adapter, processing, world } = yield* twoDocumentsOverProvider(
          whilePreparationWaits(
            assigning(assetRef('asset-1'), { link: { raw: `https://documents.invalid/${LINK_CANARY}/final` } }),
          ),
        );
        expect(kindOf(processing)).toBe('HANDED_OFF');
        expect(world.documents.asked.map(({ subject }) => subject)).toEqual([
          'LINK:doc-1',
          'LINK:doc-2',
          'LINK:doc-1',
          'LINK:doc-2',
          'LINK:doc-1',
          'LINK:doc-2',
        ]);
        const [first] = world.documents.queries;
        expect(adapter.requests).toHaveLength(1);
        const sent = adapter.requests.map(sentText).join('');
        expect(sent).toContain(`${LINK_CANARY}/final`);
        expect(sent).not.toContain(openLinkOf('asset-1', first?.attemptId ?? 'none'));
      }),
    );
  },
);

/** What changes between a refused first attempt and its approved retry, and why the retry then stops. */
const RETRY_CHANGES: readonly (readonly [string, (world: World) => Effect.Effect<void>, string, boolean])[] = [
  [
    'the owner now names another Asset',
    (world) =>
      Effect.sync(() => {
        world.documents.assign('doc-1', assetRef('asset-2'));
      }),
    'DOCUMENT_PIN_NOT_CURRENT',
    true,
  ],
  [
    'the owner no longer permits it',
    (world) =>
      Effect.sync(() => {
        world.documents.assign('doc-1', assetRef('asset-1'), { disclosure: 'FORBIDDEN' });
      }),
    'DOCUMENT_OWNER_FORBIDDEN',
    true,
  ],
  [
    'the content is not available',
    (world) =>
      Effect.sync(() => {
        world.documents.assign('doc-1', assetRef('asset-1'), { media: 'UNAVAILABLE' });
      }),
    'DOCUMENT_MEDIA_UNAVAILABLE',
    false,
  ],
  [
    'the owner prepares no link',
    (world) =>
      Effect.sync(() => {
        world.documents.assign('doc-1', assetRef('asset-1'), { link: 'NONE' });
      }),
    'DOCUMENT_OWNER_UNAVAILABLE',
    false,
  ],
  [
    'Privacy now prohibits',
    (world) =>
      Effect.sync(() => {
        world.privacy.answers.set('customer-1', privacyNotAllowed());
      }),
    'PRIVACY_NOT_ALLOWED',
    true,
  ],
];

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a Technical Retry keeps the original document and asks everything again (#1669)',
  (suite) => {
    suite.effect(
      'proven non-acceptance with an approved rule: the same pin and text, and a link prepared for this attempt',
      () =>
        Effect.gen(function* retried() {
          const world = yield* worldWith([recoverable()]);
          const handoff = refusedThenAccepted();
          const { intentId } = yield* decideWith(world);
          yield* stepWith(world, handoff, intentId);
          const pinsAfterFirst = yield* pinsOf(world, intentId);
          expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
          const [first, second] = yield* attemptsOf(world, intentId);
          expect(world.documents.queries.map(({ attemptId }) => attemptId)).toEqual([
            first?.attemptId,
            first?.attemptId,
            first?.attemptId,
            second?.attemptId,
            second?.attemptId,
            second?.attemptId,
          ]);
          expect(bodyOf(handoff, 1)).toBe(
            bodyOf(handoff, 0).replaceAll(first?.attemptId ?? 'none', second?.attemptId ?? 'none'),
          );
          expect(bodyOf(handoff, 1)).toContain(openLinkOf('asset-1', second?.attemptId ?? 'none'));
          expect(handoff.calls[1]?.documents).toEqual(handoff.calls[0]?.documents);
          expect(yield* pinsOf(world, intentId)).toEqual(pinsAfterFirst);
        }),
    );

    suite.effect.each(RETRY_CHANGES)(
      '%s: no further disclosure, and the earlier answer stays',
      ([, change, code, proven]) =>
        Effect.gen(function* stopped() {
          const world = yield* worldWith([recoverable()]);
          const handoff = refusedThenAccepted();
          const { intentId } = yield* decideWith(world);
          yield* stepWith(world, handoff, intentId);
          const history = yield* attemptsOf(world, intentId);
          const pins = yield* pinsOf(world, intentId);
          yield* change(world);
          expect(reasonsOf(yield* stepWith(world, handoff, intentId))).toEqual([`${code}:${String(proven)}`]);
          expect(handoff.calls).toHaveLength(1);
          expect(yield* attemptsOf(world, intentId)).toEqual(history);
          expect(yield* pinsOf(world, intentId)).toEqual(pins);
          expect(yield* recoveriesOf(world, intentId)).toMatchObject([{ proven }]);
        }),
    );

    suite.effect('an unknown outcome is never sent again, and no document is asked for', () =>
      Effect.gen(function* unknown() {
        const world = yield* worldWith([recoverable()]);
        const handoff = handoffDouble(answers.timeout);
        const { intentId } = yield* decideWith(world);
        yield* stepWith(world, handoff, intentId);
        world.documents.assign('doc-1', assetRef('asset-2'));
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('SKIPPED:RECONCILIATION_REQUIRED');
        expect(handoff.calls).toHaveLength(1);
        expect(world.documents.asked).toHaveLength(3);
        expect(yield* pinsOf(world, intentId)).toMatchObject([{ assetId: 'asset-1' }]);
      }),
    );
  },
);
