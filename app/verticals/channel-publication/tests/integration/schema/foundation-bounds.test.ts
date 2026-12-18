import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { schemaWorld, refusalOf, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';

const S = '"channel_publication"';
type World = Effect.Success<typeof schemaWorld>;

const Reasons = Schema.Struct({ reasons: Schema.Array(Schema.String) });
const PostgresMessage = Schema.Struct({
  cause: Schema.Struct({ cause: Schema.Struct({ message: Schema.String }) }),
});
const decodeMessage = Schema.decodeUnknownOption(PostgresMessage);

/** The message PostgreSQL raised, which is where the trigger lists the reasons it refused a switch for. */
const messageOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) =>
      Option.match(decodeMessage(failure), { onNone: () => 'no message', onSome: ({ cause }) => cause.cause.message }),
    ),
  );

/**
 * A target inserted as the runtime role, in the Tenant scope, the way a create operation would: the configuration
 * version the target points at goes in the same transaction because the pointer is deferred.
 */
const insertTargetAsRuntime = Effect.fnUntraced(function* insertTargetAsRuntime(
  world: World,
  start: {
    readonly activationEpoch: number;
    readonly generationSequence?: number;
    readonly intentState: string;
    readonly output: string;
    readonly siteHost?: string;
  },
) {
  const tenantId = yield* uuid;
  const targetId = yield* uuid;
  const sitemap = start.output === 'SITEMAP';
  return yield* world.asTenant(
    tenantId,
    Effect.gen(function* insertTarget() {
      yield* world.runtime.unsafe(
        `INSERT INTO ${S}.publication_target (tenant_id, id, output, storefront_app_id, storefront_application_id, channel, language, selling_legal_entity_id, market_id, currency, site_host, site_path_prefix, identity_key, public_key_digest, intent_state, activation_epoch, generation_sequence, created_by_principal_id)
         VALUES ($1, $2, $3, 'shop', gen_random_uuid(), 'B2C', $4, $5, $6, $7, $8, $9, $10, sha256(convert_to($10, 'UTF8')), $11, $12, $13, gen_random_uuid())`,
        [
          tenantId,
          targetId,
          start.output,
          sitemap ? null : 'cs',
          sitemap ? null : yield* uuid,
          sitemap ? null : 'cz-market',
          sitemap ? null : 'CZK',
          sitemap ? (start.siteHost ?? 'start.obchod.cz') : null,
          sitemap ? '/' : null,
          `start-${targetId}`,
          start.intentState,
          start.activationEpoch,
          start.generationSequence ?? 0,
        ],
      );
      yield* world.runtime.unsafe(
        `INSERT INTO ${S}.configuration_version (tenant_id, target_id, version, created_by_principal_id) VALUES ($1, $2, 1, gen_random_uuid())`,
        [tenantId, targetId],
      );
    }),
  );
});

