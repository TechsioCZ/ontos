import { DateTime, Deferred, Effect, Fiber, Layer, Match, Option, Order, Ref, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { PublicationContextRefused } from '../../../shared/operator-errors.ts';
import { intakeChangeSignals } from '../../../src/refresh/signals.ts';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import {
  acceptanceServices,
  activate,
  act,
  activeFeed,
  buildersOver,
  createSitemap,
  deactivate,
  documentPath,
  feedPayloadOf,
  heldBuild,
  lastFailureReason,
  locationsOf,
  makeAcceptanceWorld,
  newApplication,
  OPERATOR,
  ownerInputs,
  page,
  partPath,
  refresh,
  requestRefresh,
  serve,
  shop,
  siteOf,
  sitemapOf,
  stateOf,
  workerRun,
} from '../../support/acceptance-world.fixture.ts';
import type { FeedSpec, OwnerFacts } from '../../support/acceptance-world.fixture.ts';
import { offer, selectionOf, uuid as selectionId } from '../../support/feed-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { operatorOwnersOver, testPublicKeyOf } from '../../support/operator-owners.fixture.ts';
import { testEvidence, testOwnerPorts } from '../../support/owner-ports.fixture.ts';
import { instantIn } from '../../support/real-time.fixture.ts';
import { admit, databaseOf, intentsOf, ownersConfirming } from '../../support/refresh-world.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { homepage, product } from '../../support/sitemap-world.fixture.ts';
import { systemActionsOf } from '../../support/system-actions.fixture.ts';

/*
 * Acceptance of #2244 section 1 (rows 2 to 4), section 3.I and section 6 (rows 4 and 11) for the D27 layer: what a
 * language added to or taken from a Storefront does to the one sitemap of its Site Scope, that enabling a language
 * creates and activates no feed, and what the disabling and the enabling again of a language do to an active and to a
 * manually withdrawn feed. The language and the addresses come through D27's own ports (`SiteScopesPort`,
 * `ChangeSignalsPort`); every owner is a test one, the database, the worker and the socket are real. Nothing here is an
 * integrated PASS with the OntOS Registry (BLOCKED_UPSTREAM: the Registry address Reads of #2244 section 3.F).
 */

const S = '"channel_publication"';

const Stands = Schema.Literals(['NOT_SERVED', 'REFUSED', 'SERVED']);
type Stand = typeof Stands.Type;

const answerFor = (stand: Stand, language: string) => {
  const evidence = testEvidence('STOREFRONT_ADDRESSES');
  return Match.value(stand).pipe(
    Match.when('NOT_SERVED', () => ({ _tag: 'Absent', evidence, reason: 'NOT_ELIGIBLE' }) as const),
    Match.when('REFUSED', () => ({ _tag: 'OwnerRefused', evidence, reason: 'CONTEXT_NOT_ELIGIBLE' }) as const),
    Match.when(
      'SERVED',
      () =>
        ({
          _tag: 'Usable',
          evidence: { ...evidence, validUntil: DateTime.makeUnsafe('2099-01-01T00:00:00Z') },
          value: { dimension: 'LANGUAGE', verifiedValue: language },
        }) as const,
    ),
    Match.exhaustive,
  );
};

/** The address owner as it answers the language of a feed now: a test turns German off and on, Czech stays served. */
const addressOwner = Effect.gen(function* addressOwner() {
  const german = yield* Ref.make<Stand>('SERVED');
  const czech = yield* Ref.make<Stand>('SERVED');
  return {
    owners: operatorOwnersOver((_application, language) =>
      Ref.get(language === 'de' ? german : czech).pipe(Effect.map((stand) => answerFor(stand, language))),
    ),
    set: (stand: Stand) => Ref.set(german, stand),
  };
});

const red = selectionOf({ variantId: selectionId(11) });
const priced = (price: string): OwnerFacts => ({ offers: [offer(red, { price })] });

const Standing = Schema.Struct({
  epoch: Schema.Number,
  intentState: Schema.String,
  issuances: Schema.Number,
  published: Schema.OptionFromNullOr(Schema.String),
  revisions: Schema.Number,
  withdrawals: Schema.Number,
});

const standingOf = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(
      Standing,
      `SELECT t.intent_state AS "intentState", t.activation_epoch::int AS epoch,
         (SELECT count(*)::int FROM ${S}.issuance AS i WHERE i.target_id = t.id) AS issuances,
         (SELECT count(*)::int FROM ${S}.withdrawal AS w WHERE w.target_id = t.id) AS withdrawals,
         (SELECT count(*)::int FROM ${S}.publication_revision AS r WHERE r.target_id = t.id) AS revisions,
         (SELECT p.revision_id::text FROM ${S}.published_revision AS p WHERE p.target_id = t.id) AS published
       FROM ${S}.publication_target AS t WHERE t.id = $1`,
      [target.targetId],
    )
    .pipe(
      Effect.flatMap(([row]) => (row === undefined ? Effect.die(`no target ${target.targetId}`) : Effect.succeed(row))),
    );

const targetsOf = (world: LifecycleWorld, tenantId: string) =>
  world
    .select(
      Schema.Struct({ language: Schema.OptionFromNullOr(Schema.String), output: Schema.String, state: Schema.String }),
      `SELECT language, output, intent_state AS state FROM ${S}.publication_target WHERE tenant_id = $1 ORDER BY output, language`,
      [tenantId],
    )
    .pipe(Effect.map((rows) => rows.map(({ language, output, state }) => [output, Option.getOrNull(language), state])));

/** The change of the address owner as D27 reads it: the Storefront Application changed, nothing says what. */
const addressOwnerChanged = Effect.fnUntraced(function* addressOwnerChanged(
  world: LifecycleWorld,
  target: SeededTarget,
  position: string,
) {
  const observedAt = yield* instantIn(0);
  const changes = testOwnerPorts({
    changes: {
      changesSince: (read) =>
        Effect.succeed({
          _tag: 'Usable' as const,
          evidence: testEvidence(read.owner),
          value: {
            resume: OpaqueCursorSchema.make(`${read.scope}-end-${position}`),
            signals:
              read.owner === 'STOREFRONT_ADDRESSES' && read.scope === 'STOREFRONT'
                ? [
                    {
                      observedAt,
                      owner: 'STOREFRONT_ADDRESSES' as const,
                      position: OpaqueCursorSchema.make(position),
                      scope: { _tag: 'ChangedApplication' as const, application: read.application },
                    },
                  ]
                : [],
          },
        }),
    },
  });
  yield* intakeChangeSignals(target.tenantId).pipe(
    Effect.provide(Layer.mergeAll(changes, databaseOf(world), systemActionsOf(world))),
  );
});

/** A feed that is created and left without intent: creating a target never activates it. */
const createdFeed = Effect.fnUntraced(function* createdFeed(world: LifecycleWorld, spec: FeedSpec) {
  const payload = yield* feedPayloadOf(spec);
  const { targetId } = yield* act(world, spec.tenantId, (operations, collector) =>
    operations.createTarget({ collector, payload, principalId: OPERATOR }),
  );
  return {
    output: spec.output,
    publicKey: testPublicKeyOf(spec.tenantId, targetId),
    targetId,
    tenantId: spec.tenantId,
  } satisfies SeededTarget;
});

const newSitemap = Effect.fnUntraced(function* newSitemap(world: LifecycleWorld) {
  return yield* createSitemap(world, { application: yield* newApplication, host: 'obchod.cz', tenantId: yield* uuid });
});

const urlsOf = (pages: readonly { readonly url: string }[]) => pages.map(({ url }) => url).toSorted(Order.String);

/** Remember a real validator and repeat both kinds of GET against the same address after the switch check. */
const watchDocument = Effect.fnUntraced(function* watchDocument(
  download: Effect.Success<ReturnType<typeof serve>>['download'],
  path: string,
) {
  const first = yield* download(path);
  const conditional = { 'if-none-match': first.headers['etag'] ?? '' };
  expect([first.status, (yield* download(path, conditional)).status]).toEqual([200, 304]);
  const read = Effect.gen(function* readAgain() {
    const responses = [yield* download(path), yield* download(path, conditional)];
    for (const response of responses) {
      if (response.status === 503) {
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.text).not.toMatch(/<sitemapindex|<urlset|<g:price>/u);
      }
    }
    return responses.map(({ status }) => status);
  });
  return { read };
});

