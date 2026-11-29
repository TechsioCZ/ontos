import type { MigrationMeta } from 'drizzle-orm/migrator';
import { Crypto, Effect, Schema } from 'effect';

import { CORE_MIGRATION_EQUIVALENCES } from '../packages/core-runtime/src/db/migration-equivalence-data.ts';

export const MigrationHistorySchema = Schema.Literals(['contacts', 'core', 'party']);
export type MigrationHistory = typeof MigrationHistorySchema.Type;

export class MigrationEquivalenceError extends Schema.TaggedError<MigrationEquivalenceError>()(
  'MigrationEquivalenceError',
  { history: MigrationHistorySchema, migration: Schema.optionalKey(Schema.String), reason: Schema.String },
) {
  override get message() {
    const migration = this.migration === undefined ? '' : `/${this.migration}`;
    return `[${this.history}${migration}] ${this.reason}`;
  }
}

/** These are historical identities, not a general content-hash deduplication rule. */
export const MIGRATION_EQUIVALENCES = [
  ...CORE_MIGRATION_EQUIVALENCES,
  {
    demo: '20261024090300_party-gateway-scope-rls',
    hash: 'a9567fcdc43f015ae0040122d23a8d8024c4534510ea2fbdb61a587fd0aab674',
    history: 'party',
    main: '20261020063911_party-gateway-scope-rls',
  },
  {
    demo: '20261024090400_legal-entity-scope',
    hash: 'a0232c3232de2bba171fdacc4aa07171fff5dadaf69317c9840f3b90aa3c1db8',
    history: 'party',
    main: '20261020113551_legal-entity-scope',
  },
  {
    demo: '20261024090301_contacts-gateway-scope-rls',
    hash: 'a9416ddd7f51c60f13979f4a6688b8915a60b09a8e7896bfdfe65cefaa82abe9',
    history: 'contacts',
    main: '20261020063912_contacts-gateway-scope-rls',
  },
] as const;

export const MIGRATION_MERGES = {
  contacts: '20261027230000_contacts-migration-equivalence',
  core: '20261027230000_core-migration-equivalence',
  party: '20261027230000_party-migration-equivalence',
} as const;

export const MIGRATION_MERGE_SQL =
  '-- Snapshot-only convergence of the reviewed exact migration identities.\nselect 1;\n';

export const MigrationLedgerRowSchema = Schema.Struct({
  created_at: Schema.Union([Schema.Number, Schema.String, Schema.BigInt]),
  hash: Schema.String,
  id: Schema.Union([Schema.Int, Schema.NumberFromString]).pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0))),
  name: Schema.String,
});
export type MigrationLedgerRow = typeof MigrationLedgerRowSchema.Type;

export interface MigrationEquivalencePlan {
  readonly history: MigrationHistory;
  readonly lineage: 'main' | 'demo';
  /** Full selected history, including applied names. Native Drizzle decides which remain pending. */
  readonly migrations: MigrationMeta[];
}

/** Recognize only the exact Windows checkout of trusted LF owner SQL; never rewrite the journal. */
const matchesWindowsMigrationHash = Effect.fn('MigrationConvergence.matchesWindowsMigrationHash')(function* matches(
  history: MigrationHistory,
  migration: MigrationMeta,
  appliedHash: string,
) {
  const sql = migration.sql.join('--> statement-breakpoint');
  if (sql.includes('\r') || !sql.includes('\n')) {
    return false;
  }
  const crypto = yield* Crypto.Crypto;
  const digest = (text: string) =>
    crypto.digest('SHA-256', new TextEncoder().encode(text)).pipe(
      Effect.map((bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')),
      Effect.mapError(() => new MigrationEquivalenceError({ history, reason: 'Migration hashing failed' })),
    );
  if ((yield* digest(sql)) !== migration.hash) {
    return false;
  }
  return (yield* digest(sql.replaceAll('\n', '\r\n'))) === appliedHash;
});

const validateAppliedMigrations = Effect.fn('MigrationConvergence.validateAppliedMigrations')(function* validate(
  history: MigrationHistory,
  byName: ReadonlyMap<string, MigrationMeta>,
  ledger: readonly MigrationLedgerRow[],
) {
  const names = new Set<string>();
  const ids = new Set<number>();
  for (const row of ledger) {
    const local = byName.get(row.name);
    if (
      names.has(row.name) ||
      ids.has(row.id) ||
      local === undefined ||
      Number(row.created_at) !== local.folderMillis
    ) {
      return yield* new MigrationEquivalenceError({
        history,
        reason: 'Applied migration identity, timestamp or content hash is not recognized',
      });
    }
    if (local.hash !== row.hash && !(yield* matchesWindowsMigrationHash(history, local, row.hash))) {
      return yield* new MigrationEquivalenceError({
        history,
        reason: 'Applied migration identity, timestamp or content hash is not recognized',
      });
    }
    names.add(row.name);
    ids.add(row.id);
  }
  return names;
});

export const planEquivalentMigrations = Effect.fn('MigrationConvergence.planEquivalentMigrations')(function* plan(
  history: MigrationHistory,
  migrations: readonly MigrationMeta[],
  ledger: readonly MigrationLedgerRow[],
) {
  const failure = (reason: string) => new MigrationEquivalenceError({ history, reason });
  const byName = new Map(migrations.map((migration) => [migration.name, migration]));
  if (byName.size !== migrations.length) {
    return yield* failure('Duplicate local migration identity');
  }
  const pairs = MIGRATION_EQUIVALENCES.filter((pair) => pair.history === history);
  for (const pair of pairs) {
    if (byName.get(pair.main)?.hash !== pair.hash || byName.get(pair.demo)?.hash !== pair.hash) {
      return yield* failure('Historical equivalent migration bytes changed or are missing');
    }
  }
  const merge = byName.get(MIGRATION_MERGES[history]);
  if (merge?.sql.join('--> statement-breakpoint') !== MIGRATION_MERGE_SQL) {
    return yield* failure('Snapshot convergence checkpoint is missing or contains unexpected SQL');
  }
  const names = yield* validateAppliedMigrations(history, byName, ledger);
  const mainApplied = pairs.some((pair) => names.has(pair.main));
  const demoApplied = pairs.some((pair) => names.has(pair.demo));
  if (mainApplied && demoApplied) {
    return yield* failure('Both equivalent naming lineages occur in the applied journal');
  }
  const lineage = demoApplied ? 'demo' : 'main';
  let missingPredecessor = false;
  for (const pair of pairs) {
    if (names.has(pair[lineage]) && missingPredecessor) {
      return yield* failure('An equivalent migration has no applied predecessor');
    }
    missingPredecessor ||= !names.has(pair[lineage]);
  }
  if (names.has(MIGRATION_MERGES[history]) && missingPredecessor) {
    return yield* failure('Convergence checkpoint has incomplete historical evidence');
  }
  const excluded = new Set<string>(pairs.map((pair) => (lineage === 'demo' ? pair.main : pair.demo)));
  const appliedHashes = new Map(ledger.map((row) => [row.name, row.hash]));
  return {
    history,
    lineage,
    migrations: migrations
      .filter((migration) => !excluded.has(migration.name))
      .map((migration) => ({
        ...migration,
        // Native Drizzle must compare the original applied evidence, including recognized CRLF hashes.
        hash: appliedHashes.get(migration.name) ?? migration.hash,
        sql: [...migration.sql],
      })),
  } satisfies MigrationEquivalencePlan;
});
