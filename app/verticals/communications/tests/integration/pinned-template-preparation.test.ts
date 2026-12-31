import { Layer, DateTime, Effect, Option, Redacted, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { MessageIntentIdSchema as IntentId } from '../../shared/communication-intake.ts';
import type { TemplateContract } from '../../src/domain/catalog/template-contract.ts';
import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { HandoffStoreUnavailable, requireRedeliveryWhenRetryDue } from '../../src/handoff/process-intent-handoff.ts';
import {
  readLanguagePolicySnapshotRoutine,
  workerReadTemplateSnapshotRoutine,
} from '../../src/persistence/communications-routines.ts';
import { setLanguageMode } from '../../src/services/language-policy-domain.service.ts';
import {
  activateRevision,
  deactivateRevision,
  invalidateRevisionAsUnsafe,
  prepareRevision,
  resolveTemplatePin,
  templateContentDigest,
} from '../../src/services/template-revision-domain.service.ts';
import type { PrepareRevisionInput } from '../../src/services/template-revision-domain.service.ts';
import { fixtureRecovery, fixtureType } from '../unit/support/catalog-fixtures.ts';
import { forgedPin, forgedReading, forgedRevisions } from '../support/forged-reading.ts';
import type { World } from '../support/history-world.ts';
import { faithfulReleaseOf, handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld, templateBase } from '../support/intake-world.ts';
import { actorWith, makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { answers, attemptsOf, intentRowOf, recoveriesOf, stepWith, stopsOf } from '../support/recovery-world.ts';
import { activateText, BODY_MARK, decideSlotIntent, SECRET, SLOT, slotType, slotWorld } from '../support/slot-world.ts';
import { adminOne, domainFor, fictionalDraft, fixtureTemplateTypes } from '../support/template-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1631] The preparation of the pinned template on native PostgreSQL as the runtime role and through the REAL scoped
 * routines: the pinned content is verified against its digest, the pin and the Current language mode are verified again
 * after the owner calls, the source owner is asked for exactly the values it supplies, and the message is complete before
 * the transport is asked to bind it. The owners, the protected release and the Messaging Adapter are LABELLED DOUBLES that
 * record every call, so "no request" is a measured fact. All copy and values are fictional.
 */

type Intent = typeof MessageIntentIdSchema.Type;

const nothingSubmitted = Effect.fn('PinnedTemplateTest.nothingSubmitted')(function* nothing(
  world: World,
  handoff: ReturnType<typeof handoffDouble>,
  intentId: Intent,
) {
  expect([handoff.bound, handoff.calls, yield* attemptsOf(world, intentId)]).toEqual([[], [], []]);
});

const pinStop = (cause: string) => ({ category: 'TEMPLATE_PIN', cause, proven: true });
const contentMismatch = pinStop('pinned_template_content_mismatch');

const decidedWorld = Effect.fn('PinnedTemplateTest.world')(function* decidedWith(
  types: Parameters<typeof slotWorld>[1] = [slotType({ recovery: fixtureRecovery(3) })],
) {
  const world = yield* slotWorld(yield* makeRuntimeDatabase(), types);
  const { intentId } = yield* decideSlotIntent(world);
  return { intentId: IntentId.make(intentId), world };
});

/** The revision the intent pinned, as stored. */
const pinnedRevisionOf = Effect.fn('PinnedTemplateTest.pinnedRevision')(function* pinned(
  world: World,
  intentId: Intent,
) {
  const [stored] = yield* intentRowOf(world, intentId);
  const revisionId = stored?.templateRevisionId ?? '';
  const revision = yield* world.database.withPorts(world.tenantId, (templates) => templates.loadRevision(revisionId));
  return yield* Option.match(revision, {
    onNone: () => Effect.die('the intent pins a stored revision'),
    onSome: Effect.succeed,
  });
});

/** A newer revision of the pinned language becomes the active one: it must never stand in for the pinned one. */
const activateNewer = (world: World) => activateText(world, 'CANARY-NEWER-BODY');

const delivery = (
  world: World,
  handoff: ReturnType<typeof handoffDouble>,
  intentId: Intent,
  forged: Parameters<typeof forgedReading>[1],
) => stepWith(world, handoff, intentId, world.types, undefined, forgedReading(world, forged));

/** The release owner does something to the world while it is asked, which is between phase 1a and phase 1c. */
const duringRelease = <Failure>(world: World, happens: Effect.Effect<unknown, Failure>) => {
  world.release.state.answer = (request) =>
    happens.pipe(
      Effect.orDie,
      Effect.as(
        ProtectedReleaseAnswer.Released({
          ...faithfulReleaseOf(request),
          ownerSlots: new Map(request.ownerSlots.map((name) => [name, Redacted.make(SECRET)] as const)),
        }),
      ),
    );
};

const invalidating = (world: World, revisionId: string) =>
  world.database
    .withPorts(world.tenantId, (templates) =>
      invalidateRevisionAsUnsafe(
        templates,
        { reason: 'Fictional unsafe wording', revisionId },
        actorWith('00000000-0000-4000-8000-0000000000a5'),
        fixtureTemplateTypes,
      ),
    )
    .pipe(Effect.provideContext(world.crypto));

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the pinned content is held to its digest (#1631 AC1 AC3)',
  (suite) => {
    suite.effect('a revision stored with a digest that does not cover its text is never prepared', () =>
      Effect.gen(function* storedMismatch() {
        const world = yield* slotWorld(yield* makeRuntimeDatabase(), [slotType()]);
        // a REAL stored revision: the runtime role inserts it through the template port with a digest of other content
        const [current] = yield* world.database.withPorts(world.tenantId, (templates) =>
          Effect.gen(function* storeAndApprove() {
            const pin = yield* resolveTemplatePin(templates, { ...templateBase, language: 'cs' });
            const forged = yield* templates.appendRevision({
              actionInvocationId: adminOne.actionInvocationId,
              at: yield* templates.clockNow,
              body: `[FICTIONAL TEST COPY] ${BODY_MARK}: {{${SLOT}}}`,
              contentDigest: 'f'.repeat(64),
              optionalPlaceholders: [],
              placeholdersUsed: [SLOT],
              principalId: adminOne.principalId,
              reason: 'Fictional damaged revision',
              requiredPlaceholders: [SLOT],
              subject: '[FICTIONAL TEST COPY] cs',
              templateTypeId: pin.templateTypeId,
            });
            yield* activateRevision(
              templates,
              { reason: 'Fictional approval', revisionId: forged.revisionId },
              adminOne,
              fixtureTemplateTypes,
            );
            return [forged];
          }),
        );
        const intentId = IntentId.make((yield* decideSlotIntent(world)).intentId);
        expect((yield* intentRowOf(world, intentId))[0]?.templateRevisionId).toBe(current?.revisionId);
        const handoff = handoffDouble();
        const processing = yield* stepWith(world, handoff, intentId);
        expect(processing).toEqual({ intentId, kind: 'STOPPED', reasons: [contentMismatch] });
        yield* requireRedeliveryWhenRetryDue(processing);
        // closed codes only: neither the text nor the digest is kept with the stop
        expect((yield* stopsOf(world, intentId)).map(({ reasons }) => reasons)).toEqual([[contentMismatch]]);
        expect(world.release.requests).toEqual([]);
        yield* nothingSubmitted(world, handoff, intentId);
      }),
    );

    suite.effect.each([
      ['the answered text differs from the digest stored beside it', false],
      // a consistent text and digest that are not the pinned ones: only the pin's own digest notices
      ['the answered text and its digest both differ from the pinned digest', true],
    ] as const)('%s: no send, and the newer active revision is not used', ([, consistent]) =>
      Effect.gen(function* answeredOtherContent() {
        const { intentId, world } = yield* decidedWorld();
        const pinned = yield* pinnedRevisionOf(world, intentId);
        yield* activateNewer(world);
        const body = `${pinned.body} altered`;
        const contentDigest = consistent ? yield* templateContentDigest({ ...pinned, body }) : pinned.contentDigest;
        const handoff = handoffDouble();
        const processing = yield* delivery(
          world,
          handoff,
          intentId,
          forgedRevisions((revision) =>
            revision['revisionId'] === pinned.revisionId ? { ...revision, body, contentDigest } : revision,
          ),
        );
        expect(processing).toEqual({ intentId, kind: 'STOPPED', reasons: [contentMismatch] });
        expect(world.release.requests).toEqual([]);
        yield* nothingSubmitted(world, handoff, intentId);
      }),
    );

    suite.effect(
      'a pin without a digest is served by the verified digest of its row, which is never written back',
      () =>
        Effect.gen(function* olderPin() {
          const { intentId, world } = yield* decidedWorld();
          const pinned = yield* pinnedRevisionOf(world, intentId);
          const before = yield* intentRowOf(world, intentId);
          const handoff = handoffDouble();
          const processing = yield* delivery(
            world,
            handoff,
            intentId,
            forgedPin(({ contentDigest: _digest, ...pin }) => pin),
          );
          expect(processing).toMatchObject({ evidence: { outcome: { kind: 'ACCEPTED' } }, kind: 'HANDED_OFF' });
          expect(handoff.calls.map(({ template }) => template.contentDigest)).toEqual([pinned.contentDigest]);
          expect(world.release.requests.map(({ binding }) => binding.templateContentDigest)).toEqual([
            pinned.contentDigest,
          ]);
          expect(yield* intentRowOf(world, intentId)).toEqual(before);
        }),
    );

    suite.effect('a pin without a digest whose row digest does not cover the text stops', () =>
      Effect.gen(function* olderPinDamaged() {
        const { intentId, world } = yield* decidedWorld();
        const handoff = handoffDouble();
        const withoutDigest = forgedPin(({ contentDigest: _digest, ...pin }) => pin);
        const damaged = forgedRevisions((revision) => ({ ...revision, body: 'altered {{one_time_code}}' }));
        const processing = yield* delivery(world, handoff, intentId, [withoutDigest, damaged]);
        expect(processing).toEqual({ intentId, kind: 'STOPPED', reasons: [contentMismatch] });
        yield* nothingSubmitted(world, handoff, intentId);
      }),
    );

    suite.effect.each([
      ['with its digest', true],
      ['without a digest', false],
    ] as const)(
      'content that changes after the release was asked stops in phase 1c, for a pin %s',
      ([, pinHasDigest]) =>
        Effect.gen(function* changedBetweenPhases() {
          const { intentId, world } = yield* decidedWorld();
          const pinned = yield* pinnedRevisionOf(world, intentId);
          const body = `${pinned.body} altered`;
          const contentDigest = yield* templateContentDigest({ ...pinned, body });
          // consistent in itself, so only the digest the release was asked for can tell
          const later = {
            ...forgedRevisions((revision) => ({ ...revision, body, contentDigest })),
            fromTransaction: 2,
          };
          const forged = pinHasDigest ? [later] : [forgedPin(({ contentDigest: _digest, ...pin }) => pin), later];
          const handoff = handoffDouble();
          const processing = yield* delivery(world, handoff, intentId, forged);
          expect(processing).toEqual({ intentId, kind: 'STOPPED', reasons: [contentMismatch] });
          expect(world.release.requests.map(({ binding }) => binding.templateContentDigest)).toEqual([
            pinned.contentDigest,
          ]);
          yield* nothingSubmitted(world, handoff, intentId);
        }),
    );

    suite.effect('a pinned revision that is not there stops, whatever newer revision is active', () =>
      Effect.gen(function* missingRevision() {
        const { intentId, world } = yield* decidedWorld();
        const pinned = yield* pinnedRevisionOf(world, intentId);
        yield* activateNewer(world);
        const handoff = handoffDouble();
        const processing = yield* delivery(
          world,
          handoff,
          intentId,
          forgedRevisions((revision) =>
            revision['revisionId'] === pinned.revisionId ? { ...revision, revisionNumber: 99 } : revision,
          ),
        );
        expect(processing).toEqual({
          intentId,
          kind: 'STOPPED',
          reasons: [pinStop('pinned_template_revision_unavailable')],
        });
        yield* nothingSubmitted(world, handoff, intentId);
      }),
    );
  },
);

/** English was chosen while the Tenant allowed it alone. */
const decidedInEnglish = Effect.fn('PinnedTemplateTest.english')(function* english() {
  const world = yield* slotWorld(yield* makeRuntimeDatabase(), [slotType()]);
  yield* world.database.withPorts(world.tenantId, (_templates, policies) =>
    setLanguageMode(policies, 'A', actorWith('00000000-0000-4000-8000-0000000000a4')),
  );
  yield* Ref.set(world.language.ref, { kind: 'trusted', language: 'en' });
  return { intentId: IntentId.make((yield* decideSlotIntent(world)).intentId), world };
});

const tighteningToModeB = (world: World) =>
  world.database
    .withPorts(world.tenantId, (templates, policies) =>
      Effect.gen(function* tighten() {
        const czech = yield* resolveTemplatePin(templates, { ...templateBase, language: 'cs' });
        yield* deactivateRevision(
          templates,
          { reason: 'Fictional retirement', revisionId: czech.revisionId },
          actorWith('00000000-0000-4000-8000-0000000000a6'),
          fixtureTemplateTypes,
        );
        yield* setLanguageMode(policies, 'B', actorWith('00000000-0000-4000-8000-0000000000a7'));
      }),
    )
    .pipe(Effect.provideContext(world.crypto));

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the pin and the language mode are verified again after the owner calls (#1631 AC2 AC3 AC4)',
  (suite) => {
    suite.effect('a revision invalidated as unsafe while the release is asked is never bound', () =>
      Effect.gen(function* invalidatedBetweenPhases() {
        const { intentId, world } = yield* decidedWorld();
        const pinned = yield* pinnedRevisionOf(world, intentId);
        yield* activateNewer(world);
        duringRelease(world, invalidating(world, pinned.revisionId));
        const handoff = handoffDouble();
        const processing = yield* stepWith(world, handoff, intentId);
        const reason = pinStop('pinned_template_revision_invalidated_unsafe');
        expect(processing).toEqual({ intentId, kind: 'STOPPED', reasons: [reason] });
        yield* requireRedeliveryWhenRetryDue(processing);
        expect((yield* stopsOf(world, intentId)).map(({ reasons }) => reasons)).toEqual([[reason]]);
        expect(world.release.requests).toHaveLength(1);
        yield* nothingSubmitted(world, handoff, intentId);
      }),
    );

    suite.effect(
      'the same invalidation during a Technical Retry is the recovery evaluation of the earlier attempt',
      () =>
        Effect.gen(function* invalidatedOnRetry() {
          const { intentId, world } = yield* decidedWorld();
          const pinned = yield* pinnedRevisionOf(world, intentId);
          const handoff = handoffDouble(answers.rateLimited);
          yield* stepWith(world, handoff, intentId);
          duringRelease(world, invalidating(world, pinned.revisionId));
          yield* stepWith(world, handoff, intentId);
          expect(yield* recoveriesOf(world, intentId)).toMatchObject([
            { code: 'PINNED_TEMPLATE_REVISION_INVALIDATED_UNSAFE', outcome: 'STOPPED', proven: true },
          ]);
          expect(handoff.calls).toHaveLength(1);
          expect(yield* attemptsOf(world, intentId)).toHaveLength(1);
        }),
    );

    suite.effect(
      'a mode tightened while the release is asked stops the pinned English message and keeps its language',
      () =>
        Effect.gen(function* tightenedBetweenPhases() {
          const { intentId, world } = yield* decidedInEnglish();
          const before = yield* intentRowOf(world, intentId);
          duringRelease(world, tighteningToModeB(world));
          const handoff = handoffDouble();
          const processing = yield* stepWith(world, handoff, intentId);
          expect(processing).toEqual({
            intentId,
            kind: 'STOPPED',
            reasons: [{ category: 'LANGUAGE_GATE', cause: 'czech_revision_required_by_mode_b', proven: true }],
          });
          expect(world.release.requests).toHaveLength(1);
          expect(yield* intentRowOf(world, intentId)).toEqual(before);
          yield* nothingSubmitted(world, handoff, intentId);
        }),
    );

    suite.effect('a mode that cannot be read after the release stops, unproven', () =>
      Effect.gen(function* unreadableBetweenPhases() {
        const { intentId, world } = yield* decidedWorld();
        const handoff = handoffDouble();
        const processing = yield* delivery(world, handoff, intentId, {
          change: () => ({ kind: 'unreadable' }),
          fromTransaction: 2,
          routineKey: readLanguagePolicySnapshotRoutine.routineKey,
        });
        expect(processing).toEqual({
          intentId,
          kind: 'STOPPED',
          reasons: [{ category: 'LANGUAGE_GATE', cause: 'language_policy_unreadable', proven: false }],
        });
        expect(world.release.requests).toHaveLength(1);
        yield* nothingSubmitted(world, handoff, intentId);
      }),
    );

    suite.effect('a store that cannot be read again after the release records nothing and is retried', () =>
      Effect.gen(function* storeGoneBetweenPhases() {
        const { intentId, world } = yield* decidedWorld();
        const handoff = handoffDouble();
        const failed = yield* Effect.flip(
          delivery(world, handoff, intentId, {
            change: () => ({}),
            fromTransaction: 2,
            routineKey: workerReadTemplateSnapshotRoutine.routineKey,
          }),
        );
        expect(failed).toBeInstanceOf(HandoffStoreUnavailable);
        expect(yield* stopsOf(world, intentId)).toEqual([]);
        yield* nothingSubmitted(world, handoff, intentId);
      }),
    );

    suite.effect('a newer revision activated while the release is asked changes nothing: the pinned one is sent', () =>
      Effect.gen(function* newerBetweenPhases() {
        const { intentId, world } = yield* decidedWorld();
        const pinned = yield* pinnedRevisionOf(world, intentId);
        duringRelease(world, activateNewer(world).pipe(Effect.provideContext(world.crypto)));
        const handoff = handoffDouble();
        expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
        const [sent] = handoff.calls;
        expect(sent?.template).toMatchObject({ contentDigest: pinned.contentDigest, revisionId: pinned.revisionId });
        expect(Redacted.value(sent?.text ?? Redacted.make(''))).toContain(BODY_MARK);
      }),
    );
  },
);

const VALUE = { company: 'CANARY-COMPANY', greeting: 'CANARY-GREETING', note: 'CANARY-NOTE' };

/** FICTIONAL contract of a type whose generic values the source owner supplies; one of them no revision declares. */
const SUPPLIED: TemplateContract = {
  placeholders: [
    { kind: 'text', name: 'company_name', ownerSupplied: true, required: true },
    { kind: 'text', name: 'greeting', ownerSupplied: true, required: false },
    { kind: 'text', name: 'note', omission: 'omit-paragraph', ownerSupplied: true, required: false },
    { kind: 'text', name: 'unused', omission: 'omit-paragraph', ownerSupplied: true, required: false },
    { kind: 'owner-rendered', name: SLOT, required: true },
  ],
};

const suppliedDraft = (language: 'cs' | 'en'): PrepareRevisionInput =>
  fictionalDraft({
    ...templateBase,
    body: `[FICTIONAL TEST COPY] {{greeting}} {{company_name}}\n\n{{${SLOT}}}\n\n{{note}}`,
    language,
    optionalPlaceholders: ['greeting', 'note'],
    requiredPlaceholders: ['company_name', SLOT],
    subject: '[FICTIONAL TEST COPY] {{company_name}}',
  });

const supplyingWorld = Effect.fn('PinnedTemplateTest.supplying')(function* supplying() {
  const types = [fixtureType({ placeholderContract: SUPPLIED })];
  const world = yield* intakeWorld(yield* makeRuntimeDatabase(), { types, withTemplates: false });
  const catalog = { contractOf: () => Option.some(SUPPLIED) };
  yield* world.database.withPorts(world.tenantId, (templates) =>
    Effect.forEach(
      ['cs', 'en'] as const,
      (language) =>
        prepareRevision(templates, suppliedDraft(language), adminOne, catalog).pipe(
          Effect.flatMap(({ revision }) =>
            activateRevision(
              templates,
              { reason: 'Fictional approval', revisionId: revision.revisionId },
              adminOne,
              catalog,
            ),
          ),
        ),
      { concurrency: 1, discard: true },
    ),
  );
  return { intentId: IntentId.make((yield* decideSlotIntent(world)).intentId), world };
});

type OwnerValues = ReturnType<typeof faithfulReleaseOf>['ownerValues'];

const text = (value: string) => Redacted.make({ kind: 'text', value } as const);
const allValues: OwnerValues = {
  company_name: text(VALUE.company),
  greeting: text(VALUE.greeting),
  note: text(VALUE.note),
};

const supplies = (world: World, ownerValues: OwnerValues) => {
  world.release.state.answer = (request) =>
    Effect.succeed(
      ProtectedReleaseAnswer.Released({
        ...faithfulReleaseOf(request),
        ownerSlots: new Map(request.ownerSlots.map((name) => [name, Redacted.make(SECRET)] as const)),
        ownerValues,
      }),
    );
};

const readOf = (value: Redacted.Redacted | undefined) => (value === undefined ? undefined : Redacted.value(value));

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the message is complete before the transport binds it (#1631 AC5)',
  (suite) => {
    suite.effect(
      'the release is asked for exactly the supplied values the pinned revision declares, and they are all filled',
      () =>
        Effect.gen(function* complete() {
          const { intentId, world } = yield* supplyingWorld();
          supplies(world, allValues);
          const handoff = handoffDouble();
          expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
          // `unused` is supplied by this owner too, but the pinned revision does not declare it
          expect(
            world.release.requests.map(({ ownerSlots, ownerValueNames }) => [ownerSlots, ownerValueNames]),
          ).toEqual([[[SLOT], ['company_name', 'greeting', 'note']]]);
          const [sent] = handoff.bound;
          expect([readOf(sent?.subject), readOf(sent?.text), readOf(sent?.html)]).toEqual([
            `[FICTIONAL TEST COPY] ${VALUE.company}`,
            `[FICTIONAL TEST COPY] ${VALUE.greeting} ${VALUE.company}\n\n${SECRET}\n\n${VALUE.note}`,
            `<p>[FICTIONAL TEST COPY] ${VALUE.greeting} ${VALUE.company}</p>\n<p>${SECRET}</p>\n<p>${VALUE.note}</p>`,
          ]);
          expect(handoff.calls).toHaveLength(1);
        }),
    );

    suite.effect('an optional value the owner leaves out under the omission rule drops its paragraph', () =>
      Effect.gen(function* omitted() {
        const { intentId, world } = yield* supplyingWorld();
        supplies(world, { company_name: text(VALUE.company), greeting: text(VALUE.greeting) });
        const handoff = handoffDouble();
        expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
        expect(readOf(handoff.calls[0]?.text)).toBe(
          `[FICTIONAL TEST COPY] ${VALUE.greeting} ${VALUE.company}\n\n${SECRET}`,
        );
        expect(readOf(handoff.calls[0]?.html)).not.toContain('{{');
      }),
    );

    // a blank or untidy value is one the owner can still correct, so it never ends the intent (#1631)
    suite.effect.each([
      ['a required value the owner leaves out', { greeting: text(VALUE.greeting) }],
      ['an optional value without an omission rule that the owner leaves out', { company_name: text(VALUE.company) }],
      ['an empty required value', { ...allValues, company_name: text('') }],
      ['a blank required value', { ...allValues, company_name: text('   ') }],
      ['a blank value without an omission rule', { ...allValues, greeting: text(' ') }],
      ['a required value with a trailing space', { ...allValues, company_name: text(`${VALUE.company} `) }],
      ['an omittable value with a leading line break', { ...allValues, note: text(`\n${VALUE.note}`) }],
    ] as const)(
      '%s stops before the bind, is not redelivered and is evaluated again on the next step',
      ([, ownerValues]) =>
        Effect.gen(function* missing() {
          const { intentId, world } = yield* supplyingWorld();
          supplies(world, ownerValues);
          const handoff = handoffDouble();
          const processing = yield* stepWith(world, handoff, intentId);
          expect(processing).toEqual({
            intentId,
            kind: 'STOPPED',
            reasons: [{ category: 'CONTENT_INCOMPLETE', cause: 'PROTECTED_RELEASE_INCOMPLETE', proven: false }],
          });
          // the owner answered without the value: an answer, not an outage, so Core is not asked to deliver it again (T3-7)
          yield* requireRedeliveryWhenRetryDue(processing);
          yield* nothingSubmitted(world, handoff, intentId);

          supplies(world, allValues);
          expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
          expect(handoff.calls).toHaveLength(1);
        }),
    );

    suite.effect('a blank value under the omission rule drops its paragraph like a value left out', () =>
      Effect.gen(function* blankOmittable() {
        const { intentId, world } = yield* supplyingWorld();
        supplies(world, { ...allValues, note: text('  ') });
        const handoff = handoffDouble();
        expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
        expect(readOf(handoff.calls[0]?.text)).toBe(
          `[FICTIONAL TEST COPY] ${VALUE.greeting} ${VALUE.company}\n\n${SECRET}`,
        );
      }),
    );

    suite.effect.each([
      ['a value carrying a placeholder', text(`{{${SLOT}}}`), 'value_malformed'],
      [
        'a value of another kind',
        Redacted.make({ kind: 'date', value: DateTime.formatIsoDate(DateTime.makeUnsafe(0)) } as const),
        'value_kind_mismatch',
      ],
    ] as const)('%s never reaches the transport', ([, company, cause]) =>
      Effect.gen(function* unusableValue() {
        const { intentId, world } = yield* supplyingWorld();
        supplies(world, { ...allValues, company_name: company });
        const handoff = handoffDouble();
        expect(yield* stepWith(world, handoff, intentId)).toEqual({
          intentId,
          kind: 'STOPPED',
          reasons: [{ category: 'TEMPLATE_CONTENT', cause, proven: true }],
        });
        yield* nothingSubmitted(world, handoff, intentId);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a revision that leaves no slot for the secret its type requires is never sent (#1633)',
  (suite) => {
    suite.effect(
      'stops at the local gate, as a proven template stop, before any owner is asked or any release made',
      () =>
        Effect.gen(function* slotless() {
          const world = yield* intakeWorld(yield* makeRuntimeDatabase(), { types: [slotType()], withTemplates: false });
          // revisions that neither declare nor use the type's required owner slot: only activation would have refused them
          yield* world.database.withPorts(world.tenantId, (templates) =>
            Effect.gen(function* seed() {
              const t = domainFor(templates);
              for (const language of ['cs', 'en'] as const) {
                const prepared = yield* t.prepare(
                  fictionalDraft({
                    ...templateBase,
                    body: `[FICTIONAL TEST COPY] ${BODY_MARK}, no link or code`,
                    language,
                    optionalPlaceholders: [],
                    requiredPlaceholders: [],
                    subject: `[FICTIONAL TEST COPY] ${language}`,
                  }),
                );
                yield* t.approve(prepared.revision.revisionId);
              }
            }),
          );
          const { intentId } = yield* decideSlotIntent(world);
          const handoff = handoffDouble();
          const owners = () => [
            world.source.state.reads,
            world.recipientAuthority.queries.length,
            world.privacy.queries.length,
          ];
          const before = owners();

          const stopped = yield* stepWith(world, handoff, IntentId.make(intentId));
          expect(stopped).toEqual({
            intentId,
            kind: 'STOPPED',
            reasons: [{ category: 'TEMPLATE_CONTENT', cause: 'required_owner_slot_missing', proven: true }],
          });
          // no owner was asked, nothing was released and nothing was bound or called
          expect(owners()).toEqual(before);
          expect(world.release.requests).toEqual([]);
          yield* nothingSubmitted(world, handoff, IntentId.make(intentId));
          // proven, so final: the next delivery skips it
          expect(yield* stepWith(world, handoff, IntentId.make(intentId))).toMatchObject({
            kind: 'SKIPPED',
            reason: 'ALREADY_STOPPED',
          });
        }),
    );
  },
);
