import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';

import { recoveryResetLedger } from '../../src/portal-auth/persistence/portal-auth-tables.ts';

const MIGRATIONS = new URL('../../drizzle-portal-auth/', import.meta.url);
const SOURCE_ROOTS = [new URL('../../src/', import.meta.url), new URL('../../api/', import.meta.url)];
const RETIRED_COLUMNS = [
  'verification_possible_submissions',
  'verification_refused_submissions',
  'verification_send_claimed',
] as const;
const RETIRED_PROPERTIES = [
  'verificationPossibleSubmissions',
  'verificationRefusedSubmissions',
  'verificationSendClaimed',
] as const;
/** The one file that still names them: the Drizzle schema keeps them as unused legacy columns (AD-3). */
const SCHEMA_FILE = new URL('../../src/portal-auth/persistence/portal-auth-tables.ts', import.meta.url).href;

const migrationSqlOf = (folder: string) => readFileSync(new URL(`${folder}/migration.sql`, MIGRATIONS), 'utf-8');
const sourceFilesUnder = (directory: URL): readonly string[] =>
  readdirSync(fileURLToPath(directory), { encoding: 'utf-8', recursive: true })
    .filter((path) => path.endsWith('.ts'))
    .map((path) => new URL(path, directory).href);

it('drops only the reset email fingerprint, leaving existing token keys and bindings intact', () => {
  expect(migrationSqlOf('20261216223526_drop-reset-email-fingerprint').trim()).toBe(
    'ALTER TABLE "commerce_auth"."recovery_reset_ledger" DROP COLUMN "identifier_digest";',
  );
  // Drizzle names even omitted columns in INSERTs, so a nullable field would still break issuance.
  expect(getTableConfig(recoveryResetLedger).columns.map((column) => column.name)).not.toContain('identifier_digest');
});

it('keeps the three retired Auth columns for a rolling deploy and a rollback: no migration drops them', () => {
  const folders = readdirSync(fileURLToPath(MIGRATIONS), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const addsReleasedDigest = folders.filter((folder) =>
    migrationSqlOf(folder).includes('ADD COLUMN "released_content_digests"'),
  );
  expect(addsReleasedDigest).toHaveLength(1);
  for (const folder of folders) {
    const sql = migrationSqlOf(folder);
    for (const column of RETIRED_COLUMNS) {
      expect(sql).not.toContain(`DROP COLUMN "${column}"`);
    }
  }
});

it('never reads or writes the retired Auth columns outside the schema that keeps them', () => {
  const offenders = SOURCE_ROOTS.flatMap(sourceFilesUnder)
    .filter((file) => file !== SCHEMA_FILE)
    .filter((file) => {
      const text = readFileSync(new URL(file), 'utf-8');
      return [...RETIRED_COLUMNS, ...RETIRED_PROPERTIES].some((name) => text.includes(name));
    });
  expect(offenders).toEqual([]);
});
