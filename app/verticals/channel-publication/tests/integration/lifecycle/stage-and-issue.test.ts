import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { Layer, DateTime, Deferred, Effect, Fiber, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { AttemptFenced, RevisionNotIssuable, RevisionUnknown } from '../../../shared/lifecycle-errors.ts';
import { publicationTargets } from '../../../src/database/schema.ts';
import { TRACE_EVIDENCE_LIMIT } from '../../../src/lifecycle/trace.ts';
import {
  artifactOf,
  builtOf,
  indexListing,
  makeLifecycleWorld,
  partText,
  startedAttempt,
  textBytes,
} from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { pauseFor } from '../../support/real-time.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

const S = '"channel_publication"';
const Reason = Schema.Struct({ failure_reason: Schema.OptionFromNullOr(Schema.String), state: Schema.String });
const Pointer = Schema.Struct({ revision_id: Schema.String });
const Admissible = Schema.Struct({ reason: Schema.OptionFromNullOr(Schema.String), serve: Schema.Boolean });
const isAttemptFenced = Schema.is(AttemptFenced);
const isNotIssuable = Schema.is(RevisionNotIssuable);
const isRevisionUnknown = Schema.is(RevisionUnknown);

/** A document larger than three chunks, so the stored artifact really is cut. */
const bigDocument = (target: SeededTarget, marker: string) => textBytes(partText(target, marker, 600_000));

/** Starts an attempt and stages one candidate for the target: an index and, when named, one part. */
const stageCandidate = Effect.fnUntraced(function* stageCandidate(
  world: LifecycleWorld,
  target: SeededTarget,
  options: { readonly body?: Uint8Array; readonly complete?: boolean; readonly part?: string } = {},
) {
  const attempt = yield* startedAttempt(world, target);
  const index = yield* artifactOf(
    'sitemap.xml',
    'SITEMAP_INDEX',
    options.body ?? textBytes(indexListing(options.part === undefined ? [] : [options.part])),
  );
  const parts =
    options.part === undefined
      ? []
      : [yield* artifactOf(options.part, 'SITEMAP_PART', bigDocument(target, options.part))];
  const outcome = yield* builtOf(
    [index, ...parts],
    options.complete === undefined ? {} : { complete: options.complete },
  );
  const staged = yield* world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).staging.stage({
      attemptId: attempt.attemptId,
      contextVerified: true,
      fencingToken: attempt.fencingToken,
      outcome,
    }),
  );
  return { attempt, staged };
});

const issue = (world: LifecycleWorld, target: SeededTarget, revisionId: string, expectedPrevious?: string) =>
  world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).switching.issue({ expectedPrevious, revisionId }),
  );

const stagedRevision = (result: Effect.Success<ReturnType<typeof stageCandidate>>['staged']) => {
  if (Predicate.isTagged(result, 'NotStaged')) {
    throw new Error(`Expected a staged candidate, got ${result.reason}`);
  }
  return result.revisionId;
};

/** Every reason an issue is refused with, or the tag of the failure when it is not a refusal. */
const refusalReasons = (world: LifecycleWorld, target: SeededTarget, revisionId: string, expectedPrevious?: string) =>
  issue(world, target, revisionId, expectedPrevious).pipe(
    Effect.flip,
    Effect.map((failure) => (isNotIssuable(failure) ? failure.reasons : [failure._tag])),
  );

const chunkCount = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(Count, `SELECT count(*)::int AS n FROM ${S}.artifact_chunk WHERE tenant_id = $1 AND target_id = $2`, [
      target.tenantId,
      target.targetId,
    ])
    .pipe(Effect.map(([row]) => row?.n ?? -1));

/** One staging and one withdrawal of the same target started together; what each ended as. */
const raceRound = Effect.fnUntraced(function* raceRound(world: LifecycleWorld) {
  const target = yield* world.seedTarget('SITEMAP');
  const attempt = yield* startedAttempt(world, target);
  const outcome = yield* builtOf([yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes('<sitemapindex/>'))]);
  const [staging, withdrawal] = yield* Effect.all(
    [
      world
        .inTenant(target.tenantId, (transaction) =>
          world.services(transaction).staging.stage({
            attemptId: attempt.attemptId,
            contextVerified: true,
            fencingToken: attempt.fencingToken,
            outcome,
          }),
        )
        .pipe(
          Effect.match({
            onFailure: (failure) => (isAttemptFenced(failure) ? 'ATTEMPT_FENCED' : 'FAILED'),
            onSuccess: (result) => result._tag,
          }),
        ),
      world
        .inTenant(target.tenantId, (transaction) =>
          world.services(transaction).withdrawal.record({ epoch: 1, targetId: target.targetId }),
        )
        .pipe(Effect.match({ onFailure: () => 'FAILED', onSuccess: (result) => result._tag })),
    ],
    { concurrency: 2 },
  );
  return { chunks: yield* chunkCount(world, target), staging, withdrawal };
});

