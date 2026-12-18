import { NodeCrypto } from '@effect/platform-node';
import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { decideSwitch } from '../../../src/domain/revisions.ts';
import type { SwitchInput } from '../../../src/domain/revisions.ts';
import { schemaWorld, refusalOf, uuid } from '../../support/schema-world.fixture.ts';
import {
  earlier,
  invalidations,
  later,
  revisionA,
  revisionB,
  sequence,
  switchable,
  version,
} from '../../unit/domain/fixtures.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';

const S = '"channel_publication"';
const Reasons = Schema.Struct({ reasons: Schema.Array(Schema.String) });

type World = Effect.Success<typeof schemaWorld>;

/** The reasons the database states for publishing a revision, from the one function the pointer trigger uses. */
const databaseReasons = Effect.fnUntraced(function* databaseReasons(
  world: World,
  target: SeededTarget,
  revisionId: string,
  expectedPrevious?: string,
) {
  const [row] = yield* world.select(Reasons, `SELECT ${S}.switch_refusals($1, $2, $3, $4) AS reasons`, [
    target.tenantId,
    target.targetId,
    revisionId,
    expectedPrevious ?? null,
  ]);
  return [...(row?.reasons ?? [])].toSorted();
});

const domainReasons = (input: SwitchInput) => {
  const decision = decideSwitch(input);
  return Predicate.isTagged(decision, 'Refused') ? [...decision.reasons].toSorted() : [];
};

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication schema: revisions and the switch',
  (suite) => {
    suite.effect(
      'builds a revision only from a completed attempt and only on the owner statement that the set was complete',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyCompleteness() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const insertRevision = (
              attemptId: string,
              evidenceId: string,
              basis: Effect.Success<ReturnType<typeof world.startAttempt>>,
            ) =>
              world.run(
                `INSERT INTO ${S}.publication_revision (tenant_id, target_id, attempt_id, generation_sequence, activation_epoch, configuration_version, invalidation_sequence_seen, completeness_evidence_id, item_count)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0)`,
                [
                  target.tenantId,
                  target.targetId,
                  attemptId,
                  basis.generationSequence,
                  basis.activationEpoch,
                  basis.configurationVersion,
                  basis.invalidationSequence,
                  evidenceId,
                ],
              );
            const basis = yield* world.startAttempt(target);
            const incomplete = yield* world.evidence(target, basis.attemptId, 'NOT_ESTABLISHED');
            const notComplete = yield* world.evidence(target, basis.attemptId, 'COMPLETE');
            const running = yield* refusalOf(insertRevision(basis.attemptId, notComplete, basis));
            expect(running.code).toBe('55000');
            yield* world.completeAttempt(target, basis.attemptId);
            const unestablished = yield* refusalOf(insertRevision(basis.attemptId, incomplete, basis));
            // The trigger answers before the foreign key; the verifier pins the foreign key as the second line.
            expect(unestablished.code).toBe('55000');
            const foreign = yield* world.startAttempt(target);
            const foreignEvidence = yield* world.evidence(target, foreign.attemptId, 'COMPLETE');
            const wrongAttempt = yield* refusalOf(insertRevision(basis.attemptId, foreignEvidence, basis));
            expect(wrongAttempt.code).toBe('55000');
            yield* insertRevision(basis.attemptId, notComplete, basis);
            const twice = yield* refusalOf(insertRevision(basis.attemptId, notComplete, basis));
            expect(twice).toMatchObject({ code: '23505', constraint: 'publication_revision_attempt_uk' });
          }),
        ),
    );

    suite.effect('states the same refusals as the domain decision for every way a candidate can be stale', () =>
      Effect.scoped(
        Effect.gen(function* verifyParity() {
          const world = yield* schemaWorld;
          const stale = Effect.fnUntraced(function* stale(
            mutate: (target: SeededTarget, candidate: string) => Effect.Effect<unknown, unknown>,
          ) {
            const target = yield* world.seedTarget('SITEMAP');
            const published = yield* world.buildRevision(target);
            yield* world.publish(target, published.revisionId);
            const candidate = yield* world.buildRevision(target);
            yield* mutate(target, candidate.revisionId);
            return { candidate, published, target };
          });
          const base = switchable();

          const config = yield* stale((target) =>
            Effect.gen(function* newConfiguration() {
              yield* world.run(
                `INSERT INTO ${S}.configuration_version (tenant_id, target_id, version, created_by_principal_id) VALUES ($1, $2, 2, gen_random_uuid())`,
                [target.tenantId, target.targetId],
              );
              yield* world.run(
                `UPDATE ${S}.publication_target SET current_configuration_version = 2 WHERE tenant_id = $1 AND id = $2`,
                [target.tenantId, target.targetId],
              );
            }),
          );
          expect(
            yield* databaseReasons(world, config.target, config.candidate.revisionId, config.published.revisionId),
          ).toEqual(
            domainReasons({
              ...base,
              candidate: { ...base.candidate, configurationVersion: version(1) },
              target: { ...base.target, currentConfigurationVersion: version(2) },
            }),
          );

          const invalidated = yield* stale((target) =>
            world.run(
              `INSERT INTO ${S}.invalidation (tenant_id, target_id, sequence, reason, observed_at, business_intent_key) VALUES ($1, $2, 1, 'OWNER_SIGNAL', now(), $3)`,
              [target.tenantId, target.targetId, `inv-${target.targetId}`],
            ),
          );
          expect(
            yield* databaseReasons(
              world,
              invalidated.target,
              invalidated.candidate.revisionId,
              invalidated.published.revisionId,
            ),
          ).toEqual(
            domainReasons({
              ...base,
              candidate: { ...base.candidate, invalidationSequenceSeen: invalidations(0) },
              target: { ...base.target, invalidationSequence: invalidations(1) },
            }),
          );

          const wrongPrevious = yield* stale(() => Effect.void);
          expect(
            yield* databaseReasons(world, wrongPrevious.target, wrongPrevious.candidate.revisionId, yield* uuid),
          ).toEqual(
            domainReasons({
              ...base,
              expectedPrevious: revisionB,
              published: { generationSequence: sequence(1), revisionId: revisionA },
            }),
          );

          const fine = yield* stale(() => Effect.void);
          expect(
            yield* databaseReasons(world, fine.target, fine.candidate.revisionId, fine.published.revisionId),
          ).toEqual(domainReasons(base));

          // An attempt that is not the newest generation: publish the newer candidate, then offer the older one.
          const older = yield* world.seedTarget('SITEMAP');
          const first = yield* world.buildRevision(older);
          yield* world.publish(older, first.revisionId);
          const second = yield* world.buildRevision(older, { chunks: false });
          const third = yield* world.buildRevision(older);
          yield* world.publish(older, third.revisionId, first.revisionId);
          // The older candidate never stored its bytes, so the database also refuses it as incomplete.
          expect(yield* databaseReasons(world, older, second.revisionId, third.revisionId)).toEqual(
            domainReasons({
              ...base,
              candidate: { ...base.candidate, artifactsComplete: false, generationSequence: sequence(2) },
              expectedPrevious: revisionB,
              published: { generationSequence: sequence(3), revisionId: revisionB },
            }),
          );

          // A feed whose registration was released.
          const feed = yield* world.seedTarget('HEUREKA');
          const heldClaim = yield* world.select(
            Schema.Struct({ id: Schema.String }),
            `SELECT id FROM ${S}.recipient_registration_claim WHERE tenant_id = $1 AND target_id = $2`,
            [feed.tenantId, feed.targetId],
          );
          const feedRevision = yield* world.buildRevision(feed);
          yield* world.run(
            `UPDATE ${S}.recipient_registration_claim SET state = 'RELEASED', released_at = now(), release_attestation_ref = 'ticket', attested_by_principal_id = gen_random_uuid() WHERE tenant_id = $1 AND id = $2`,
            [feed.tenantId, heldClaim[0]?.id],
          );
          const { expectedPrevious: _previous, published: _published, ...firstSwitch } = base;
          expect(yield* databaseReasons(world, feed, feedRevision.revisionId)).toEqual(
            domainReasons({ ...firstSwitch, target: { ...base.target, registration: 'NOT_HELD' } }),
          );
        }),
      ),
    );

    suite.effect(
      'refuses a pointer switch with the stated reasons, leaves the published revision, and keeps the epoch honest (55000)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyPointer() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const published = yield* world.buildRevision(target);
            yield* world.publish(target, published.revisionId);
            const candidate = yield* world.buildRevision(target);
            const wrongPrevious = yield* refusalOf(world.publish(target, candidate.revisionId, candidate.revisionId));
            expect(wrongPrevious.code).toBe('55000');
            const stillPublished = yield* world.select(
              Schema.Struct({ revision_id: Schema.String }),
              `SELECT revision_id FROM ${S}.published_revision WHERE tenant_id = $1 AND target_id = $2`,
              [target.tenantId, target.targetId],
            );
            expect(stillPublished[0]?.revision_id).toBe(published.revisionId);
            yield* world.publish(target, candidate.revisionId, published.revisionId);

            // A withdrawn target: the pointer goes with the withdrawal, and a candidate of the old epoch is refused later.
            yield* world.withdraw(target);
            yield* world.run(`DELETE FROM ${S}.published_revision WHERE tenant_id = $1 AND target_id = $2`, [
              target.tenantId,
              target.targetId,
            ]);
            const late = yield* world.buildRevision(target, { chunks: false }).pipe(Effect.flip);
            expect(Predicate.isTagged(late, 'SqlError')).toBe(true);
            yield* world.activate(target, 'RECOVERED');
            expect(yield* databaseReasons(world, target, candidate.revisionId)).toEqual(['ACTIVATION_EPOCH_CHANGED']);
          }),
        ),
    );

    suite.effect(
      'refuses evidence past its bound and removes an issued document only for a withdrawn target (55000)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyBoundAndRemoval() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const bounded = yield* world.buildRevision(target, { chunks: false, validForSeconds: 1 });
            yield* Effect.sleep('1500 millis');
            const base = switchable();
            const { expectedPrevious: _previous, published: _published, ...firstSwitch } = base;
            expect(yield* databaseReasons(world, target, bounded.revisionId)).toEqual(
              domainReasons({
                ...firstSwitch,
                candidate: { ...base.candidate, artifactsComplete: false, validUntil: earlier },
                now: later,
              }),
            );
            const refused = yield* refusalOf(world.publish(target, bounded.revisionId));
            expect(refused.code).toBe('55000');

            const current = yield* world.buildRevision(target);
            yield* world.publish(target, current.revisionId);
            const removal = yield* refusalOf(
              world.run(`DELETE FROM ${S}.published_revision WHERE tenant_id = $1 AND target_id = $2`, [
                target.tenantId,
                target.targetId,
              ]),
            );
            expect(removal.code).toBe('55000');
          }),
        ),
    );

    suite.effect(
      'keeps bytes only for the published revision and one candidate, and never rewrites or drops published bytes (55000)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyChunkRule() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const published = yield* world.buildRevision(target);
            yield* world.publish(target, published.revisionId);
            const candidate = yield* world.buildRevision(target);
            const third = yield* world.buildRevision(target, { chunks: false });
            const thirdBytes = yield* refusalOf(world.addChunks(target, third.revisionId, third.artifactId));
            expect(thirdBytes.code).toBe('55000');
            const rewrite = yield* refusalOf(
              world.run(`UPDATE ${S}.artifact_chunk SET bytes = '\\x00' WHERE tenant_id = $1 AND revision_id = $2`, [
                target.tenantId,
                published.revisionId,
              ]),
            );
            const dropPublished = yield* refusalOf(
              world.run(`DELETE FROM ${S}.artifact_chunk WHERE tenant_id = $1 AND revision_id = $2`, [
                target.tenantId,
                published.revisionId,
              ]),
            );
            expect([rewrite.code, dropPublished.code]).toEqual(['55000', '55000']);
            yield* world.publish(target, candidate.revisionId, published.revisionId);
            // The pointer moved: the superseded bytes may go, and the next candidate may take their place.
            yield* world.run(`DELETE FROM ${S}.artifact_chunk WHERE tenant_id = $1 AND revision_id = $2`, [
              target.tenantId,
              published.revisionId,
            ]);
            yield* world.addChunks(target, third.revisionId, third.artifactId);
          }),
        ),
    );
  },
);
