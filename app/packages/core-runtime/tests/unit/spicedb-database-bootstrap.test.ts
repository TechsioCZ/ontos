import { parse } from 'yaml';
import { fileURLToPath } from 'node:url';

import { NodeFileSystem } from '@effect/platform-node';
import { Effect, FileSystem, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { parseSpiceDbDatabaseBootstrapConfig } from '../../src/install/spicedb-database-config.ts';
import { spicedbBootstrapYaml } from '../../src/install/spicedb-bootstrap-schema.ts';

it('bootstraps the fixed SpiceDB role and database with the exact configured password', () => {
  expect(
    parseSpiceDbDatabaseBootstrapConfig({
      DATABASE_ADMIN_URL: 'postgresql://db:admin@db:5432/db',
      SPICEDB_DATABASE_PASSWORD: Redacted.make(' p@ss:w/o%rd#? '),
    }),
  ).toEqual({
    adminUrl: 'postgresql://db:admin@db:5432/db',
    database: 'spicedb',
    password: ' p@ss:w/o%rd#? ',
    user: 'spicedb',
  });
});

it('rejects unsafe SpiceDB database bootstrap configuration', () => {
  for (const environment of [
    {},
    { DATABASE_ADMIN_URL: 'postgresql://db:admin@db:5432/db' },
    { DATABASE_ADMIN_URL: 'postgresql://db:admin@db:5432/db', SPICEDB_DATABASE_PASSWORD: Redacted.make('') },
    { DATABASE_ADMIN_URL: 'mysql://db:admin@db:3306/db', SPICEDB_DATABASE_PASSWORD: Redacted.make('secret') },
    { DATABASE_ADMIN_URL: 'postgresql://spicedb:admin@db:5432/db', SPICEDB_DATABASE_PASSWORD: Redacted.make('secret') },
  ]) {
    expect(() => parseSpiceDbDatabaseBootstrapConfig(environment)).toThrow(Schema.SchemaError);
  }
});

it('generates a schema-only bootstrap file and never a grant', () => {
  const generated = spicedbBootstrapYaml('definition access_human {}\n');
  expect(parse(generated)).toEqual({ schema: 'definition access_human {}' });
});

it.layer(NodeFileSystem.layer)('SpiceDB bootstrap grants', (suite) => {
  suite.effect('starts both environments with a schema and no grants', () =>
    Effect.gen(function* bootstrapGrants() {
      const fs = yield* FileSystem.FileSystem;
      for (const name of ['bootstrap.yaml', 'stage-bootstrap.yaml']) {
        const source = yield* fs.readFileString(fileURLToPath(new URL(`../../spicedb/${name}`, import.meta.url)));
        expect(parse(source)).toEqual({ schema: expect.any(String) });
      }
    }),
  );
});
