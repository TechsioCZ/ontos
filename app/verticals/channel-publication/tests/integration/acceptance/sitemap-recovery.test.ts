import type { PublishedContentRequest } from '@app/content-contracts/published-content';
import { PublishedContentResponseSchema } from '@app/content-contracts/published-content';
import { targetOfContext } from '@app/content-contracts/scope';
import { Effect, Layer, Option, Order, Predicate, Result, Schema } from 'effect';
import type { DateTime } from 'effect';
import { expect, it } from 'effect-rstest';

import { ApplicationRefSchema } from '../../../src/domain/context.ts';
import type { ApplicationRef } from '../../../src/domain/context.ts';
import { decodeSetCursor } from '../../../src/owners/content/cursor.ts';
import { translateSetFailure } from '../../../src/owners/content/published-content-set.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import { contentOwnerPortsWith } from '../../../src/owners/content/ports.ts';
import { ContentSelectionPort } from '../../../src/ports/content-selection.ts';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import { SiteScopesPort } from '../../../src/ports/site-scopes.ts';
import { intakeChangeSignals } from '../../../src/refresh/signals.ts';
import { delivery as buildDelivery } from '../../support/owner-call-counts.fixture.ts';
import {
  acceptanceServices,
  buildersOver,
  createSitemap,
  documentPath,
  lastFailureReason,
  locationsOf,
  makeAcceptanceWorld,
  newApplication,
  ownerInputs,
  page,
  partPath,
  refresh,
  requestRefresh,
  serve,
  sitemapOf,
  siteOf,
  workerRun,
} from '../../support/acceptance-world.fixture.ts';
import { midPage, publishedUse } from '../../support/content-owner.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { testEvidence, testOwnerPorts } from '../../support/owner-ports.fixture.ts';
import { instantIn } from '../../support/real-time.fixture.ts';
import { admit, databaseOf, ownersConfirming } from '../../support/refresh-world.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import {
  contentPage,
  homepage,
  keyOf,
  language,
  product,
  sitemapWorldPorts,
} from '../../support/sitemap-world.fixture.ts';
import type { SitemapWorld, WorldAddress } from '../../support/sitemap-world.fixture.ts';
import { systemActionsOf } from '../../support/system-actions.fixture.ts';

/*
 * Acceptance of #1746 and #1747 for the D27 layer, on the served sitemap: two languages of one site, addresses that
 * return after the system withdrew the sitemap, recovery of a Content reading that was lost between its pages, and an
 * inventory that changes while it is traversed. Real PostgreSQL, worker and socket; every owner is a test one, and the
 * Content answers are decoded by Content's own schemas and translated by the D27 translation, so none of it is an
 * integrated PASS.
 */

const S = '"channel_publication"';

const newSitemap = Effect.fnUntraced(function* newSitemap(world: LifecycleWorld) {
  return yield* createSitemap(world, { application: yield* newApplication, host: 'obchod.cz', tenantId: yield* uuid });
});

const listedIn = Effect.fnUntraced(function* listedIn(download: Parameters<typeof sitemapOf>[0], target: SeededTarget) {
  const { parts } = yield* sitemapOf(download, target);
  return parts.flatMap(({ text }) => locationsOf(text)).toSorted(Order.String);
});

const urlsOf = (pages: readonly WorldAddress[]) => pages.map(({ url }) => url).toSorted(Order.String);

const issuances = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(Count, `SELECT count(*)::int AS n FROM ${S}.issuance WHERE target_id = $1`, [target.targetId])
    .pipe(Effect.map((rows) => rows[0]?.n));

const Intent = Schema.Struct({ intent_state: Schema.String, published: Schema.Int });

const lifecycleOf = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(
      Intent,
      `SELECT intent_state,
         (SELECT count(*)::int FROM ${S}.published_revision AS p WHERE p.target_id = t.id) AS published
       FROM ${S}.publication_target AS t WHERE t.id = $1`,
      [target.targetId],
    )
    .pipe(Effect.map(([row]) => row));

