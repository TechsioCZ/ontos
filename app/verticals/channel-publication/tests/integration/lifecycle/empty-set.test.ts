import { NodeCrypto } from '@effect/platform-node';
import { Context, DateTime, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { AttemptFenced, RevisionNotIssuable } from '../../../shared/lifecycle-errors.ts';
import { FAILURE_DETAIL_MAX_BYTES } from '../../../src/database/schema.ts';
import { REPORT_ENTRIES_PER_LIST } from '../../../src/lifecycle/diagnostics.ts';
import type { BuildOutcome } from '../../../src/ports/output-builder.ts';
import { PublicDocuments } from '../../../src/serving/public-documents.service.ts';
import {
  artifactOf,
  builtOf,
  indexListing,
  makeLifecycleWorld,
  ownerEvidenceOf,
  publishSitemap,
  startedAttempt,
  textBytes,
} from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { servingLayer } from '../../support/public-documents-harness.fixture.ts';
import { Count } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * What a build that produced nothing does to the published revision (#1724, #1728, #1735, #1737). Only the owners'
 * proof of an empty eligible set ends it; every other reason keeps it. The ending is a known invalidation of the target:
 * the target stays active, its address answers "temporarily not issued" (never a document, never 304, never "gone"),
 * and a later valid build is issued again without any new intent.
 */

const S = '"channel_publication"';
const Found = Schema.Struct({ reason: Schema.OptionFromNullOr(Schema.String), serve: Schema.Boolean });
const AttemptRow = Schema.Struct({ failure_reason: Schema.OptionFromNullOr(Schema.String), state: Schema.String });
const InvalidationRow = Schema.Struct({
  business_intent_key: Schema.String,
  owner: Schema.OptionFromNullOr(Schema.String),
  reason: Schema.String,
  sequence: Schema.Number,
  subject_key: Schema.OptionFromNullOr(Schema.String),
});
const TargetRow = Schema.Struct({
  activation_epoch: Schema.Number,
  intent_state: Schema.String,
  invalidation_sequence: Schema.Number,
  site_host: Schema.String,
});
const EvidenceRow = Schema.Struct({ reference: Schema.String, role: Schema.String });

const hostOf = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(
      TargetRow,
      `SELECT activation_epoch, intent_state, invalidation_sequence::int AS invalidation_sequence, site_host FROM ${S}.publication_target WHERE id = $1`,
      [target.targetId],
    )
    .pipe(Effect.map(([row]) => row?.site_host ?? ''));

/** A part that lists one address on the target's own host, as the sitemap builder writes it. */
const partOf = (host: string, name: string) => ({
  name,
  text: `<urlset><url><loc>https://${host}/${name}</loc></url></urlset>`,
});

const served = (world: LifecycleWorld, target: SeededTarget, artifactName?: string) =>
  world
    .selectAsRuntime(Found, `SELECT serve, reason FROM ${S}.find_public_document($1, $2)`, [
      target.publicKey,
      artifactName ?? null,
    ])
    .pipe(Effect.map(([row]) => row));

const count = (world: LifecycleWorld, sql: string, target: SeededTarget) =>
  world.select(Count, sql, [target.targetId]).pipe(Effect.map(([row]) => row?.n ?? -1));

const invalidationCount = (world: LifecycleWorld, target: SeededTarget) =>
  count(world, `SELECT count(*)::int AS n FROM ${S}.invalidation WHERE target_id = $1`, target);

const notBuilt = (
  reason: Extract<BuildOutcome, { readonly _tag: 'NotBuilt' }>['reason'],
  extra: Partial<Extract<BuildOutcome, { readonly _tag: 'NotBuilt' }>> = {},
): BuildOutcome => ({
  _tag: 'NotBuilt',
  code: `${reason}_CODE`,
  detail: 'for the operator',
  evidence: [],
  reason,
  ...extra,
});

/** Starts an attempt and stages the outcome in it. */
const stageOutcome = Effect.fnUntraced(function* stageOutcome(
  world: LifecycleWorld,
  target: SeededTarget,
  outcome: BuildOutcome,
  options: { readonly contextVerified?: boolean } = {},
) {
  const attempt = yield* startedAttempt(world, target);
  const result = yield* world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).staging.stage({
      attemptId: attempt.attemptId,
      contextVerified: options.contextVerified ?? true,
      fencingToken: attempt.fencingToken,
      outcome,
    }),
  );
  return { attempt, result };
});

