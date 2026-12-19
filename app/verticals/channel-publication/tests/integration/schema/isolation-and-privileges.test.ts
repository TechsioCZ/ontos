import { NodeCrypto } from '@effect/platform-node';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { Count, TenantRow, schemaWorld, refusalOf, uuid } from '../../support/schema-world.fixture.ts';

const S = '"channel_publication"';

/*
 * What these tests can and cannot show. The migration owner is a superuser in this environment, so it is exempt from
 * row-level security; every isolation and privilege claim below is therefore proven as the runtime role, and the
 * append-only claims are proven as the owner, which only a trigger can bind.
 */
it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication schema: isolation and privileges',
  (suite) => {
    suite.effect('shows the runtime role only the rows of the installed Tenant, and none without a scope', () =>
      Effect.scoped(
        Effect.gen(function* verifyRowLevelSecurity() {
          const world = yield* schemaWorld;
          const first = yield* world.seedTarget('SITEMAP');
          const second = yield* world.seedTarget('SITEMAP');
          const own = yield* world.selectAsTenant(
            first.tenantId,
            TenantRow,
            `SELECT tenant_id FROM ${S}.publication_target`,
          );
          expect(own.map((row) => row.tenant_id)).toEqual([first.tenantId]);
          const unscoped = yield* world.selectAsRuntime(
            Count,
            `SELECT count(*)::int AS n FROM ${S}.publication_target WHERE tenant_id = $1`,
            [second.tenantId],
          );
          expect(unscoped[0]?.n).toBe(0);
          const crossed = yield* world.selectAsTenant(
            first.tenantId,
            Count,
            `SELECT count(*)::int AS n FROM ${S}.publication_target WHERE tenant_id = $1`,
            [second.tenantId],
          );
          expect(crossed[0]?.n).toBe(0);
        }),
      ),
    );

    suite.effect('refuses a row written for another Tenant with insufficient_privilege (42501)', () =>
      Effect.scoped(
        Effect.gen(function* verifyWriteScope() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const refusal = yield* refusalOf(
            world.asTenantSql(
              yield* uuid,
              `INSERT INTO ${S}.configuration_version (tenant_id, target_id, version, created_by_principal_id) VALUES ($1, $2, 9, $3)`,
              [target.tenantId, target.targetId, yield* uuid],
            ),
          );
          expect(refusal.code).toBe('42501');
        }),
      ),
    );

    suite.effect('refuses the runtime role a column, a delete and a truncate it was never granted (42501)', () =>
      Effect.scoped(
        Effect.gen(function* verifyGrants() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const refusals = yield* Effect.all([
            refusalOf(
              world.asTenantSql(
                target.tenantId,
                `UPDATE ${S}.publication_target SET output = 'HEUREKA' WHERE id = $1`,
                [target.targetId],
              ),
            ),
            refusalOf(
              world.asTenantSql(target.tenantId, `DELETE FROM ${S}.publication_target WHERE id = $1`, [
                target.targetId,
              ]),
            ),
            refusalOf(world.asTenantSql(target.tenantId, `DELETE FROM ${S}.intent_event`)),
            refusalOf(world.asRuntime(`TRUNCATE ${S}.artifact_chunk`)),
            refusalOf(world.asRuntime(`SELECT * FROM ${S}.public_serving_decision('\\x00')`)),
            refusalOf(world.asRuntime(`SELECT ${S}.assert_no_operational_scope()`)),
          ]);
          expect(refusals.map((refusal) => refusal.code)).toEqual(Array.from({ length: 6 }, () => '42501'));
        }),
      ),
    );

    suite.effect('keeps every fact table append-only for the owner as well, by trigger (55000)', () =>
      Effect.scoped(
        Effect.gen(function* verifyAppendOnly() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* world.run(
            `INSERT INTO ${S}.intent_event (tenant_id, target_id, kind, activation_epoch, business_intent_key) VALUES ($1, $2, 'ACTIVATED', 1, $3)`,
            [target.tenantId, target.targetId, `activate-${target.targetId}`],
          );
          const refusals = yield* Effect.all([
            refusalOf(
              world.run(`UPDATE ${S}.intent_event SET activation_epoch = 2 WHERE tenant_id = $1`, [target.tenantId]),
            ),
            refusalOf(world.run(`DELETE FROM ${S}.intent_event WHERE tenant_id = $1`, [target.tenantId])),
            refusalOf(world.run(`TRUNCATE ${S}.intent_event`)),
            refusalOf(
              world.run(`UPDATE ${S}.configuration_version SET version = 2 WHERE tenant_id = $1`, [target.tenantId]),
            ),
          ]);
          expect(refusals.map((refusal) => refusal.code)).toEqual(['55000', '55000', '55000', '55000']);
        }),
      ),
    );

    suite.effect(
      'rejects a sitemap that was never activated, a feed that starts active, and a context that is not one',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyOutputContextChecks() {
            const world = yield* schemaWorld;
            const insert = (
              output: string,
              state: string,
              epoch: number,
              host: string | null,
              language: string | null,
            ) =>
              world.run(
                `INSERT INTO ${S}.publication_target (tenant_id, output, storefront_app_id, storefront_application_id, channel, language, selling_legal_entity_id, market_id, currency, site_host, site_path_prefix, identity_key, public_key_digest, intent_state, activation_epoch, created_by_principal_id)
             VALUES (gen_random_uuid(), $1, 'shop', gen_random_uuid(), 'B2C', $4, CASE WHEN $4::text IS NULL THEN NULL ELSE gen_random_uuid() END, CASE WHEN $4::text IS NULL THEN NULL ELSE 'm' END, CASE WHEN $4::text IS NULL THEN NULL ELSE 'CZK' END, $5, CASE WHEN $5::text IS NULL THEN NULL ELSE '/' END, gen_random_uuid()::text, sha256(convert_to(gen_random_uuid()::text, 'UTF8')), $2, $3, gen_random_uuid())`,
                [output, state, epoch, language, host],
              );
            const refusals = yield* Effect.all([
              refusalOf(insert('SITEMAP', 'NEVER_ACTIVATED', 0, 'obchod.cz', null)),
              refusalOf(insert('HEUREKA', 'ACTIVE', 0, null, 'cs')),
              refusalOf(insert('HEUREKA', 'NEVER_ACTIVATED', 0, 'obchod.cz', 'cs')),
              refusalOf(insert('SEZNAM', 'NEVER_ACTIVATED', 0, null, 'cs')),
            ]);
            // A start that no target may have is refused by the initial-state guard (55000, `foundation-bounds.test.ts`); a
            // context that no target may hold is refused by its check (23514).
            expect(refusals.map((refusal) => refusal.code)).toEqual(['55000', '55000', '23514', '23514']);
          }),
        ),
    );
  },
);