/** One build of the sitemap asked for and run now with the given owners of its inputs. */
const rebuild = Effect.fnUntraced(function* rebuild(
  world: LifecycleWorld,
  target: SeededTarget,
  inputs: Parameters<typeof buildersOver>[1],
) {
  yield* requestRefresh(world, target);
  return yield* workerRun(world, target, buildersOver(world, inputs));
});

/** A change signal of Content about one application, observed at a stated past moment. */
const applicationChanged = (application: ApplicationRef, position: string, observedAt: DateTime.Utc) => ({
  observedAt,
  owner: 'CONTENT' as const,
  position: OpaqueCursorSchema.make(position),
  scope: { _tag: 'ChangedApplication' as const, application },
});

/** Takes in a Content change signal that reaches D27 only long after the change it reports. */
const takeInLateSignal = Effect.fnUntraced(function* takeInLateSignal(world: LifecycleWorld, tenantId: string) {
  const observedAt = yield* instantIn(-3600);
  const changes = testOwnerPorts({
    changes: {
      changesSince: (read) =>
        Effect.succeed({
          _tag: 'Usable' as const,
          evidence: testEvidence('CONTENT'),
          value: {
            resume: OpaqueCursorSchema.make(`${read.scope}-end`),
            signals:
              read.owner === 'CONTENT' && read.scope === 'STOREFRONT'
                ? [applicationChanged(read.application, 'change-late', observedAt)]
                : [],
          },
        }),
    },
  });
  yield* intakeChangeSignals(tenantId).pipe(
    Effect.provide(Layer.mergeAll(changes, databaseOf(world), systemActionsOf(world))),
  );
});

/** The same address on the site's other approved host. */
const onSlovakHost = (address: WorldAddress): WorldAddress => ({
  ...address,
  url: address.url.replace('obchod.cz', 'obchod.sk'),
});

/** An address owner's inventory of these pages, answered in pages of three. */
const factsOf = (pages: readonly WorldAddress[]) => ({ sitemap: { ...siteOf(pages).sitemap, pageSize: 3 } });

/** Run the production point reader over Content answers for the pinned page, varying only the reply. */
const contentOwner = (published: ReadonlySet<string>, asked: PublishedContentRequest[], crossed = false) =>
  contentOwnerPortsWith({
    changes: () => Effect.die('Unexpected changes read'),
    published: (request) =>
      Effect.gen(function* publishedRead() {
        asked.push(request);
        const contentRef = request.expectedContentRef;
        const pageAnswer = publishedUse(1, request.language);
        if (contentRef === undefined) {
          return yield* Effect.die('Expected a pinned page');
        }
        const { tenantId } = contentRef;
        const variantRef = { ...pageAnswer.variantRef, tenantId };
        return yield* Schema.decodeUnknownEffect(PublishedContentResponseSchema)(
          published.has(contentRef.resourceId)
            ? {
                ...pageAnswer,
                contentRef,
                matchedTarget: crossed ? { kind: 'TENANT' } : targetOfContext(request.context),
                revisionRef: { ...pageAnswer.revisionRef, tenantId },
                use: request.use,
                variantRef,
              }
            : { changePosition: 7, contentRef, outcome: 'SELECTED_NOT_PUBLISHED', variantRef },
        ).pipe(Effect.orDie);
      }),
    set: () => Effect.die('The test supplies the set separately'),
  });

/** The published Content set in two pages, the first of them empty and not the last. */
const contentSetInTwoPages = (routes: NonNullable<SitemapWorld['content']>, pages: (string | undefined)[]) =>
  Layer.succeed(ContentSelectionPort, {
    publishedContent: (_application, _channel, cursor) => {
      pages.push(cursor);
      const evidence = testEvidence('CONTENT');
      return Effect.succeed(
        cursor === undefined
          ? { _tag: 'MorePages' as const, evidence, items: [], next: OpaqueCursorSchema.make('second') }
          : {
              _tag: 'FinalPage' as const,
              completeness: { _tag: 'SetComplete' as const, evidence },
              evidence,
              items: routes.map(({ language: tag, route }) => ({ language: language(tag), route })),
            },
      );
    },
  });

