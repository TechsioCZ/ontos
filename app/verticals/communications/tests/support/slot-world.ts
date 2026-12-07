import { Effect, Redacted } from 'effect';

import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { fixtureType } from '../unit/support/catalog-fixtures.ts';
import { faithfulReleaseOf } from './intake-fixtures.ts';
import type { World } from './history-world.ts';
import type { RuntimeDatabase } from './intake-runner.ts';
import { decided, intakeWorld, requestFor, templateBase } from './intake-world.ts';
import { domainFor, fictionalDraft } from './template-fixtures.ts';

/**
 * TEST-ONLY world of a message whose approved text carries a slot only its source owner can fill, on native PostgreSQL.
 * The protected release is the LABELLED DOUBLE of the intake world, answering faithfully with a fictional secret. All copy
 * and secrets are fictional.
 */

/** A slot value no template, request or fixture text contains, so a stored or shown copy of it can only be a leak. */
export const SECRET = 'CANARY-SECRET-7391';
export const BODY_MARK = 'CANARY-APPROVED-BODY';
export const SLOT = 'one_time_code';

const slotContract = { placeholders: [{ kind: 'owner-rendered', name: SLOT, required: true }] };
export const slotType = (overrides: Parameters<typeof fixtureType>[0] = {}) =>
  fixtureType({ placeholderContract: slotContract, ...overrides });

/** Prepares and activates one fictional revision per language whose body carries the owner's slot. */
export const activateText = (world: World, mark: string) =>
  world.database.withPorts(world.tenantId, (templates) =>
    Effect.gen(function* seed() {
      const t = domainFor(templates);
      for (const language of ['cs', 'en'] as const) {
        const prepared = yield* t.prepare(
          fictionalDraft({
            ...templateBase,
            body: `[FICTIONAL TEST COPY] ${mark}: {{${SLOT}}}`,
            language,
            optionalPlaceholders: [],
            requiredPlaceholders: [SLOT],
            subject: `[FICTIONAL TEST COPY] ${language}`,
          }),
        );
        yield* t.approve(prepared.revision.revisionId);
      }
    }),
  );

export const slotWorld = Effect.fn('SlotWorld.setup')(function* setupWorld(
  database: RuntimeDatabase,
  types: readonly ReturnType<typeof fixtureType>[] = [slotType()],
  recipients: readonly string[] = ['customer-1'],
) {
  const world = yield* intakeWorld(database, { recipients, types, withTemplates: false });
  yield* activateText(world, BODY_MARK);
  world.release.state.answer = (request) =>
    Effect.succeed(
      ProtectedReleaseAnswer.Released({
        ...faithfulReleaseOf(request),
        ownerSlots: new Map(request.ownerSlots.map((name) => [name, Redacted.make(SECRET)] as const)),
      }),
    );
  return world;
});

/** The one Message Intent the fixture request of a recipient decides. */
export const decideSlotIntent = Effect.fn('SlotWorld.decide')(function* decideOne(
  world: World,
  recipient = 'customer-1',
  occurrenceId = 'fixture-occurrence-1',
) {
  const run = yield* world.runner.submit(world.tenantId, requestFor(world.tenantId, [recipient], occurrenceId));
  const result = decided(run);
  const [intent] = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
  return intent === undefined
    ? yield* Effect.die('the fixture request must decide one intent')
    : { intentId: intent.intentId, requestId: result.requestId };
});
