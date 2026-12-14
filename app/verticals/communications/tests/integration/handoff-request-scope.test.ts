import { NodeCrypto } from '@effect/platform-node';
import { Effect, Redacted, Ref } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { testDatabaseClients } from '../../../../packages/core-runtime/tests/support/database.ts';
import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import type { TemplateScope } from '../../shared/template-revision.ts';
import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import type { ScopedRunner } from '../../src/handoff/process-intent-handoff.ts';
import { setLanguageMode } from '../../src/services/language-policy-domain.service.ts';
import {
  faithfulReleaseOf,
  handoffDouble,
  originalRecipient,
  communicationRequest,
} from '../support/intake-fixtures.ts';
import { decided, intakeWorld, templateBase } from '../support/intake-world.ts';
import { scopedIn } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { actorWith, makeRuntimeDatabase, nativeServices } from '../support/persistence.fixture.ts';
import { attemptsOf, intentRowOf, stepWith } from '../support/recovery-world.ts';
import { SECRET, SLOT, slotType } from '../support/slot-world.ts';
import { actorFor, companyA, companyScope, domainFor, fictionalDraft } from '../support/template-fixtures.ts';

/**
 * [#1796] The pre-handoff step of a Legal Entity message pinned in the Tenant-wide English text (R-D7), on native
 * PostgreSQL as the runtime role: decided through the public intake path, delivered through `processIntentHandoff` and the
 * real snapshot ports. The Current gates answer about the scope of the ORIGINAL request, not the scope the pinned text came
 * from, and keep the exact pin. The owners, the protected release and the Messaging Adapter are LABELLED DOUBLES. All copy
 * and values are fictional.
 */

const tenant: TemplateScope = { kind: 'tenant' };
const company = companyScope(companyA);

/** One Template program in the world's Tenant, run by the administrator of that scope. */
const inScope = <Value, Failure, Requirements>(
  world: World,
  scope: TemplateScope,
  program: (
    templates: ReturnType<typeof domainFor>,
    actor: ReturnType<typeof actorFor>,
  ) => Effect.Effect<Value, Failure, Requirements>,
) =>
  world.database
    .withPorts(world.tenantId, (templates) =>
      program(domainFor(templates), actorFor(scope.kind === 'tenant' ? null : scope.legalEntityId)),
    )
    .pipe(Effect.provide(NodeCrypto.layer));

/** One revision of one language and scope, activated; its body carries the mark and the owner's slot. */
const activate = (world: World, scope: TemplateScope, language: 'cs' | 'en', mark: string) =>
  inScope(world, scope, (t, actor) =>
    Effect.gen(function* seed() {
      const { revision } = yield* t.prepare(
        fictionalDraft({
          ...templateBase,
          body: `[FICTIONAL TEST COPY] ${mark}: {{${SLOT}}}`,
          language,
          optionalPlaceholders: [],
          requiredPlaceholders: [SLOT],
          scope,
          subject: `[FICTIONAL TEST COPY] ${language}`,
        }),
        actor,
      );
      yield* t.approve(revision.revisionId, actor);
      return revision.revisionId;
    }),
  );

const retire = (world: World, scope: TemplateScope, revisionId: string) =>
  inScope(world, scope, (t, actor) => t.deactivate(revisionId, 'Fictional retirement', actor));

const invalidate = (world: World, scope: TemplateScope, revisionId: string) =>
  inScope(world, scope, (t, actor) => t.invalidate(revisionId, 'Fictional unsafe wording', actor));

const mode = (world: World, value: 'A' | 'B') =>
  world.database
    .withPorts(world.tenantId, (_templates, policies) =>
      setLanguageMode(policies, value, actorWith('00000000-0000-4000-8000-0000000000a4')),
    )
    .pipe(Effect.provide(NodeCrypto.layer));

/** A Tenant with the Tenant-wide `en` and `cs` text, mode A and an English-speaking recipient. */
const companyWorld = Effect.fn('RequestScopeTest.world')(function* worldOf() {
  const world = yield* intakeWorld(yield* makeRuntimeDatabase(), { types: [slotType()], withTemplates: false });
  world.release.state.answer = (request) =>
    Effect.succeed(
      ProtectedReleaseAnswer.Released({
        ...faithfulReleaseOf(request),
        ownerSlots: new Map(request.ownerSlots.map((name) => [name, Redacted.make(SECRET)] as const)),
      }),
    );
  const english = yield* activate(world, tenant, 'en', 'TENANT-EN');
  const czech = yield* activate(world, tenant, 'cs', 'TENANT-CS');
  yield* mode(world, 'A');
  yield* Ref.set(world.language.ref, { kind: 'trusted', language: 'en' });
  return { czech, english, world };
});