/**
 * The published Content set one entry to a page. `added` is selected between the first and the second page: the owner
 * then refuses to continue the cursor of the old selection, and the D27 translation reads that refusal.
 */
const contentSetChangedWhilePaged = (
  application: Effect.Success<typeof newApplication>,
  entries: NonNullable<SitemapWorld['content']>,
  added: NonNullable<SitemapWorld['content']>[number],
) => {
  let selected = entries;
  return Layer.succeed(ContentSelectionPort, {
    publishedContent: (_application, _channel, cursor) =>
      Effect.gen(function* publishedSetPage() {
        if (cursor !== undefined && !selected.includes(added)) {
          selected = [...selected, added];
          const ref = yield* Schema.decodeUnknownEffect(ApplicationRefSchema)(application).pipe(Effect.orDie);
          const state = Result.getOrThrow(decodeSetCursor(undefined, ref, 'B2C'));
          // The request continued Content's own cursor, so its refusal is one of a cursor.
          const { nextCursor } = midPage([], 1);
          return translateSetFailure({
            now: yield* instantIn(0),
            state: nextCursor === undefined ? state : { ...state, inner: nextCursor },
            status: 422,
          });
        }
        const at = cursor === undefined ? 0 : Number(cursor);
        const evidence = testEvidence('CONTENT');
        const items = selected
          .slice(at, at + 1)
          .map(({ language: tag, route }) => ({ language: language(tag), route }));
        return at + 1 < selected.length
          ? { _tag: 'MorePages' as const, evidence, items, next: OpaqueCursorSchema.make(String(at + 1)) }
          : { _tag: 'FinalPage' as const, completeness: { _tag: 'SetComplete' as const, evidence }, evidence, items };
      }),
  });
};

/** An address owner whose inventory changes after it answered the first page: later questions see the new one. */
const editedWhileTraversed = Effect.fnUntraced(function* editedWhileTraversed(
  before: SitemapWorld,
  after: SitemapWorld,
) {
  const [old, edited] = yield* Effect.all(
    [
      SiteScopesPort.pipe(Effect.provide(sitemapWorldPorts(before))),
      SiteScopesPort.pipe(Effect.provide(sitemapWorldPorts(after))),
    ],
    { concurrency: 1 },
  );
  return Layer.succeed(SiteScopesPort, {
    ...edited,
    addressInventory: (application, scope, cursor) =>
      (cursor === undefined ? old : edited).addressInventory(application, scope, cursor),
  });
});

