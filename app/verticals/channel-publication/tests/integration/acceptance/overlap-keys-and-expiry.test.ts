import { Effect, Layer, Option, Order, Predicate, Schema } from 'effect';
import type { DateTime } from 'effect';
import { expect, it } from 'effect-rstest';

import { ConfigurationVersionSchema, PublicationTargetIdSchema } from '../../../src/domain/identifiers.ts';
import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import type { BuildOutcome } from '../../../src/ports/output-builder.ts';
import {
  acceptanceServices,
  act,
  activate,
  activeFeed,
  buildersOver,
  documentPath,
  feedPayloadOf,
  heldBuild,
  lastFailureReason,
  makeAcceptanceWorld,
  newApplication,
  OPERATOR,
  ownerInputs,
  refresh,
  requestRefresh,
  scheduledRefresh,
  serve,
  setExclusion,
  stateOf,
  workerRun,
} from '../../support/acceptance-world.fixture.ts';
import type { FeedSpec, OwnerFacts } from '../../support/acceptance-world.fixture.ts';
import { configurationOf, offer, selectionOf, uuid as selectionId } from '../../support/feed-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { instantIn, pastInstant } from '../../support/real-time.fixture.ts';
import { admit } from '../../support/refresh-world.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { feedItemsOf, textOf } from '../../support/xml-wellformed.ts';

/*
 * Acceptance of #1741, #1743, #1746 and #1747 for the D27 layer: a manual and an automatic build of one target that
 * overlap, an exclusion taken back, a key conflict that a configuration change brings in, a public B2B feed against an
 * active B2C source and evidence that expires while a build is held. Real PostgreSQL, worker and socket; test owners and
 * the test-owned serving boundary, so none of it is an integrated PASS.
 */

const red = selectionOf({ variantId: selectionId(11) });
const blue = selectionOf({ variantId: selectionId(12) });

const named = (name: string, selection: typeof red, price = '120.00') =>
  offer(selection, {
    address: `https://obchod.cz/p/${name}`,
    description: { brandName: 'Acme', description: `Description of ${name}.`, name },
    price,
  });

const priced = (price: string): OwnerFacts => ({ offers: [named('red', red, price)] });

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

const Intent = Schema.Struct({
  attempt: Schema.OptionFromNullOr(Schema.String),
  kind: Schema.String,
  state: Schema.String,
});

/** The requests of the target, oldest first, with the attempt that answered each. */
const requestsOf = (world: LifecycleWorld, target: SeededTarget) =>
  world.select(
    Intent,
    `SELECT kind, state, satisfied_by_attempt_id::text AS attempt FROM "channel_publication".refresh_intent
     WHERE target_id = $1 ORDER BY requested_at`,
    [target.targetId],
  );

const issuances = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(Count, `SELECT count(*)::int AS n FROM "channel_publication".issuance WHERE target_id = $1`, [
      target.targetId,
    ])
    .pipe(Effect.map((rows) => rows[0]?.n));

const expireRunningLease = (world: LifecycleWorld, target: SeededTarget) =>
  world.run(
    `UPDATE "channel_publication".generation_attempt SET lease_expires_at = now() - interval '1 second'
     WHERE target_id = $1 AND state = 'RUNNING'`,
    [target.targetId],
  );

const buildersOf = (world: LifecycleWorld, facts: OwnerFacts) => buildersOver(world, ownerInputs(facts));

/** The prices a served Heureka feed states. */
const pricesIn = (text: string) => feedItemsOf(text).map((item) => textOf(item, 'PRICE_VAT'));

/** Every evidence statement of a build bounded by one instant, as an owner that states how long it holds would. */
const boundedUntil = (builders: Layer.Layer<OutputBuilders>, validUntil: DateTime.Utc) => {
  const bounded = (outcome: BuildOutcome): BuildOutcome =>
    Predicate.isTagged(outcome, 'Built')
      ? { ...outcome, evidence: outcome.evidence.map((stated) => ({ ...stated, validUntil })) }
      : outcome;
  return Layer.effect(
    OutputBuilders,
    OutputBuilders.pipe(
      Effect.map(({ build }) => ({
        build: (request: Parameters<typeof build>[0]) => build(request).pipe(Effect.map(bounded)),
      })),
    ),
  ).pipe(Layer.provide(builders));
};