const reasonsFor = Effect.fnUntraced(function* reasonsFor(world: World, target: SeededTarget, revisionId: string) {
  const [row] = yield* world.selectAsTenant(
    target.tenantId,
    Reasons,
    `SELECT ${S}.switch_refusals($1, $2, $3, NULL) AS reasons`,
    [target.tenantId, target.targetId, revisionId],
  );
  return [...(row?.reasons ?? [])].toSorted();
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication schema: where a target starts, its host, and what ends an epoch',
  (suite) => {
    suite.effect('creates a target only in the state its lifecycle starts from, whoever inserts it (55000)', () =>
      Effect.scoped(
        Effect.gen(function* verifyInitialState() {
          const world = yield* schemaWorld;
          // The two valid starts are accepted for the runtime role in its Tenant scope.
          yield* insertTargetAsRuntime(world, { activationEpoch: 1, intentState: 'ACTIVE', output: 'SITEMAP' });
          yield* insertTargetAsRuntime(world, { activationEpoch: 0, intentState: 'NEVER_ACTIVATED', output: 'ZBOZI' });

          const refusals = yield* Effect.all([
            // A feed already active at an epoch it never opened, with no event and no registration.
            refusalOf(insertTargetAsRuntime(world, { activationEpoch: 99, intentState: 'ACTIVE', output: 'HEUREKA' })),
            refusalOf(
              insertTargetAsRuntime(world, { activationEpoch: 1, intentState: 'ACTIVE', output: 'GOOGLE_MERCHANT' }),
            ),
            // A withdrawn target that claims a sequence it never produced.
            refusalOf(
              insertTargetAsRuntime(world, {
                activationEpoch: 1,
                generationSequence: 100,
                intentState: 'WITHDRAWN',
                output: 'ZBOZI',
              }),
            ),
            // A sitemap exists active in its first epoch and nowhere else, and a feed never starts with a sequence.
            refusalOf(
              insertTargetAsRuntime(world, { activationEpoch: 0, intentState: 'NEVER_ACTIVATED', output: 'SITEMAP' }),
            ),
            refusalOf(insertTargetAsRuntime(world, { activationEpoch: 2, intentState: 'ACTIVE', output: 'SITEMAP' })),
            refusalOf(
              insertTargetAsRuntime(world, {
                activationEpoch: 0,
                generationSequence: 5,
                intentState: 'NEVER_ACTIVATED',
                output: 'HEUREKA',
              }),
            ),
          ]);
          expect(refusals.map((refusal) => refusal.code)).toEqual([
            '55000',
            '55000',
            '55000',
            '55000',
            '55000',
            '55000',
          ]);

          const stored = yield* world.select(
            Schema.Struct({ n: Schema.Number }),
            `SELECT count(*)::int AS n FROM ${S}.publication_target WHERE intent_state <> CASE WHEN output = 'SITEMAP' THEN 'ACTIVE' ELSE 'NEVER_ACTIVATED' END`,
          );
          expect(stored[0]?.n).toBe(0);
        }),
      ),
    );

    suite.effect('refuses another spelling of a site host, so one scope is one scope (23514)', () =>
      Effect.scoped(
        Effect.gen(function* verifyHostCase() {
          const world = yield* schemaWorld;
          const upper = yield* refusalOf(world.seedTarget('SITEMAP', undefined, { siteHost: 'SHOP5.example' }));
          expect(upper).toMatchObject({ code: '23514', constraint: 'publication_target_host_lowercase_ck' });
          const mixed = yield* refusalOf(
            insertTargetAsRuntime(world, {
              activationEpoch: 1,
              intentState: 'ACTIVE',
              output: 'SITEMAP',
              siteHost: 'Shop5.example',
            }),
          );
          expect(mixed).toMatchObject({ code: '23514', constraint: 'publication_target_host_lowercase_ck' });
          yield* world.seedTarget('SITEMAP', undefined, { siteHost: 'shop5.example' });
        }),
      ),
    );

    suite.effect(
      'ends an epoch with the withdrawal record alone: no revision of it becomes the published one (55000)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyWithdrawalRecord() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const candidate = yield* world.buildRevision(target);
            expect(yield* reasonsFor(world, target, candidate.revisionId)).toEqual([]);

            // The withdrawal row and its event are committed, the target row still says ACTIVE.
            yield* world.intentEvent(target, 'WITHDRAWN', 1);
            yield* world.run(
              `INSERT INTO ${S}.withdrawal (tenant_id, target_id, activation_epoch, business_intent_key) VALUES ($1, $2, 1, $3)`,
              [target.tenantId, target.targetId, `withdrawal-${yield* uuid}`],
            );
            expect(yield* reasonsFor(world, target, candidate.revisionId)).toEqual(['TARGET_NOT_ACTIVE']);

            const refused = yield* refusalOf(world.publish(target, candidate.revisionId));
            expect(refused.code).toBe('55000');
            const pointers = yield* world.select(
              Schema.Struct({ n: Schema.Number }),
              `SELECT count(*)::int AS n FROM ${S}.published_revision WHERE tenant_id = $1 AND target_id = $2`,
              [target.tenantId, target.targetId],
            );
            expect(pointers[0]?.n).toBe(0);
          }),
        ),
    );

    suite.effect('names a stale expected previous revision once in the refusal, not twice', () =>
      Effect.scoped(
        Effect.gen(function* verifyReasonOnce() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const published = yield* world.buildRevision(target);
          yield* world.publish(target, published.revisionId);
          const candidate = yield* world.buildRevision(target);
          const message = yield* messageOf(world.publish(target, candidate.revisionId, candidate.revisionId));
          expect(message).toBe('PUBLISHED_REVISION_CHANGED');
        }),
      ),
    );
  },
);