it.layer(acceptanceServices, { excludeTestServices: true })(
  'acceptance #1746 and #1747: served sitemap languages, returning addresses and lost reading',
  (suite) => {
    suite.effect(
      'two languages of one site share one target and revision, and each address is permitted on its own',
      () =>
        Effect.scoped(
          Effect.gen(function* twoLanguages() {
            const world = yield* makeAcceptanceWorld;
            const target = yield* newSitemap(world);
            const czech = [page(homepage, '/'), page(product(1), '/p/1')];
            const german = [page(homepage, '/de/', 'de'), page(product(1), '/de/p/1', 'de')];
            const [germanHome] = german;
            const permitted = [...czech, ...(germanHome === undefined ? [] : [germanHome])];
            const facts = {
              sitemap: {
                ...siteOf([...czech, ...german], ['cs', 'de']).sitemap,
                disclosed: new Set(permitted.map((allowed) => keyOf(allowed.route, allowed.language))),
              },
            };
            expect((yield* refresh(world, target, facts)).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            // The German address of the product is kept out while its Czech address and the German homepage are listed.
            expect(yield* listedIn(download, target)).toEqual(urlsOf(permitted));
            expect(yield* issuances(world, target)).toBe(1);
            expect((yield* lifecycleOf(world, target))?.published).toBe(1);
            const [targets] = yield* world.select(
              Count,
              `SELECT count(*)::int AS n FROM ${S}.publication_target WHERE tenant_id = $1`,
              [target.tenantId],
            );
            expect(targets?.n).toBe(1);
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'addresses that return after the system withdrew the sitemap are not published by returning',
      () =>
        Effect.scoped(
          Effect.gen(function* returningAfterWithdrawal() {
            const world = yield* makeAcceptanceWorld;
            const target = yield* newSitemap(world);
            const facts = siteOf([page(homepage, '/'), page(product(1), '/p/1')]);
            expect((yield* refresh(world, target, facts)).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const first = yield* sitemapOf(download, target);
            expect(first.index.status).toBe(200);

            yield* requestRefresh(world, target);
            yield* workerRun(world, target, buildersOver(world, ownerInputs(facts)), {
              owners: ownersConfirming(() => 'APPLICATION_RETIRED'),
            });
            expect(yield* lifecycleOf(world, target)).toEqual({ intent_state: 'WITHDRAWN', published: 0 });
            expect((yield* download(documentPath(target))).status).toBe(404);

            // The owners confirm the application again and state the very same addresses.
            const again = yield* refresh(world, target, facts);
            expect(again.outcome).not.toBe('ISSUED');
            expect((yield* admit(world, target)).result.outcome).toBe('NOT_ACTIVE');
            expect(yield* lifecycleOf(world, target)).toEqual({ intent_state: 'WITHDRAWN', published: 0 });
            expect(yield* issuances(world, target)).toBe(1);
            expect((yield* download(documentPath(target))).status).toBe(404);
            for (const name of first.names) {
              expect((yield* download(partPath(target, name))).status).toBe(404);
            }
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a language moved to another approved host with no signal leaves the old host and appears on the new one (#1747)',
      () =>
        Effect.scoped(
          Effect.gen(function* movedLanguage() {
            const world = yield* makeAcceptanceWorld;
            const application = yield* newApplication;
            const tenantId = yield* uuid;
            const czech = yield* createSitemap(world, { application, host: 'obchod.cz', tenantId });
            const slovak = yield* createSitemap(world, { application, host: 'obchod.sk', tenantId });
            const slovakParts = 'https://obchod.sk/';
            const german = page(homepage, '/de/', 'de');
            const slovakHome = onSlovakHost(page(homepage, '/', 'sk'));
            const czechPages = [page(homepage, '/cs/', 'cs'), page(product(1), '/p/1', 'cs')];
            const moved = czechPages.map(onSlovakHost);
            // The address owner lists each host's own pages, so each sitemap's build reads the inventory of its host.
            const inputsOf = (
              hosts: { readonly cz: readonly string[]; readonly sk: readonly string[] },
              pages: typeof czechPages,
              partBase: string,
            ) => {
              const scopes = [
                { host: 'obchod.cz', languages: hosts.cz, pathPrefix: '/' },
                { host: 'obchod.sk', languages: hosts.sk, pathPrefix: '/' },
              ];
              return ownerInputs({ partBase, sitemap: { ...siteOf(pages).sitemap, scopes } });
            };
            const buildBoth = Effect.fnUntraced(function* buildBoth(hosts: {
              readonly cz: { readonly languages: readonly string[]; readonly pages: typeof czechPages };
              readonly sk: { readonly languages: readonly string[]; readonly pages: typeof czechPages };
            }) {
              const languages = { cz: hosts.cz.languages, sk: hosts.sk.languages };
              const czechInputs = inputsOf(languages, hosts.cz.pages, 'https://obchod.cz/');
              const slovakInputs = inputsOf(languages, hosts.sk.pages, slovakParts);
              expect((yield* rebuild(world, czech, czechInputs)).outcome).toBe('ISSUED');
              expect((yield* rebuild(world, slovak, slovakInputs)).outcome).toBe('ISSUED');
            });

            yield* buildBoth({
              cz: { languages: ['cs', 'de'], pages: [...czechPages, german] },
              sk: { languages: ['sk'], pages: [slovakHome] },
            });
            const { download } = yield* serve(world);
            expect(yield* listedIn(download, czech)).toEqual(urlsOf([...czechPages, german]));
            expect(yield* listedIn(download, slovak)).toEqual(urlsOf([slovakHome]));
            const held = (yield* download(documentPath(czech))).headers['etag'] ?? '';

            // Czech moves to the Slovak host and no owner signals it: the next build of each sitemap reads the site again.
            yield* buildBoth({
              cz: { languages: ['de'], pages: [german] },
              sk: { languages: ['cs', 'sk'], pages: [...moved, slovakHome] },
            });
            expect(yield* listedIn(download, czech)).toEqual(urlsOf([german]));
            expect(yield* listedIn(download, slovak)).toEqual(urlsOf([...moved, slovakHome]));
            expect((yield* download(documentPath(czech), { 'if-none-match': held })).status).toBe(200);

            // A signal about the move arrives only now. The rebuild it brings forward restores nothing on the old host.
            yield* takeInLateSignal(world, tenantId);
            const languages = { cz: ['de'], sk: ['cs', 'sk'] };
            for (const { pages, partBase, target } of [
              { pages: [german], partBase: 'https://obchod.cz/', target: czech },
              { pages: [...moved, slovakHome], partBase: slovakParts, target: slovak },
            ]) {
              expect((yield* admit(world, target)).result.outcome).toBe('ADMITTED');
              yield* workerRun(world, target, buildersOver(world, inputsOf(languages, pages, partBase)));
            }
            expect(yield* listedIn(download, czech)).toEqual(urlsOf([german]));
            expect(yield* listedIn(download, slovak)).toEqual(urlsOf([...moved, slovakHome]));
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a page once absent for its expected Content is read again after a lost and repeated change reading',
      () =>
        Effect.scoped(
          Effect.gen(function* contentRecovery() {
            const world = yield* makeAcceptanceWorld;
            const application = yield* newApplication;
            const tenantId = yield* uuid;
            const target = yield* createSitemap(world, { application, host: 'obchod.cz', tenantId });
            const scope = {
              _tag: 'StorefrontContentScope' as const,
              channel: 'B2C' as const,
              storefrontAppId: application.storefrontAppId,
            };
            const terms = contentPage(7, 'terms', scope);
            const privacy = contentPage(8, 'privacy', scope);
            const pages = [page(homepage, '/'), page(terms, '/obchodni-podminky'), page(privacy, '/soukromi')];
            const content = [
              { language: 'cs', route: terms },
              { language: 'cs', route: privacy },
            ];
            const published = new Set([Predicate.isTagged(privacy, 'ContentRoute') ? privacy.contentId : '']);
            const asked: PublishedContentRequest[] = [];
            const setPages: (string | undefined)[] = [];
            const inputsFor = (crossed: boolean) =>
              Layer.mergeAll(
                ownerInputs(siteOf(pages)),
                contentOwner(published, asked, crossed),
                contentSetInTwoPages(content, setPages),
              );
            const inputs = inputsFor(false);
            const authority = Option.some({ _tag: 'Delivery' as const, context: { ...buildDelivery, tenantId } });
            const expectedRefs = () => asked.map((request) => request.expectedContentRef?.resourceId ?? '');

            const build = (crossed: boolean) =>
              rebuild(world, target, inputsFor(crossed)).pipe(Effect.provideService(OwnerReadAuthority, authority));
            expect(yield* build(true)).toMatchObject({ outcome: 'NOT_STAGED', reason: 'MANDATORY_FACT_UNVERIFIABLE' });
            expect(yield* issuances(world, target)).toBe(0);
            asked.length = 0;
            setPages.length = 0;
            expect((yield* build(false)).outcome).toBe('ISSUED');
            // The empty page is followed, both uses are asked with their expected Content, and the absent one is left
            // out without stopping the Storefront context.
            expect(setPages).toContain('second');
            expect(new Set(expectedRefs()).size).toBe(2);
            const { download } = yield* serve(world);
            const home = pages.filter(({ route }) => route !== terms);
            expect(yield* listedIn(download, target)).toEqual(urlsOf(home));

            // Content publishes the page. Its change is read, and the process is lost before the reading is applied.
            published.add(Predicate.isTagged(terms, 'ContentRoute') ? terms.contentId : '');
            const observedAt = yield* instantIn(-3600);
            const reading: (string | undefined)[] = [];
            const changes = testOwnerPorts({
              changes: {
                changesSince: (read, position) => {
                  const evidence = testEvidence('CONTENT');
                  if (read.owner !== 'CONTENT' || read.scope !== 'STOREFRONT') {
                    const resume = OpaqueCursorSchema.make(`${read.scope}-end`);
                    return Effect.succeed({ _tag: 'Usable' as const, evidence, value: { resume, signals: [] } });
                  }
                  reading.push(position);
                  const signal = applicationChanged(read.application, 'change-1', observedAt);
                  return Effect.succeed({
                    _tag: 'Usable' as const,
                    evidence,
                    value:
                      position === undefined
                        ? { next: OpaqueCursorSchema.make('page-2'), signals: [] }
                        : { resume: OpaqueCursorSchema.make('end'), signals: [signal] },
                  });
                },
              },
            });
            const takeIn = intakeChangeSignals(tenantId).pipe(
              Effect.provide(Layer.mergeAll(changes, databaseOf(world), systemActionsOf(world))),
            );
            yield* world.run(
              `CREATE FUNCTION ${S}.lose_the_reading() RETURNS trigger LANGUAGE plpgsql
               AS $$ BEGIN RAISE EXCEPTION 'lost before the reading was applied'; END $$`,
            );
            yield* world.run(
              `CREATE TRIGGER lose_the_reading BEFORE INSERT ON ${S}.change_signal
               FOR EACH ROW EXECUTE FUNCTION ${S}.lose_the_reading()`,
            );
            yield* takeIn;
            expect((yield* admit(world, target)).result.outcome).toBe('NOT_DUE');
            expect(yield* listedIn(download, target)).toEqual(urlsOf(home));

            yield* world.run(`DROP TRIGGER lose_the_reading ON ${S}.change_signal`);
            yield* takeIn;
            expect(reading).toEqual([undefined, 'page-2', 'page-2']);
            expect((yield* admit(world, target)).result.outcome).toBe('ADMITTED');
            asked.length = 0;
            const retried = yield* workerRun(world, target, buildersOver(world, inputs)).pipe(
              Effect.provideService(OwnerReadAuthority, authority),
            );
            expect(retried.outcome).toBe('ISSUED');
            // Every use is read again, the one that was absent before included, and only then is the page listed.
            expect(new Set(expectedRefs()).size).toBe(2);
            expect(yield* listedIn(download, target)).toEqual(urlsOf(pages));
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a selection changed between two pages of the Content set issues nothing from the old basis, and the next pass lists the new use and language (#1739)',
      () =>
        Effect.scoped(
          Effect.gen(function* selectionChangedWhilePaged() {
            const world = yield* makeAcceptanceWorld;
            const application = yield* newApplication;
            const target = yield* createSitemap(world, { application, host: 'obchod.cz', tenantId: yield* uuid });
            const terms = contentPage(7, 'terms');
            const privacy = contentPage(8, 'privacy');
            const delivery = contentPage(9, 'delivery');
            const listed = [
              page(homepage, '/'),
              page(homepage, '/de/', 'de'),
              page(terms, '/obchodni-podminky'),
              page(privacy, '/soukromi'),
            ];
            const added = page(delivery, '/de/lieferung', 'de');
            const site = siteOf([...listed, added], ['cs', 'de']);
            const content = [
              { language: 'cs', route: terms },
              { language: 'cs', route: privacy },
            ];
            const owners = (set: Layer.Layer<ContentSelectionPort>) => Layer.merge(ownerInputs(site), set);
            const unchanged = contentSetChangedWhilePaged(application, content, content[0] ?? added);
            expect((yield* rebuild(world, target, owners(unchanged))).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const before = yield* listedIn(download, target);
            // Its address exists already; no use of it is selected yet, so it is not listed.
            expect(before).toEqual(urlsOf(listed));

            const changing = owners(
              contentSetChangedWhilePaged(application, content, { language: 'de', route: delivery }),
            );
            expect((yield* rebuild(world, target, changing)).outcome).toBe('NOT_STAGED');
            expect(yield* lastFailureReason(world, target)).toBe('MANDATORY_FACT_UNVERIFIABLE:EVIDENCE_MISSING');
            expect(yield* issuances(world, target)).toBe(1);

            expect((yield* rebuild(world, target, changing)).outcome).toBe('ISSUED');
            expect(yield* listedIn(download, target)).toEqual(urlsOf([...listed, added]));
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'an inventory edited between its pages lists no old address, and a late signal restores none',
      () =>
        Effect.scoped(
          Effect.gen(function* editedInventory() {
            const world = yield* makeAcceptanceWorld;
            const application = yield* newApplication;
            const tenantId = yield* uuid;
            const target = yield* createSitemap(world, { application, host: 'obchod.cz', tenantId });
            const other = yield* newSitemap(world);
            const home = page(homepage, '/');
            const old = [home, page(product(1), '/p/1'), page(product(4), '/p/4'), page(product(2), '/p/2')];
            // A renamed address is a later revision of the owner's assignment.
            const renamed = { ...page(product(1), '/p/1-new'), revision: 2 };
            const current = [home, renamed, page(product(5), '/p/5'), page(product(3), '/p/3')];
            // Every page of either inventory is disclosed, so only its address decides whether it is listed.
            const disclosed = new Set([...old, ...current].map((entry) => keyOf(entry.route, entry.language)));
            const before = { ...factsOf(old).sitemap, disclosed };
            const after = { ...factsOf(current).sitemap, disclosed };

            expect((yield* refresh(world, target, { sitemap: before })).outcome).toBe('ISSUED');
            expect((yield* refresh(world, other, siteOf([home]))).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            expect(yield* listedIn(download, target)).toEqual(urlsOf(old));
            const otherBefore = yield* download(documentPath(other));

            // The owner sees the edit and will not state the set complete: nothing is issued from the mixed pages.
            const unproven = yield* editedWhileTraversed(before, {
              ...after,
              inventoryCompleteness: 'not-established',
            });
            const mixed = Layer.merge(ownerInputs({ sitemap: after }), unproven);
            expect((yield* rebuild(world, target, mixed)).outcome).toBe('NOT_STAGED');
            expect(yield* lastFailureReason(world, target)).toBe(
              'ELIGIBLE_SET_NOT_ESTABLISHED:INVENTORY_NOT_ESTABLISHED',
            );
            expect(yield* issuances(world, target)).toBe(1);

            // The owner does not notice the edit: the addresses of the first page are asked again one by one, so the
            // renamed page is listed under its current address and the removed one is not listed.
            const unnoticed = yield* editedWhileTraversed(before, after);
            expect(
              (yield* rebuild(world, target, Layer.merge(ownerInputs({ sitemap: after }), unnoticed))).outcome,
            ).toBe('ISSUED');
            const listed = [home, renamed, page(product(3), '/p/3')];
            expect(yield* listedIn(download, target)).toEqual(urlsOf(listed));

            // A signal about the earlier change arrives only now. It brings a rebuild forward and restores nothing.
            yield* takeInLateSignal(world, tenantId);
            expect((yield* admit(world, target)).result.outcome).toBe('ADMITTED');
            yield* workerRun(world, target, buildersOver(world, ownerInputs({ sitemap: after })));
            expect(yield* listedIn(download, target)).toEqual(urlsOf(current));

            const otherAfter = yield* download(documentPath(other), {
              'if-none-match': otherBefore.headers['etag'] ?? '',
            });
            expect(otherAfter.status).toBe(304);
          }),
        ),
      { timeout: 120_000 },
    );
  },
);