it.layer(acceptanceServices, { excludeTestServices: true })(
  'acceptance #1741 and #1746: overlapping work, new key conflicts and expiring evidence',
  (suite) => {
    suite.effect(
      'a manual and an automatic build that overlap share one lifecycle and neither goes back or loses the newer change',
      () =>
        Effect.scoped(
          Effect.gen(function* overlapping() {
            const world = yield* makeAcceptanceWorld;
            const { target } = yield* shop(world, yield* uuid);
            yield* refresh(world, target, priced('120.00'));
            const { download } = yield* serve(world);
            const served = download(documentPath(target)).pipe(Effect.map(({ text }) => pricesIn(text)));

            // The automatic batch is running; the price changes and the operator asks for a batch of their own.
            expect((yield* scheduledRefresh(world, target)).result.outcome).toBe('ADMITTED');
            const automatic = yield* heldBuild(world, target, buildersOf(world, priced('125.00')));
            yield* requestRefresh(world, target);
            expect((yield* workerRun(world, target, buildersOf(world, priced('130.00')))).outcome).toBe('BUSY');
            expect((yield* automatic.release).outcome).toBe('ISSUED');
            expect(yield* served).toEqual(['125.00']);
            // The request made after that build started is still open, and the next delivery builds the newer facts.
            const open = yield* requestsOf(world, target);
            expect(open.at(-1)).toEqual({ attempt: Option.none(), kind: 'MANUAL', state: 'REQUESTED' });
            expect((yield* workerRun(world, target, buildersOf(world, priced('130.00')))).outcome).toBe('ISSUED');
            expect(yield* served).toEqual(['130.00']);
            const [scheduled, manual] = (yield* requestsOf(world, target)).slice(-2);
            expect([scheduled?.state, manual?.state]).toEqual(['SATISFIED', 'SATISFIED']);
            expect([scheduled?.kind, manual?.kind]).toEqual(['SCHEDULED', 'MANUAL']);
            expect(scheduled?.attempt).not.toBe(manual?.attempt);
            expect(yield* issuances(world, target)).toBe(3);

            // The other way round: a manual batch outlives its lease and the automatic one overtakes it.
            yield* requestRefresh(world, target);
            const slow = yield* heldBuild(world, target, buildersOf(world, priced('140.00')));
            yield* expireRunningLease(world, target);
            yield* scheduledRefresh(world, target);
            expect((yield* workerRun(world, target, buildersOf(world, priced('150.00')))).outcome).toBe('ISSUED');
            expect((yield* slow.release).outcome).toBe('SUPERSEDED');
            expect(yield* served).toEqual(['150.00']);
            expect(yield* issuances(world, target)).toBe(4);
            const states = (yield* requestsOf(world, target)).map(({ state }) => state);
            expect(states).not.toContain('REQUESTED');
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'an exclusion taken back is judged again by the next build, and a build forces no ineligible offer in',
      () =>
        Effect.scoped(
          Effect.gen(function* exclusionRemoved() {
            const world = yield* makeAcceptanceWorld;
            const { target } = yield* shop(world, yield* uuid);
            const facts = { offers: [named('red', red), named('blue', blue)] };
            yield* refresh(world, target, facts);
            const { download } = yield* serve(world);
            const names = download(documentPath(target)).pipe(
              Effect.map(({ text }) =>
                feedItemsOf(text)
                  .map((item) => textOf(item, 'PRODUCTNAME') ?? '')
                  .toSorted(Order.String),
              ),
            );
            yield* setExclusion(world, target, blue, true);
            expect((yield* refresh(world, target, facts)).outcome).toBe('ISSUED');
            expect(yield* names).toEqual(['red']);

            // The removal asks for the rebuild itself: the admission finds the target due without a manual request.
            yield* setExclusion(world, target, blue, false);
            expect((yield* admit(world, target)).result.outcome).toBe('ADMITTED');
            expect((yield* workerRun(world, target, buildersOf(world, facts))).outcome).toBe('ISSUED');
            expect(yield* names).toEqual(['blue', 'red']);

            // The same removal of an offer its owner no longer discloses brings nothing back.
            yield* setExclusion(world, target, blue, true);
            yield* refresh(world, target, facts);
            yield* setExclusion(world, target, blue, false);
            yield* admit(world, target);
            const undisclosed = { offers: [named('red', red), { ...named('blue', blue), disclosed: false }] };
            expect((yield* workerRun(world, target, buildersOf(world, undisclosed))).outcome).toBe('ISSUED');
            expect(yield* names).toEqual(['red']);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a configuration change that brings in an offer another source holds is not issued, an independent one is',
      () =>
        Effect.scoped(
          Effect.gen(function* conflictByChange() {
            const world = yield* makeAcceptanceWorld;
            const tenantId = yield* uuid;
            const account = yield* uuid;
            const engraved = selectionOf({ variantId: selectionId(21), ...configurationOf(1) });
            const painted = selectionOf({
              variantId: selectionId(22),
              ...configurationOf(2, [{ choiceKey: 'colour', value: 'red' }]),
            });
            const facts = { offers: [named('engraved', engraved), named('painted', painted), named('blue', blue)] };
            const choose = Effect.fnUntraced(function* choose(target: SeededTarget, selection: typeof engraved) {
              const { currentConfigurationVersion } = yield* stateOf(world, target);
              return yield* act(world, tenantId, (operations, collector) =>
                operations.updateConfiguration(
                  collector,
                  {
                    expectedConfigurationVersion: ConfigurationVersionSchema.make(currentConfigurationVersion),
                    selectConfigurations: [selection],
                    targetId: PublicationTargetIdSchema.make(target.targetId),
                  },
                  OPERATOR,
                ),
              );
            });

            // One Heureka account, two sources of it: one id namespace. An unchosen configuration is not listed.
            const holder = yield* shop(world, tenantId, { account });
            const changing = yield* shop(world, tenantId, { account, source: 'second-source' });
            yield* choose(holder.target, engraved);
            expect((yield* refresh(world, holder.target, { offers: [named('engraved', engraved)] })).outcome).toBe(
              'ISSUED',
            );
            expect((yield* refresh(world, changing.target, facts)).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const before = yield* download(documentPath(holder.target));

            // The independent key passes the same change.
            yield* choose(changing.target, painted);
            expect((yield* refresh(world, changing.target, facts)).outcome).toBe('ISSUED');
            expect((yield* download(documentPath(changing.target))).text).toContain('painted');

            // The change that names the held offer is stored, and the build it asks for issues nothing.
            yield* choose(changing.target, engraved);
            expect((yield* refresh(world, changing.target, facts)).outcome).not.toBe('ISSUED');
            expect(yield* lastFailureReason(world, changing.target)).toBe('RECIPIENT_KEY_COLLISION');
            const stopped = yield* download(documentPath(changing.target));
            expect(stopped.text).not.toContain('engraved');
            expect((yield* download(documentPath(holder.target))).bytes).toEqual(before.bytes);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a public B2B feed cannot be activated on the source an active B2C feed holds, and B2C goes on',
      () =>
        Effect.scoped(
          Effect.gen(function* sharedSource() {
            const world = yield* makeAcceptanceWorld;
            const tenantId = yield* uuid;
            const retail = yield* shop(world, tenantId);
            yield* refresh(world, retail.target, { offers: [named('red', red, '120.00')] });
            const { download } = yield* serve(world);
            const before = yield* download(documentPath(retail.target));

            // The same application, language, recipient account and source, for another public channel.
            const spec = { ...retail.spec, channel: 'B2B' as const };
            const payload = yield* feedPayloadOf(spec);
            const created = yield* act(world, tenantId, (operations, collector) =>
              operations.createTarget({ collector, payload: { context: payload.context }, principalId: OPERATOR }),
            );
            const wholesale = {
              output: 'HEUREKA',
              publicKey: retail.target.publicKey,
              targetId: created.targetId,
              tenantId,
            } satisfies SeededTarget;
            expect(wholesale.targetId).not.toBe(retail.target.targetId);
            const registration = payload.registration ?? (yield* Effect.die('a feed payload has a registration'));
            const conflict = yield* act(world, tenantId, (operations, collector) =>
              operations.updateConfiguration(
                collector,
                {
                  expectedConfigurationVersion: ConfigurationVersionSchema.make(1),
                  registration,
                  targetId: PublicationTargetIdSchema.make(wholesale.targetId),
                },
                OPERATOR,
              ),
            ).pipe(Effect.flip);
            expect(Predicate.isTagged(conflict, 'RegistrationScopeClaimed')).toBe(true);
            const refused = yield* activate(world, wholesale).pipe(Effect.flip);
            expect(Predicate.isTagged(refused, 'RegistrationNotHeld')).toBe(true);

            // No second claim, account or merged context appears, and nothing of the B2B feed is ever built.
            const [claims] = yield* world.select(
              Count,
              `SELECT count(*)::int AS n FROM "channel_publication".recipient_registration_claim WHERE tenant_id = $1`,
              [tenantId],
            );
            expect(claims?.n).toBe(1);
            const [published] = yield* world.select(
              Count,
              `SELECT count(*)::int AS n FROM "channel_publication".published_revision WHERE target_id = $1`,
              [wholesale.targetId],
            );
            expect(published?.n).toBe(0);
            expect((yield* refresh(world, retail.target, { offers: [named('red', red, '121.00')] })).outcome).toBe(
              'ISSUED',
            );
            const after = yield* download(documentPath(retail.target));
            expect([before.status, after.status]).toEqual([200, 200]);
            expect(pricesIn(after.text)).toEqual(['121.00']);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'evidence that expires while a build is held keeps that build from being issued and nothing expired served',
      () =>
        Effect.scoped(
          Effect.gen(function* expiryDuringBuild() {
            const world = yield* makeAcceptanceWorld;
            const { target } = yield* shop(world, yield* uuid);
            const validUntil = yield* instantIn(4);
            yield* requestRefresh(world, target);
            expect(
              (yield* workerRun(world, target, boundedUntil(buildersOf(world, priced('120.00')), validUntil))).outcome,
            ).toBe('ISSUED');
            const { download } = yield* serve(world);
            const before = yield* download(documentPath(target));
            expect(before.status).toBe(200);

            yield* requestRefresh(world, target);
            const held = yield* heldBuild(world, target, boundedUntil(buildersOf(world, priced('130.00')), validUntil));
            yield* pastInstant(validUntil);
            expect(yield* held.release).toMatchObject({ outcome: 'CANDIDATE_KEPT', reasons: ['EVIDENCE_EXPIRED'] });
            expect(yield* issuances(world, target)).toBe(1);
            const after = yield* download(documentPath(target), { 'if-none-match': before.headers['etag'] ?? '' });
            expect([after.status, after.headers['cache-control']]).toEqual([503, 'no-store']);
            expect(after.text).not.toContain('130.00');
            expect(after.text).not.toContain('120.00');
          }),
        ),
      { timeout: 90_000 },
    );
  },
);