const admissible = (world: LifecycleWorld, target: SeededTarget, revisionId: string) =>
  world
    .selectAsRuntime(Admissible, `SELECT serve, reason FROM ${S}.public_revision_admissible($1, $2::uuid)`, [
      target.publicKey,
      revisionId,
    ])
    .pipe(Effect.map(([row]) => row));

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication lifecycle: staging and issuing a revision',
  (suite) => {
    suite.effect('stages a cut multi-part candidate without publishing it, then issues it as one switch', () =>
      Effect.scoped(
        Effect.gen(function* verifyStageAndIssue() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const { attempt, staged } = yield* stageCandidate(world, target, { part: 'part-1.xml' });
          const revisionId = stagedRevision(staged);
          const [attemptRow] = yield* world.select(
            Reason,
            `SELECT state, failure_reason FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`,
            [target.tenantId, attempt.attemptId],
          );
          expect(attemptRow?.state).toBe('COMPLETED');
          // Staged is not published: nothing answers until the switch.
          const before = yield* world.select(
            Count,
            `SELECT count(*)::int AS n FROM ${S}.published_revision WHERE tenant_id = $1`,
            [target.tenantId],
          );
          expect(before[0]?.n).toBe(0);
          expect((yield* chunkCount(world, target)) > 3).toBe(true);
          const issued = yield* issue(world, target, revisionId);
          expectTagged(issued, 'Issued');
          const [pointer] = yield* world.select(
            Pointer,
            `SELECT revision_id::text FROM ${S}.published_revision WHERE tenant_id = $1 AND target_id = $2`,
            [target.tenantId, target.targetId],
          );
          expect(pointer?.revision_id).toBe(revisionId);
          expect((yield* admissible(world, target, revisionId))?.serve).toBe(true);
          // A repeat of the issuance is answered from the stored fact and writes nothing.
          const again = yield* issue(world, target, revisionId);
          expectTagged(again, 'AlreadyIssued', { stillPublished: true });
        }),
      ),
    );

    suite.effect('ends the attempt as failed and stores no revision for a set that cannot be one revision', () =>
      Effect.scoped(
        Effect.gen(function* verifyRefusedSets() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const bad = yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes('<sitemapindex/>'));
          const cases = [
            { expected: 'COMPLETENESS_NOT_ESTABLISHED', outcome: yield* builtOf([bad], { complete: false }) },
            {
              expected: 'DIGEST_DOES_NOT_MATCH_BYTES',
              outcome: yield* builtOf([{ ...bad, bytes: textBytes('<b/>') }]),
            },
            {
              expected: 'PRIMARY_ARTIFACT_NOT_ONE',
              outcome: yield* builtOf([bad, { ...bad, kind: 'FEED', name: 'second.xml' }]),
            },
            { expected: 'ARTIFACT_NAME_INVALID', outcome: yield* builtOf([{ ...bad, name: '../escape.xml' }]) },
            {
              expected: 'ARTIFACT_NAMES_NOT_UNIQUE',
              outcome: yield* builtOf([bad, { ...bad, kind: 'SITEMAP_PART' }]),
            },
            {
              expected: 'INDEX_DOES_NOT_LIST_THE_PARTS',
              outcome: yield* builtOf([bad, yield* artifactOf('part-1.xml', 'SITEMAP_PART', textBytes('<urlset/>'))]),
            },
            {
              expected: 'ARTIFACT_EMPTY',
              outcome: yield* builtOf([yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', new Uint8Array())]),
            },
          ] as const;
          for (const { expected, outcome } of cases) {
            const attempt = yield* startedAttempt(world, target);
            const result = yield* world.inTenant(target.tenantId, (transaction) =>
              world.services(transaction).staging.stage({
                attemptId: attempt.attemptId,
                contextVerified: true,
                fencingToken: attempt.fencingToken,
                outcome,
              }),
            );
            expectTagged(result, 'NotStaged', { reason: expected });
            const [row] = yield* world.select(
              Reason,
              `SELECT state, failure_reason FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`,
              [target.tenantId, attempt.attemptId],
            );
            expect(row).toEqual({ failure_reason: Option.some(expected), state: 'FAILED' });
          }
          const attempt = yield* startedAttempt(world, target);
          const unverifiedOutcome = yield* builtOf([bad]);
          const unverified = yield* world.inTenant(target.tenantId, (transaction) =>
            world.services(transaction).staging.stage({
              attemptId: attempt.attemptId,
              contextVerified: false,
              fencingToken: attempt.fencingToken,
              outcome: unverifiedOutcome,
            }),
          );
          expectTagged(unverified, 'NotStaged', { reason: 'CONTEXT_NOT_VERIFIED' });
          const revisions = yield* world.select(Count, `SELECT count(*)::int AS n FROM ${S}.publication_revision`);
          expect(revisions[0]?.n).toBe(0);
          expect(yield* chunkCount(world, target)).toBe(0);
        }),
      ),
    );

    suite.effect('lets a worker that lost its lease or finished late write nothing', () =>
      Effect.scoped(
        Effect.gen(function* verifyFencing() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const attempt = yield* startedAttempt(world, target);
          const outcome = yield* builtOf([
            yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes('<sitemapindex/>')),
          ]);
          const stale = yield* world
            .inTenant(target.tenantId, (transaction) =>
              world.services(transaction).staging.stage({
                attemptId: attempt.attemptId,
                contextVerified: true,
                fencingToken: attempt.fencingToken + 1,
                outcome,
              }),
            )
            .pipe(Effect.flip);
          expect(isAttemptFenced(stale)).toBe(true);
          // A withdrawal ends the attempt in flight; its late finish is a fenced one and stores no revision.
          const withdrawn = yield* world.inTenant(target.tenantId, (transaction) =>
            world.services(transaction).withdrawal.record({ epoch: 1, targetId: target.targetId }),
          );
          expectTagged(withdrawn, 'Withdrawn');
          const late = yield* world
            .inTenant(target.tenantId, (transaction) =>
              world.services(transaction).staging.stage({
                attemptId: attempt.attemptId,
                contextVerified: true,
                fencingToken: attempt.fencingToken,
                outcome,
              }),
            )
            .pipe(Effect.flip);
          expect(isAttemptFenced(late)).toBe(true);
          const revisions = yield* world.select(Count, `SELECT count(*)::int AS n FROM ${S}.publication_revision`);
          expect(revisions[0]?.n).toBe(0);
        }),
      ),
    );

    suite.effect('refuses an issue with every reason the database states and writes nothing', () =>
      Effect.scoped(
        Effect.gen(function* verifyRefusals() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const first = stagedRevision((yield* stageCandidate(world, target)).staged);
          yield* issue(world, target, first);
          const second = stagedRevision((yield* stageCandidate(world, target)).staged);
          const reasonsOf = (revisionId: string, expectedPrevious?: string) =>
            refusalReasons(world, target, revisionId, expectedPrevious);
          // The caller saw no published revision, but one is: the switch is refused, not guessed.
          expect(yield* reasonsOf(second)).toContain('PUBLISHED_REVISION_CHANGED');
          // A configuration change and an invalidation after the evidence each refuse a still staged candidate.
          yield* world.run(
            `INSERT INTO ${S}.configuration_version (tenant_id, target_id, version, created_by_principal_id) VALUES ($1, $2, 2, $3)`,
            [target.tenantId, target.targetId, yield* uuid],
          );
          yield* world.run(
            `UPDATE ${S}.publication_target SET current_configuration_version = 2 WHERE tenant_id = $1 AND id = $2`,
            [target.tenantId, target.targetId],
          );
          expect(yield* reasonsOf(second, first)).toContain('CONFIGURATION_SUPERSEDED');
          yield* world.run(
            `INSERT INTO ${S}.invalidation (tenant_id, target_id, sequence, reason, observed_at, business_intent_key) VALUES ($1, $2, 1, 'MANUAL', now(), $3)`,
            [target.tenantId, target.targetId, `invalidation-${yield* uuid}`],
          );
          expect(yield* reasonsOf(second, first)).toContain('INVALIDATED_AFTER_EVIDENCE');
          const unknown = yield* issue(world, target, yield* uuid).pipe(Effect.flip);
          expect(isRevisionUnknown(unknown)).toBe(true);
          const [pointer] = yield* world.select(
            Pointer,
            `SELECT revision_id::text FROM ${S}.published_revision WHERE tenant_id = $1 AND target_id = $2`,
            [target.tenantId, target.targetId],
          );
          expect(pointer?.revision_id).toBe(first);
        }),
      ),
    );

    suite.effect('refuses a candidate whose evidence bound passed and one older than the published revision', () =>
      Effect.scoped(
        Effect.gen(function* verifyExpiryAndOrder() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const reasonsOf = (revisionId: string, expectedPrevious?: string) =>
            refusalReasons(world, target, revisionId, expectedPrevious);
          const attempt = yield* startedAttempt(world, target);
          const now = yield* DateTime.now;
          const shortLived = yield* builtOf(
            [yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes('<sitemapindex/>'))],
            {
              validUntil: DateTime.add(now, { seconds: 1 }),
            },
          );
          const staged = yield* world.inTenant(target.tenantId, (transaction) =>
            world.services(transaction).staging.stage({
              attemptId: attempt.attemptId,
              contextVerified: true,
              fencingToken: attempt.fencingToken,
              outcome: shortLived,
            }),
          );
          yield* pauseFor(1300);
          expect(yield* reasonsOf(stagedRevision(staged))).toContain('EVIDENCE_EXPIRED');
          // Of two candidates the older never wins once the newer is published.
          const older = stagedRevision((yield* stageCandidate(world, target)).staged);
          const newer = stagedRevision((yield* stageCandidate(world, target)).staged);
          const issued = yield* issue(world, target, newer);
          expectTagged(issued, 'Issued');
          expect(yield* reasonsOf(older, newer)).toContain('OLDER_THAN_PUBLISHED');
        }),
      ),
    );

    suite.effect('keeps bytes only for the published revision and one candidate, and ends a superseded address', () =>
      Effect.scoped(
        Effect.gen(function* verifyByteRetention() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const first = stagedRevision((yield* stageCandidate(world, target, { part: 'part-a.xml' })).staged);
          yield* issue(world, target, first);
          const partOf = (name: string) =>
            world
              .selectAsRuntime(Count, `SELECT count(*)::int AS n FROM ${S}.find_public_document($1, $2) WHERE serve`, [
                target.publicKey,
                name,
              ])
              .pipe(Effect.map(([row]) => row?.n ?? -1));
          expect(yield* partOf('part-a.xml')).toBe(1);
          const candidate = stagedRevision((yield* stageCandidate(world, target, { part: 'part-b.xml' })).staged);
          // The published revision still answers while a candidate is staged.
          expect(yield* partOf('part-a.xml')).toBe(1);
          const abandoned = stagedRevision((yield* stageCandidate(world, target, { part: 'part-c.xml' })).staged);
          const held = yield* world.select(
            Count,
            `SELECT count(DISTINCT revision_id)::int AS n FROM ${S}.artifact_chunk WHERE tenant_id = $1 AND target_id = $2`,
            [target.tenantId, target.targetId],
          );
          expect(held[0]?.n).toBe(2);
          expect(candidate).not.toBe(abandoned);
          yield* issue(world, target, abandoned, first);
          // The index and every part switch together; the old part address is gone with its bytes.
          expect(yield* partOf('part-c.xml')).toBe(1);
          expect(yield* partOf('part-a.xml')).toBe(0);
          expect(yield* partOf('part-b.xml')).toBe(0);
          const held2 = yield* world.select(
            Count,
            `SELECT count(DISTINCT revision_id)::int AS n FROM ${S}.artifact_chunk WHERE tenant_id = $1 AND target_id = $2`,
            [target.tenantId, target.targetId],
          );
          expect(held2[0]?.n).toBe(1);
        }),
      ),
    );

    suite.effect(
      'refuses a part name an earlier revision of the target already used and ends the attempt as failed',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyNameReuse() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            stagedRevision((yield* stageCandidate(world, target, { part: 'part-a.xml' })).staged);
            // A later attempt that builds the same part name cannot be staged: a part name is for good.
            const { attempt, staged } = yield* stageCandidate(world, target, { part: 'part-a.xml' });
            expectTagged(staged, 'NotStaged', { reason: 'ARTIFACT_NAME_REUSED' });
            const [row] = yield* world.select(
              Reason,
              `SELECT state, failure_reason FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`,
              [target.tenantId, attempt.attemptId],
            );
            expect(row).toEqual({ failure_reason: Option.some('ARTIFACT_NAME_REUSED'), state: 'FAILED' });
          }),
        ),
    );

    suite.effect('answers a repeated staging of a completed attempt with the stored revision', () =>
      Effect.scoped(
        Effect.gen(function* verifyLostStagingResponse() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const attempt = yield* startedAttempt(world, target);
          const outcome = yield* builtOf([
            yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing(['part-1.xml']))),
            yield* artifactOf('part-1.xml', 'SITEMAP_PART', textBytes('<urlset/>')),
          ]);
          const stage = (fencingToken: number) =>
            world.inTenant(target.tenantId, (transaction) =>
              world.services(transaction).staging.stage({
                attemptId: attempt.attemptId,
                contextVerified: true,
                fencingToken,
                outcome,
              }),
            );
          const first = yield* stage(attempt.fencingToken);
          // The worker lost the answer and asks again: it gets the same revision and artifacts, nothing is stored twice.
          const repeat = yield* stage(attempt.fencingToken);
          expect(stagedRevision(repeat)).toBe(stagedRevision(first));
          const namesOf = (result: typeof first) =>
            Predicate.isTagged(result, 'Staged') ? result.artifacts.map(({ name }) => name).toSorted() : [];
          expect(namesOf(repeat)).toEqual(['part-1.xml', 'sitemap.xml']);
          expect(namesOf(repeat)).toEqual(namesOf(first));
          const revisions = yield* world.select(Count, `SELECT count(*)::int AS n FROM ${S}.publication_revision`);
          expect(revisions[0]?.n).toBe(1);
          // A caller that does not hold the attempt's token learns nothing of it.
          expect(isAttemptFenced(yield* stage(attempt.fencingToken + 1).pipe(Effect.flip))).toBe(true);
        }),
      ),
    );

    suite.effect('takes the target row before the attempt row, so staging never waits for a lock it holds', () =>
      Effect.scoped(
        Effect.gen(function* verifyLockOrder() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const attempt = yield* startedAttempt(world, target);
          const outcome = yield* builtOf([
            yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes('<sitemapindex/>')),
          ]);
          const locked = yield* Deferred.make<boolean>();
          const release = yield* Deferred.make<boolean>();
          // A withdrawal-like writer holds the target row and has not yet reached the attempt rows.
          const holder = yield* world
            .inTenant(target.tenantId, (transaction) =>
              Effect.gen(function* holdTarget() {
                yield* transaction
                  .select({ id: publicationTargets.id })
                  .from(publicationTargets)
                  .where(
                    and(eq(publicationTargets.tenantId, target.tenantId), eq(publicationTargets.id, target.targetId)),
                  )
                  .for('no key update');
                yield* Deferred.succeed(locked, true);
                yield* Deferred.await(release);
              }),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(locked);
          const staging = yield* world
            .inTenant(target.tenantId, (transaction) =>
              world.services(transaction).staging.stage({
                attemptId: attempt.attemptId,
                contextVerified: true,
                fencingToken: attempt.fencingToken,
                outcome,
              }),
            )
            .pipe(Effect.forkChild);
          yield* pauseFor(400);
          // Staging waits on the target. It must hold no lock on the attempt row meanwhile: the other writer's next
          // step is to end that attempt, and a lock held here would be a deadlock between the two.
          yield* world
            .run(`SELECT 1 FROM ${S}.generation_attempt WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [attempt.attemptId])
            .pipe(Effect.ensuring(Deferred.succeed(release, true)));
          yield* Fiber.join(holder);
          expectTagged(yield* Fiber.join(staging), 'Staged');
        }),
      ),
    );

    suite.effect('ends every round of a staging and a withdrawal racing each other without a deadlock', () =>
      Effect.scoped(
        Effect.gen(function* verifyStageWithdrawRace() {
          const world = yield* makeLifecycleWorld;
          const rounds = yield* Effect.forEach([1, 2, 3, 4, 5, 6], () => raceRound(world), { concurrency: 1 });
          // Neither side is ever a deadlock victim: the withdrawal always takes effect, and staging either completed
          // before it or was ended by it.
          for (const round of rounds) {
            expect(round.withdrawal).toBe('Withdrawn');
            expect(['Staged', 'NotStaged', 'ATTEMPT_FENCED']).toContain(round.staging);
            expect(round.chunks).toBe(0);
          }
        }),
      ),
    );

    suite.effect('tells two revisions of equal bytes apart by their configuration, evidence and issuance', () =>
      Effect.scoped(
        Effect.gen(function* verifyTrace() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const standing = () =>
            world.inTenant(target.tenantId, (transaction) =>
              world.services(transaction).trace.standing(target.targetId),
            );
          const first = stagedRevision((yield* stageCandidate(world, target)).staged);
          const candidate = yield* standing();
          // Completed, not issued: the revision is stored with its digest and evidence, and nothing is published.
          expect(candidate.latestRevision).toMatchObject({ configurationVersion: 1, id: first, issued: false });
          expect(candidate.published).toBeUndefined();
          yield* issue(world, target, first);
          const issuedFirst = yield* standing();
          // A configuration change the next attempt is built on: same bytes, other configuration, other evidence.
          yield* world.run(
            `INSERT INTO ${S}.configuration_version (tenant_id, target_id, version, created_by_principal_id) VALUES ($1, $2, 2, $3)`,
            [target.tenantId, target.targetId, yield* uuid],
          );
          yield* world.run(
            `UPDATE ${S}.publication_target SET current_configuration_version = 2 WHERE tenant_id = $1 AND id = $2`,
            [target.tenantId, target.targetId],
          );
          const second = stagedRevision((yield* stageCandidate(world, target)).staged);
          const secondStaged = yield* standing();
          expect(secondStaged.configuration.currentVersion).toBe(2);
          expect(secondStaged.latestAttempt).toMatchObject({ configurationVersion: 2, state: 'COMPLETED' });
          expect(secondStaged.latestRevision).toMatchObject({ configurationVersion: 2, id: second, issued: false });
          // The published revision is still the first one, built on configuration 1.
          expect(secondStaged.published).toMatchObject({ configurationVersion: 1, revisionId: first });
          yield* issue(world, target, second, first);
          const issuedSecond = yield* standing();
          expect(issuedSecond.published).toMatchObject({ configurationVersion: 2, revisionId: second });
          const digestOf = (view: typeof issuedFirst) => view.latestRevision?.artifacts.map(({ sha256 }) => sha256);
          expect(digestOf(issuedFirst)?.[0]).toMatch(/^[0-9a-f]{64}$/u);
          expect(digestOf(issuedSecond)).toEqual(digestOf(issuedFirst));
          const references = (view: typeof issuedFirst) =>
            view.latestRevision?.evidence.map(({ reference }) => reference);
          expect(references(issuedSecond)).not.toEqual(references(issuedFirst));
          expect(issuedFirst.latestRevision?.evidence.map(({ role }) => role).toSorted()).toEqual([
            'COMPLETENESS',
            'INPUT',
          ]);
        }),
      ),
    );

    suite.effect('lists a bounded part of the evidence of a revision and counts the rest', () =>
      Effect.scoped(
        Effect.gen(function* verifyBoundedEvidence() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const attempt = yield* startedAttempt(world, target);
          const built = yield* builtOf([
            yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([]))),
          ]);
          const [one] = built.evidence;
          const evidence =
            one === undefined
              ? []
              : Array.from({ length: TRACE_EVIDENCE_LIMIT + 10 }, (_unused, index) => ({
                  ...one,
                  reference: `read-${String(index)}`,
                }));
          const standing = yield* world.inTenant(target.tenantId, (transaction) =>
            world
              .services(transaction)
              .staging.stage({
                attemptId: attempt.attemptId,
                contextVerified: true,
                fencingToken: attempt.fencingToken,
                outcome: { ...built, evidence },
              })
              .pipe(Effect.andThen(world.services(transaction).trace.standing(target.targetId))),
          );
          // The completeness statement is a reference of its own, next to the inputs.
          expect(standing.latestRevision?.evidence).toHaveLength(TRACE_EVIDENCE_LIMIT);
          expect(standing.latestRevision?.evidenceOmitted).toBe(11);
        }),
      ),
    );

    suite.effect('issues one revision once when two workers issue it at the same moment', () =>
      Effect.scoped(
        Effect.gen(function* verifyConcurrentIssue() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const revisionId = stagedRevision((yield* stageCandidate(world, target)).staged);
          const results = yield* Effect.all([issue(world, target, revisionId), issue(world, target, revisionId)], {
            concurrency: 2,
          });
          expect(results.map(({ _tag }) => _tag).toSorted()).toEqual(['AlreadyIssued', 'Issued']);
          const issuances = yield* world.select(
            Count,
            `SELECT count(*)::int AS n FROM ${S}.issuance WHERE tenant_id = $1 AND target_id = $2`,
            [target.tenantId, target.targetId],
          );
          expect(issuances[0]?.n).toBe(1);
        }),
      ),
    );
  },
);
