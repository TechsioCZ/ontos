import { Layer, DateTime, Effect, Predicate, Ref, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ItemIdentityKeySchema, OfferExternalIdSchema } from '../../../src/domain/identifiers.ts';
import { holdOfferKeys } from '../../../src/lifecycle/offer-keys.ts';
import {
  artifactOf,
  builtOf,
  makeLifecycleWorld,
  startedAttempt,
  textBytes,
} from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { admit, buildRun, candidate, intentsOf, refreshCrypto } from '../../support/refresh-world.fixture.ts';
import { Count } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import type { SystemCall } from '../../support/system-actions.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * What a build that does not end well leaves behind (#1739, #1740, #1741), and what a candidate holds at the recipient
 * (#1729), against PostgreSQL. The system Actions run as their handlers without Core's gate.
 */

const S = '"channel_publication"';

const countOf = (world: LifecycleWorld, target: SeededTarget, table: string) =>
  world
    .select(Count, `SELECT count(*)::int AS n FROM ${S}.${table} WHERE target_id = $1`, [target.targetId])
    .pipe(Effect.map(([row]) => row?.n));

const keyOf = ({ externalId, identityKey }: { readonly externalId: string; readonly identityKey: string }) => ({
  externalId: OfferExternalIdSchema.make(externalId),
  identityKey: ItemIdentityKeySchema.make(identityKey),
});

const Attempt = Schema.Struct({ state: Schema.String });
const attemptsOf = (world: LifecycleWorld, target: SeededTarget) =>
  world.select(Attempt, `SELECT state FROM ${S}.generation_attempt WHERE target_id = $1 ORDER BY generation_sequence`, [
    target.targetId,
  ]);

const dueWithin = (world: LifecycleWorld, target: SeededTarget, seconds: number) =>
  world
    .select(
      Count,
      `SELECT count(*)::int AS n FROM ${S}.refresh_schedule WHERE target_id = $1 AND next_due_at <= now() + make_interval(secs => $2)`,
      [target.targetId, seconds],
    )
    .pipe(Effect.map(([row]) => row?.n === 1));

/** An active sitemap with one issued revision, whose evidence is bounded or not. */
const issuedSitemap = Effect.fnUntraced(function* issuedSitemap(world: LifecycleWorld, bounded: boolean) {
  const target = yield* world.seedTarget('SITEMAP');
  yield* admit(world, target);
  yield* buildRun(world, target, yield* candidate(bounded));
  yield* world.run(`UPDATE ${S}.refresh_schedule SET next_due_at = now() WHERE target_id = $1`, [target.targetId]);
  yield* admit(world, target);
  return target;
});

it.layer(Layer.merge(refreshCrypto, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'decides continuity for a build that ends with a defect or vanishes, and brings the target back shortly',
    () =>
      Effect.gen(function* dyingBuilds() {
        const world = yield* makeLifecycleWorld;

        // Nothing states how long the issued revision holds, so a build that dies ends its issuance.
        const unbounded = yield* issuedSitemap(world, false);
        expect(yield* countOf(world, unbounded, 'invalidation')).toBe(0);
        expect(yield* dueWithin(world, unbounded, 120)).toBe(false);
        const died = yield* buildRun(world, unbounded, Effect.die('the builder broke'));
        expect(died).toEqual({ outcome: 'NOT_STAGED', reason: 'MANDATORY_FACT_UNVERIFIABLE' });
        expect(yield* countOf(world, unbounded, 'invalidation')).toBe(1);
        expect(yield* dueWithin(world, unbounded, 61)).toBe(true);

        // A worker that vanished left its attempt running; whoever takes the lease over decides for it too.
        const abandoned = yield* issuedSitemap(world, false);
        yield* world.startAttempt(abandoned);
        yield* world.run(
          `UPDATE ${S}.generation_attempt SET lease_expires_at = now() - interval '1 minute' WHERE target_id = $1 AND state = 'RUNNING'`,
          [abandoned.targetId],
        );
        const taken = yield* buildRun(world, abandoned, yield* candidate(false));
        expect(taken).toMatchObject({ outcome: 'ISSUED' });
        expect(yield* countOf(world, abandoned, 'invalidation')).toBe(1);
        expect((yield* attemptsOf(world, abandoned)).map(({ state }) => state)).toEqual([
          'COMPLETED',
          'FAILED',
          'COMPLETED',
        ]);

        // Bounded evidence that still holds keeps the revision issued.
        const bounded = yield* issuedSitemap(world, true);
        yield* buildRun(world, bounded, Effect.die('the builder broke'));
        expect(yield* countOf(world, bounded, 'invalidation')).toBe(0);
      }),
    90_000,
  );

  suite.effect(
    'builds nothing under a removed enrollment, and finds a lost issuance before building again',
    () =>
      Effect.gen(function* issuance() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* admit(world, target);

        const refused = yield* buildRun(world, target, yield* candidate(true), {
          actions: { refused: ['commerce.channel-publication.revision-builder'] },
        });
        expect(refused).toEqual({ outcome: 'NOT_AUTHORIZED' });
        expect(yield* attemptsOf(world, target)).toEqual([]);
        expect((yield* intentsOf(world, target)).map(({ state }) => state)).toEqual(['REQUESTED']);

        const calls = yield* Ref.make<readonly SystemCall[]>([]);
        const lost = yield* buildRun(world, target, yield* candidate(true), {
          actions: { calls, unanswered: 'ISSUE_ANSWER_LOST' },
        }).pipe(Effect.flip);
        expect(Predicate.isTagged(lost, 'SystemActionUnavailable')).toBe(true);
        const [revision] = yield* world.select(
          Schema.Struct({ id: Schema.String }),
          `SELECT revision_id::text AS id FROM ${S}.published_revision WHERE target_id = $1`,
          [target.targetId],
        );
        expect(yield* Ref.get(calls)).toEqual([
          { action: 'issue', idempotencyKey: `channel-publication.issue:${revision?.id ?? ''}` },
        ]);
        expect((yield* intentsOf(world, target)).map(({ state }) => state)).toEqual(['REQUESTED']);

        // The repeated delivery finds the issued revision met the request and builds nothing.
        const repeated = yield* buildRun(world, target, yield* candidate(true));
        expect(repeated).toEqual({ outcome: 'NOTHING_REQUESTED' });
        expect(yield* attemptsOf(world, target)).toHaveLength(1);
        expect((yield* intentsOf(world, target)).map(({ state }) => state)).toEqual(['SATISFIED']);

        // A worker lost between staging and issuance issued nothing: the repeated delivery builds and issues.
        const staged = yield* world.seedTarget('SITEMAP');
        yield* admit(world, staged);
        yield* buildRun(world, staged, yield* candidate(true), {
          actions: { unanswered: 'ISSUE_NOT_TAKEN' },
        }).pipe(Effect.flip);
        expect(yield* countOf(world, staged, 'published_revision')).toBe(0);
        expect((yield* intentsOf(world, staged)).map(({ state }) => state)).toEqual(['REQUESTED']);
        expect(yield* buildRun(world, staged, yield* candidate(true))).toMatchObject({ outcome: 'ISSUED' });
        expect(yield* attemptsOf(world, staged)).toHaveLength(2);
        expect((yield* intentsOf(world, staged)).map(({ state }) => state)).toEqual(['SATISFIED']);
      }),
    90_000,
  );

  suite.effect(
    'holds the offer ids of a staged candidate, and keeps none that another offer holds',
    () =>
      Effect.gen(function* offerIds() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('GOOGLE_MERCHANT');
        const [claim] = yield* world.select(
          Schema.Struct({ namespace: Schema.String }),
          `SELECT ${S}.canonical_key(ARRAY[account_key, 'cs', coalesce(feed_label, '')]) AS namespace FROM ${S}.recipient_registration_claim WHERE target_id = $1`,
          [target.targetId],
        );
        const namespace = claim?.namespace ?? '';
        const hold = (offers: readonly { readonly externalId: string; readonly identityKey: string }[]) =>
          world.inTenant(target.tenantId, (transaction) =>
            holdOfferKeys(transaction, target.targetId, { namespace, offers: offers.map(keyOf) }),
          );
        const held = world.select(
          Schema.Struct({ external_id: Schema.String, identity_key: Schema.String }),
          `SELECT k.external_id, i.identity_key FROM ${S}.recipient_offer_key k JOIN ${S}.publication_item i ON i.tenant_id = k.tenant_id AND i.id = k.item_id WHERE k.target_id = $1 ORDER BY k.external_id`,
          [target.targetId],
        );
        const first = [{ externalId: 'SKU-1', identityKey: 'offer-a' }];

        expect(yield* hold(first)).toBe(false);
        expect(yield* hold(first)).toBe(false);
        // An offer keeps the id it holds; a changed one is not written beside it.
        expect(yield* hold([{ externalId: 'SKU-9', identityKey: 'offer-a' }])).toBe(false);
        expect(yield* held).toEqual([{ external_id: 'SKU-1', identity_key: 'offer-a' }]);

        expect(
          yield* hold([
            { externalId: 'SKU-2', identityKey: 'offer-b' },
            { externalId: 'SKU-1', identityKey: 'offer-c' },
          ]),
        ).toBe(true);
        expect(yield* held).toHaveLength(1);

        // Staging applies the same rule to the candidate it keeps.
        const attempt = yield* startedAttempt(world, target);
        const feed = yield* artifactOf('feed.xml', 'FEED', textBytes('<rss><channel></channel></rss>'));
        const built = yield* builtOf([feed], { validUntil: DateTime.add(yield* DateTime.now, { hours: 1 }) });
        const colliding = yield* world.inTenant(target.tenantId, (transaction) =>
          world.services(transaction).staging.stage({
            attemptId: attempt.attemptId,
            contextVerified: true,
            fencingToken: attempt.fencingToken,
            outcome: {
              ...built,
              offerKeys: { namespace, offers: [keyOf({ externalId: 'SKU-1', identityKey: 'offer-z' })] },
            },
          }),
        );
        expect(Predicate.isTagged(colliding, 'NotStaged')).toBe(true);
        expect(colliding).toMatchObject({ reason: 'RECIPIENT_KEY_COLLISION' });
        expect(yield* countOf(world, target, 'publication_revision')).toBe(0);
      }),
    90_000,
  );
});
