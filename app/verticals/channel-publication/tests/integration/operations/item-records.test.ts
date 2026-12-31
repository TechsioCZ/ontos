import { NodeCrypto } from '@effect/platform-node';
import { Array as Arr, Deferred, Effect, Fiber, Layer, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ItemExplanationResponseContract,
  ProblemGroupsResponseContract,
} from '../../../shared/diagnostic-contracts.ts';
import { PublicationTargetIdSchema } from '../../../src/domain/identifiers.ts';
import { ItemIdentitySchema, itemIdentityKey } from '../../../src/domain/items.ts';
import type { BuildOutcome, BuildReport, ItemRecords } from '../../../src/ports/output-builder.ts';
import { targetDiagnosticsService } from '../../../src/services/target-diagnostics.service.ts';
import {
  artifactOf,
  builtOf,
  indexListing,
  makeLifecycleWorld,
  scopeFor,
  startedAttempt,
  textBytes,
} from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { operatorOwners } from '../../support/operator-owners.fixture.ts';
import { polled } from '../../support/real-time.fixture.ts';
import { Count } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { homepage } from '../../support/sitemap-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * The per-item record of an attempt (#1742, #1739) over real Tenant transactions on PostgreSQL: every item of a build
 * that its bounded report cut is still listed by the Reads, and a later pass tells new, changed, ended and unverified
 * items apart. The builders are stated outcomes, so this proves the record and the Reads and no owner.
 */

type Reads = Effect.Success<ReturnType<typeof targetDiagnosticsService>>;

const read = <Value, Failure, Requirements>(
  world: LifecycleWorld,
  tenantId: string,
  operate: (reads: Reads) => Effect.Effect<Value, Failure, Requirements>,
) =>
  world.inTenant(tenantId, (transaction) =>
    scopeFor(tenantId).pipe(
      Effect.flatMap((scope) => targetDiagnosticsService(transaction, scope, undefined, { groups: [] })),
      Effect.flatMap(operate),
    ),
  );

const problemsOf = (world: LifecycleWorld, target: SeededTarget, itemKeyOffset = 0) =>
  read(world, target.tenantId, (reads) =>
    reads.problemGroups({ itemKeyOffset, targetId: PublicationTargetIdSchema.make(target.targetId) }),
  ).pipe(Effect.tap((problems) => Schema.encodeEffect(ProblemGroupsResponseContract)(problems)));

/** One item per name: the homepage as the item of that language. */
const itemOf = (language: string) =>
  Schema.decodeUnknownSync(ItemIdentitySchema)({ _tag: 'RouteItem', language, route: homepage });
const keyOf = (language: string) => itemIdentityKey(itemOf(language));

const explanationOf = (world: LifecycleWorld, target: SeededTarget, language: string) =>
  read(world, target.tenantId, (reads) =>
    reads.itemExplanation({ item: itemOf(language), targetId: PublicationTargetIdSchema.make(target.targetId) }),
  ).pipe(Effect.tap((explained) => Schema.encodeEffect(ItemExplanationResponseContract)(explained)));

const stage = Effect.fnUntraced(function* stage(world: LifecycleWorld, target: SeededTarget, outcome: BuildOutcome) {
  const attempt = yield* startedAttempt(world, target);
  return yield* world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).staging.stage({
      attemptId: attempt.attemptId,
      contextVerified: true,
      fencingToken: attempt.fencingToken,
      outcome,
    }),
  );
});

/** A completed pass that lists these items, each with the digest of what it exports. */
const pass = Effect.fnUntraced(function* pass(
  world: LifecycleWorld,
  target: SeededTarget,
  listed: Readonly<Record<string, string>>,
  findings: ItemRecords['findings'] = [],
) {
  const built = yield* builtOf([yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([])))]);
  const staged = yield* stage(world, target, {
    ...built,
    items: { findings, listed: Object.entries(listed).map(([name, digest]) => ({ digest, key: keyOf(name) })) },
  });
  if (Predicate.isTagged(staged, 'NotStaged')) {
    return yield* Effect.die(`Expected a staged candidate, got ${staged.reason}`);
  }
  return staged.revisionId;
});