/** The public intake of a request of the Legal Entity: it pins the Tenant-wide English revision. */
const decideForCompany = Effect.fn('RequestScopeTest.decide')(function* decide(world: World, english: string) {
  const request = communicationRequest({
    bindings: [originalRecipient('customer-1')],
    legalEntityId: companyA,
    tenantId: world.tenantId,
  });
  const result = decided(yield* world.runner.submit(world.tenantId, request, undefined, undefined, companyA));
  const [intent] = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
  const intentId = MessageIntentIdSchema.make(intent?.intentId ?? '');
  const [stored] = yield* intentRowOf(world, intentId);
  expect([stored?.status, stored?.templateRevisionId]).toEqual(['PENDING_HANDOFF', english]);
  return intentId;
});

/** The scoped runner of one delivery with something happening right before its `transaction`-th scoped transaction. */
const happeningBefore = <Failure>(
  world: World,
  transaction: number,
  happens: Effect.Effect<unknown, Failure>,
): ScopedRunner => {
  const real = scopedIn(world);
  let count = 0;
  return (program) =>
    Effect.suspend(() => {
      count += 1;
      return count === transaction ? happens.pipe(Effect.orDie, Effect.andThen(real(program))) : real(program);
    });
};

const languageStop = { category: 'LANGUAGE_GATE', cause: 'czech_revision_required_by_mode_b', proven: true };
const unsafeStop = { category: 'TEMPLATE_PIN', cause: 'pinned_template_revision_invalidated_unsafe', proven: true };

