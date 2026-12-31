import { Layer, Deferred, Effect, Exit, Fiber, Order, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CreateTargetPayloadSchema, SetCategoryMappingPayloadSchema } from '../../../shared/operator-contracts.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  PublicationTargetIdSchema,
} from '../../../src/domain/identifiers.ts';
import {
  acceptanceServices,
  act,
  activate,
  activeFeed,
  buildersOver,
  createSitemap,
  deactivate,
  documentPath,
  feedPayloadOf,
  heldRun,
  interrupted,
  lastFailureReason,
  locationsOf,
  makeAcceptanceWorld,
  newApplication,
  OPERATOR,
  ownerInputs,
  ownerSignal,
  partNamesOf,
  partPath,
  refresh,
  requestRefresh,
  scheduledRefresh,
  serve,
  setExclusion,
  sha256Of,
  stateOf,
  workerRun,
} from '../../support/acceptance-world.fixture.ts';
import type { FeedSpec, OwnerFacts } from '../../support/acceptance-world.fixture.ts';
import { offer, selectionOf, uuid as selectionId } from '../../support/feed-world.fixture.ts';
import { testPublicKeyOf } from '../../support/operator-owners.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { polled } from '../../support/real-time.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { contentPage, homepage, keyOf, product } from '../../support/sitemap-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * Acceptance of #1746 for the D27 layer: two Tenants and two applications with the same local keys, protected data,
 * held concurrent claims, invalidation while a file is transferred, and owner changes, a configuration change and a
 * withdrawal that meet a build in progress. Real PostgreSQL, worker and socket; test owners and the test-owned serving
 * boundary, so none of it is an integrated PASS. Permission removal and replay is in `authorization-replay.test.ts`.
 */

const red = selectionOf({ variantId: selectionId(11) });
const blue = selectionOf({ variantId: selectionId(12) });

const named = (name: string, selection: typeof red, price = '120.00', padding = 0) =>
  offer(selection, {
    address: `https://obchod.cz/p/${name}`,
    description: { brandName: 'Acme', description: `Description of ${name}.`.padEnd(padding, ' x'), name },
    price,
  });

/** One application of its own selling company, with one active Heureka feed. */
const shop = Effect.fnUntraced(function* shop(world: LifecycleWorld, tenantId: string, patch: Partial<FeedSpec> = {}) {
  const spec = {
    account: yield* uuid,
    application: yield* newApplication,
    output: 'HEUREKA',
    sellingLegalEntityId: yield* uuid,
    tenantId,
    ...patch,
  } satisfies FeedSpec;
  return { spec, target: yield* activeFeed(world, spec) };
});

/** A homepage, one product and, while it is published, one Content page of the site at `host`. */
const siteFacts = (host: string, withPage: boolean): OwnerFacts => {
  const pages = [
    { language: 'cs', route: homepage, url: `https://${host}/` },
    { language: 'cs', route: product(1), url: `https://${host}/p/1` },
    ...(withPage ? [{ language: 'cs', route: contentPage(1), url: `https://${host}/terms` }] : []),
  ];
  return {
    partBase: `https://${host}/`,
    sitemap: {
      content: withPage ? [{ language: 'cs', route: contentPage(1) }] : [],
      disclosed: new Set(pages.map(({ language, route }) => keyOf(route, language))),
      inventory: pages,
      scopes: [{ host, languages: ['cs'], pathPrefix: '/' }],
    },
  };
};

/** Waits until some statement of this database waits for another transaction's lock. */
const someoneWaits = (world: LifecycleWorld) =>
  polled(
    world.select(
      Count,
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    ),
    (rows) => rows[0]?.n !== 0,
  );

/** Claims the registration for the target; with a gate, the transaction stays open until the gate opens. */
const claim = (
  world: LifecycleWorld,
  target: SeededTarget,
  account: string,
  gate?: { readonly claimed: Deferred.Deferred<boolean>; readonly release: Deferred.Deferred<boolean> },
) =>
  Effect.gen(function* claimRegistration() {
    const { currentConfigurationVersion } = yield* stateOf(world, target);
    const registration = yield* Schema.decodeUnknownEffect(CreateTargetPayloadSchema.fields.registration.schema)({
      accountKey: account,
      sourceKey: 'eshop-feed',
      targetCountry: 'CZ',
    });
    return yield* act(world, target.tenantId, (operations, collector) =>
      operations
        .updateConfiguration(
          collector,
          {
            expectedConfigurationVersion: ConfigurationVersionSchema.make(currentConfigurationVersion),
            registration,
            targetId: PublicationTargetIdSchema.make(target.targetId),
          },
          OPERATOR,
        )
        .pipe(
          Effect.tap(() =>
            gate === undefined
              ? Effect.void
              : Deferred.succeed(gate.claimed, true).pipe(Effect.andThen(Deferred.await(gate.release))),
          ),
        ),
    );
  });

