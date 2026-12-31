import { Layer, Effect, Option, Redacted, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import { CommunicationResourceIdSchema } from '../../src/domain/catalog/vocabulary.ts';
import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { ProtectedReleaseUnavailable } from '../../src/domain/handoff/protected-release-errors.ts';
import { requireRedeliveryWhenRetryDue } from '../../src/handoff/process-intent-handoff.ts';
import { projectMessageHistoryItem } from '../../src/history/message-history-projection.ts';
import { setLanguageMode } from '../../src/services/language-policy-domain.service.ts';
import {
  deactivateRevision,
  invalidateRevisionAsUnsafe,
  resolveTemplatePin,
} from '../../src/services/template-revision-domain.service.ts';
import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import type { fixtureType } from '../unit/support/catalog-fixtures.ts';
import { fixtureRecovery } from '../unit/support/catalog-fixtures.ts';
import { privacyNotAllowed } from '../unit/support/privacy-fixtures.ts';
import { unusable, usableWithMask } from '../unit/support/recipient-fixtures.ts';
import type { usable } from '../unit/support/recipient-fixtures.ts';
import { historyOf, intentHistoryOf } from '../support/history-world.ts';
import { forgedPin, forgedReading, forgedRevisions } from '../support/forged-reading.ts';
import type { ForgedAnswer } from '../support/forged-reading.ts';
import type { World } from '../support/history-world.ts';
import { faithfulReleaseOf, handoffDouble, originalRecipient } from '../support/intake-fixtures.ts';
import { templateBase } from '../support/intake-world.ts';
import { actorWith, makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { answers, attemptsOf, intentRowOf, recoveriesOf, stepWith, stopsOf } from '../support/recovery-world.ts';
import { decideSlotIntent, SLOT, slotType, slotWorld } from '../support/slot-world.ts';
import { fixtureTemplateTypes } from '../support/template-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1634] Every way the preparation of a message can stop, on native PostgreSQL as the runtime role and through the REAL
 * scoped routines: which closed reason the history shows, that it is never a provider outcome, and that the same reason is
 * kept when the stop meets a Technical Retry (where the shown code is a database-checked column). The owners, the protected
 * release and the Messaging Adapter are LABELLED DOUBLES.
 */

const recoverable = () => slotType({ recovery: fixtureRecovery(3) });

/** The same approved type whose slot is now a value Communications must be given, which no owner gives it. */
const requiringAValue = () =>
  slotType({
    placeholderContract: { placeholders: [{ kind: 'text', name: SLOT, required: true }] },
    recovery: fixtureRecovery(3),
  });

const releasing =
  (change: (release: ReturnType<typeof faithfulReleaseOf>) => ReturnType<typeof faithfulReleaseOf>) => (world: World) =>
    Effect.sync(() => {
      world.release.state.answer = (request) =>
        Effect.succeed(ProtectedReleaseAnswer.Released(change(faithfulReleaseOf(request))));
    });

const releaseAnswers = (answer: World['release']['state']['answer']) => (world: World) =>
  Effect.sync(() => {
    world.release.state.answer = answer;
  });

const recipientAnswers = (answer: ReturnType<typeof usable>) => (world: World) =>
  Effect.sync(() => {
    world.recipientAuthority.answers.set('contact-customer-1', answer);
  });

type Intent = typeof MessageIntentIdSchema.Type;

const unsafeRevision = (world: World, intentId: string) =>
  intentRowOf(world, intentId).pipe(
    Effect.flatMap(([stored]) =>
      world.database.withPorts(world.tenantId, (templates) =>
        invalidateRevisionAsUnsafe(
          templates,
          { reason: 'Fictional unsafe wording', revisionId: stored?.templateRevisionId ?? '' },
          actorWith('00000000-0000-4000-8000-0000000000a5'),
          fixtureTemplateTypes,
        ),
      ),
    ),
  );

/** English was chosen while the Tenant allowed it alone; the Czech text is then retired and the mode tightened. */
const decidingInEnglish = (world: World) =>
  world.database
    .withPorts(world.tenantId, (_templates, policies) =>
      setLanguageMode(policies, 'A', actorWith('00000000-0000-4000-8000-0000000000a4')),
    )
    .pipe(Effect.andThen(Ref.set(world.language.ref, { kind: 'trusted', language: 'en' })));

const tighteningTheMode = Effect.fn('PreparationStopsTest.tightenMode')(function* tighten(world: World) {
  const czech = yield* world.database.withPorts(world.tenantId, (templates) =>
    resolveTemplatePin(templates, { ...templateBase, language: 'cs' }),
  );
  yield* world.database.withPorts(world.tenantId, (templates) =>
    deactivateRevision(
      templates,
      { reason: 'Fictional retirement', revisionId: czech.revisionId },
      actorWith('00000000-0000-4000-8000-0000000000a6'),
      fixtureTemplateTypes,
    ),
  );
  yield* world.database.withPorts(world.tenantId, (_templates, policies) =>
    setLanguageMode(policies, 'B', actorWith('00000000-0000-4000-8000-0000000000a7')),
  );
});

interface PreparationStop {
  /** What happens between the decision (or the earlier attempt) and the stopping evaluation. */
  readonly arrange: (
    world: World,
    intentId: string,
  ) => Effect.Effect<void> | ReturnType<typeof unsafeRevision | typeof tighteningTheMode>;
  readonly beforeDecision?: typeof decidingInEnglish;
  readonly category: string;
  readonly cause: string;
  readonly name: string;
  readonly proven: boolean;
  /** What the store answers differently than it holds, in the stopping evaluation. */
  readonly reading?: ForgedAnswer;
  /** The closed code the history, the Read and the source show. */
  readonly shown: string;
  /** The approved types of the stopping evaluation, when they differ from the ones of the decision. */
  readonly types?: () => readonly ReturnType<typeof fixtureType>[];
}

/** The two release causes are each shown as themselves; only an unavailable release is an owner that could not be asked. */
const releaseStop = (cause: 'PROTECTED_RELEASE_INCOMPLETE' | 'PROTECTED_RELEASE_UNAVAILABLE') =>
  ({
    category: cause === 'PROTECTED_RELEASE_INCOMPLETE' ? 'CONTENT_INCOMPLETE' : 'SOURCE_AUTHORITY_UNAVAILABLE',
    cause,
    proven: false,
    shown: cause,
  }) as const;
const channel = { category: 'CHANNEL_UNUSABLE', proven: true, shown: 'CHANNEL_UNUSABLE' } as const;

const STOPS: readonly PreparationStop[] = [
  {
    arrange: unsafeRevision,
    category: 'TEMPLATE_PIN',
    cause: 'pinned_template_revision_invalidated_unsafe',
    name: 'the pinned revision may no longer be used',
    proven: true,
    shown: 'PINNED_TEMPLATE_REVISION_INVALIDATED_UNSAFE',
  },
  {
    arrange: () => Effect.void,
    category: 'TEMPLATE_PIN',
    cause: 'pinned_template_revision_unavailable',
    name: 'the pinned revision is not there',
    proven: true,
    reading: forgedPin((pin) => ({ ...pin, revisionNumber: 99 })),
    shown: 'PINNED_TEMPLATE_REVISION_UNAVAILABLE',
  },
  {
    arrange: () => Effect.void,
    category: 'TEMPLATE_PIN',
    cause: 'pinned_template_identity_mismatch',
    name: 'the pin names another identity than its revision',
    proven: true,
    reading: forgedPin((pin) => ({ ...pin, language: 'en' })),
    shown: 'PINNED_TEMPLATE_IDENTITY_MISMATCH',
  },
  {
    arrange: () => Effect.void,
    category: 'TEMPLATE_PIN',
    cause: 'pinned_template_content_mismatch',
    name: 'the pinned text no longer matches its digest',
    proven: true,
    reading: forgedRevisions((revision) => ({ ...revision, subject: 'altered' })),
    shown: 'PINNED_TEMPLATE_CONTENT_MISMATCH',
  },
  {
    arrange: () => Effect.void,
    category: 'TEMPLATE_CONTENT',
    cause: 'required_value_missing',
    name: 'the pinned text needs a value nobody supplies',
    proven: true,
    shown: 'REQUIRED_VALUE_MISSING',
    types: () => [requiringAValue()],
  },
  {
    arrange: tighteningTheMode,
    beforeDecision: decidingInEnglish,
    category: 'LANGUAGE_GATE',
    cause: 'czech_revision_required_by_mode_b',
    name: 'the Tenant language mode no longer allows the pinned language alone',
    proven: true,
    shown: 'CZECH_REVISION_REQUIRED_BY_MODE_B',
  },
  {
    arrange: releaseAnswers(() => Effect.succeed(ProtectedReleaseAnswer.Refused({ reason: 'SOURCE_EXPIRED' }))),
    category: 'SOURCE_STALE',
    cause: 'SOURCE_EXPIRED',
    name: 'the source owner refuses the release',
    proven: true,
    shown: 'SOURCE_EXPIRED',
  },
  {
    arrange: (world) =>
      Effect.sync(() => {
        world.source.state.state = 'fixture.state.token-expired';
      }),
    category: 'SOURCE_STALE',
    cause: 'SOURCE_STATE_INELIGIBLE',
    name: 'the source occurrence is no longer valid',
    proven: true,
    shown: 'SOURCE_STATE_INELIGIBLE',
  },
  {
    arrange: (world) =>
      Effect.sync(() => {
        world.source.state.available = false;
      }),
    category: 'SOURCE_AUTHORITY_UNAVAILABLE',
    cause: 'OWNER_UNAVAILABLE',
    name: 'the source owner cannot be asked',
    proven: false,
    shown: 'SOURCE_AUTHORITY_UNAVAILABLE',
  },
  {
    ...releaseStop('PROTECTED_RELEASE_UNAVAILABLE'),
    arrange: releaseAnswers(() => Effect.fail(new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' }))),
    name: 'the release owner cannot answer',
  },
  {
    ...releaseStop('PROTECTED_RELEASE_UNAVAILABLE'),
    arrange: releasing((release) => ({
      ...release,
      binding: { ...release.binding, templateContentDigest: 'other' },
    })),
    name: 'the release answers for other content',
  },
  {
    ...releaseStop('PROTECTED_RELEASE_INCOMPLETE'),
    arrange: releasing((release) => ({ ...release, ownerSlots: new Map() })),
    name: 'a required owner value is missing',
  },
  {
    arrange: (world) =>
      Effect.sync(() => {
        world.privacy.answers.set('customer-1', privacyNotAllowed());
      }),
    category: 'PRIVACY_NOT_ALLOWED',
    cause: 'EVALUATED_PROHIBITION',
    name: 'an owner refuses the processing',
    proven: true,
    shown: 'PRIVACY_NOT_ALLOWED',
  },
  {
    ...channel,
    arrange: recipientAnswers(unusable('ORIGINAL_ENDPOINT_UNUSABLE')),
    cause: 'ORIGINAL_ENDPOINT_UNUSABLE',
    name: 'the recipient owner says the original endpoint is unusable',
  },
  {
    ...channel,
    arrange: releasing((release) => ({
      ...release,
      endpoint: { ...release.endpoint, address: Redacted.make('not-an-address') },
    })),
    cause: 'ORIGINAL_ENDPOINT_UNUSABLE',
    name: 'the released address is unusable',
  },
  {
    ...channel,
    arrange: releasing((release) => ({
      ...release,
      recipientRef: originalRecipient('customer-2').recipientRef,
    })),
    cause: 'RECIPIENT_IDENTITY_CHANGED',
    name: 'the release names another recipient',
  },
  {
    ...channel,
    arrange: releasing((release) => ({
      ...release,
      endpoint: {
        ...release.endpoint,
        contactRef: { ...release.endpoint.contactRef, resourceId: CommunicationResourceIdSchema.make('contact-other') },
      },
    })),
    cause: 'ENDPOINT_IDENTITY_CHANGED',
    name: 'the release names another endpoint',
  },
  {
    ...channel,
    arrange: recipientAnswers(usableWithMask('**puvodni@example.test**')),
    cause: 'ENDPOINT_MASK_UNSAFE',
    name: 'the mask holds the released address',
  },
  {
    ...channel,
    arrange: releasing((release) => ({
      ...release,
      ownerValues: { purpose: Redacted.make({ kind: 'text', value: 'x' } as const) },
    })),
    cause: 'RELEASE_SLOT_UNDECLARED',
    name: 'the release supplies a value nobody asked for',
  },
];

/** The stopping evaluation of one delivery. */
const stopping = (world: World, handoff: ReturnType<typeof handoffDouble>, intentId: Intent, stop: PreparationStop) =>
  stepWith(
    world,
    handoff,
    intentId,
    stop.types?.() ?? world.types,
    undefined,
    stop.reading === undefined ? undefined : forgedReading(world, stop.reading),
  );

/** A decided intent of a fresh slot world, ready for the stopping evaluation. */
const decidedFor = Effect.fn('PreparationStopsTest.decided')(function* decideFor(stop: PreparationStop) {
  const database = yield* makeRuntimeDatabase();
  const world = yield* slotWorld(database, [recoverable()]);
  yield* stop.beforeDecision?.(world) ?? Effect.void;
  const { intentId, requestId } = yield* decideSlotIntent(world);
  return { intentId: MessageIntentIdSchema.make(intentId), requestId, world };
});

const redeliveryOf = (processing: Effect.Success<ReturnType<typeof stepWith>>) =>
  Effect.flip(requireRedeliveryWhenRetryDue(processing)).pipe(
    Effect.option,
    Effect.map(Option.map(({ _tag }) => _tag)),
  );

/** The history Read of the one intent of a request. */
const readOf = Effect.fn('PreparationStopsTest.read')(function* read(
  world: World,
  requestId: Parameters<typeof historyOf>[1],
) {
  const history = yield* historyOf(world, requestId);
  const [intent] = history.intents;
  return yield* intent === undefined
    ? Effect.die('the request has one intent')
    : projectMessageHistoryItem(history, intent, { includeEndpointMask: false });
});

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'every preparation stop is its own safe reason and never a provider outcome (#1634 AC1 AC2)',
  (suite) => {
    suite.effect.each(STOPS)('before any attempt: $name', (stop) =>
      Effect.gen(function* firstEvaluation() {
        const { intentId, requestId, world } = yield* decidedFor(stop);
        const handoff = handoffDouble();
        yield* stop.arrange(world, intentId);
        const processing = yield* stopping(world, handoff, intentId, stop);
        const reason = { category: stop.category, cause: stop.cause, proven: stop.proven };
        expect(processing).toEqual({ intentId, kind: 'STOPPED', reasons: [reason] });
        // the stop is kept as its own fact, with the cause behind the shown code
        expect((yield* stopsOf(world, intentId)).map(({ reasons }) => reasons)).toEqual([[reason]]);
        expect([handoff.calls, yield* attemptsOf(world, intentId)]).toEqual([[], []]);

        const record = yield* intentHistoryOf(world, requestId);
        expect(
          record.history.entries.map(({ kind, reasonCodes, technical }) => [kind, reasonCodes, technical]),
        ).toEqual([
          ['INTENT_PREPARED', [], null],
          ['HANDOFF_STOPPED', [stop.shown], null],
        ]);
        expect(record.history.summary).toMatchObject({
          providerAccepted: false,
          status: stop.proven ? 'SUPPRESSED' : 'HELD_UNPROVEN',
          stopReason: stop.shown,
        });
        expect((yield* historyOf(world, requestId)).feed.messages[0]).toMatchObject({ reason: stop.shown });
        expect((yield* readOf(world, requestId)).headline.reasonCodes).toEqual([stop.shown]);
        // only an owner that could not be asked is delivered again; an incomplete release is the owner's answer (T3-7)
        expect(yield* redeliveryOf(processing)).toEqual(
          stop.category === 'SOURCE_AUTHORITY_UNAVAILABLE' ? Option.some('OwnerUnavailableRetryDue') : Option.none(),
        );
      }),
    );

    suite.effect.each(STOPS)('on a Technical Retry: $name', (stop) =>
      Effect.gen(function* retryEvaluation() {
        const { intentId, requestId, world } = yield* decidedFor(stop);
        const handoff = handoffDouble(answers.rateLimited);
        yield* stepWith(world, handoff, intentId);
        yield* stop.arrange(world, intentId);
        const processing = yield* stopping(world, handoff, intentId, stop);
        const reason = { category: stop.category, cause: stop.cause, proven: stop.proven };
        expect(processing).toEqual({ intentId, kind: 'STOPPED', reasons: [reason] });
        expect(yield* recoveriesOf(world, intentId)).toMatchObject([
          { code: stop.shown, outcome: 'STOPPED', proven: stop.proven, reasons: [reason] },
        ]);
        // the earlier attempt keeps its own provider answer; the stop adds neither an attempt nor a call
        expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['REJECTED']);
        expect(handoff.calls).toHaveLength(1);
        expect((yield* historyOf(world, requestId)).feed.messages[0]).toMatchObject({ reason: stop.shown });
        expect((yield* readOf(world, requestId)).headline.reasonCodes).toContain(stop.shown);
      }),
    );
  },
);