describe('[#1796 AC-P3] the Current gate asks about the scope of the original request', () => {
  it.live.each(['ended', 'unsafe'] as const)(
    'a Legal Entity whose own Czech is %s stops under mode B although the Tenant has a Czech text',
    (state) =>
      Effect.gen(function* ownedAndGone() {
        const { english, world } = yield* companyWorld();
        const own = yield* activate(world, company, 'cs', 'COMPANY-CS');
        yield* state === 'ended' ? retire(world, company, own) : invalidate(world, company, own);
        const intentId = yield* decideForCompany(world, english);
        yield* mode(world, 'B');
        const before = yield* intentRowOf(world, intentId);
        const handoff = handoffDouble();
        expect(yield* stepWith(world, handoff, intentId)).toEqual({
          intentId,
          kind: 'STOPPED',
          reasons: [languageStop],
        });
        expect([world.release.requests, handoff.bound, handoff.calls]).toEqual([[], [], []]);
        expect(yield* attemptsOf(world, intentId)).toEqual([]);
        expect(yield* intentRowOf(world, intentId)).toEqual(before);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a Legal Entity with an own Czech text is served under mode B although the Tenant has none', () =>
    Effect.gen(function* ownCzechServes() {
      const { czech, english, world } = yield* companyWorld();
      yield* retire(world, tenant, czech);
      yield* activate(world, company, 'cs', 'COMPANY-CS');
      const intentId = yield* decideForCompany(world, english);
      yield* mode(world, 'B');
      // the Legal Entity's own newer English text changes nothing about the pinned message
      yield* activate(world, company, 'en', 'COMPANY-EN');
      const handoff = handoffDouble();
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
      const [sent] = handoff.calls;
      expect(sent?.template.revisionId).toBe(english);
      expect(Redacted.value(sent?.text ?? Redacted.make(''))).toContain('TENANT-EN');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

describe('[#1796 AC-P2a] a change of the original scope after the first snapshot stops before the handoff', () => {
  const duringRelease = { transaction: 2, when: 'while the release is asked' };
  const beforePermit = { transaction: 3, when: 'between the begin and the call permit' };
  const lateChanges = [duringRelease, beforePermit].flatMap((moment) => [
    { ...moment, change: 'tightened' as const, what: 'the Tenant tightens A to B' },
    { ...moment, change: 'retired' as const, what: 'the Legal Entity retires its own Czech under B' },
  ]);
  for (const { change, transaction, what, when } of lateChanges) {
    it.live(`${what} ${when}: the Tenant Czech never stands in`, () =>
      Effect.gen(function* changedLate() {
        const { english, world } = yield* companyWorld();
        const own = yield* activate(world, company, 'cs', 'COMPANY-CS');
        // either the own Czech is already gone and only the mode changes late, or the mode is B and the Czech goes late
        yield* change === 'tightened' ? retire(world, company, own) : mode(world, 'B');
        const intentId = yield* decideForCompany(world, english);
        const before = yield* intentRowOf(world, intentId);
        const late =
          change === 'tightened' ? mode(world, 'B').pipe(Effect.orDie) : retire(world, company, own).pipe(Effect.orDie);
        const handoff = handoffDouble();
        const processing = yield* stepWith(
          world,
          handoff,
          intentId,
          world.types,
          undefined,
          happeningBefore(world, transaction, late),
        );
        expect([world.release.requests.length, handoff.calls]).toEqual([1, []]);
        expect(yield* intentRowOf(world, intentId)).toEqual(before);
        // before the begin the intent stops; after it the one attempt is closed as never called, never as unknown
        expect(processing).toMatchObject(
          transaction === 2
            ? { kind: 'STOPPED', reasons: [languageStop] }
            : { evidence: { outcome: { kind: 'NOT_ATTEMPTED', refusal: 'TEMPLATE_GATE' } }, kind: 'HANDED_OFF' },
        );
        expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(
          transaction === 2 ? [] : ['NOT_ATTEMPTED'],
        );
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    );
  }

  it.live('the pinned revision invalidated as unsafe while the release is asked is never handed off', () =>
    Effect.gen(function* unsafeLate() {
      const { english, world } = yield* companyWorld();
      const intentId = yield* decideForCompany(world, english);
      yield* activate(world, tenant, 'en', 'NEWER-EN');
      const handoff = handoffDouble();
      expect(
        yield* stepWith(
          world,
          handoff,
          intentId,
          world.types,
          undefined,
          happeningBefore(world, 2, invalidate(world, tenant, english)),
        ),
      ).toEqual({ intentId, kind: 'STOPPED', reasons: [unsafeStop] });
      expect([world.release.requests.length, handoff.bound, handoff.calls]).toEqual([1, [], []]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
      const [stored] = yield* intentRowOf(world, intentId);
      expect(stored?.templateRevisionId).toBe(english);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/**
 * The pin of an intent that an EARLIER release decided: the stored language decision names the revision and its scope but
 * carries no digest of the text (the digest is optional in the stored pin and was never written back). The current release
 * is run over exactly that stored shape.
 */
const withEarlierPin = Effect.fn('RequestScopeTest.withEarlierPin')(function* withEarlierPin(
  world: World,
  intentId: string,
) {
  // Intent rows are immutable to the runtime role: the earlier release's row is put in place as the database owner.
  const { admin } = yield* testDatabaseClients;
  yield* admin.withTransaction(
    Effect.gen(function* rewrite() {
      yield* admin`set local session_replication_role = 'replica'`;
      yield* admin`update communications.message_intents
        set language_decision = language_decision #- '{pin,contentDigest}'
        where tenant_id = ${world.tenantId}::uuid and intent_id = ${intentId}::uuid`;
    }),
  );
});

describe('[#1796 AC-P4] an intent pinned by the earlier release is handed off as it was pinned', () => {
  it.live('a pin stored without a digest sends its exact revision and text, and is not written back', () =>
    Effect.gen(function* earlierPin() {
      const { english, world } = yield* companyWorld();
      const intentId = yield* decideForCompany(world, english);
      const [decidedRow] = yield* intentRowOf(world, intentId);
      // the current intake does state the digest, so removing it below really is the earlier shape
      expect(JSON.stringify(decidedRow?.languageDecision)).toContain('contentDigest');
      yield* withEarlierPin(world, intentId);
      const [stored] = yield* intentRowOf(world, intentId);
      expect(JSON.stringify(stored?.languageDecision)).not.toContain('contentDigest');
      expect(stored).toMatchObject({ status: 'PENDING_HANDOFF', templateRevisionId: english });

      // a newer text activated in the pinned scope after the upgrade is not the pinned one
      yield* activate(world, tenant, 'en', 'TENANT-EN-NEWER');
      const handoff = handoffDouble();
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
      const [sent] = handoff.calls;
      expect(sent?.template.revisionId).toBe(english);
      const text = Redacted.value(sent?.text ?? Redacted.make(''));
      expect(text).toContain('TENANT-EN:');
      expect(text).not.toContain('NEWER');
      const [after] = yield* intentRowOf(world, intentId);
      expect([after?.languageDecision, after?.templateRevisionId]).toEqual([stored?.languageDecision, english]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a pin stored without a digest and marked unsafe after the upgrade stops, with no attempt and no call', () =>
    Effect.gen(function* earlierPinUnsafe() {
      const { english, world } = yield* companyWorld();
      const intentId = yield* decideForCompany(world, english);
      yield* withEarlierPin(world, intentId);
      yield* invalidate(world, tenant, english);
      const handoff = handoffDouble();
      expect(yield* stepWith(world, handoff, intentId)).toEqual({ intentId, kind: 'STOPPED', reasons: [unsafeStop] });
      expect([handoff.bound, handoff.calls]).toEqual([[], []]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

describe('[#1796 AC-P2b] a handoff that was made stays made', () => {
  it.live('a later unsafe mark and a tightened mode send nothing again and rewrite nothing', () =>
    Effect.gen(function* handedOff() {
      const { czech, english, world } = yield* companyWorld();
      const intentId = yield* decideForCompany(world, english);
      const handoff = handoffDouble();
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
      const before = [yield* intentRowOf(world, intentId), yield* attemptsOf(world, intentId)];
      yield* invalidate(world, tenant, english);
      yield* retire(world, tenant, czech);
      yield* mode(world, 'B');
      yield* activate(world, tenant, 'en', 'NEWER-EN');
      expect(yield* stepWith(world, handoff, intentId)).toEqual({
        intentId,
        kind: 'SKIPPED',
        reason: 'ALREADY_FINISHED',
      });
      expect(handoff.calls).toHaveLength(1);
      expect([yield* intentRowOf(world, intentId), yield* attemptsOf(world, intentId)]).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
