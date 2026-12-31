import { PublicDocumentKeySchema } from '@app/channel-publication-contracts/public-document';
import { NodeCrypto } from '@effect/platform-node';
import { Context, Effect, Layer, Option, Predicate, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { Digest } from 'effect/crypto';

import { StorefrontRouteProbe, StorefrontRouteProbeUnavailable } from '../../../src/lifecycle/withdrawal.ts';
import { PublicKeyPort } from '../../../src/operations/public-key.ts';
import { answerFor } from '../../../src/serving/answer.ts';
import type { PublicOutcome } from '../../../src/serving/answer.ts';
import {
  PublicPathProbe,
  PublicPathProbeLive,
  PublicPathProbeUnavailable,
} from '../../../src/serving/public-path-probe.ts';
import { PublicDocuments } from '../../../src/serving/public-documents.service.ts';
import {
  artifactOf,
  builtOf,
  makeLifecycleWorld,
  startedAttempt,
  textBytes,
} from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { servingLayer } from '../../support/public-documents-harness.fixture.ts';
import { Count } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

const S = '"channel_publication"';
const Found = Schema.Struct({ reason: Schema.OptionFromNullOr(Schema.String), serve: Schema.Boolean });
const State = Schema.Struct({ activation_epoch: Schema.Number, intent_state: Schema.String });
const WithdrawalRow = Schema.Struct({ state: Schema.String });
const EffectRow = Schema.Struct({ effect: Schema.String, path: Schema.String });
const EvidenceRow = Schema.Struct({ evidence_ref: Schema.OptionFromNullOr(Schema.String), path: Schema.String });

/** The document of an outcome; any other outcome is a test failure. */
const documentOf = (outcome: PublicOutcome) =>
  Predicate.isTagged(outcome, 'Document')
    ? Effect.succeed(outcome)
    : Effect.die(`Expected a document, got ${outcome._tag}`);

/** An owner contract that proves the storefront route stopped; the production layer never does. */
const RouteProvenStopped = Layer.succeed(StorefrontRouteProbe, {
  stopped: () => Effect.succeed({ _tag: 'ProvenStopped', evidenceRef: 'test-relay-evidence' }),
});

/** Stages one candidate for the target and returns its revision; it is not issued. */
const stageOne = Effect.fnUntraced(function* stageOne(world: LifecycleWorld, target: SeededTarget) {
  const attempt = yield* startedAttempt(world, target);
  const outcome = yield* builtOf([yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes('<sitemapindex/>'))]);
  const staged = yield* world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).staging.stage({
      attemptId: attempt.attemptId,
      contextVerified: true,
      fencingToken: attempt.fencingToken,
      outcome,
    }),
  );
  if (Predicate.isTagged(staged, 'NotStaged')) {
    return yield* Effect.die(`Expected a staged candidate, got ${staged.reason}`);
  }
  return staged.revisionId;
});

const issueOne = (world: LifecycleWorld, target: SeededTarget, revisionId: string) =>
  world.inTenant(target.tenantId, (transaction) => world.services(transaction).switching.issue({ revisionId }));

const publishOne = Effect.fnUntraced(function* publishOne(world: LifecycleWorld, target: SeededTarget) {
  const revisionId = yield* stageOne(world, target);
  yield* issueOne(world, target, revisionId);
  return revisionId;
});

const served = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .selectAsRuntime(Found, `SELECT serve, reason FROM ${S}.find_public_document($1, NULL)`, [target.publicKey])
    .pipe(Effect.map(([row]) => row));

const withdraw = (world: LifecycleWorld, target: SeededTarget, epoch: number) =>
  world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).withdrawal.record({ epoch, targetId: target.targetId }),
  );

/** The real public serving path, asked at the address a key derivation of the deployment would name. */
const publicPathOf = (world: LifecycleWorld, publicKey: string) =>
  PublicPathProbeLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        servingLayer(world.runtime),
        Layer.succeed(PublicKeyPort, {
          keyFor: () => Effect.succeed(Option.some(PublicDocumentKeySchema.make(publicKey))),
        }),
        Digest.layerWebCrypto,
      ),
    ),
  );

const confirm = Effect.fnUntraced(function* confirm(
  world: LifecycleWorld,
  target: SeededTarget,
  route: Layer.Layer<StorefrontRouteProbe>,
  epoch = 1,
  path: Layer.Layer<PublicPathProbe> = publicPathOf(world, target.publicKey),
) {
  const inputs = yield* Layer.build(Layer.merge(route, path));
  return yield* world
    .inTenant(target.tenantId, (transaction) =>
      world.services(transaction).withdrawal.confirm({ epoch, targetId: target.targetId }),
    )
    .pipe(Effect.provideContext(inputs));
}, Effect.scoped);

