import { Effect, Exit, Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { historyReads } from './support/auth-communications-checks.spec.mts';
import { headersOf, makePostgresRealm, signUp } from './support/auth-communications-realms.spec.mts';
import { authWorld, pendingIntentsOf, step, worldServices } from './support/auth-communications-world.spec.mts';

describe('The Auth -> Communications suites decide on the production owner ports (T1-04)', () => {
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
        expect((yield* step(world, world.messageHandoff, intentId ?? '')).kind).toBe('HANDED_OFF');
        const issuanceRef = world.submissions[0]?.request.occurrence.occurrenceId;
        // ONE assessment answered both gates at the decision, ONE again at the handoff and ONE right before the call permit
        // (T3-15), never from a remembered answer (#1632); the address and the link came from ONE release of the one attempt (#1633)
        const assessment = { issuanceRef, recipientSubjectId: subjectId };
        expect(world.authAsked).toEqual([assessment, assessment, assessment]);
        expect(world.releaseAsked).toEqual([
          expect.objectContaining({
            flow: 'reset-password',
            issuanceRef,
            recipientSubjectId: subjectId,
            slot: 'reset_link',
          }),
        ]);
        const [attempt] = yield* world.attemptRows;
        expect(world.releaseAsked[0]?.binding).toMatchObject({ attemptId: attempt?.attemptId, intentId });
        // the Privacy adapter asked the REAL Privacy owner about the subject Privacy itself bound, at the decision and the handoff
        expect(world.privacyBindings).toHaveLength(1);
        expect(world.privacyQueries.length).toBeGreaterThanOrEqual(2);
        expect(Option.fromNullishOr((yield* (yield* historyReads(world)).list()).items[0]).pipe(Option.isSome)).toBe(
          true,
        );
        // a trusted language does not exist in production: a suite that did not ask for the labelled double cannot script one
        const refused = yield* Effect.exit(world.setTrustedLanguage('en'));
        expect(Exit.isFailure(refused)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );
});
