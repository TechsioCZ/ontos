import { Effect, Exit, Fiber, Layer, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import {
  acceptanceServices,
  activeFeed,
  buildersOver,
  createSitemap,
  deactivate,
  documentPath,
  expireRunningLease,
  heldRun,
  lastFailureReason,
  locationsOf,
  makeAcceptanceWorld,
  newApplication,
  ownerInputs,
  ownerSignal,
  page,
  partPath,
  refresh,
  requestRefresh,
  scheduledRefresh,
  serve,
  sha256Of,
  siteOf,
  sitemapOf,
  stateOf,
  workerRun,
} from '../../support/acceptance-world.fixture.ts';
import type { Download, OwnerFacts } from '../../support/acceptance-world.fixture.ts';
import { offer, OUTAGE, selectionOf, uuid as selectionId } from '../../support/feed-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { homepage, product } from '../../support/sitemap-world.fixture.ts';
import { schemaProblem, schemasAvailable, validateAgainstSchema } from '../../support/sitemap-xsd.ts';
import { feedItemsOf } from '../../support/xml-wellformed.ts';
import { hasXmllint, xmllintOf } from '../../support/xmllint.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * Acceptance of #1747 for the D27 layer: the served bytes of the three feeds and the sitemap validated, the sitemap going
 * from one address to none and back and splitting into parts, and the worker stopped at each point between a build and
 * its issuance. The restore of a backup is in `restore.test.ts`. Test owners and the test-owned serving boundary; no
 * recipient's own validator is run.
 */

const red = selectionOf({ variantId: selectionId(11) });
const priced = (price: string): OwnerFacts => ({ offers: [offer(red, { price })] });

const newSitemap = Effect.fnUntraced(function* newSitemap(world: LifecycleWorld) {
  return yield* createSitemap(world, { application: yield* newApplication, host: 'obchod.cz', tenantId: yield* uuid });
});

const newFeed = Effect.fnUntraced(function* newFeed(
  world: LifecycleWorld,
  output: 'GOOGLE_MERCHANT' | 'HEUREKA' | 'ZBOZI' = 'HEUREKA',
) {
  return yield* activeFeed(world, {
    account: yield* uuid,
    application: yield* newApplication,
    output,
    sellingLegalEntityId: yield* uuid,
    tenantId: yield* uuid,
  });
});

/** The prices a served Heureka feed states. */
const pricesIn = (answer: Download) =>
  [...answer.text.matchAll(/<PRICE_VAT>(?<price>[^<]*)</gu)].map(({ groups }) => groups?.['price']);

const Digest = Schema.Struct({ digest: Schema.String });

/** The digest the database stored for the named document of the published revision. */
const publishedDigest = (world: LifecycleWorld, target: SeededTarget, name: string) =>
  world
    .select(
      Digest,
      `SELECT encode(artifact.sha256, 'hex') AS digest FROM "channel_publication".revision_artifact AS artifact
       JOIN "channel_publication".published_revision AS published
         ON published.tenant_id = artifact.tenant_id AND published.revision_id = artifact.revision_id
       WHERE published.target_id = $1 AND artifact.name = $2`,
      [target.targetId, name],
    )
    .pipe(Effect.map((rows) => rows[0]?.digest));

const issuances = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(Count, `SELECT count(*)::int AS n FROM "channel_publication".issuance WHERE target_id = $1`, [
      target.targetId,
    ])
    .pipe(Effect.map((rows) => rows[0]?.n));

const switchState = Effect.fnUntraced(function* switchState(world: LifecycleWorld, target: SeededTarget) {
  const [state] = yield* world.select(
    Schema.Struct({ issuance: Schema.String, latest: Schema.String, published: Schema.String }),
    `SELECT p.issuance_id::text AS issuance, p.revision_id::text AS published, r.id::text AS latest
       FROM "channel_publication".published_revision p
       JOIN "channel_publication".publication_revision r ON r.tenant_id = p.tenant_id AND r.target_id = p.target_id
      WHERE p.tenant_id = $1 AND p.target_id = $2 ORDER BY r.generation_sequence DESC LIMIT 1`,
    [target.tenantId, target.targetId],
  );
  return state ?? (yield* Effect.die('Expected an issued feed'));
});

it.layer(Layer.merge(acceptanceServices, standInDatabaseClock), { excludeTestServices: true })(
  'acceptance #1747: served formats and interrupted work',
  (suite) => {
    suite.effect(
      'all four formats are served well formed, bound to the stored revision and valid against the sitemap schemas',
      () =>
        Effect.scoped(
          Effect.gen(function* fourFormats() {
            const world = yield* makeAcceptanceWorld;
            const { download } = yield* serve(world);
            for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
              const target = yield* newFeed(world, output);
              expect((yield* refresh(world, target, priced('120.00'))).outcome).toBe('ISSUED');
              const served = yield* download(documentPath(target));
              expect(feedItemsOf(served.text)).toHaveLength(1);
              expect(served.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
              expect(yield* sha256Of(served.bytes)).toBe(yield* publishedDigest(world, target, 'feed.xml'));
              if (hasXmllint) {
                expect(xmllintOf(served.text)).toEqual({ ok: true, report: '' });
              }
              const again = yield* download(documentPath(target), { 'if-none-match': served.headers['etag'] ?? '' });
              expect([again.status, again.bytes.byteLength]).toEqual([304, 0]);
            }
            const sitemap = yield* newSitemap(world);
            const pages = [page(homepage, '/'), page(product(1), '/p/1?a=1&b=2')];
            expect((yield* refresh(world, sitemap, siteOf(pages))).outcome).toBe('ISSUED');
            const { index, names, parts } = yield* sitemapOf(download, sitemap);
            expect(names).toHaveLength(1);
            expect(locationsOf(parts[0]?.text ?? '')).toEqual(pages.map(({ url }) => url));
            expect(yield* sha256Of(index.bytes)).toBe(yield* publishedDigest(world, sitemap, 'sitemap.xml'));
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect.skipIf(!schemasAvailable)(
      'the served index and part are valid against the protocol schemas (NOT_RUN without xmllint or the schemas)',
      () =>
        Effect.scoped(
          Effect.gen(function* protocolSchemas() {
            expect(schemaProblem).toBe('');
            const world = yield* makeAcceptanceWorld;
            const sitemap = yield* newSitemap(world);
            yield* refresh(world, sitemap, siteOf([page(homepage, '/'), page(product(1), '/p/1?a=1&b=2')]));
            const { download } = yield* serve(world);
            const { index, parts } = yield* sitemapOf(download, sitemap);
            expect(validateAgainstSchema('siteindex', index.bytes)).toMatchObject({ ok: true });
            for (const part of parts) {
              expect(validateAgainstSchema('sitemap', part.bytes)).toMatchObject({ ok: true });
            }
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'one address, then none, then one again: no empty file, no withdrawal, the same target',
      () =>
        Effect.scoped(
          Effect.gen(function* oneNoneOne() {
            const world = yield* makeAcceptanceWorld;
            const target = yield* newSitemap(world);
            const one = siteOf([page(homepage, '/')]);
            expect((yield* refresh(world, target, one)).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const first = yield* sitemapOf(download, target);
            expect(first.parts.map(({ text }) => locationsOf(text))).toEqual([['https://obchod.cz/']]);
            const etag = first.index.headers['etag'] ?? '';

            // A traversal that stops after its first page proves nothing: nothing partial is issued.
            const two = siteOf([page(homepage, '/'), page(product(1), '/p/1')]);
            const short = yield* refresh(world, target, {
              sitemap: { ...two.sitemap, inventoryTraversal: 'incomplete-after-first', pageSize: 1 },
            });
            expect(short.outcome).not.toBe('ISSUED');
            expect(yield* issuances(world, target)).toBe(1);

            const none = yield* refresh(world, target, siteOf([]));
            expect(none.outcome).toBe('NOT_STAGED');
            const empty = yield* download(documentPath(target), { 'if-none-match': etag });
            expect([empty.status, empty.headers['cache-control']]).toEqual([503, 'no-store']);
            expect(empty.text).not.toContain('<urlset');
            expect((yield* download(partPath(target, first.names[0] ?? ''))).status).toBe(503);
            expect(yield* issuances(world, target)).toBe(1);
            expect((yield* stateOf(world, target)).activationEpoch).toBe(1);

            expect((yield* refresh(world, target, one)).outcome).toBe('ISSUED');
            const back = yield* sitemapOf(download, target);
            expect(back.parts.map(({ text }) => locationsOf(text))).toEqual([['https://obchod.cz/']]);
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'a split sitemap serves every address once through its parts, and an index never leads to later bytes',
      () =>
        Effect.scoped(
          Effect.gen(function* splitParts() {
            const world = yield* makeAcceptanceWorld;
            const target = yield* newSitemap(world);
            const pages = [
              page(homepage, '/'),
              ...Array.from({ length: 50_000 }, (_unused, index) => page(product(index), `/p/${String(index)}`)),
            ];
            expect((yield* refresh(world, target, siteOf(pages))).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const whole = yield* sitemapOf(download, target);
            expect(whole.parts.map(({ status }) => status)).toEqual([200, 200]);
            const listed = whole.parts.map(({ text }) => locationsOf(text));
            expect(listed.map(({ length }) => length).toSorted(Order.Number)).toEqual([1, 50_000]);
            expect(new Set(listed.flat()).size).toBe(50_001);

            // The next revision has other part names: the old index's parts never answer with the new bytes.
            expect((yield* refresh(world, target, siteOf(pages.slice(0, 2)))).outcome).toBe('ISSUED');
            for (const name of whole.names) {
              expect((yield* download(partPath(target, name))).status).toBe(404);
            }
            const next = yield* sitemapOf(download, target);
            expect(next.names.filter((name) => whole.names.includes(name))).toEqual([]);
            expect(next.parts.flatMap(({ text }) => locationsOf(text))).toHaveLength(2);
          }),
        ),
      { timeout: 600_000 },
    );

    suite.effect(
      'a worker lost before completion, before the switch or after it leaves one valid output and one issuance',
      () =>
        Effect.scoped(
          Effect.gen(function* crashPoints() {
            const world = yield* makeAcceptanceWorld;
            const { download } = yield* serve(world);
            // Before completion: the process ends while the attempt is running.
            const first = yield* newFeed(world);
            const lost = yield* heldRun(world, first, priced('120.00'));
            yield* Fiber.interrupt(lost.fiber);
            expect((yield* download(documentPath(first))).status).toBe(503);
            yield* expireRunningLease(world, first);
            const again = yield* workerRun(world, first, buildersOver(world, ownerInputs(priced('120.00'))));
            expect(again.outcome).toBe('ISSUED');
            expect(yield* issuances(world, first)).toBe(1);

            // Before the switch: the candidate is stored and the issuance Action never takes effect.
            const second = yield* newFeed(world);
            yield* refresh(world, second, priced('120.00'));
            yield* requestRefresh(world, second);
            const builders = buildersOver(world, ownerInputs(priced('130.00')));
            const original = yield* switchState(world, second);
            const missed = yield* workerRun(world, second, builders, {
              actions: { unanswered: 'ISSUE_NOT_TAKEN' },
            }).pipe(Effect.flip);
            expect(missed).toMatchObject({ failure: 'TimeoutError', refused: false });
            const staged = yield* switchState(world, second);
            expect(staged.latest).not.toBe(original.latest);
            expect(staged).toMatchObject({ issuance: original.issuance, published: original.published });
            expect(pricesIn(yield* download(documentPath(second)))).toEqual(['120.00']);
            yield* workerRun(world, second, builders);
            expect(pricesIn(yield* download(documentPath(second)))).toEqual(['130.00']);
            expect(yield* issuances(world, second)).toBe(2);

            // After the switch: the issuance took effect and its answer was lost.
            yield* requestRefresh(world, second);
            const newer = buildersOver(world, ownerInputs(priced('140.00')));
            const unheard = yield* workerRun(world, second, newer, {
              actions: { unanswered: 'ISSUE_ANSWER_LOST' },
            }).pipe(Effect.exit);
            expect(Exit.isFailure(unheard)).toBe(true);
            expect(pricesIn(yield* download(documentPath(second)))).toEqual(['140.00']);
            const committed = yield* switchState(world, second);
            expect(committed.published).toBe(committed.latest);
            const redelivered = yield* workerRun(world, second, newer);
            expect(yield* switchState(world, second)).toEqual(committed);
            expect(redelivered.outcome).toBe('NOTHING_REQUESTED');
            expect(yield* issuances(world, second)).toBe(3);

            // The withdrawal commits and its answer is lost: the caller is left with a failure only.
            const served = yield* download(documentPath(second));
            expect(served.status).toBe(200);
            const lostAnswer = yield* deactivate(world, second).pipe(
              Effect.andThen(Effect.die('the answer of the withdrawal was lost')),
              Effect.exit,
            );
            expect(Exit.isFailure(lostAnswer)).toBe(true);
            // Before anything asks again, the served path already answers gone, to the old validator too.
            const gone = yield* download(documentPath(second), { 'if-none-match': served.headers['etag'] ?? '' });
            expect([gone.status, gone.headers['cache-control']]).toEqual([404, 'no-store']);
            // Asked again it answers what happened, and neither that nor a redelivery restores anything.
            expect((yield* deactivate(world, second)).outcome).toBe('ALREADY_WITHDRAWN');
            expect((yield* workerRun(world, second, newer)).outcome).not.toBe('ISSUED');
            expect((yield* download(documentPath(second))).status).toBe(404);
            expect(yield* issuances(world, second)).toBe(3);
          }),
        ),
      { timeout: 180_000 },
    );

    suite.effect(
      'a builder that crashes leaves no half file',
      () =>
        Effect.scoped(
          Effect.gen(function* builderCrash() {
            const world = yield* makeAcceptanceWorld;
            const target = yield* newFeed(world);
            yield* refresh(world, target, priced('120.00'));
            const { download } = yield* serve(world);
            yield* requestRefresh(world, target);
            const crashing = Layer.succeed(OutputBuilders, { build: () => Effect.die('the builder crashed') });
            const crashed = yield* workerRun(world, target, crashing).pipe(Effect.exit);
            expect(Exit.isSuccess(crashed) && crashed.value.outcome === 'ISSUED').toBe(false);
            // The test owners state no bound for their evidence, so after a failed build nothing may go on unchecked.
            const after = yield* download(documentPath(target));
            expect([after.status, after.headers['cache-control']]).toEqual([503, 'no-store']);
            expect(yield* issuances(world, target)).toBe(1);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'an outage of the price owner after an invalidation keeps nothing served',
      () =>
        Effect.scoped(
          Effect.gen(function* outageAfterInvalidation() {
            const world = yield* makeAcceptanceWorld;
            const application = yield* newApplication;
            const target = yield* activeFeed(world, {
              account: yield* uuid,
              application,
              output: 'HEUREKA',
              sellingLegalEntityId: yield* uuid,
              tenantId: yield* uuid,
            });
            yield* refresh(world, target, priced('120.00'));
            const { download } = yield* serve(world);
            const before = yield* download(documentPath(target));
            expect(before.status).toBe(200);
            yield* ownerSignal(world, target.tenantId, {
              owner: 'PRICING',
              reason: 'REVOCATION',
              storefrontApplicationId: application.storefrontApplicationId,
            });
            const outage = yield* refresh(world, target, { offers: [offer(red, { price: OUTAGE })] });
            expect(outage.outcome).not.toBe('ISSUED');
            expect(yield* lastFailureReason(world, target)).toBe('MANDATORY_FACT_UNVERIFIABLE');
            const after = yield* download(documentPath(target), { 'if-none-match': before.headers['etag'] ?? '' });
            expect([after.status, after.headers['cache-control']]).toEqual([503, 'no-store']);
            expect(yield* issuances(world, target)).toBe(1);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a change nobody signalled is picked up by the scheduled rebuild, also one language address turned ineligible',
      () =>
        Effect.scoped(
          Effect.gen(function* lostSignal() {
            const world = yield* makeAcceptanceWorld;
            const { download } = yield* serve(world);
            const feed = yield* newFeed(world);
            yield* refresh(world, feed, priced('120.00'));
            const stale = yield* download(documentPath(feed));
            // No signal: the old price stays served until something rebuilds. This is the limit of a lost signal.
            expect((yield* download(documentPath(feed))).bytes).toEqual(stale.bytes);
            expect((yield* scheduledRefresh(world, feed)).result.outcome).toBe('ADMITTED');
            yield* workerRun(world, feed, buildersOver(world, ownerInputs(priced('125.00'))));
            expect((yield* download(documentPath(feed))).text).toContain('<PRICE_VAT>125.00</PRICE_VAT>');

            const sitemap = yield* newSitemap(world);
            const czech = [page(homepage, '/'), page(product(1), '/p/1')];
            const english = [page(homepage, '/en/', 'en'), page(product(1), '/en/p/1', 'en')];
            yield* refresh(world, sitemap, siteOf([...czech, ...english], ['cs', 'en']));
            const both = yield* sitemapOf(download, sitemap);
            expect(both.parts.flatMap(({ text }) => locationsOf(text)).toSorted(Order.String)).toEqual(
              [...czech, ...english].map(({ url }) => url).toSorted(Order.String),
            );
            expect(yield* issuances(world, sitemap)).toBe(1);
            // One English address may no longer be disclosed and the signal of it was lost: the language stays.
            const [home] = english;
            const remaining = [...czech, ...(home === undefined ? [] : [home])];
            const narrowed = siteOf(remaining, ['cs', 'en']);
            const facts = { sitemap: { ...narrowed.sitemap, inventory: [...czech, ...english] } };
            expect((yield* refresh(world, sitemap, facts)).outcome).toBe('ISSUED');
            const later = yield* sitemapOf(download, sitemap);
            expect(later.parts.flatMap(({ text }) => locationsOf(text)).toSorted(Order.String)).toEqual(
              remaining.map(({ url }) => url).toSorted(Order.String),
            );
            // Then the whole language leaves the site: the same target drops every English address.
            expect((yield* refresh(world, sitemap, siteOf(czech))).outcome).toBe('ISSUED');
            const czechOnly = yield* sitemapOf(download, sitemap);
            expect(czechOnly.parts.flatMap(({ text }) => locationsOf(text)).toSorted(Order.String)).toEqual(
              czech.map(({ url }) => url).toSorted(Order.String),
            );
          }),
        ),
      { timeout: 120_000 },
    );
  },
);