/** A feed target of its own application that holds no registration yet. */
const unregistered = Effect.fnUntraced(function* unregistered(world: LifecycleWorld, tenantId: string) {
  const spec = {
    account: 'unused',
    application: yield* newApplication,
    output: 'HEUREKA',
    sellingLegalEntityId: yield* uuid,
    tenantId,
  } satisfies FeedSpec;
  const payload = yield* feedPayloadOf(spec);
  const created = yield* act(world, tenantId, (operations, collector) =>
    operations.createTarget({
      collector,
      payload: { context: payload.context },
      principalId: OPERATOR,
    }),
  );
  return { output: 'HEUREKA', publicKey: '', targetId: created.targetId, tenantId } satisfies SeededTarget;
});

it.layer(Layer.merge(acceptanceServices, standInDatabaseClock), { excludeTestServices: true })(
  'acceptance #1746: isolation and races on the served bytes',
  (suite) => {
    suite.effect(
      'two Tenants and two applications with the same local keys never see or change each other',
      () =>
        Effect.scoped(
          Effect.gen(function* twoTenants() {
            const world = yield* makeAcceptanceWorld;
            const [first, second] = [yield* uuid, yield* uuid];
            // The same account, source and product identifiers in two Tenants.
            const alpha = yield* shop(world, first, { account: 'acct-shared' });
            const beta = yield* shop(world, second, { account: 'acct-shared' });
            yield* refresh(world, alpha.target, { offers: [named('alpha-thing', red, '111.00')] });
            yield* refresh(world, beta.target, { offers: [named('beta-thing', red, '222.00')] });
            expect(alpha.target.publicKey).not.toBe(beta.target.publicKey);

            const { download } = yield* serve(world);
            const [mine, theirs] = [
              yield* download(documentPath(alpha.target)),
              yield* download(documentPath(beta.target)),
            ];
            expect(mine.text).toContain('alpha-thing');
            expect(mine.text).not.toMatch(/beta-thing|222\.00/u);
            expect(theirs.text).toContain('beta-thing');
            expect(theirs.text).not.toMatch(/alpha-thing|111\.00/u);

            expect((yield* deactivate(world, alpha.target)).outcome).toBe('WITHDRAWN');
            const gone = yield* download(documentPath(alpha.target), { 'if-none-match': mine.headers['etag'] ?? '' });
            const unknown = yield* download(`/channel-publication/public/${'0'.repeat(64)}`);
            expect([gone.status, unknown.status]).toEqual([404, 404]);
            expect(gone.text).toBe(unknown.text);
            expect(gone.headers['cache-control']).toBe('no-store');
            const unaffected = yield* download(documentPath(beta.target), {
              'if-none-match': theirs.headers['etag'] ?? '',
            });
            expect(unaffected.status).toBe(304);
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'two claims of one free registration held together give one holder; independent claims both succeed',
      () =>
        Effect.scoped(
          Effect.gen(function* heldClaims() {
            const world = yield* makeAcceptanceWorld;
            const tenantId = yield* uuid;
            const account = yield* uuid;
            const [winner, loser] = [yield* unregistered(world, tenantId), yield* unregistered(world, tenantId)];
            const claimed = yield* Deferred.make<boolean>();
            const release = yield* Deferred.make<boolean>();
            const first = yield* claim(world, winner, account, { claimed, release }).pipe(Effect.forkScoped);
            yield* Deferred.await(claimed);
            // The second reads a free registration too: the first claim is not committed. It then waits on the index.
            const second = yield* claim(world, loser, account).pipe(Effect.flip, Effect.forkScoped);
            yield* someoneWaits(world);
            yield* Deferred.succeed(release, true);
            expect((yield* Fiber.join(first)).outcome).toBe('UPDATED');
            expect(Predicate.isTagged(yield* Fiber.join(second), 'RegistrationScopeClaimed')).toBe(true);
            const refused = yield* act(world, tenantId, (operations, collector) =>
              operations.activateFeed(
                collector,
                {
                  expectedActivationEpoch: ActivationEpochSchema.make(0),
                  output: 'HEUREKA',
                  targetId: PublicationTargetIdSchema.make(loser.targetId),
                },
                OPERATOR,
              ),
            ).pipe(Effect.flip);
            expect(Predicate.isTagged(refused, 'RegistrationNotHeld')).toBe(true);

            // Control: the same arrangement with independent keys, where the second finishes while the first is open.
            const [held, free] = [yield* unregistered(world, tenantId), yield* unregistered(world, tenantId)];
            const gate = { claimed: yield* Deferred.make<boolean>(), release: yield* Deferred.make<boolean>() };
            const open = yield* claim(world, held, yield* uuid, gate).pipe(Effect.forkScoped);
            yield* Deferred.await(gate.claimed);
            expect((yield* claim(world, free, yield* uuid)).outcome).toBe('UPDATED');
            yield* Deferred.succeed(gate.release, true);
            expect((yield* Fiber.join(open)).outcome).toBe('UPDATED');
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'one offer in one recipient namespace is issued by one target only, also when added later or built together',
      () =>
        Effect.scoped(
          Effect.gen(function* oneNamespace() {
            const world = yield* makeAcceptanceWorld;
            const tenantId = yield* uuid;
            const account = yield* uuid;
            // One Heureka account, two sources of it: two claims, one id namespace.
            const holder = yield* shop(world, tenantId, { account });
            const later = yield* shop(world, tenantId, { account, source: 'second-source' });
            expect((yield* refresh(world, holder.target, { offers: [named('red', red)] })).outcome).toBe('ISSUED');
            expect((yield* refresh(world, later.target, { offers: [named('blue', blue)] })).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const holderBefore = yield* download(documentPath(holder.target));

            // The same Selection turns up in the second target's set after its activation.
            const added = yield* refresh(world, later.target, { offers: [named('blue', blue), named('red', red)] });
            expect(added).toMatchObject({ outcome: 'NOT_STAGED', reason: 'RECIPIENT_KEY_COLLISION' });
            expect(yield* lastFailureReason(world, later.target)).toBe('RECIPIENT_KEY_COLLISION');
            // The second target's evidence states no bound, so after the failed build it may not go on being served.
            expect((yield* download(documentPath(later.target))).status).toBe(503);
            expect((yield* download(documentPath(holder.target))).bytes).toEqual(holderBefore.bytes);

            const other = yield* uuid;
            const racers = [
              yield* shop(world, tenantId, { account: other }),
              yield* shop(world, tenantId, { account: other, source: 'second-source' }),
            ];
            const results = yield* Effect.forEach(
              racers,
              ({ target }) => refresh(world, target, { offers: [named('red', red)] }).pipe(Effect.exit),
              { concurrency: 'unbounded' },
            );
            const issued = results.filter((result) => Exit.isSuccess(result) && result.value.outcome === 'ISSUED');
            expect(issued).toHaveLength(1);
            const served = yield* Effect.forEach(racers, ({ target }) => download(documentPath(target)), {
              concurrency: 1,
            });
            expect(served.map(({ status }) => status).toSorted(Order.Number)).toEqual([200, 503]);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'an offer that may not be disclosed leaves no byte, header or digest of its own',
      () =>
        Effect.scoped(
          Effect.gen(function* protectedOffer() {
            const world = yield* makeAcceptanceWorld;
            const { target } = yield* shop(world, yield* uuid);
            const hidden = named('individual-price-offer', blue, '7.77');
            yield* refresh(world, target, { offers: [named('red', red), { ...hidden, disclosed: false }] });
            const { download } = yield* serve(world);
            const withSecret = yield* download(documentPath(target));
            expect(withSecret.status).toBe(200);
            expect(withSecret.text).not.toMatch(/individual-price-offer|7\.77/u);
            expect(JSON.stringify(withSecret.headers)).not.toContain('individual-price-offer');
            yield* refresh(world, target, { offers: [named('red', red)] });
            const without = yield* download(documentPath(target));
            expect(yield* sha256Of(without.bytes)).toBe(yield* sha256Of(withSecret.bytes));
            expect(Object.keys(without.headers).toSorted()).toEqual(Object.keys(withSecret.headers).toSorted());
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'an invalidation during a transfer breaks it off, and no conditional request is told the old bytes stand',
      () =>
        Effect.scoped(
          Effect.gen(function* invalidationDuringTransfer() {
            const world = yield* makeAcceptanceWorld;
            const { target } = yield* shop(world, yield* uuid);
            const offers = Array.from({ length: 2500 }, (_unused, index) =>
              // Long descriptions make the file far larger than what a socket buffers ahead of its reader.
              named(`item-${String(index)}`, selectionOf({ variantId: selectionId(1000 + index) }), '120.00', 8000),
            );
            expect((yield* refresh(world, target, { offers })).outcome).toBe('ISSUED');
            const { client, download } = yield* serve(world);
            const whole = yield* download(documentPath(target));
            const etag = whole.headers['etag'] ?? '';
            const [excluded] = offers;
            const cut = yield* interrupted(
              client,
              documentPath(target),
              setExclusion(world, target, excluded?.selection ?? red, true),
            );
            expect([cut.status, cut.complete]).toEqual([200, false]);
            expect(cut.received.byteLength).toBeLessThan(whole.bytes.byteLength);
            const conditional = yield* Effect.forEach(
              Array.from({ length: 6 }, (_unused, index) => index),
              () => download(documentPath(target), { 'if-none-match': etag }),
              { concurrency: 'unbounded' },
            );
            expect(conditional.map(({ status }) => status)).toEqual([503, 503, 503, 503, 503, 503]);
            // A retry of the request changes nothing; only a build without the excluded offer is served again.
            expect((yield* download(documentPath(target))).status).toBe(503);
            expect((yield* refresh(world, target, { offers })).outcome).toBe('ISSUED');
            const after = yield* download(documentPath(target), { 'if-none-match': etag });
            expect(after.status).toBe(200);
            expect(after.text).not.toContain('>item-0<');
            expect(after.text).toContain('>item-1<');
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'an owner change while a feed is being built keeps the older build from being issued',
      () =>
        Effect.scoped(
          Effect.gen(function* ownerChange() {
            const world = yield* makeAcceptanceWorld;
            const tenantId = yield* uuid;
            const { download } = yield* serve(world);
            for (const owner of ['ASSORTMENT', 'STOREFRONT_ADDRESSES'] as const) {
              const { spec, target } = yield* shop(world, tenantId);
              yield* refresh(world, target, { offers: [named('red', red)] });
              const before = yield* download(documentPath(target));
              const { release } = yield* heldRun(world, target, { offers: [named('red-being-built', red)] });
              yield* ownerSignal(world, tenantId, {
                owner,
                reason: 'REVOCATION',
                storefrontApplicationId: spec.application.storefrontApplicationId,
              });
              expect((yield* release).outcome).not.toBe('ISSUED');
              const stopped = yield* download(documentPath(target), {
                'if-none-match': before.headers['etag'] ?? '',
              });
              expect({ owner, status: stopped.status }).toEqual({ owner, status: 503 });
              expect((yield* refresh(world, target, { offers: [named('red-current', red)] })).outcome).toBe('ISSUED');
              expect((yield* download(documentPath(target))).text).toContain('red-current');
            }
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a Content withdrawal during a sitemap build keeps the withdrawn page out, for one application only',
      () =>
        Effect.scoped(
          Effect.gen(function* contentChange() {
            const world = yield* makeAcceptanceWorld;
            const tenantId = yield* uuid;
            const siteOf = Effect.fnUntraced(function* siteOf(host: string) {
              const application = yield* newApplication;
              return { application, host, target: yield* createSitemap(world, { application, host, tenantId }) };
            });
            const [first, second] = [yield* siteOf('prvni.cz'), yield* siteOf('druhy.cz')];
            const { download } = yield* serve(world);
            const pagesOf = Effect.fnUntraced(function* pagesOf(target: SeededTarget) {
              const [name = ''] = partNamesOf((yield* download(documentPath(target))).text);
              return locationsOf((yield* download(partPath(target, name))).text);
            });

            for (const { host, target } of [first, second]) {
              expect((yield* refresh(world, target, siteFacts(host, true))).outcome).toBe('ISSUED');
              expect(yield* pagesOf(target)).toContain(`https://${host}/terms`);
            }
            const secondIndex = yield* download(documentPath(second.target));
            const firstIndex = yield* download(documentPath(first.target));
            const [oldPart = ''] = partNamesOf(firstIndex.text);

            const { release } = yield* heldRun(world, first.target, siteFacts(first.host, true));
            yield* ownerSignal(world, tenantId, {
              owner: 'CONTENT',
              reason: 'REVOCATION',
              storefrontApplicationId: first.application.storefrontApplicationId,
            });
            expect((yield* release).outcome).not.toBe('ISSUED');
            expect((yield* download(documentPath(first.target))).status).toBe(503);
            expect((yield* download(partPath(first.target, oldPart))).status).toBe(503);
            const untouched = yield* download(documentPath(second.target), {
              'if-none-match': secondIndex.headers['etag'] ?? '',
            });
            expect(untouched.status).toBe(304);

            expect((yield* refresh(world, first.target, siteFacts(first.host, false))).outcome).toBe('ISSUED');
            expect(yield* pagesOf(first.target)).toEqual([`https://prvni.cz/`, `https://prvni.cz/p/1`]);
            expect((yield* download(partPath(first.target, oldPart))).status).toBe(404);

            // A delayed signal of the same withdrawal arrives: it names what to read again and restores nothing.
            yield* ownerSignal(world, tenantId, {
              owner: 'CONTENT',
              reason: 'REVOCATION',
              storefrontApplicationId: first.application.storefrontApplicationId,
            });
            expect((yield* download(documentPath(first.target))).status).toBe(503);
            expect((yield* refresh(world, first.target, siteFacts(first.host, false))).outcome).toBe('ISSUED');
            expect(yield* pagesOf(first.target)).toEqual([`https://prvni.cz/`, `https://prvni.cz/p/1`]);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a manual request and a due interval are answered by one build and one issuance',
      () =>
        Effect.scoped(
          Effect.gen(function* manualAndScheduled() {
            const world = yield* makeAcceptanceWorld;
            const { target } = yield* shop(world, yield* uuid);
            const facts = { offers: [named('red', red)] };
            yield* refresh(world, target, facts);
            yield* requestRefresh(world, target);
            yield* scheduledRefresh(world, target);
            const builders = buildersOver(world, ownerInputs(facts));
            expect((yield* workerRun(world, target, builders)).outcome).toBe('ISSUED');
            expect((yield* workerRun(world, target, builders)).outcome).toBe('NOTHING_REQUESTED');
            const open = yield* world.select(
              Count,
              `SELECT count(*)::int AS n FROM "channel_publication".refresh_intent
               WHERE target_id = $1 AND state <> 'SATISFIED'`,
              [target.targetId],
            );
            expect(open[0]?.n).toBe(0);
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'a category mapping changed while an activation is open waits for it and keeps both changes',
      () =>
        Effect.scoped(
          Effect.gen(function* mappingAgainstActivation() {
            const world = yield* makeAcceptanceWorld;
            const { target } = yield* shop(world, yield* uuid);
            const facts = { offers: [named('red', red)] };
            yield* refresh(world, target, facts);
            yield* deactivate(world, target);
            const change = yield* Schema.decodeUnknownEffect(SetCategoryMappingPayloadSchema)({
              categoryId: yield* uuid,
              expectedConfigurationVersion: 1,
              mapping: { appliesTo: 'DIRECT', recipientCategory: 'Elektronika | Telefony' },
              targetId: target.targetId,
            });
            const activated = yield* Deferred.make<boolean>();
            const release = yield* Deferred.make<boolean>();
            const activation = yield* act(world, target.tenantId, (operations, collector) =>
              operations
                .activateFeed(
                  collector,
                  {
                    expectedActivationEpoch: ActivationEpochSchema.make(1),
                    output: 'HEUREKA',
                    targetId: PublicationTargetIdSchema.make(target.targetId),
                  },
                  OPERATOR,
                )
                .pipe(
                  Effect.tap(() => Deferred.succeed(activated, true).pipe(Effect.andThen(Deferred.await(release)))),
                ),
            ).pipe(Effect.forkScoped);
            yield* Deferred.await(activated);
            const mapping = yield* act(world, target.tenantId, (operations, collector) =>
              operations.setCategoryMapping(collector, change, OPERATOR),
            ).pipe(Effect.forkScoped);
            yield* someoneWaits(world);
            yield* Deferred.succeed(release, true);
            yield* Fiber.join(activation);
            expect((yield* Fiber.join(mapping)).configurationVersion).toBe(2);
            expect(yield* stateOf(world, target)).toEqual({ activationEpoch: 2, currentConfigurationVersion: 2 });
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'a configuration change during a build supersedes it, and a withdrawal ends it for good',
      () =>
        Effect.scoped(
          Effect.gen(function* configurationAndWithdrawal() {
            const world = yield* makeAcceptanceWorld;
            const { target } = yield* shop(world, yield* uuid);
            const facts = { offers: [named('red', red), named('blue', blue)] };
            yield* refresh(world, target, facts);
            const { download } = yield* serve(world);

            // A is built for the configuration before the exclusion and outlives its lease; B replaces it and A ends.
            const { release: releaseA } = yield* heldRun(world, target, facts);
            yield* setExclusion(world, target, blue, true);
            expect((yield* download(documentPath(target))).status).toBe(503);
            yield* world.run(
              `UPDATE "channel_publication".generation_attempt SET lease_expires_at = now() - interval '1 second'
               WHERE target_id = $1 AND state = 'RUNNING'`,
              [target.targetId],
            );
            expect((yield* refresh(world, target, facts)).outcome).toBe('ISSUED');
            const configured = yield* download(documentPath(target));
            expect(configured.text).not.toContain('blue');
            expect((yield* releaseA).outcome).toBe('SUPERSEDED');
            expect((yield* download(documentPath(target))).bytes).toEqual(configured.bytes);

            const { release: releaseLate } = yield* heldRun(world, target, { offers: [named('red', red, '999.00')] });
            const { activationEpoch } = yield* stateOf(world, target);
            expect((yield* deactivate(world, target)).outcome).toBe('WITHDRAWN');
            expect((yield* releaseLate).outcome).not.toBe('ISSUED');
            const redelivered = yield* workerRun(world, target, buildersOver(world, ownerInputs(facts)), {
              activationEpoch,
            });
            expect(redelivered.outcome).not.toBe('ISSUED');
            yield* requestRefresh(world, target).pipe(Effect.flip);
            const gone = yield* download(documentPath(target), { 'if-none-match': configured.headers['etag'] ?? '' });
            expect(gone.status).toBe(404);
            expect(gone.text).not.toContain('999.00');
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a registration that changes hands between build and issue is not overwritten by the stale build',
      () =>
        Effect.scoped(
          Effect.gen(function* handOver() {
            const world = yield* makeAcceptanceWorld;
            const tenantId = yield* uuid;
            const former = yield* shop(world, tenantId);
            yield* refresh(world, former.target, { offers: [named('red', red)] });
            const holder = yield* unregistered(world, tenantId);
            const { download } = yield* serve(world);

            // The former holder's next file is built and not yet issued.
            const { release } = yield* heldRun(world, former.target, { offers: [named('red', red, '999.00')] });
            const refused = yield* claim(world, holder, former.spec.account).pipe(Effect.flip);
            expect(refused).toMatchObject({ code: 'registration_scope_claimed' });

            expect((yield* deactivate(world, former.target)).outcome).toBe('WITHDRAWN');
            const released = yield* act(world, tenantId, (operations) =>
              operations.attestRegistrationRelease(
                { attestationRef: 'ticket-1', targetId: PublicationTargetIdSchema.make(former.target.targetId) },
                OPERATOR,
              ),
            );
            expect(released.outcome).toBe('RELEASED');
            yield* claim(world, holder, former.spec.account);
            const taken = { ...holder, publicKey: testPublicKeyOf(tenantId, holder.targetId) };
            yield* activate(world, taken);
            expect((yield* refresh(world, taken, { offers: [named('blue', blue)] })).outcome).toBe('ISSUED');
            const issued = yield* download(documentPath(taken));
            expect(issued.text).toContain('blue');

            expect((yield* release).outcome).not.toBe('ISSUED');
            expect((yield* download(documentPath(taken))).bytes).toEqual(issued.bytes);
            expect((yield* download(documentPath(former.target))).status).toBe(404);
          }),
        ),
      { timeout: 90_000 },
    );
  },
);
