import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { NodeCrypto } from '@effect/platform-node';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { scratchDatabase } from '../../support/scratch-database.fixture.ts';

const S = '"channel_publication"';
const VERIFIER = fileURLToPath(new URL('../../../scripts/verify-db-schema.mts', import.meta.url));
const TENANT_PREDICATE = `tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid`;

/*
 * `db:verify` is the gate that says the database is the one the code was written for. These tests run the real script
 * against a scratch database that was migrated exactly as `db:migrate` does, then change one thing a name alone would not
 * show and require the script to fail: a policy that still carries its name and its tenant setting but no longer
 * isolates, a command that is wider, a unique key over other columns under the same name, a partial key that covers
 * fewer rows, a type or a rewrite rule no migration made. The first test is the control: the same script passes on the
 * untouched database, so a failure below is the change and not the harness.
 */
const verifyDatabase = (adminUrl: string, runtimeUrl: string) => {
  // `env` sets the two connection strings and leaves the rest of the inherited environment as the test run has it.
  const run = spawnSync(
    '/usr/bin/env',
    [`DATABASE_ADMIN_URL=${adminUrl}`, `DATABASE_URL=${runtimeUrl}`, process.execPath, VERIFIER],
    { encoding: 'utf-8', timeout: 60_000 },
  );
  return { failed: run.status !== 0, report: `${run.stdout}${run.stderr}${run.error?.message ?? ''}` };
};

const mutated = (statements: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* mutateAndVerify() {
      const scratch = yield* scratchDatabase;
      // The verifier also requires the migration journal; the scratch database applies the statements without Drizzle.
      yield* scratch.admin.unsafe(`CREATE SCHEMA drizzle`);
      yield* scratch.admin.unsafe(
        `CREATE TABLE drizzle.__drizzle_migrations_channel_publication (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
      );
      yield* Effect.forEach(statements, (statement) => scratch.admin.unsafe(statement), {
        concurrency: 1,
        discard: true,
      });
      return verifyDatabase(scratch.adminUrl, scratch.runtimeUrl);
    }),
  );

const DRIFTS: readonly (readonly [name: string, statements: readonly string[], mismatch: string])[] = [
  [
    'a tenant policy predicate weakened to always true while it still names the tenant setting',
    [`ALTER POLICY publication_target_tenant_select ON ${S}.publication_target USING (true OR ${TENANT_PREDICATE})`],
    'definitions mismatch',
  ],
  [
    'a tenant policy command widened from SELECT to ALL under the same name',
    [
      `DROP POLICY publication_target_tenant_select ON ${S}.publication_target`,
      `CREATE POLICY publication_target_tenant_select ON ${S}.publication_target FOR ALL TO ontos_runtime USING (${TENANT_PREDICATE})`,
    ],
    'definitions mismatch',
  ],
  [
    'a tenant insert policy whose check no longer isolates',
    [
      `DROP POLICY publication_target_tenant_insert ON ${S}.publication_target`,
      `CREATE POLICY publication_target_tenant_insert ON ${S}.publication_target FOR INSERT TO ontos_runtime WITH CHECK (tenant_id IS NOT NULL OR ${TENANT_PREDICATE})`,
    ],
    'definitions mismatch',
  ],
  [
    'a unique index over other columns under the same name',
    [
      `DROP INDEX ${S}.publication_target_sitemap_scope_uk`,
      `CREATE UNIQUE INDEX publication_target_sitemap_scope_uk ON ${S}.publication_target (tenant_id, site_host, site_path_prefix) WHERE output = 'SITEMAP'`,
    ],
    'definitions mismatch',
  ],
  [
    'a partial unique index whose predicate covers fewer rows under the same name',
    [
      `DROP INDEX ${S}.publication_target_feed_scope_uk`,
      `CREATE UNIQUE INDEX publication_target_feed_scope_uk ON ${S}.publication_target (tenant_id, output, storefront_application_id, channel, language, market_id, selling_legal_entity_id, currency) WHERE output = 'HEUREKA'`,
    ],
    'definitions mismatch',
  ],
  [
    'a column default changed under the same name',
    [`ALTER TABLE ${S}.publication_target ALTER COLUMN audience SET DEFAULT 'COUNTERPARTY'`],
    'definitions mismatch',
  ],
  [
    'an enum type no migration made',
    [`CREATE TYPE ${S}.rogue_state AS ENUM ('A', 'B')`],
    'types and rewrite rules mismatch',
  ],
  [
    'a rewrite rule that swallows inserts',
    [`CREATE RULE rogue_swallow AS ON INSERT TO ${S}.change_signal DO INSTEAD NOTHING`],
    'types and rewrite rules mismatch',
  ],
  [
    'a view in the schema',
    [`CREATE VIEW ${S}.rogue_view AS SELECT tenant_id FROM ${S}.publication_target`],
    'column catalog mismatch',
  ],
  [
    'a materialized view in the schema, which has no column in the information schema',
    [`CREATE MATERIALIZED VIEW ${S}.rogue_snapshot AS SELECT tenant_id FROM ${S}.publication_target`],
    'definitions mismatch',
  ],
];

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication verifier: drift it must catch',
  (suite) => {
    suite.effect('passes on a database migrated by the committed migrations (the control)', () =>
      Effect.gen(function* verifyUntouched() {
        const verdict = yield* mutated([]);
        expect(verdict.report).toContain('Verified');
        expect(verdict.failed).toBe(false);
      }),
    );

    for (const [name, statements, mismatch] of DRIFTS) {
      suite.effect(`fails on ${name}`, () =>
        Effect.gen(function* verifyDrift() {
          const verdict = yield* mutated(statements);
          expect(verdict.failed).toBe(true);
          expect(verdict.report).toContain(mismatch);
        }),
      );
    }
  },
);