const attemptRow = (world: LifecycleWorld, target: SeededTarget, attemptId: string) =>
  world
    .select(AttemptRow, `SELECT state, failure_reason FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`, [
      target.tenantId,
      attemptId,
    ])
    .pipe(Effect.map(([row]) => row));

const provenEmpty = Effect.fnUntraced(function* provenEmpty(reference = 'owner-proved-empty') {
  return notBuilt('NO_ELIGIBLE_ITEMS', {
    code: 'NO_ELIGIBLE_URL',
    evidence: [yield* ownerEvidenceOf(reference)],
  });
});

const notes = (prefix: string, total: number) =>
  Array.from({ length: total }, (_, index) => ({ key: `${prefix}-${index}`, reason: 'NOT_PUBLIC' }));

/** Stages a candidate of one index and one part with the given bytes. */
const stageOnePart = Effect.fnUntraced(function* stageOnePart(
  world: LifecycleWorld,
  target: SeededTarget,
  name: string,
  bytes: Uint8Array,
) {
  const index = yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([name])));
  const part = yield* artifactOf(name, 'SITEMAP_PART', bytes);
  return yield* stageOutcome(world, target, yield* builtOf([index, part]));
});

const publishedWithPart = Effect.fnUntraced(function* publishedWithPart(world: LifecycleWorld, target: SeededTarget) {
  const host = yield* hostOf(world, target);
  return yield* publishSitemap(world, target, { parts: [partOf(host, 'part-1.xml')] });
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication lifecycle: a build that produced nothing',
  (suite) => {
    suite.effect('ends the published revision on a proven empty set and serves nothing of the old document', () =>
      Effect.scoped(
        Effect.gen(function* verifyEnding() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const { revisionId } = yield* publishedWithPart(world, target);
          expect((yield* served(world, target))?.serve).toBe(true);
          expect((yield* served(world, target, 'part-1.xml'))?.serve).toBe(true);
          const context = yield* Layer.build(servingLayer(world.runtime));
          const documents = Context.get(context, PublicDocuments);
          const request = { method: 'GET', publicKey: target.publicKey };
          const before = yield* documents.open(request);
          expectTagged(before, 'Document');
          const validator = Predicate.isTagged(before, 'Document') ? before.entityTag : '';
          const { attempt, result } = yield* stageOutcome(world, target, yield* provenEmpty());
          expectTagged(result, 'NotStaged', {
            code: 'NO_ELIGIBLE_URL',
            detail: 'for the operator',
            publishedRevision: 'ENDED',
            reason: 'NO_ELIGIBLE_ITEMS',
          });
          // The attempt keeps the reason and the builder's code; nothing else is stored as a revision.
          expect(yield* attemptRow(world, target, attempt.attemptId)).toEqual({
            failure_reason: Option.some('NO_ELIGIBLE_ITEMS:NO_ELIGIBLE_URL'),
            state: 'FAILED',
          });
          expect(
            yield* count(
              world,
              `SELECT count(*)::int AS n FROM ${S}.publication_revision WHERE target_id = $1`,
              target,
            ),
          ).toBe(1);
          // The index, a part, a repeat of the old validator and a direct part address all stop: nothing old is served.
          expect(yield* served(world, target)).toEqual({ reason: Option.some('INVALIDATED'), serve: false });
          expect(yield* served(world, target, 'part-1.xml')).toEqual({
            reason: Option.some('INVALIDATED'),
            serve: false,
          });
          expectTagged(yield* documents.open(request), 'NotIssued', { reason: 'INVALIDATED' });
          expectTagged(yield* documents.open({ ...request, ifNoneMatch: validator }), 'NotIssued', {
            reason: 'INVALIDATED',
          });
          expectTagged(yield* documents.open({ ...request, artifactName: 'part-1.xml' }), 'NotIssued');
          // It is an invalidation, not a withdrawal: the target stays active in its epoch and nothing is withdrawn.
          const [row] = yield* world.select(
            TargetRow,
            `SELECT activation_epoch, intent_state, invalidation_sequence::int AS invalidation_sequence, site_host FROM ${S}.publication_target WHERE id = $1`,
            [target.targetId],
          );
          expect(row).toMatchObject({ activation_epoch: 1, intent_state: 'ACTIVE', invalidation_sequence: 1 });
          expect(
            yield* count(world, `SELECT count(*)::int AS n FROM ${S}.withdrawal WHERE target_id = $1`, target),
          ).toBe(0);
          const [invalidation] = yield* world.select(
            InvalidationRow,
            `SELECT business_intent_key, owner, reason, sequence::int AS sequence, subject_key FROM ${S}.invalidation WHERE target_id = $1`,
            [target.targetId],
          );
          expect(invalidation).toEqual({
            business_intent_key: `no-eligible-items:${attempt.attemptId}`,
            owner: Option.some('ASSORTMENT'),
            reason: 'OWNER_SIGNAL',
            sequence: 1,
            subject_key: Option.some('NO_ELIGIBLE_URL'),
          });
          // The owners' proof stays on the attempt that ended the issuance.
          const proof = yield* world.select(
            EvidenceRow,
            `SELECT reference, role FROM ${S}.source_evidence WHERE attempt_id = $1`,
            [attempt.attemptId],
          );
          expect(proof).toEqual([{ reference: 'owner-proved-empty', role: 'COMPLETENESS' }]);
          // The trace tells the operator which fact it is.
          const standing = yield* world.inTenant(target.tenantId, (transaction) =>
            world.services(transaction).trace.standing(target.targetId),
          );
          expectTagged(standing.serving, 'DoNotServe', { reason: 'INVALIDATED' });
          expect(standing.latestAttempt).toMatchObject({ failureReason: 'NO_ELIGIBLE_ITEMS:NO_ELIGIBLE_URL' });
          expect(standing.published?.revisionId).toBe(revisionId);
        }),
      ),
    );

    suite.effect('records one invalidation for a target that stays empty and issues again when addresses return', () =>
      Effect.scoped(
        Effect.gen(function* verifyOneToZeroToOne() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const first = yield* publishedWithPart(world, target);
          yield* stageOutcome(world, target, yield* provenEmpty('first'));
          const again = yield* stageOutcome(world, target, yield* provenEmpty('second'));
          expectTagged(again.result, 'NotStaged', { publishedRevision: 'ENDED', reason: 'NO_ELIGIBLE_ITEMS' });
          // The published revision is already ended: the second proof adds no row to the target's invalidations.
          expect(yield* invalidationCount(world, target)).toBe(1);
          // An address returns: the next build is made after the invalidation and the same target issues again.
          const host = yield* hostOf(world, target);
          const second = yield* publishSitemap(world, target, { parts: [partOf(host, 'part-2.xml')] });
          expect(second.revisionId).not.toBe(first.revisionId);
          expect(yield* served(world, target)).toEqual({ reason: Option.none(), serve: true });
          expect(yield* served(world, target, 'part-2.xml')).toEqual({ reason: Option.none(), serve: true });
          // The part of the older revision has no address any more.
          expect(yield* served(world, target, 'part-1.xml')).toBeUndefined();
          // And a new proof of an empty set ends that revision too, with its own invalidation.
          expectTagged((yield* stageOutcome(world, target, yield* provenEmpty('third'))).result, 'NotStaged', {
            publishedRevision: 'ENDED',
          });
          expect(yield* invalidationCount(world, target)).toBe(2);
          expect((yield* served(world, target))?.serve).toBe(false);
        }),
      ),
    );

    suite.effect('has nothing to end for a target that never published, and records no invalidation', () =>
      Effect.scoped(
        Effect.gen(function* verifyNothingPublished() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const { attempt, result } = yield* stageOutcome(world, target, yield* provenEmpty());
          expectTagged(result, 'NotStaged', { publishedRevision: 'NOTHING_PUBLISHED', reason: 'NO_ELIGIBLE_ITEMS' });
          expect(yield* invalidationCount(world, target)).toBe(0);
          expect((yield* attemptRow(world, target, attempt.attemptId))?.state).toBe('FAILED');
        }),
      ),
    );

    suite.effect('never issues a candidate staged before the owners proved the set empty, with nothing published', () =>
      Effect.scoped(
        Effect.gen(function* verifyOlderCandidateNothingPublished() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const older = yield* stageOnePart(
            world,
            target,
            'part-a.xml',
            textBytes(partOf(yield* hostOf(world, target), 'a').text),
          );
          expectTagged(older.result, 'Staged');
          if (!Predicate.isTagged(older.result, 'Staged')) {
            return;
          }
          const { revisionId } = older.result;
          const empty = yield* stageOutcome(world, target, yield* provenEmpty());
          expectTagged(empty.result, 'NotStaged', {
            publishedRevision: 'NOTHING_PUBLISHED',
            reason: 'NO_ELIGIBLE_ITEMS',
          });
          const refused = yield* world
            .inTenant(target.tenantId, (transaction) => world.services(transaction).switching.issue({ revisionId }))
            .pipe(Effect.flip);
          expect(Schema.is(RevisionNotIssuable)(refused) ? refused.reasons : refused).toEqual([
            'INVALIDATED_AFTER_EVIDENCE',
          ]);
          expect((yield* served(world, target))?.serve).toBe(false);
          // 1 -> 0 -> 1: a build made after the proof is issued and served, and nothing older comes back.
          const host = yield* hostOf(world, target);
          yield* publishSitemap(world, target, { parts: [partOf(host, 'part-b.xml')] });
          expect((yield* served(world, target))?.serve).toBe(true);
          expect(yield* served(world, target, 'part-a.xml')).toBeUndefined();
        }),
      ),
    );

    suite.effect('never issues a candidate built after an earlier ending once the set is proven empty again', () =>
      Effect.scoped(
        Effect.gen(function* verifyOlderCandidateAfterEnding() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const published = yield* publishedWithPart(world, target);
          yield* stageOutcome(world, target, yield* provenEmpty('first'));
          const host = yield* hostOf(world, target);
          const candidate = yield* stageOnePart(world, target, 'part-c.xml', textBytes(partOf(host, 'c').text));
          expectTagged(candidate.result, 'Staged');
          if (!Predicate.isTagged(candidate.result, 'Staged')) {
            return;
          }
          const { revisionId } = candidate.result;
          yield* stageOutcome(world, target, yield* provenEmpty('second'));
          expect(yield* invalidationCount(world, target)).toBe(2);
          const refused = yield* world
            .inTenant(target.tenantId, (transaction) =>
              world.services(transaction).switching.issue({ expectedPrevious: published.revisionId, revisionId }),
            )
            .pipe(Effect.flip);
          expect(Schema.is(RevisionNotIssuable)(refused) ? refused.reasons : refused).toEqual([
            'INVALIDATED_AFTER_EVIDENCE',
          ]);
          expect((yield* served(world, target))?.serve).toBe(false);
        }),
      ),
    );

    suite.effect('stores the stop whatever text the builder hands over: half an emoji, a NUL (#1734)', () =>
      Effect.scoped(
        Effect.gen(function* verifyUnstorableText() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishedWithPart(world, target);
          const half = '\u{1F600}'.slice(0, 1);
          const text = `cut ${half} and \u0000 end`;
          const proof = yield* ownerEvidenceOf(`reference ${text}`);
          const { attempt, result } = yield* stageOutcome(
            world,
            target,
            notBuilt('NO_ELIGIBLE_ITEMS', {
              code: `CODE ${text}`,
              detail: text,
              evidence: [proof],
              report: { ineligible: [{ detail: text, key: text, reason: text }], missing: [], withoutLastmod: [] },
            }),
          );
          expectTagged(result, 'NotStaged', { publishedRevision: 'ENDED', reason: 'NO_ELIGIBLE_ITEMS' });
          expect((yield* attemptRow(world, target, attempt.attemptId))?.state).toBe('FAILED');
          expect((yield* served(world, target))?.serve).toBe(false);
          const [stored] = yield* world.select(
            Schema.Struct({ detail: Schema.String, key: Schema.String }),
            `SELECT failure_detail->>'detail' AS detail, failure_detail->'report'->'ineligible'->0->>'key' AS key
               FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`,
            [target.tenantId, attempt.attemptId],
          );
          expect(stored).toEqual({ detail: 'cut \uFFFD and \uFFFD end', key: 'cut \uFFFD and \uFFFD end' });
        }),
      ),
    );

    suite.effect('always keeps the completeness statement of a proof, however long the evidence is (#1734)', () =>
      Effect.scoped(
        Effect.gen(function* verifyCompletenessKept() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const evidence = yield* Effect.forEach(
            Array.from({ length: 30 }, (_, index) => `statement-${index}`),
            (reference) => ownerEvidenceOf(reference),
            { concurrency: 1 },
          );
          const { attempt } = yield* stageOutcome(world, target, notBuilt('NO_ELIGIBLE_ITEMS', { evidence }));
          const stored = yield* world.select(
            EvidenceRow,
            `SELECT reference, role FROM ${S}.source_evidence WHERE attempt_id = $1`,
            [attempt.attemptId],
          );
          expect(stored).toHaveLength(20);
          expect(stored.filter(({ role }) => role === 'COMPLETENESS')).toEqual([
            { reference: 'statement-0', role: 'COMPLETENESS' },
          ]);
        }),
      ),
    );

    suite.effect('does not end a revision on a proof whose owner bound has passed', () =>
      Effect.scoped(
        Effect.gen(function* verifyExpiredProof() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishedWithPart(world, target);
          const expired = { ...(yield* ownerEvidenceOf('expired')), validUntil: DateTime.makeUnsafe(0) };
          const { result } = yield* stageOutcome(world, target, notBuilt('NO_ELIGIBLE_ITEMS', { evidence: [expired] }));
          expectTagged(result, 'NotStaged', {
            publishedRevision: 'KEPT',
            reason: 'ELIGIBLE_SET_NOT_ESTABLISHED',
          });
          expect(yield* invalidationCount(world, target)).toBe(0);
          expect((yield* served(world, target))?.serve).toBe(true);
        }),
      ),
    );

    suite.effect('answers a repeated staging of a failed attempt with the stored failure (#1735)', () =>
      Effect.scoped(
        Effect.gen(function* verifyLostFailureResponse() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const attempt = yield* startedAttempt(world, target);
          const report = { ineligible: notes('i', 2), missing: [], withoutLastmod: [] };
          const stage = (fencingToken: number) =>
            world.inTenant(target.tenantId, (transaction) =>
              world.services(transaction).staging.stage({
                attemptId: attempt.attemptId,
                contextVerified: true,
                fencingToken,
                outcome: notBuilt('MANDATORY_FACT_UNVERIFIABLE', { report }),
              }),
            );
          yield* stage(attempt.fencingToken);
          const repeat = yield* stage(attempt.fencingToken);
          expectTagged(repeat, 'NotStaged', {
            code: 'MANDATORY_FACT_UNVERIFIABLE_CODE',
            detail: 'for the operator',
            reason: 'MANDATORY_FACT_UNVERIFIABLE',
            reportTruncated: 0,
          });
          expect(Predicate.isTagged(repeat, 'NotStaged') ? repeat.report : undefined).toEqual(report);
          expect(Schema.is(AttemptFenced)(yield* stage(attempt.fencingToken + 1).pipe(Effect.flip))).toBe(true);
        }),
      ),
    );

    suite.effect('keeps the published revision for every other reason a build produced nothing', () =>
      Effect.scoped(
        Effect.gen(function* verifyKept() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishedWithPart(world, target);
          const reasons = [
            'BUILDER_NOT_AVAILABLE',
            'CONTEXT_NOT_SERVED',
            'CONTEXT_NOT_VERIFIED',
            'OWNER_REFUSED_CONTEXT',
            'MANDATORY_FACT_UNVERIFIABLE',
            'ELIGIBLE_SET_NOT_ESTABLISHED',
            'RECIPIENT_KEY_COLLISION',
            'ARTIFACT_LIMIT_EXCEEDED',
          ] as const;
          for (const reason of reasons) {
            // Even evidence an owner attached does not turn another reason into a proof of an empty set.
            const { attempt, result } = yield* stageOutcome(
              world,
              target,
              notBuilt(reason, { evidence: [yield* ownerEvidenceOf(`not-a-proof-${reason}`)] }),
            );
            expectTagged(result, 'NotStaged', { code: `${reason}_CODE`, publishedRevision: 'KEPT', reason });
            expect(yield* attemptRow(world, target, attempt.attemptId), reason).toEqual({
              failure_reason: Option.some(`${reason}:${reason}_CODE`),
              state: 'FAILED',
            });
            expect(yield* served(world, target), reason).toEqual({ reason: Option.none(), serve: true });
            expect(yield* served(world, target, 'part-1.xml'), reason).toEqual({ reason: Option.none(), serve: true });
          }
          expect(yield* invalidationCount(world, target)).toBe(0);
        }),
      ),
    );

    suite.effect('does not take an empty set without the owners evidence, or of an unconfirmed context, as proof', () =>
      Effect.scoped(
        Effect.gen(function* verifyUnproven() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishedWithPart(world, target);
          const withoutEvidence = yield* stageOutcome(
            world,
            target,
            notBuilt('NO_ELIGIBLE_ITEMS', { code: 'NO_ELIGIBLE_URL' }),
          );
          expectTagged(withoutEvidence.result, 'NotStaged', {
            publishedRevision: 'KEPT',
            reason: 'ELIGIBLE_SET_NOT_ESTABLISHED',
          });
          expect(yield* attemptRow(world, target, withoutEvidence.attempt.attemptId)).toEqual({
            failure_reason: Option.some('ELIGIBLE_SET_NOT_ESTABLISHED:NO_ELIGIBLE_URL'),
            state: 'FAILED',
          });
          const unconfirmed = yield* stageOutcome(world, target, yield* provenEmpty(), { contextVerified: false });
          expectTagged(unconfirmed.result, 'NotStaged', { publishedRevision: 'KEPT', reason: 'CONTEXT_NOT_VERIFIED' });
          expect(yield* invalidationCount(world, target)).toBe(0);
          expect((yield* served(world, target))?.serve).toBe(true);
        }),
      ),
    );

    suite.effect('hands the operator a bounded copy of the report and says what was cut', () =>
      Effect.scoped(
        Effect.gen(function* verifyReportCap() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const report = {
            ineligible: notes('i', REPORT_ENTRIES_PER_LIST + 30),
            missing: notes('m', 3),
            withheld: notes('h', REPORT_ENTRIES_PER_LIST + 1),
            withoutLastmod: notes('w', REPORT_ENTRIES_PER_LIST),
          };
          const { result } = yield* stageOutcome(world, target, notBuilt('MANDATORY_FACT_UNVERIFIABLE', { report }));
          expectTagged(result, 'NotStaged', { reportTruncated: 31 });
          if (!Predicate.isTagged(result, 'NotStaged')) {
            return;
          }
          expect(result.report?.ineligible).toHaveLength(REPORT_ENTRIES_PER_LIST);
          expect(result.report?.ineligible[0]?.key).toBe('i-0');
          expect(result.report?.missing).toHaveLength(3);
          expect(result.report?.withoutLastmod).toHaveLength(REPORT_ENTRIES_PER_LIST);
          expect(result.report?.withheld).toHaveLength(REPORT_ENTRIES_PER_LIST);
          expect(result.report && 'ended' in result.report).toBe(false);
        }),
      ),
    );

    suite.effect(
      'stores the builder detail and the bounded report with the attempt, and the trace reads them (#1734, #1737)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyFailureDetail() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const report = {
              collisions: notes('c', REPORT_ENTRIES_PER_LIST + 4),
              ineligible: notes('i', 2),
              missing: [],
              omitted: { ineligible: 9 },
              unmatchedRules: notes('u', REPORT_ENTRIES_PER_LIST + 1),
              withoutLastmod: [],
            };
            const { attempt, result } = yield* stageOutcome(
              world,
              target,
              notBuilt('ALL_OFFERS_WITHHELD', { code: 'ALL_OFFERS_WITHHELD', detail: 'every offer is out', report }),
            );
            expectTagged(result, 'NotStaged', { publishedRevision: 'NOTHING_PUBLISHED', reportTruncated: 9 + 4 + 1 });
            const [stored] = yield* world.select(
              Schema.Struct({ failure_detail: Schema.Unknown, failure_reason: Schema.String }),
              `SELECT failure_detail, failure_reason FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`,
              [target.tenantId, attempt.attemptId],
            );
            expect(stored?.failure_reason).toBe('ALL_OFFERS_WITHHELD');
            expect(stored?.failure_detail).toMatchObject({
              code: 'ALL_OFFERS_WITHHELD',
              detail: 'every offer is out',
              report: { omitted: { collisions: 4, ineligible: 9, unmatchedRules: 1 } },
              reportTruncated: 14,
            });
            const [kept] = yield* world.select(
              Count,
              `SELECT jsonb_array_length(failure_detail->'report'->'collisions')::int AS n FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`,
              [target.tenantId, attempt.attemptId],
            );
            expect(kept?.n).toBe(REPORT_ENTRIES_PER_LIST);
            const standing = yield* world.inTenant(target.tenantId, (transaction) =>
              world.services(transaction).trace.standing(target.targetId),
            );
            expect(standing.latestAttempt?.failureDetail).toEqual(stored?.failure_detail);
          }),
        ),
    );

    suite.effect(
      'refuses a hidden alias on the page host, with the finding kinds stored, and stages the same part when it is listed (#1725, #1734)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyHiddenAlias() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const host = yield* hostOf(world, target);
            const page = `https://${host}/ok`;
            const alias = `https://${host}/skryty-alias`;
            const index = yield* artifactOf(
              'sitemap.xml',
              'SITEMAP_INDEX',
              textBytes(indexListing(['part-alias.xml'])),
            );
            const part = yield* artifactOf(
              'part-alias.xml',
              'SITEMAP_PART',
              textBytes(`<urlset><url><loc>${page}</loc></url><url><loc>${alias}</loc></url></urlset>`),
            );
            const hidden = yield* stageOutcome(
              world,
              target,
              yield* builtOf([index, part], { listedAddresses: [page] }),
            );
            expectTagged(hidden.result, 'NotStaged', { reason: 'PUBLIC_DOCUMENT_NOT_ALLOWED' });
            const [row] = yield* world.select(
              Schema.Struct({ failure_detail: Schema.Unknown, failure_reason: Schema.String }),
              `SELECT failure_detail, failure_reason FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`,
              [target.tenantId, hidden.attempt.attemptId],
            );
            expect(row?.failure_reason).toBe('PUBLIC_DOCUMENT_NOT_ALLOWED:ADDRESS_NOT_APPROVED');
            // The record says which document and which item of it; the operator finds the address without the bytes.
            expect(row?.failure_detail).toEqual({
              findings: [
                { artifact: 'part-alias.xml', element: 'loc', item: 2, key: alias, kind: 'ADDRESS_NOT_APPROVED' },
              ],
              leaks: [{ count: 1, kind: 'ADDRESS_NOT_APPROVED' }],
            });
            // The same bytes are staged when the builder states both addresses.
            const listed = yield* stageOutcome(world, target, yield* builtOf([index, part]));
            expectTagged(listed.result, 'Staged', {});
          }),
        ),
    );

    suite.effect('bounds the stored detail in the database and freezes it with the reason (#1734)', () =>
      Effect.scoped(
        Effect.gen(function* verifyDetailBounds() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const attempt = yield* startedAttempt(world, target);
          const update = (detail: string) =>
            world.run(
              `UPDATE ${S}.generation_attempt SET failure_detail = $3::jsonb WHERE tenant_id = $1 AND id = $2`,
              [target.tenantId, attempt.attemptId, detail],
            );
          const oversized = JSON.stringify({ detail: 'x'.repeat(FAILURE_DETAIL_MAX_BYTES) });
          expect(yield* update(oversized).pipe(Effect.flip, Effect.map(Predicate.isNotUndefined))).toBe(true);
          yield* update(JSON.stringify({ detail: 'fits' }));
          yield* world.run(
            `UPDATE ${S}.generation_attempt SET state = 'FAILED', failure_reason = 'X', finished_at = now() WHERE tenant_id = $1 AND id = $2`,
            [target.tenantId, attempt.attemptId],
          );
          // A finished attempt keeps its detail as it keeps its reason.
          expect(
            yield* update(JSON.stringify({ detail: 'changed' })).pipe(
              Effect.flip,
              Effect.map(Predicate.isNotUndefined),
            ),
          ).toBe(true);
          const [kept] = yield* world.select(
            Schema.Struct({ failure_detail: Schema.Unknown }),
            `SELECT failure_detail FROM ${S}.generation_attempt WHERE tenant_id = $1 AND id = $2`,
            [target.tenantId, attempt.attemptId],
          );
          expect(kept?.failure_detail).toEqual({ detail: 'fits' });
        }),
      ),
    );

    suite.effect('leaves fencing and the epoch as they were: a late or foreign finish ends nothing', () =>
      Effect.scoped(
        Effect.gen(function* verifyFencing() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishedWithPart(world, target);
          const attempt = yield* startedAttempt(world, target);
          const proof = yield* provenEmpty();
          const finish = (fencingToken: number) =>
            world.inTenant(target.tenantId, (transaction) =>
              world.services(transaction).staging.stage({
                attemptId: attempt.attemptId,
                contextVerified: true,
                fencingToken,
                outcome: proof,
              }),
            );
          // A worker that lost its lease cannot end the issuance, and the attempt stays running for the holder.
          expect(Schema.is(AttemptFenced)(yield* finish(attempt.fencingToken + 1).pipe(Effect.flip))).toBe(true);
          expect((yield* attemptRow(world, target, attempt.attemptId))?.state).toBe('RUNNING');
          expect(yield* invalidationCount(world, target)).toBe(0);
          expect((yield* served(world, target))?.serve).toBe(true);
          // A withdrawal ends the attempt in flight; the late proof of an empty set is fenced and changes nothing.
          yield* world.inTenant(target.tenantId, (transaction) =>
            world.services(transaction).withdrawal.record({ epoch: 1, targetId: target.targetId }),
          );
          expect(Schema.is(AttemptFenced)(yield* finish(attempt.fencingToken).pipe(Effect.flip))).toBe(true);
          expect(yield* invalidationCount(world, target)).toBe(0);
          expect(yield* served(world, target)).toEqual({ reason: Option.some('WITHDRAWN'), serve: false });
        }),
      ),
    );

    suite.effect('refuses a candidate whose finished bytes leave the allowlist and keeps the previous revision', () =>
      Effect.scoped(
        Effect.gen(function* verifyLeakGate() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const host = yield* hostOf(world, target);
          yield* publishedWithPart(world, target);
          const cases = [
            {
              bytes: textBytes(
                `<urlset><url><loc>https://${host}/ok</loc></url><priceCount>3</priceCount></url></urlset>`,
              ),
              kind: 'DOCUMENT_NOT_WELL_FORMED',
              name: 'part-bad-1.xml',
            },
            {
              bytes: textBytes(`<urlset><url><loc>https://${host}/ok</loc><priceCount>3</priceCount></url></urlset>`),
              kind: 'ELEMENT_NOT_ALLOWED',
              name: 'part-bad-2.xml',
            },
            {
              bytes: textBytes(`<urlset><url><loc>https://other.example/x</loc></url></urlset>`),
              kind: 'ADDRESS_REFUSED',
              name: 'part-bad-3.xml',
            },
            {
              bytes: textBytes(`<urlset><url><loc>https://${host}/x?token=abc</loc></url></urlset>`),
              kind: 'ADDRESS_REFUSED',
              name: 'part-bad-4.xml',
            },
            {
              bytes: new Uint8Array([0x3c, 0xff, 0xfe, 0x3e]),
              kind: 'DOCUMENT_NOT_WELL_FORMED',
              name: 'part-bad-5.xml',
            },
          ] as const;
          for (const { bytes, kind, name } of cases) {
            const { attempt, result } = yield* stageOnePart(world, target, name, bytes);
            expectTagged(result, 'NotStaged', { reason: 'PUBLIC_DOCUMENT_NOT_ALLOWED' });
            const row = yield* attemptRow(world, target, attempt.attemptId);
            expect(row?.state, name).toBe('FAILED');
            expect(
              Option.getOrElse(row?.failure_reason ?? Option.none(), () => ''),
              name,
            ).toContain(`PUBLIC_DOCUMENT_NOT_ALLOWED:`);
            expect(
              Option.getOrElse(row?.failure_reason ?? Option.none(), () => ''),
              name,
            ).toContain(kind);
          }
          // Nothing was stored, the previous revision answers as before and no invalidation was recorded.
          expect(
            yield* count(
              world,
              `SELECT count(*)::int AS n FROM ${S}.publication_revision WHERE target_id = $1`,
              target,
            ),
          ).toBe(1);
          expect(
            yield* count(
              world,
              `SELECT count(DISTINCT revision_id)::int AS n FROM ${S}.artifact_chunk WHERE target_id = $1`,
              target,
            ),
          ).toBe(1);
          expect(yield* invalidationCount(world, target)).toBe(0);
          expect(yield* served(world, target, 'part-1.xml')).toEqual({ reason: Option.none(), serve: true });
          // A clean part on the target's own host is staged and can be issued.
          const clean = yield* stageOnePart(
            world,
            target,
            'part-clean.xml',
            textBytes(partOf(host, 'part-clean.xml').text),
          );
          expectTagged(clean.result, 'Staged');
        }),
      ),
    );
  },
);
