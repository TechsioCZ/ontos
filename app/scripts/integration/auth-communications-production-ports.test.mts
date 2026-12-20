import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { historyReads } from './support/auth-communications-checks.spec.mts';
import { headersOf, makePostgresRealm, signUp } from './support/auth-communications-realms.spec.mts';
import { authWorld, pendingIntentsOf, step, worldServices } from './support/auth-communications-world.spec.mts';

it.live(
  'one real flow is decided and handed off through the production adapters, each owner asked again at the handoff',
  () =>
    Effect.gen(function* productionPorts() {
      const world = yield* authWorld({ mode: 'B' });
      const realm = yield* makePostgresRealm(world, 'ports');
      const subjectId = yield* signUp(realm);
      yield* Effect.promise(
        async () =>
          await realm.auth.api.requestPasswordReset({ body: { email: realm.email }, headers: headersOf(realm.ip) }),
      );
      yield* realm.relay;
      const [intentId] = pendingIntentsOf(world);
      const assessment = {
        issuanceRef: world.submissions[0]?.request.occurrence.occurrenceId,
        recipientSubjectId: subjectId,
      };
      expect(world.authAsked).toContainEqual(assessment);
      expect(world.privacyQueries.length).toBeGreaterThan(0);
      const assessmentsBeforeHandoff = world.authAsked.length;
      const queriesBeforeHandoff = world.privacyQueries.length;
      expect((yield* step(world, world.messageHandoff, intentId ?? '')).kind).toBe('HANDED_OFF');
      expect(world.authAsked.slice(assessmentsBeforeHandoff)).toContainEqual(assessment);
      expect(world.privacyQueries.length).toBeGreaterThan(queriesBeforeHandoff);
      expect(world.releaseAsked).toEqual([
        expect.objectContaining({
          flow: 'reset-password',
          issuanceRef: assessment.issuanceRef,
          recipientSubjectId: subjectId,
          slot: 'reset_link',
        }),
      ]);
      const [attempt] = yield* world.attemptRows;
      expect(world.releaseAsked[0]?.binding).toMatchObject({ attemptId: attempt?.attemptId, intentId });
      // the Privacy adapter asked the REAL Privacy owner about the subject Privacy itself bound, at the decision and the handoff
      expect(world.privacyBindings).toHaveLength(1);
      expect(Option.fromNullishOr((yield* (yield* historyReads(world)).list()).items[0]).pipe(Option.isSome)).toBe(
        true,
      );
    }).pipe(Effect.scoped, Effect.provide(worldServices)),
);