/** One round: a staged candidate is issued while its target is withdrawn, and the target ends withdrawn, bare. */
const raceIssueAgainstWithdrawal = Effect.fnUntraced(function* raceIssueAgainstWithdrawal(world: LifecycleWorld) {
  const target = yield* world.seedTarget('SITEMAP');
  const revisionId = yield* stageOne(world, target);
  yield* Effect.all([issueOne(world, target, revisionId).pipe(Effect.ignore), withdraw(world, target, 1)], {
    concurrency: 2,
  });
  const [state] = yield* world.select(
    State,
    `SELECT intent_state, activation_epoch FROM ${S}.publication_target WHERE id = $1`,
    [target.targetId],
  );
  expect(state?.intent_state).toBe('WITHDRAWN');
  const pointers = yield* world.select(
    Count,
    `SELECT count(*)::int AS n FROM ${S}.published_revision WHERE target_id = $1`,
    [target.targetId],
  );
  const chunks = yield* world.select(Count, `SELECT count(*)::int AS n FROM ${S}.artifact_chunk WHERE target_id = $1`, [
    target.targetId,
  ]);
  expect([pointers[0]?.n, chunks[0]?.n]).toEqual([0, 0]);
  expect(yield* served(world, target)).toEqual({ reason: Option.some('WITHDRAWN'), serve: false });
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication lifecycle: withdrawal',
  (suite) => {
    suite.effect('stops serving at once, removes the bytes, and answers a repeat with the stored withdrawal', () =>
      Effect.gen(function* verifyWithdrawal() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* publishOne(world, target);
        expect((yield* served(world, target))?.serve).toBe(true);
        const first = yield* withdraw(world, target, 1);
        expectTagged(first, 'Withdrawn');
        expect(yield* served(world, target)).toEqual({ reason: Option.some('WITHDRAWN'), serve: false });
        const pointers = yield* world.select(Count, `SELECT count(*)::int AS n FROM ${S}.published_revision`);
        const chunks = yield* world.select(Count, `SELECT count(*)::int AS n FROM ${S}.artifact_chunk`);
        expect([pointers[0]?.n, chunks[0]?.n]).toEqual([0, 0]);
        const effects = yield* world.select(EffectRow, `SELECT effect, path FROM ${S}.withdrawal_path_effect`);
        expect(effects.map(({ path }) => path).toSorted()).toEqual([
          'ORIGIN',
          'PART_URLS',
          'RESPONSE_CACHE',
          'STOREFRONT_ROUTE',
        ]);
        expect(effects.every(({ effect }) => effect === 'UNVERIFIED')).toBe(true);
        const again = yield* withdraw(world, target, 1);
        expectTagged(again, 'AlreadyWithdrawn', {
          withdrawalId: Predicate.isTagged(first, 'Withdrawn') ? first.withdrawalId : '',
        });
        const rows = yield* world.select(Count, `SELECT count(*)::int AS n FROM ${S}.withdrawal`);
        expect(rows[0]?.n).toBe(1);
      }),
    );

    suite.effect('lets a withdrawal of an older epoch stop nothing and refuses one of an epoch not reached', () =>
      Effect.gen(function* verifyEpochs() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* withdraw(world, target, 1);
        yield* world.activate(target, 'RECOVERED');
        const [reactivated] = yield* world.select(
          State,
          `SELECT intent_state, activation_epoch FROM ${S}.publication_target WHERE id = $1`,
          [target.targetId],
        );
        expect(reactivated).toEqual({ activation_epoch: 2, intent_state: 'ACTIVE' });
        expectTagged(yield* withdraw(world, target, 1), 'NotWithdrawn', { reason: 'STALE_EPOCH' });
        expectTagged(yield* withdraw(world, target, 3), 'NotWithdrawn', { reason: 'EPOCH_NOT_REACHED' });
        const [after] = yield* world.select(
          State,
          `SELECT intent_state, activation_epoch FROM ${S}.publication_target WHERE id = $1`,
          [target.targetId],
        );
        expect(after).toEqual({ activation_epoch: 2, intent_state: 'ACTIVE' });
        // The current epoch can still be withdrawn on its own.
        expectTagged(yield* withdraw(world, target, 2), 'Withdrawn');
      }),
    );

    suite.effect('ends with no pointer and no bytes whichever of a concurrent issue and withdrawal commits first', () =>
      Effect.gen(function* verifyRace() {
        const world = yield* makeLifecycleWorld;
        yield* Effect.forEach([1, 2, 3, 4], () => raceIssueAgainstWithdrawal(world), {
          concurrency: 1,
          discard: true,
        });
      }),
    );

    suite.effect(
      'proves the origin, the parts and the answer cache here and leaves the storefront route unverified',
      () =>
        Effect.gen(function* verifyConfirmation() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          expectTagged(yield* confirm(world, target, StorefrontRouteProbeUnavailable), 'NotWithdrawn');
          yield* publishOne(world, target);
          yield* withdraw(world, target, 1);
          const confirmation = yield* confirm(world, target, StorefrontRouteProbeUnavailable);
          expect(confirmation).toMatchObject({
            effects: {
              ORIGIN: 'PROVEN_STOPPED',
              PART_URLS: 'PROVEN_STOPPED',
              RESPONSE_CACHE: 'PROVEN_STOPPED',
              STOREFRONT_ROUTE: 'UNVERIFIED',
            },
            state: 'PARTIALLY_VERIFIED',
          });
          const [stored] = yield* world.select(WithdrawalRow, `SELECT state FROM ${S}.withdrawal`);
          expect(stored?.state).toBe('PARTIALLY_VERIFIED');
          // Only an owner contract that proves the route completes the withdrawal; a repeat never regresses a proof.
          const complete = yield* confirm(world, target, RouteProvenStopped);
          expectTagged(complete, 'Confirmed', { state: 'COMPLETE' });
          const repeat = yield* confirm(world, target, StorefrontRouteProbeUnavailable);
          expectTagged(repeat, 'Confirmed', { state: 'COMPLETE' });
        }),
    );

    suite.effect('proves the response cache from the answer the public path gives to the original validator', () =>
      Effect.gen(function* verifyCacheProof() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* publishOne(world, target);
        const context = yield* Layer.build(servingLayer(world.runtime));
        const documents = Context.get(context, PublicDocuments);
        const request = { method: 'GET', publicKey: target.publicKey };
        const before = yield* documents.open(request).pipe(Effect.flatMap(documentOf));
        yield* Stream.runDrain(before.body);
        // Before the withdrawal the original validator is honoured with a 304 a cache may keep.
        expectTagged(yield* documents.open({ ...request, ifNoneMatch: before.entityTag }), 'NotModified');
        yield* withdraw(world, target, 1);
        // After it, the request that carries the original validator gets a 404: no 304, no bytes, nothing to store.
        const after = yield* documents.open({ ...request, ifNoneMatch: before.entityTag });
        expectTagged(after, 'NotFound');
        const answer = answerFor(after);
        expectTagged(answer, 'Problem', { status: 404 });
        expect(answer).toMatchObject({ headers: { 'cache-control': 'no-store' } });
        expect(Object.keys(answer)).not.toContain('body');
        expect(Object.keys('headers' in answer ? answer.headers : {})).not.toContain('etag');
        const confirmation = yield* confirm(world, target, StorefrontRouteProbeUnavailable);
        expect(confirmation).toMatchObject({ effects: { RESPONSE_CACHE: 'PROVEN_STOPPED' } });
        const proofs = yield* world.select(
          EvidenceRow,
          `SELECT path, evidence_ref FROM ${S}.withdrawal_path_effect WHERE effect = 'PROVEN_STOPPED' ORDER BY path`,
        );
        // The references say what was observed, not that a cache layer was inspected: none exists in this module.
        expect(
          proofs.map(({ evidence_ref: ref, path }) => [path, Option.getOrElse(ref, () => '').split(':')[0]]),
        ).toEqual([
          ['ORIGIN', 'origin-answers-withdrawn'],
          ['PART_URLS', 'no-chunks-stored'],
          ['RESPONSE_CACHE', 'public-path-answer-404-no-store'],
        ]);
      }),
    );

    suite.effect('leaves the response cache unverified unless the public path was asked and answered not found', () =>
      Effect.gen(function* verifyUnobservedAnswer() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        const other = yield* world.seedTarget('SITEMAP');
        yield* publishOne(world, target);
        yield* withdraw(world, target, 1);
        /** A path that answers something else than the stored state suggests: the proof follows the answer. */
        const stillRefusing = Layer.succeed(PublicPathProbe, {
          answer: () => Effect.succeed(Option.some(answerFor({ _tag: 'Unavailable' }))),
        });
        // No route to ask, another target's address, and an answer that is not the retirement: none proves the path.
        for (const path of [PublicPathProbeUnavailable, publicPathOf(world, other.publicKey), stillRefusing]) {
          expect(yield* confirm(world, target, StorefrontRouteProbeUnavailable, 1, path)).toMatchObject({
            effects: { ORIGIN: 'PROVEN_STOPPED', PART_URLS: 'PROVEN_STOPPED', RESPONSE_CACHE: 'UNVERIFIED' },
            state: 'PARTIALLY_VERIFIED',
          });
        }
        expect(yield* confirm(world, target, StorefrontRouteProbeUnavailable)).toMatchObject({
          effects: { RESPONSE_CACHE: 'PROVEN_STOPPED' },
        });
      }),
    );

    suite.effect('confirms the withdrawal of the epoch a request names and leaves a superseded epoch as it was', () =>
      Effect.gen(function* verifyConfirmEpoch() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        const first = yield* withdraw(world, target, 1);
        const firstId = Predicate.isTagged(first, 'Withdrawn') ? first.withdrawalId : '';
        // A confirmation for an epoch the target has not reached has nothing to prove.
        expectTagged(yield* confirm(world, target, StorefrontRouteProbeUnavailable, 2), 'NotWithdrawn');
        yield* world.activate(target, 'RECOVERED');
        // The target is active again in epoch 2: a late request for epoch 1 is answered and proves nothing.
        expectTagged(yield* confirm(world, target, StorefrontRouteProbeUnavailable, 1), 'Superseded', {
          withdrawalId: firstId,
        });
        const effects = yield* world.select(EffectRow, `SELECT effect, path FROM ${S}.withdrawal_path_effect`);
        expect(effects.every(({ effect }) => effect === 'UNVERIFIED')).toBe(true);
        expectTagged(yield* confirm(world, target, StorefrontRouteProbeUnavailable, 2), 'NotWithdrawn');
        // The current epoch is withdrawn and confirmed on its own, and epoch 1 stays superseded.
        yield* withdraw(world, target, 2);
        expectTagged(yield* confirm(world, target, StorefrontRouteProbeUnavailable, 2), 'Confirmed', {
          state: 'PARTIALLY_VERIFIED',
        });
        expectTagged(yield* confirm(world, target, StorefrontRouteProbeUnavailable, 1), 'Superseded', {
          withdrawalId: firstId,
        });
      }),
    );

    suite.effect(
      'reads a withdrawn target, an invalidated revision and a candidate not issued as different standings',
      () =>
        Effect.gen(function* verifyStanding() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const standing = () =>
            world.inTenant(target.tenantId, (transaction) =>
              world.services(transaction).trace.standing(target.targetId),
            );
          expectTagged((yield* standing()).serving, 'DoNotServe', { reason: 'NOT_ISSUED' });
          const revisionId = yield* publishOne(world, target);
          const live = yield* standing();
          expectTagged(live.serving, 'Serve', { revisionId });
          expect(live.published?.receipt).toBe('RECEIPT_UNKNOWN');
          // A newer attempt that fails leaves the published revision answering; the attempt is a different fact.
          const attempt = yield* startedAttempt(world, target);
          const failed = yield* world.inTenant(target.tenantId, (transaction) =>
            world.services(transaction).staging.stage({
              attemptId: attempt.attemptId,
              contextVerified: true,
              fencingToken: attempt.fencingToken,
              outcome: {
                _tag: 'NotBuilt',
                code: 'owner-fact-unverifiable',
                detail: 'The price owner could not be read.',
                evidence: [],
                reason: 'MANDATORY_FACT_UNVERIFIABLE',
              },
            }),
          );
          expectTagged(failed, 'NotStaged', { reason: 'MANDATORY_FACT_UNVERIFIABLE' });
          const afterFailure = yield* standing();
          expectTagged(afterFailure.serving, 'Serve', { revisionId });
          expect(afterFailure.latestAttempt).toMatchObject({
            failureReason: 'MANDATORY_FACT_UNVERIFIABLE:owner-fact-unverifiable',
            state: 'FAILED',
          });
          yield* world.run(
            `INSERT INTO ${S}.invalidation (tenant_id, target_id, sequence, reason, observed_at, business_intent_key) VALUES ($1, $2, 1, 'MANUAL', now(), 'invalidation-standing')`,
            [target.tenantId, target.targetId],
          );
          const invalidated = yield* standing();
          expectTagged(invalidated.serving, 'DoNotServe', { reason: 'INVALIDATED' });
          expect(invalidated.intent.state).toBe('ACTIVE');
          // Which signal stopped it, and when the revision was issued, are read from the history.
          expect(invalidated.history.invalidations).toMatchObject([{ reason: 'MANUAL', sequence: 1 }]);
          expect(invalidated.history.issuances).toMatchObject([{ activationEpoch: 1, revisionId }]);
          expect(
            invalidated.history.attempts.map(({ generationSequence, state }) => [generationSequence, state]),
          ).toEqual([
            [2, 'FAILED'],
            [1, 'COMPLETED'],
          ]);
          yield* withdraw(world, target, 1);
          const withdrawn = yield* standing();
          expectTagged(withdrawn.serving, 'DoNotServe', { reason: 'WITHDRAWN' });
          expect(withdrawn.published).toBeUndefined();
          // The pointer is gone; that the revision was issued stays readable.
          expect(withdrawn.history.issuances).toMatchObject([{ revisionId }]);
          expect(withdrawn.withdrawal).toEqual({ epoch: 1, state: 'ACCEPTED' });
        }),
    );
  },
);