/** The pass, issued: its file is the published one. */
const publishedPass = Effect.fnUntraced(function* publishedPass(
  world: LifecycleWorld,
  target: SeededTarget,
  listed: Readonly<Record<string, string>>,
) {
  const revisionId = yield* pass(world, target, listed);
  yield* world.inTenant(target.tenantId, (transaction) => world.services(transaction).switching.issue({ revisionId }));
});

/** A pass that lists these items and is offered to the stage, whatever becomes of it. */
const offeredPass = Effect.fnUntraced(function* offeredPass(
  world: LifecycleWorld,
  target: SeededTarget,
  listed: readonly string[],
  findings: ItemRecords['findings'],
) {
  const built = yield* builtOf([yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([])))]);
  return yield* stage(world, target, {
    ...built,
    items: { findings, listed: listed.map((name) => ({ digest: '1', key: keyOf(name) })) },
  });
});

const changesOf = (problems: Effect.Success<ReturnType<typeof problemsOf>>) =>
  Object.fromEntries(
    (problems.itemChanges?.groups ?? []).map(({ change, itemKeys }) => [change, itemKeys.map(String).toSorted()]),
  );

const keys = (...names: readonly string[]) => names.map(keyOf).toSorted();

/** A pass that holds one language back because no owner confirmed it. */
const unconfirmedOf = (language: string): ItemRecords['findings'] => [
  { key: keyOf(language), list: 'ineligible', reason: 'INVENTORY_DOES_NOT_COVER' },
];

/** A whole pass that stopped with every one of these items withheld; its report keeps the first 200 of them. */
const allWithheld = (count: number): Extract<BuildOutcome, { readonly _tag: 'NotBuilt' }> => {
  const withheld = Array.from({ length: count }, (_, n) => ({
    detail: 'PRICE: NOT_FOUND',
    key: `item-${String(n).padStart(3, '0')}`,
    reason: 'OWNER_ABSENT',
  }));
  const cut = Math.max(0, count - 200);
  const report: BuildReport = {
    ineligible: [],
    missing: [],
    withheld: withheld.slice(0, 200),
    withoutLastmod: [],
  };
  return {
    _tag: 'NotBuilt',
    code: 'ALL_OFFERS_WITHHELD',
    detail: 'Every offer is withheld',
    evidence: [],
    items: { findings: withheld.map((note) => ({ ...note, list: 'withheld' })), listed: [] },
    reason: 'ALL_OFFERS_WITHHELD',
    report: cut === 0 ? report : { ...report, omitted: { withheld: cut } },
  };
};

/**
 * Runs a Read that PostgreSQL stops after it chose its attempt (at the invalidations of the target, which staging a
 * built candidate never touches), stages a newer build meanwhile, and only then lets the Read go on. The wait ends when
 * the staging either committed or itself waits for the Read.
 */