it.layer(acceptanceServices, { excludeTestServices: true })(
  'acceptance #2244: languages of one site scope and of one feed',
  (suite) => {
    for (const change of ['profile', 'refusal', 'retirement'] as const) {
      suite.effect(
        `a ${change} at the third confirmation stops the issued sitemap and its parts without a poll`,
        () =>
          Effect.scoped(
            Effect.gen(function* changedAtSwitch() {
              const world = yield* makeAcceptanceWorld;
              const application = yield* newApplication;
              const tenantId = yield* uuid;
              const target = yield* createSitemap(world, { application, host: 'obchod.cz', tenantId });
              const { target: neighbour } = yield* shop(world, tenantId, { application });
              const czech = page(homepage, '/');
              const german = page(homepage, '/de/', 'de');
              const both = siteOf([czech, german], ['cs', 'de']);
              expect((yield* refresh(world, target, both)).outcome).toBe('ISSUED');
              expect((yield* refresh(world, neighbour, priced('120.00'))).outcome).toBe('ISSUED');
              const { download } = yield* serve(world);
              const { names, parts } = yield* sitemapOf(download, target);
              expect(parts.flatMap(({ text }) => locationsOf(text))).toContain(german.url);
              const index = yield* watchDocument(download, documentPath(target));
              const partReads = yield* Effect.forEach(
                names,
                (name) => watchDocument(download, partPath(target, name)),
                {
                  concurrency: 1,
                },
              );
              const feed = yield* watchDocument(download, documentPath(neighbour));

              let confirmations = 0;
              const owners = ownersConfirming(
                () => {
                  confirmations += 1;
                  const refusal = change === 'retirement' ? 'APPLICATION_RETIRED' : 'CONTEXT_NOT_ELIGIBLE';
                  return confirmations < 3 || change === 'profile' ? undefined : refusal;
                },
                () => (change === 'profile' && confirmations === 3 ? 'profile:2:addresses:1' : 'profile:1:addresses:1'),
              );
              expect((yield* refresh(world, target, both, { owners })).outcome).toBe('CANDIDATE_KEPT');
              const stopped = change === 'retirement' ? 404 : 503;
              expect([
                yield* index.read,
                ...(yield* Effect.forEach(partReads, (part) => part.read, { concurrency: 1 })),
              ]).toEqual([index, ...partReads].map(() => [stopped, stopped]));
              expect(yield* feed.read).toEqual([200, 304]);
              const after = yield* standingOf(world, target);
              expect(after.issuances).toBe(1);
              if (change === 'retirement') {
                expect(after.intentState).toBe('WITHDRAWN');
                return;
              }
              expect(after.intentState).toBe('ACTIVE');
              expect((yield* admit(world, target)).result.outcome).toBe('ADMITTED');
              const builders = buildersOver(world, ownerInputs(siteOf([czech])));
              expect((yield* workerRun(world, target, builders)).outcome).toBe('ISSUED');
              expect(yield* index.read).toEqual([200, 200]);
              const recovered = yield* sitemapOf(download, target);
              expect(recovered.parts.flatMap(({ text }) => locationsOf(text))).toEqual([czech.url]);
            }),
          ),
        { timeout: 120_000 },
      );
    }

    suite.effect(
      'a language added to or taken from a site changes the revision of its one sitemap and never the target or the address',
      () =>
        Effect.scoped(
          Effect.gen(function* sitemapLanguages() {
            const world = yield* makeAcceptanceWorld;
            const target = yield* newSitemap(world);
            const czech = [page(homepage, '/'), page(product(1), '/p/1')];
            const german = [page(homepage, '/de/', 'de'), page(product(1), '/de/p/1', 'de')];
            // The owner of addresses lists the German pages whether or not the language is served: only the approved
            // languages of the scope decide what the sitemap lists.
            const site = (languages: readonly string[]) => siteOf([...czech, ...german], languages);
            const { download } = yield* serve(world);
            const served = Effect.fnUntraced(function* served() {
              const { index, parts } = yield* sitemapOf(download, target);
              const text = [index.text, ...parts.map(({ text: part }) => part)].join('\n');
              // A sitemap never states its languages, an alternative, a priority or a change date of its own making.
              expect(text).not.toMatch(/hreflang|x-default|xhtml|alternate|priority|changefreq|lastmod/u);
              return {
                etag: index.headers['etag'] ?? '',
                urls: parts.flatMap(({ text: part }) => locationsOf(part)).toSorted(Order.String),
              };
            });

            expect((yield* refresh(world, target, site(['cs']))).outcome).toBe('ISSUED');
            const first = yield* served();
            expect(first.urls).toEqual(urlsOf(czech));
            const one = yield* standingOf(world, target);

            // German is switched on and its addresses are eligible: the same target gets a new revision listing them.
            expect((yield* refresh(world, target, site(['cs', 'de']))).outcome).toBe('ISSUED');
            const both = yield* served();
            expect(both.urls).toEqual(urlsOf([...czech, ...german]));
            expect(both.etag).not.toBe(first.etag);
            const two = yield* standingOf(world, target);
            expect([two.revisions, two.issuances]).toEqual([one.revisions + 1, one.issuances + 1]);
            expect(two.published).not.toEqual(one.published);

            // A language with no eligible address adds no URL, whatever is configured for it.
            expect((yield* refresh(world, target, site(['cs', 'de', 'sk']))).outcome).toBe('ISSUED');
            expect((yield* served()).urls).toEqual(urlsOf([...czech, ...german]));

            // German is switched off: the language leaves the sitemap in a new revision of the same target.
            expect((yield* refresh(world, target, site(['cs']))).outcome).toBe('ISSUED');
            const removed = yield* served();
            expect(removed.urls).toEqual(urlsOf(czech));
            const three = yield* standingOf(world, target);
            expect(three.revisions).toBeGreaterThan(two.revisions);
            expect(three.published).not.toEqual(two.published);

            // Never another target, host, epoch or public address: the Storefront needs no change of its relay.
            expect(yield* targetsOf(world, target.tenantId)).toEqual([['SITEMAP', null, 'ACTIVE']]);
            expect([three.epoch, one.epoch]).toEqual([1, 1]);
            expect((yield* download(documentPath(target))).status).toBe(200);
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'enabling a language creates no feed and activates none: a feed of that language needs its own authorized creation and activation',
      () =>
        Effect.scoped(
          Effect.gen(function* enablingCreatesNothing() {
            const world = yield* makeAcceptanceWorld;
            const application = yield* newApplication;
            const tenantId = yield* uuid;
            const sellingLegalEntityId = yield* uuid;
            const account = yield* uuid;
            const czech = yield* activeFeed(world, {
              account,
              application,
              language: 'cs',
              output: 'HEUREKA',
              sellingLegalEntityId,
              tenantId,
            });
            expect((yield* refresh(world, czech, priced('120.00'))).outcome).toBe('ISSUED');
            const before = yield* targetsOf(world, tenantId);
            expect(before).toEqual([['HEUREKA', 'cs', 'ACTIVE']]);

            // German is enabled at the owner of addresses; its change is taken in and the application is rebuilt.
            yield* addressOwnerChanged(world, czech, 'language-de-enabled');
            // The change of the address owner invalidated what the feed rests on and asked for its rebuild; nothing else.
            expect((yield* intentsOf(world, czech)).at(-1)).toEqual({ kind: 'INVALIDATION', state: 'REQUESTED' });
            yield* workerRun(world, czech, buildersOver(world, ownerInputs(priced('120.00'))));
            expect(yield* targetsOf(world, tenantId)).toEqual(before);

            // A feed of the new language exists only after the Tenant creates it, and then it issues nothing.
            const german = yield* createdFeed(world, {
              account,
              application,
              language: 'de',
              output: 'GOOGLE_MERCHANT',
              sellingLegalEntityId,
              tenantId,
            });
            expect(yield* targetsOf(world, tenantId)).toEqual([
              ['GOOGLE_MERCHANT', 'de', 'NEVER_ACTIVATED'],
              ['HEUREKA', 'cs', 'ACTIVE'],
            ]);
            expect((yield* admit(world, german)).result.outcome).toBe('NOT_ACTIVE');
            const { download } = yield* serve(world);
            const notIssued = yield* download(documentPath(german));
            expect([notIssued.status, notIssued.headers['cache-control']]).toEqual([503, 'no-store']);
            expect(notIssued.text).not.toContain('<g:');
            expect((yield* standingOf(world, german)).issuances).toBe(0);
            // The feed of the first language is one language only: the second one never appears in its document.
            expect((yield* download(documentPath(czech))).status).toBe(200);
          }),
        ),
      { timeout: 120_000 },
    );

    for (const { label, signalled, stand } of [
      { label: 'the language is no longer served, the signal is taken in', signalled: true, stand: 'NOT_SERVED' },
      { label: 'the owner refuses the language, the signal is lost', signalled: false, stand: 'REFUSED' },
    ] as const) {
      suite.effect(
        `an active feed stops at once when its language is disabled, keeps its intent, and a returned language issues only a new revision (${label})`,
        () =>
          Effect.scoped(
            Effect.gen(function* disabledActiveFeed() {
              const world = yield* makeAcceptanceWorld;
              const application = yield* newApplication;
              const address = yield* addressOwner;
              const tenantId = yield* uuid;
              const sellingLegalEntityId = yield* uuid;
              const feed = yield* activeFeed(world, {
                account: yield* uuid,
                application,
                language: 'de',
                output: 'GOOGLE_MERCHANT',
                sellingLegalEntityId,
                tenantId,
              });
              expect((yield* refresh(world, feed, priced('120.00'), { owners: address.owners })).outcome).toBe(
                'ISSUED',
              );
              // The feed of the Czech language of the same application, which the language change does not concern.
              const czech = yield* activeFeed(world, {
                account: yield* uuid,
                application,
                language: 'cs',
                output: 'GOOGLE_MERCHANT',
                sellingLegalEntityId,
                tenantId,
              });
              expect((yield* refresh(world, czech, priced('120.00'), { owners: address.owners })).outcome).toBe(
                'ISSUED',
              );
              const { download } = yield* serve(world);
              const old = yield* download(documentPath(feed));
              expect(old.status).toBe(200);
              expect((yield* download(documentPath(feed), { 'if-none-match': old.headers['etag'] ?? '' })).status).toBe(
                304,
              );
              const issued = yield* standingOf(world, feed);

              // The language is disabled at the owner.
              yield* address.set(stand);
              if (signalled) {
                yield* addressOwnerChanged(world, feed, 'language-de-disabled');
                // Immediately: before any rebuild, not by waiting for one. No cached copy is confirmed either.
                const now = yield* download(documentPath(feed), { 'if-none-match': old.headers['etag'] ?? '' });
                expect([now.status, now.headers['cache-control']]).toEqual([503, 'no-store']);
                expect(now.text).not.toContain('<g:price>');
                // The signal names the application, not a language: the Czech feed rests on the same owner, so it stops
                // as well until its own rebuild, which the same signal asked for, issues it again.
                expect((yield* download(documentPath(czech))).status).toBe(503);
                expect(
                  (yield* workerRun(world, czech, buildersOver(world, ownerInputs(priced('120.00'))), {
                    owners: address.owners,
                  })).outcome,
                ).toBe('ISSUED');
                expect((yield* download(documentPath(czech))).status).toBe(200);
              }
              // The next build finds the language disabled: it stops the feed (also when the signal was lost) and builds nothing.
              expect((yield* refresh(world, feed, priced('120.00'), { owners: address.owners })).outcome).toBe(
                'NOT_STAGED',
              );
              expect(yield* lastFailureReason(world, feed)).toContain('OWNER_REFUSED_CONTEXT');
              const stopped = yield* download(documentPath(feed), { 'if-none-match': old.headers['etag'] ?? '' });
              expect([stopped.status, stopped.headers['cache-control']]).toEqual([503, 'no-store']);
              expect(stopped.text).not.toContain('<g:price>');
              // The publication intent is kept: not withdrawn, the same epoch, nothing issued and no revision built.
              const whileOff = yield* standingOf(world, feed);
              expect([whileOff.intentState, whileOff.epoch, whileOff.withdrawals]).toEqual(['ACTIVE', issued.epoch, 0]);
              expect([whileOff.issuances, whileOff.revisions]).toEqual([issued.issuances, issued.revisions]);

              // The language is enabled again. Nothing already issued is served again, and nothing is issued without a build.
              yield* address.set('SERVED');
              if (signalled) {
                yield* addressOwnerChanged(world, feed, 'language-de-enabled');
              }
              const waiting = yield* download(documentPath(feed), { 'if-none-match': old.headers['etag'] ?? '' });
              expect([waiting.status, waiting.headers['cache-control']]).toEqual([503, 'no-store']);
              expect(waiting.text).not.toContain('<g:price>');
              expect((yield* standingOf(world, feed)).issuances).toBe(issued.issuances);

              // The worker builds again over the still active target and issues a newly built, valid revision.
              if (signalled) {
                // The signal asked for a rebuild; the worker serves that request.
                expect((yield* intentsOf(world, feed)).at(-1)).toEqual({ kind: 'INVALIDATION', state: 'REQUESTED' });
                expect(
                  (yield* workerRun(world, feed, buildersOver(world, ownerInputs(priced('125.00'))), {
                    owners: address.owners,
                  })).outcome,
                ).toBe('ISSUED');
              } else {
                expect((yield* refresh(world, feed, priced('125.00'), { owners: address.owners })).outcome).toBe(
                  'ISSUED',
                );
              }
              const back = yield* download(documentPath(feed));
              expect(back.status).toBe(200);
              expect(back.text).toContain('<g:price>125.00 CZK</g:price>');
              expect(back.text).not.toContain('<g:price>120.00 CZK</g:price>');
              // The cache of the old revision is not confirmed: the new revision answers the old entity tag in full.
              const revalidated = yield* download(documentPath(feed), { 'if-none-match': old.headers['etag'] ?? '' });
              expect([revalidated.status, revalidated.bytes.byteLength > 0]).toEqual([200, true]);
              const reissued = yield* standingOf(world, feed);
              expect(reissued.published).not.toEqual(issued.published);
              expect([reissued.issuances, reissued.intentState, reissued.epoch]).toEqual([
                issued.issuances + 1,
                'ACTIVE',
                issued.epoch,
              ]);
            }),
          ),
        { timeout: 180_000 },
      );
    }

    for (const change of ['profile', 'refusal', 'outage', 'late refusal'] as const) {
      suite.effect(
        `a feed at the third confirmation without a poll: ${change}`,
        () =>
          Effect.scoped(
            Effect.gen(function* feedAtSwitch() {
              const world = yield* makeAcceptanceWorld;
              const { target } = yield* shop(world, yield* uuid, { output: 'GOOGLE_MERCHANT' });
              expect((yield* refresh(world, target, priced('120.00'))).outcome).toBe('ISSUED');
              const { download } = yield* serve(world);
              const { read } = yield* watchDocument(download, documentPath(target));
              const reached = yield* Deferred.make<boolean>();
              const release = yield* Deferred.make<boolean>();
              let confirmations = 0;
              const owners = operatorOwnersOver((_application, language) =>
                Effect.gen(function* confirmLanguage() {
                  confirmations += 1;
                  if (confirmations < 3) {
                    return answerFor('SERVED', language);
                  }
                  if (change === 'outage') {
                    return { _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const;
                  }
                  if (change === 'profile') {
                    return {
                      ...answerFor('SERVED', language),
                      evidence: { ...testEvidence('STOREFRONT_ADDRESSES'), reference: 'profile:2:addresses:1' },
                    };
                  }
                  if (change === 'late refusal') {
                    yield* Deferred.succeed(reached, true);
                    yield* Deferred.await(release);
                  }
                  return answerFor('REFUSED', language);
                }),
              );
              const worker = yield* refresh(world, target, priced('125.00'), { owners }).pipe(Effect.forkScoped);
              if (change === 'late refusal') {
                yield* Deferred.await(reached);
                expect((yield* refresh(world, target, priced('130.00'))).outcome).toBe('ISSUED');
                yield* Deferred.succeed(release, true);
              }
              expect((yield* Fiber.join(worker)).outcome).toBe('CANDIDATE_KEPT');
              if (change === 'late refusal') {
                expect(yield* read).toEqual([200, 200]);
                // Which of the two saw the owner last is unknown, so the replacement is checked again at once.
                const [due] = yield* world.select(
                  Count,
                  'SELECT count(*)::int AS n FROM "channel_publication".refresh_schedule WHERE target_id = $1 AND next_due_at <= now()',
                  [target.targetId],
                );
                expect(due?.n).toBe(1);
              } else {
                expect(yield* read).toEqual(change === 'outage' ? [200, 304] : [503, 503]);
                expect((yield* admit(world, target)).result.outcome).toBe('ADMITTED');
                const builders = buildersOver(world, ownerInputs(priced('130.00')));
                expect((yield* workerRun(world, target, builders)).outcome).toBe('ISSUED');
              }
              expect((yield* download(documentPath(target))).text).toContain('<g:price>130.00 CZK</g:price>');
            }),
          ),
        { timeout: 120_000 },
      );
    }

    suite.effect(
      'a feed whose storefront profile changed during its build stops, though its language is still served, until the next build',
      () =>
        Effect.scoped(
          Effect.gen(function* profileChangedDuringTheBuild() {
            const world = yield* makeAcceptanceWorld;
            // As the Registry adapter confirms a language: the reference names both revisions, and no bound is stated.
            const profileRevision = yield* Ref.make(1);
            const owners = operatorOwnersOver((_application, language) =>
              Ref.get(profileRevision).pipe(
                Effect.map((revision) => ({
                  _tag: 'Usable' as const,
                  evidence: {
                    ...testEvidence('STOREFRONT_ADDRESSES'),
                    reference: `profile:${revision}:addresses:1`,
                  },
                  value: { dimension: 'LANGUAGE' as const, verifiedValue: language },
                })),
              ),
            );
            const feed = yield* activeFeed(world, {
              account: yield* uuid,
              application: yield* newApplication,
              language: 'de',
              output: 'GOOGLE_MERCHANT',
              sellingLegalEntityId: yield* uuid,
              tenantId: yield* uuid,
            });
            expect((yield* refresh(world, feed, priced('120.00'), { owners })).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            expect((yield* download(documentPath(feed))).status).toBe(200);
            const issued = yield* standingOf(world, feed);

            yield* requestRefresh(world, feed);
            const held = yield* heldBuild(world, feed, buildersOver(world, ownerInputs(priced('125.00'))), { owners });
            expect((yield* download(documentPath(feed))).status).toBe(200);
            yield* Ref.set(profileRevision, 2);
            expect(yield* held.release).toMatchObject({ outcome: 'NOT_STAGED', reason: 'CONTEXT_NOT_VERIFIED' });
            expect(yield* lastFailureReason(world, feed)).toContain('context_changed_during_build');
            // The issued revision rests on a confirmation without an owner bound, so it is not continued.
            const stopped = yield* download(documentPath(feed));
            expect([stopped.status, stopped.headers['cache-control']]).toEqual([503, 'no-store']);
            expect(yield* standingOf(world, feed)).toEqual(issued);

            // Recovery: the next build under the changed profile, with no new activation.
            expect((yield* refresh(world, feed, priced('125.00'), { owners })).outcome).toBe('ISSUED');
            const back = yield* download(documentPath(feed));
            expect(back.status).toBe(200);
            expect(back.text).toContain('<g:price>125.00 CZK</g:price>');
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'a manually withdrawn feed stays withdrawn when its language is disabled and enabled again, and serves only after a new authorized activation',
      () =>
        Effect.scoped(
          Effect.gen(function* withdrawnFeed() {
            const world = yield* makeAcceptanceWorld;
            const application = yield* newApplication;
            const address = yield* addressOwner;
            const feed = yield* activeFeed(world, {
              account: yield* uuid,
              application,
              language: 'de',
              output: 'GOOGLE_MERCHANT',
              sellingLegalEntityId: yield* uuid,
              tenantId: yield* uuid,
            });
            expect((yield* refresh(world, feed, priced('120.00'), { owners: address.owners })).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const old = yield* download(documentPath(feed));
            expect(old.status).toBe(200);
            const issued = yield* standingOf(world, feed);

            // The Tenant withdraws the feed itself, then the language is disabled and enabled again.
            expect((yield* deactivate(world, feed)).outcome).toBe('WITHDRAWN');
            yield* address.set('NOT_SERVED');
            yield* addressOwnerChanged(world, feed, 'language-de-disabled');
            yield* address.set('SERVED');
            yield* addressOwnerChanged(world, feed, 'language-de-enabled');

            // Nothing admits, builds or serves it: the old revision is not served again and no cache confirms it.
            expect((yield* admit(world, feed)).result.outcome).toBe('NOT_ACTIVE');
            const gone = yield* download(documentPath(feed), { 'if-none-match': old.headers['etag'] ?? '' });
            expect(gone.status).toBe(404);
            expect(gone.text).not.toContain('<g:price>');
            const off = yield* standingOf(world, feed);
            expect([off.intentState, off.withdrawals, off.published, off.issuances]).toEqual([
              'WITHDRAWN',
              1,
              Option.none(),
              issued.issuances,
            ]);
            const stateBefore = yield* stateOf(world, feed);

            // While the language is disabled no activation is accepted either; the Tenant cannot revive it by accident.
            yield* address.set('NOT_SERVED');
            const refused = yield* activate(world, feed).pipe(Effect.provide(address.owners), Effect.flip);
            expect(refused).toBeInstanceOf(PublicationContextRefused);
            expect((yield* standingOf(world, feed)).intentState).toBe('WITHDRAWN');

            // Only a new authorized activation under the enabled language opens a new epoch, and a new build issues.
            yield* address.set('SERVED');
            expect((yield* activate(world, feed).pipe(Effect.provide(address.owners))).outcome).toBe('ACTIVATED');
            expect((yield* stateOf(world, feed)).activationEpoch).toBe(stateBefore.activationEpoch + 1);
            // Activated in its new epoch, nothing is served until a new revision is built.
            const awaiting = yield* download(documentPath(feed));
            expect([awaiting.status, awaiting.headers['cache-control']]).toEqual([503, 'no-store']);
            expect(awaiting.text).not.toContain('<g:price>');
            expect(
              (yield* workerRun(world, feed, buildersOver(world, ownerInputs(priced('125.00'))), {
                owners: address.owners,
              })).outcome,
            ).toBe('ISSUED');
            const back = yield* download(documentPath(feed), { 'if-none-match': old.headers['etag'] ?? '' });
            expect(back.status).toBe(200);
            expect(back.text).toContain('<g:price>125.00 CZK</g:price>');
            const again = yield* standingOf(world, feed);
            expect([again.intentState, again.issuances]).toEqual(['ACTIVE', issued.issuances + 1]);
            expect(again.published).not.toEqual(issued.published);
          }),
        ),
      { timeout: 180_000 },
    );
  },
);