const readWhileStaging = <Value, Failure, Requirements, Staged, StageFailure, StageRequirements>(
  world: LifecycleWorld,
  operate: Effect.Effect<Value, Failure, Requirements>,
  staging: Effect.Effect<Staged, StageFailure, StageRequirements>,
) =>
  Effect.gen(function* interleave() {
    const locked = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const staged = yield* Deferred.make<boolean>();
    const waiting = world.select(
      Count,
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    const holder = yield* world.admin
      .withTransaction(
        world
          .run('LOCK TABLE "channel_publication".invalidation IN ACCESS EXCLUSIVE MODE')
          .pipe(Effect.andThen(Deferred.succeed(locked, true)), Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(locked);
    const reading = yield* operate.pipe(Effect.forkChild);
    yield* polled(waiting, (rows) => rows[0]?.n === 1);
    const newer = yield* staging.pipe(Effect.ensuring(Deferred.succeed(staged, true)), Effect.forkChild);
    yield* polled(Effect.all([Deferred.isDone(staged), waiting]), ([done, rows]) => done || rows[0]?.n === 2);
    yield* Deferred.succeed(release, true);
    yield* Fiber.join(holder);
    const answer = yield* Fiber.join(reading);
    yield* Fiber.join(newer);
    return answer;
  });

const services = Layer.mergeAll(NodeCrypto.layer, operatorOwners);

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication per-item record',
  (suite) => {
    suite.effect('pages every item a build withheld, past the entries its report keeps (#1734, #1742)', () =>
      Effect.scoped(
        Effect.gen(function* verifyEveryItem() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const outcome = allWithheld(450);
          expectTagged(yield* stage(world, target, outcome), 'NotStaged');

          const first = yield* problemsOf(world, target);
          expect(first).toMatchObject({
            affectedItems: { count: 450, exact: true },
            coverage: { attemptState: 'FAILED', state: 'RECORDED' },
            entriesOmitted: { heldBack: 0, notes: 0, settings: 0 },
            groups: [{ fact: 'PRICE', items: { count: 450, exact: true }, reason: 'OWNER_ABSENT' }],
            nextItemKeyOffset: 20,
          });
          const pages = yield* Effect.forEach(Arr.range(0, 22), (page) => problemsOf(world, target, page * 20), {
            concurrency: 1,
          });
          expect(pages.flatMap(({ groups }) => groups.flatMap(({ itemKeys }) => itemKeys.map(String)))).toEqual(
            outcome.items?.findings.map(({ key }) => key),
          );
          expect(pages.at(-1)).not.toHaveProperty('nextItemKeyOffset');
        }),
      ),
    );

    suite.effect('tells new, changed, ended and unverified items apart, and a lost pass ends nothing (#1739)', () =>
      Effect.scoped(
        Effect.gen(function* verifyChanges() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* pass(world, target, { cs: '1', de: '2', en: '3', pl: '4' });
          expect(changesOf(yield* problemsOf(world, target))).toEqual({ NEW: keys('cs', 'de', 'en', 'pl') });

          // `en` is gone and nothing speaks of it; `pl` is left out because no owner confirmed it.
          yield* pass(world, target, { cs: '1', de: '2b', sk: '5' }, unconfirmedOf('pl'));
          const second = yield* problemsOf(world, target);
          expect(changesOf(second)).toEqual({
            CHANGED: keys('de'),
            ENDED: keys('en'),
            NEW: keys('sk'),
            UNCHANGED: keys('cs'),
            UNVERIFIED: keys('pl'),
          });
          expect(yield* explanationOf(world, target, 'en')).toMatchObject({ change: 'ENDED' });

          // A pass that did not judge the whole set compares nothing: what was listed is unverified, nothing ended.
          yield* stage(world, target, {
            _tag: 'NotBuilt',
            code: 'OWNER_UNAVAILABLE',
            detail: 'An owner did not answer',
            evidence: [],
            items: { findings: [], listed: [] },
            reason: 'ELIGIBLE_SET_NOT_ESTABLISHED',
          });
          const lost = yield* problemsOf(world, target);
          expect(lost.itemChanges?.comparedAttemptId).toBe(second.itemChanges?.comparedAttemptId);
          expect(changesOf(lost)).toEqual({ UNVERIFIED: keys('cs', 'de', 'pl', 'sk') });
          expect(yield* explanationOf(world, target, 'cs')).toMatchObject({ change: 'UNVERIFIED' });
          expect(yield* explanationOf(world, target, 'en')).not.toHaveProperty('change');

          // The baseline is still the last whole pass, and `pl` stays in it while nothing confirms it gone.
          const whole = { cs: '1', de: '2b', sk: '5' };
          yield* pass(world, target, whole, unconfirmedOf('pl'));
          expect(changesOf(yield* problemsOf(world, target))).toEqual({
            UNCHANGED: keys('cs', 'de', 'sk'),
            UNVERIFIED: keys('pl'),
          });
          // Listed again with what it had before, it is unchanged and not new.
          yield* pass(world, target, { ...whole, pl: '4' });
          expect(changesOf(yield* problemsOf(world, target))).toEqual({ UNCHANGED: keys('cs', 'de', 'pl', 'sk') });

          // Unverified once more, and then confirmed gone: it is ended.
          yield* pass(world, target, whole, unconfirmedOf('pl'));
          yield* pass(world, target, whole);
          expect(changesOf(yield* problemsOf(world, target))).toEqual({
            ENDED: keys('pl'),
            UNCHANGED: keys('cs', 'de', 'sk'),
          });
        }),
      ),
    );

    suite.effect('issues no file that would drop a published item nobody can confirm gone (#1724)', () =>
      Effect.scoped(
        Effect.gen(function* verifyHeldFile() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishedPass(world, target, { cs: '1', de: '1', pl: '1' });

          const held = yield* offeredPass(world, target, ['cs', 'de'], unconfirmedOf('pl'));
          expectTagged(held, 'NotStaged', {
            code: 'PUBLISHED_ITEM_NOT_VERIFIED',
            publishedRevision: 'KEPT',
            reason: 'MANDATORY_FACT_UNVERIFIABLE',
            withdrawsPublished: false,
          });
          expect(held).toMatchObject({ detail: expect.stringContaining(keyOf('pl')) });
          // The operator reads why, and nothing of the published file is reported ended.
          const seen = yield* problemsOf(world, target);
          expect(seen).toMatchObject({
            coverage: { attemptState: 'FAILED' },
            groups: [{ itemKeys: keys('pl'), reason: 'INVENTORY_DOES_NOT_COVER' }],
          });
          expect(changesOf(seen)).toEqual({ UNVERIFIED: keys('cs', 'de', 'pl') });

          // A build stopped for a missing retention rule keeps the file, and still withdraws what it confirms gone.
          const retentionGated = (findings: ItemRecords['findings']) =>
            stage(world, target, {
              _tag: 'NotBuilt',
              code: 'retention_rule_not_approved',
              detail: 'No approved Retention Rule covers these records',
              evidence: [],
              items: { findings, listed: ['cs', 'de'].map((name) => ({ digest: '1', key: keyOf(name) })) },
              reason: 'MANDATORY_FACT_UNVERIFIABLE',
            });
          expectTagged(yield* retentionGated(unconfirmedOf('pl')), 'NotStaged', { withdrawsPublished: false });
          expectTagged(yield* retentionGated([]), 'NotStaged', { withdrawsPublished: true });

          // An item an owner withdrew leaves with it: the published file cannot be kept either.
          const withdrawn = yield* offeredPass(
            world,
            target,
            ['cs'],
            [...unconfirmedOf('pl'), { key: keyOf('de'), list: 'withheld', reason: 'TENANT_EXCLUDED' }],
          );
          expectTagged(withdrawn, 'NotStaged', { withdrawsPublished: true });
          // So does one that is confirmed gone without a word, or whose address its owner no longer serves publicly.
          expectTagged(yield* offeredPass(world, target, ['cs'], unconfirmedOf('pl')), 'NotStaged', {
            withdrawsPublished: true,
          });
          expectTagged(
            yield* offeredPass(
              world,
              target,
              ['cs'],
              [
                ...unconfirmedOf('pl'),
                { detail: 'ADDRESS: NOT_PUBLIC', key: keyOf('de'), list: 'withheld', reason: 'OWNER_ABSENT' },
              ],
            ),
            'NotStaged',
            { withdrawsPublished: true },
          );
          // Offers that are all withheld withdraw the published one a confirmed reason took off.
          expectTagged(
            yield* stage(world, target, {
              _tag: 'NotBuilt',
              code: 'ALL_OFFERS_WITHHELD',
              detail: 'Every offer is kept out',
              evidence: [],
              items: {
                findings: ['cs', 'de', 'pl'].map((key) => ({
                  detail: 'ADDRESS: NOT_PUBLIC',
                  key: keyOf(key),
                  list: 'withheld' as const,
                  reason: 'OWNER_ABSENT',
                })),
                listed: [],
              },
              reason: 'ALL_OFFERS_WITHHELD',
            }),
            'NotStaged',
            { withdrawsPublished: true },
          );

          // An item that was never published is only reported, and one that is confirmed gone is ended.
          expectTagged(yield* offeredPass(world, target, ['cs', 'de', 'pl'], unconfirmedOf('sk')), 'Staged');
          expectTagged(yield* offeredPass(world, target, ['cs', 'de'], []), 'Staged');
        }),
      ),
    );

    suite.effect('a build that states no per-item record compares nothing and ends nothing (#1739)', () =>
      Effect.scoped(
        Effect.gen(function* verifyUnstatedRecord() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* pass(world, target, { cs: '1', de: '2' });
          const stated = yield* problemsOf(world, target);
          const unchanged = Effect.gen(function* verifyNothingEnded() {
            const problems = yield* problemsOf(world, target);
            expect(problems.itemChanges?.comparedAttemptId).toBe(stated.itemChanges?.comparedAttemptId);
            expect(changesOf(problems)).toEqual({ UNVERIFIED: keys('cs', 'de') });
          });

          // A built candidate and a whole-set stop, neither with the record.
          yield* stage(
            world,
            target,
            yield* builtOf([yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([])))]),
          );
          yield* unchanged;
          const { items: _, ...stop } = allWithheld(2);
          yield* stage(world, target, stop);
          yield* unchanged;

          // The next stated pass is compared with the last stated one.
          yield* pass(world, target, { cs: '1', de: '2' });
          expect(changesOf(yield* problemsOf(world, target))).toEqual({ UNCHANGED: keys('cs', 'de') });
        }),
      ),
    );

    suite.effect('no longer counts an attempt as listed item by item once its rows are removed (#1742)', () =>
      Effect.scoped(
        Effect.gen(function* verifyRemovedRows() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* stage(world, target, allWithheld(450));
          const listed = yield* problemsOf(world, target);
          expect(listed).toMatchObject({ affectedItems: { count: 450, exact: true }, coverage: { state: 'RECORDED' } });

          // As the record of a later attempt removes them; what this attempt stored about them cannot be rewritten.
          yield* world.run('DELETE FROM "channel_publication".attempt_item WHERE attempt_id = $1', [
            listed.coverage.attemptId,
          ]);
          expect(yield* problemsOf(world, target)).toMatchObject({
            affectedItems: { count: 0, exact: false },
            coverage: { state: 'PARTIAL' },
            // All but the 50 entries the stored report keeps.
            entriesOmitted: { heldBack: 400 },
          });
        }),
      ),
    );

    suite.effect(
      'answers from one attempt while a newer build is staged (#1742)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyConsistentRead() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const newerBuild = Effect.gen(function* stageNewerBuild() {
              const attempt = yield* startedAttempt(world, target);
              const built = yield* builtOf([
                yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([]))),
              ]);
              return world.inTenant(target.tenantId, (transaction) =>
                world.services(transaction).staging.stage({
                  attemptId: attempt.attemptId,
                  contextVerified: true,
                  fencingToken: attempt.fencingToken,
                  outcome: { ...built, items: { findings: [], listed: [] } },
                }),
              );
            });
            const report: BuildReport = {
              ineligible: [{ key: keyOf('cs'), reason: 'INVENTORY_DOES_NOT_COVER' }],
              missing: [],
              withoutLastmod: [],
            };
            // A candidate that is never issued, so the newer build removes its rows.
            const held = stage(world, target, {
              ...(yield* builtOf([yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([])))])),
              items: { findings: unconfirmedOf('cs'), listed: [] },
              report,
            });

            yield* held;
            const problems = yield* readWhileStaging(world, problemsOf(world, target), yield* newerBuild);
            expect(problems).toMatchObject({
              affectedItems: { count: 1, exact: true },
              groups: [{ reason: 'INVENTORY_DOES_NOT_COVER' }],
            });

            yield* held;
            const explained = yield* readWhileStaging(world, explanationOf(world, target, 'cs'), yield* newerBuild);
            expect(explained).toMatchObject({ findings: [{ reason: 'INVENTORY_DOES_NOT_COVER' }] });
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect('says what the published file lists apart from what a later candidate found (#1742)', () =>
      Effect.scoped(
        Effect.gen(function* verifyIssuance() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const issued = yield* pass(world, target, { cs: '1' });
          yield* world.inTenant(target.tenantId, (transaction) =>
            world.services(transaction).switching.issue({ revisionId: issued }),
          );
          yield* pass(world, target, { cs: '1', de: '2' });
          yield* pass(world, target, { de: '2' });
          expect(yield* explanationOf(world, target, 'de')).toMatchObject({
            change: 'UNCHANGED',
            inPublishedRevision: false,
          });
          expect(yield* explanationOf(world, target, 'cs')).toMatchObject({
            change: 'ENDED',
            inPublishedRevision: true,
          });
          // Only the record of the published attempt and of the newest one is kept.
          const [kept] = yield* world.select(
            Schema.Struct({ attempts: Schema.Number }),
            'SELECT count(DISTINCT attempt_id)::int AS attempts FROM "channel_publication".attempt_item WHERE target_id = $1',
            [target.targetId],
          );
          expect(kept?.attempts).toBe(2);
        }),
      ),
    );
  },
);
