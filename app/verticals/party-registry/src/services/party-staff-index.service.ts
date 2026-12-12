import { findPostgresFailure } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime/operations/context';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAliasWriteInput,
  CoreSearchStaffEpochState,
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { and, asc, eq, gt, inArray, notExists, sql } from 'drizzle-orm';
import { Context, Effect, Option, Schema } from 'effect';

import { PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import type { PartyPersistenceUnavailableError } from '../../shared/domain/identity-contracts.ts';
import { counterparties, parties, partyAliases } from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';
import {
  backfillPartyStaffIndexEntry,
  flipPartyStaffIndexRebuild,
  partyStaffIndexUnit,
  tombstonePartyStaffIndexEntry,
  upsertPartyStaffIndexEntry,
} from '../search/party.staff-index.ts';
import type { PartyStaffIndexEntry } from '../search/party.staff-index.ts';

/*
 * The Party unit of the OntOS Search staff corpus (F-3, F-8).
 *
 * A Party is a tenant-wide record: it has no Legal Entity, and its staff LIST read (Party Search,
 * `party.registry.party.search`) is decided with `legalEntityScope: 'optional'`. Every Party entry
 * therefore carries no Legal Entity and is visible exactly to a caller whose Party LIST decision
 * admits the tenant-wide context. That read has no row selector, so the visibility is complete in
 * the record key.
 *
 * One entry per canonical, unarchived Party: its display name, the `title` field of Party Search
 * (title, weight class A) under that read's name field grant
 * (`party.registry.party-search-identity.read`, O17, O25). Nothing else is indexed: the names of
 * Parties merged into it are matched by Party Search but never returned by it, so no field of the
 * LIST read proves their gate; official identifiers and contacts have a validity interval (a future
 * start, a scheduled end) that a stored entry cannot follow without a later write. Both stay
 * available only through the governed Party reads that decide them. Addresses, provenance and
 * display values are never read here either.
 *
 * Every Party Registry Action that changes one of those facts (renames, creates, archives,
 * unarchives, corrects or resolves a Party) refreshes the entry of its canonical Party in its own
 * business transaction (`partyStaffIndexForTransaction`), so a renamed or archived Party leaves
 * the corpus in the same commit. A refresh locks the Party and its canonical Party for update,
 * re-resolves the canonical Party after the lock (a merge that committed while it waited moves the
 * refresh to the new canonical Party) and allocates the entry revision of each locked Party
 * (`parties.staff_entry_revision`) in the same owner write: one more than the stored revision, never
 * a clock reading. Two refreshes of one Party family are serialized by the row locks, so the later
 * one carries both the later facts and the larger revision whatever the clock does. An archived
 * Party and a Party merged into another are tombstoned at their own revision.
 *
 * The stored revisions start at 1 and never compare with the clock versions an earlier Party
 * registration wrote: that registration (it also indexed alias names, identifiers and contacts and
 * bound no LIST read) has another registration fingerprint, so Core's reconciliation replaces its unit with a new
 * incarnation (dropping every epoch and entry of the old one) before this writer may write, and the
 * new incarnation serves nothing until a rebuild under this registration flips its first epoch.
 *
 * The first build opens or resumes a building epoch tenant-wide, backfills every
 * canonical unarchived Party page by page from the owner without locking it and serves the epoch
 * by compare-and-set; live refreshes reach the building epoch meanwhile. A backfill page reads its Parties'
 * revisions, names and archive states in one statement, so in one consistent owner snapshot; it
 * never locks and never allocates a revision. A Party changed after that snapshot carries a newer
 * revision, and its live refresh has written the building epoch, which a stale backfill never
 * replaces.
 */

/** Core's bound of a hit title in UTF-16 code units. */
const HIT_TITLE_UNITS = 300;
/** The largest code point of the Basic Multilingual Plane; a larger one takes a surrogate pair. */
const LAST_SINGLE_UNIT_CODE_POINT = 0xff_ff;
/** The hit title of a Party without a display name (an unresolved identity). */
export const UNNAMED_PARTY_TITLE = 'Unnamed Party';
/** Canonical Parties one rebuild page reads and backfills in one owner transaction. */
export const PARTY_STAFF_INDEX_PAGE_SIZE = 200;
/** A merge chain longer than this is broken data, never followed further. */
const MAX_ALIAS_DEPTH = 64;
/** Merges that may move the canonical Party of a refresh while it waits for its locks. */
const MAX_CANONICAL_MOVES = 8;
/** The Party name is shown and matched for every caller who sees the Party and its name. */
const SHOWN = { display: true, match: true } as const;

const NOT_PROVISIONED =
  'The OntOS Search staff corpus of this tenant is not provisioned for Parties; activate Party Registry for the tenant to provision it';
const WRITE_UNAVAILABLE = 'The Party staff search entry could not be written';
const SOURCE_UNAVAILABLE = 'The Party staff search source is temporarily unavailable';
const BROKEN_MERGE_CHAIN = 'The Party merge chain of the staff search entry is broken';
const SCOPE_MISMATCH = 'The Party staff search transaction does not run in the requested scope';

const isNotProvisioned = Schema.is(CoreSearchStaffNotProvisioned);

const unavailable = (reason: string, cause?: unknown): PartyPersistenceUnavailableError => {
  const failure = new PartyPersistenceUnavailable({ code: 'party_persistence_unavailable', reason });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const sourceUnavailable = (cause: unknown): PartyPersistenceUnavailableError => unavailable(SOURCE_UNAVAILABLE, cause);

/** A staff write that failed fails the owner's change; a tenant Core has not provisioned is named as such. */
const staffWriteUnavailable = (cause: unknown): PartyPersistenceUnavailableError =>
  unavailable(isNotProvisioned(cause) ? NOT_PROVISIONED : WRITE_UNAVAILABLE, cause);

/**
 * The owner transaction a Party staff index runs on: it reads the Party facts with the owner's own
 * tables, allocates the entry revisions on them and writes the entry through the granted Core
 * definer routines of the same transaction.
 */
export type PartyStaffIndexTransaction = Pick<PartyTransaction, 'select' | 'update'> & CoreSearchStaffWriterTransaction;

/** One canonical Party as the staff corpus indexes it. */
export interface PartyStaffIndexSource {
  readonly archived: boolean;
  readonly displayName: string | null;
  readonly partyId: string;
  /** The Party's entry revision: the version of its entry. */
  readonly revision: string;
}

/** One generated Core staff writer operation; it runs on the writer bound to the owner transaction. */
type StaffWrite = Effect.Effect<unknown, CoreSearchStaffWriteFailure, CoreSearchStaffWriter>;

/**
 * The hit title of a Party: its display name when it fits Core's hit title, otherwise the name's
 * longest prefix that fits and does not end inside a surrogate pair. The full name stays the title
 * text.
 */
export const partyStaffIndexTitle = (displayName: string | null): string => {
  if (displayName === null) {
    return UNNAMED_PARTY_TITLE;
  }
  if (displayName.length <= HIT_TITLE_UNITS) {
    return displayName;
  }
  const straddling = (displayName.codePointAt(HIT_TITLE_UNITS - 1) ?? 0) > LAST_SINGLE_UNIT_CODE_POINT;
  return displayName.slice(0, straddling ? HIT_TITLE_UNITS - 1 : HIT_TITLE_UNITS);
};

/**
 * The staff entry of one canonical, unarchived Party at its entry revision: its display name as the
 * `title` text and hit title. The entry names no Legal Entity: a Party has none.
 */
export const partyStaffIndexEntry = (source: PartyStaffIndexSource): PartyStaffIndexEntry => ({
  fields: { title: { grants: SHOWN, value: source.displayName ?? '' } },
  listAccess: { recordKey: source.partyId },
  resourceId: source.partyId,
  title: partyStaffIndexTitle(source.displayName),
  version: source.revision,
});

/** The transaction runs exactly in `scope`: the same Tenant and the same Legal Entity, or none for a tenant-wide one. */
const requireScope = (
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
): Effect.Effect<void, PartyPersistenceUnavailableError> =>
  transaction.scope.tenantId === scope.tenantId && transaction.scope.legalEntityId === scope.legalEntityId
    ? Effect.void
    : Effect.fail(unavailable(SCOPE_MISMATCH));

/** The Party `partyId` is merged into: its alias row's canonical Party, or none. */
const readMergeTarget = (transaction: PartyStaffIndexTransaction, tenantId: string, partyId: string) =>
  transaction
    .select({ canonicalPartyId: partyAliases.canonicalPartyId })
    .from(partyAliases)
    .where(and(eq(partyAliases.tenantId, tenantId), eq(partyAliases.aliasPartyId, partyId)))
    .pipe(
      Effect.mapError(sourceUnavailable),
      Effect.map(([alias]) => alias?.canonicalPartyId),
    );

/**
 * The canonical Party a Party resolves to through its merge chain (a Party not merged is its own),
 * following at most `MAX_ALIAS_DEPTH` merges; a cycle or a longer chain is broken data.
 */
const resolveCanonicalPartyId = (
  transaction: PartyStaffIndexTransaction,
  tenantId: string,
  partyId: string,
  visited: ReadonlySet<string> = new Set([partyId]),
): Effect.Effect<string, PartyPersistenceUnavailableError> =>
  Effect.flatMap(readMergeTarget(transaction, tenantId, partyId), (target) => {
    if (target === undefined) {
      return Effect.succeed(partyId);
    }
    return visited.has(target) || visited.size >= MAX_ALIAS_DEPTH
      ? Effect.fail(unavailable(BROKEN_MERGE_CHAIN))
      : resolveCanonicalPartyId(transaction, tenantId, target, new Set([...visited, target]));
  });

/** Locks the rows of `partyIds` for update for the rest of the transaction, in ascending Party order. */
const lockParties = (transaction: PartyStaffIndexTransaction, tenantId: string, partyIds: readonly string[]) =>
  transaction
    .select({ partyId: parties.partyId })
    .from(parties)
    .where(and(eq(parties.tenantId, tenantId), inArray(parties.partyId, partyIds)))
    .orderBy(asc(parties.partyId))
    .for('update')
    .pipe(Effect.mapError(sourceUnavailable), Effect.asVoid);

/** The distinct ids of a Party and its canonical Party. */
const familyHead = (partyId: string, canonicalId: string): readonly string[] =>
  canonicalId === partyId ? [partyId] : [partyId, canonicalId];

/**
 * Locks `partyId` and its canonical Party for update and answers the canonical Party as it
 * resolves after the locks: a merge that committed while the refresh waited moves it to the new
 * canonical Party, which is locked in turn, at most `MAX_CANONICAL_MOVES` times.
 */
const lockCanonicalParty = (
  transaction: PartyStaffIndexTransaction,
  tenantId: string,
  partyId: string,
  canonicalId: string,
  moves = 0,
): Effect.Effect<string, PartyPersistenceUnavailableError> =>
  lockParties(transaction, tenantId, familyHead(partyId, canonicalId)).pipe(
    Effect.andThen(resolveCanonicalPartyId(transaction, tenantId, partyId)),
    Effect.flatMap((resolved) => {
      if (resolved === canonicalId) {
        return Effect.succeed(canonicalId);
      }
      return moves + 1 >= MAX_CANONICAL_MOVES
        ? Effect.fail(unavailable(BROKEN_MERGE_CHAIN))
        : lockCanonicalParty(transaction, tenantId, partyId, resolved, moves + 1);
    }),
  );

/** Allocates the next entry revision of each locked Party of `partyIds` in the owner write: one more than its stored revision. */
const allocateRevisions = (transaction: PartyStaffIndexTransaction, tenantId: string, partyIds: readonly string[]) =>
  transaction
    .update(parties)
    .set({ staffEntryRevision: sql`${parties.staffEntryRevision} + 1` })
    .where(and(eq(parties.tenantId, tenantId), inArray(parties.partyId, [...partyIds])))
    .returning({ partyId: parties.partyId, revision: parties.staffEntryRevision })
    .pipe(
      Effect.mapError(sourceUnavailable),
      Effect.map((rows) => new Map(rows.map(({ partyId, revision }) => [partyId, String(revision)] as const))),
    );

/** No alias row merges the Party into another: it is canonical. */
const isCanonical = (transaction: PartyStaffIndexTransaction) =>
  notExists(
    transaction
      .select({ aliasPartyId: partyAliases.aliasPartyId })
      .from(partyAliases)
      .where(and(eq(partyAliases.tenantId, parties.tenantId), eq(partyAliases.aliasPartyId, parties.partyId))),
  );

/** The columns of a Party the staff entry is made of, with its entry revision. */
const sourceColumns = {
  archivedAt: parties.archivedAt,
  displayName: parties.currentDisplayName,
  partyId: parties.partyId,
  revision: parties.staffEntryRevision,
};

type StoredParty = typeof parties.$inferSelect;

const sourceOf = (row: {
  readonly archivedAt: StoredParty['archivedAt'];
  readonly displayName: StoredParty['currentDisplayName'];
  readonly partyId: StoredParty['partyId'];
  readonly revision: StoredParty['staffEntryRevision'];
}): PartyStaffIndexSource => ({
  archived: row.archivedAt !== null,
  displayName: row.displayName,
  partyId: row.partyId,
  revision: String(row.revision),
});

/**
 * The staff index source of the canonical Party `canonicalId` of the transaction's Tenant, read in
 * one statement; a Party without a row, or merged into another Party, has none.
 */
const readSource = (transaction: PartyStaffIndexTransaction, tenantId: string, canonicalId: string) =>
  transaction
    .select(sourceColumns)
    .from(parties)
    .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, canonicalId), isCanonical(transaction)))
    .pipe(
      Effect.mapError(sourceUnavailable),
      Effect.map(([row]) => (row === undefined ? undefined : sourceOf(row))),
    );

/**
 * Runs `writes` with the staff writer composition binds to Party Registry for exactly this owner
 * transaction, in order; any failure fails the owner's change.
 */
const writeEntries = Effect.fn('PartyStaffIndex.writeEntries')(function* writeEntries(
  transaction: PartyStaffIndexTransaction,
  writes: readonly StaffWrite[],
) {
  const writers = yield* CoreSearchStaffWriters;
  yield* writers.forTransaction(transaction).pipe(
    Effect.flatMap((writer) =>
      Effect.forEach(
        writes,
        (write) => write.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer))),
        { concurrency: 1, discard: true },
      ),
    ),
    Effect.mapError(staffWriteUnavailable),
  );
});

/** Runs one epoch command of a rebuild with the staff writer of `transaction`. */
const changeEpoch = Effect.fn('PartyStaffIndex.changeEpoch')(function* changeEpoch(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  command: Effect.Effect<CoreSearchStaffEpochState, CoreSearchStaffWriteFailure, CoreSearchStaffWriter>,
) {
  yield* requireScope(transaction, scope);
  const writers = yield* CoreSearchStaffWriters;
  return yield* writers.forTransaction(transaction).pipe(
    Effect.flatMap((writer) => command.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer)))),
    Effect.mapError(staffWriteUnavailable),
  );
});

/** The tag and reason of the staff failure a Party failure carries, for the log; never its record data. */
const staffFailureOf = (failure: PartyPersistenceUnavailableError): string => {
  const cause: unknown = Object.getOwnPropertyDescriptor(failure, 'cause')?.value;
  const tagged = Schema.decodeUnknownOption(
    Schema.Struct({ _tag: Schema.String, reason: Schema.optional(Schema.String) }),
  )(cause);
  const sqlState = Option.match(findPostgresFailure(cause), { onNone: () => '', onSome: ({ code }) => ` (${code})` });
  return Option.match(tagged, {
    onNone: () => `${failure.reason}${sqlState}`,
    onSome: ({ _tag, reason }) => `${_tag}: ${reason ?? ''}${sqlState}`,
  });
};

/** One alias write of the Party unit on the writer of the owner transaction. */
const aliasWrite = (input: CoreSearchStaffAliasWriteInput, scope: OperationalScope) =>
  CoreSearchStaffWriter.pipe(Effect.flatMap((writer) => writer.alias(input, scope)));

/**
 * Refreshes the staff entry of the canonical Party of `partyId` in the owner's business
 * transaction: locks the Party and its canonical Party, allocates their entry revisions, reads the
 * facts and upserts the entry (or tombstones an archived Party). A Party merged into another is
 * tombstoned at its own revision in the same write set. A Party that does not exist leaves
 * nothing to index and asks for no writer.
 */
const refreshPartyStaffEntry = Effect.fn('PartyStaffIndex.refresh')(function* refreshPartyStaffEntry(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  partyId: string,
) {
  yield* requireScope(transaction, scope);
  const { tenantId } = scope;
  const resolved = yield* resolveCanonicalPartyId(transaction, tenantId, partyId);
  const canonicalId = yield* lockCanonicalParty(transaction, tenantId, partyId, resolved);
  // In this order: the facts read after the allocation carry the allocated revisions.
  const [revisions, source] = yield* Effect.all(
    [
      allocateRevisions(transaction, tenantId, familyHead(partyId, canonicalId)),
      readSource(transaction, tenantId, canonicalId),
    ],
    { concurrency: 1 },
  );
  const mergedRevision = revisions.get(partyId);
  const writes: StaffWrite[] = [
    ...(canonicalId === partyId || mergedRevision === undefined
      ? []
      : [
          tombstonePartyStaffIndexEntry(partyId, mergedRevision, undefined, scope),
          // The Counterparties that named the merged Party name the Party it was merged into.
          aliasWrite({ moved: { from: partyId, to: canonicalId }, unit: partyStaffIndexUnit }, scope),
        ]),
    ...(source === undefined
      ? []
      : [
          source.archived
            ? tombstonePartyStaffIndexEntry(source.partyId, source.revision, undefined, scope)
            : upsertPartyStaffIndexEntry(partyStaffIndexEntry(source), scope),
        ]),
  ];
  if (writes.length > 0) {
    yield* writeEntries(transaction, writes);
  }
});

/**
 * Names the canonical Party of `partyId` by the Counterparty `counterpartyId` in the Party staff unit, in the
 * transaction that establishes the Counterparty: an entry related to the Counterparty (an Order's buyer) is found by
 * the Party's name, under the Party's own staff search rules.
 */
const aliasCounterparty = Effect.fn('PartyStaffIndex.aliasCounterparty')(function* aliasCounterparty(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  counterpartyId: string,
  partyId: string,
) {
  yield* Effect.gen(function* alias() {
    yield* requireScope(transaction, scope);
    const canonicalId = yield* resolveCanonicalPartyId(transaction, scope.tenantId, partyId);
    yield* writeEntries(transaction, [
      aliasWrite({ aliases: [{ aliasKey: counterpartyId, recordKey: canonicalId }], unit: partyStaffIndexUnit }, scope),
    ]);
  }).pipe(
    // A refused alias fails the Counterparty's commit; the refusal is named in the log, never its record data.
    Effect.tapError((failure) =>
      Effect.logError('A Counterparty staff search alias failed').pipe(
        Effect.annotateLogs({ staffSearchFailure: staffFailureOf(failure) }),
      ),
    ),
  );
});

/** Names the canonical Party of a Party by one of its Counterparties, in the business transaction it is bound to. */
export type AliasCounterparty = (
  counterpartyId: string,
  partyId: string,
) => Effect.Effect<void, PartyPersistenceUnavailableError>;

/** The Counterparty aliases of the Party staff unit of an Action's business transaction (`aliasCounterparty`). */
export const partyCounterpartyAliasesForTransaction = Effect.fn('PartyStaffIndex.aliasesForTransaction')(
  function* partyCounterpartyAliasesForTransaction(transaction: PartyStaffIndexTransaction, scope: OperationalScope) {
    const context = yield* Effect.context<CoreSearchStaffWriters>();
    const alias: AliasCounterparty = (counterpartyId, partyId) =>
      aliasCounterparty(transaction, scope, counterpartyId, partyId).pipe(Effect.provideContext(context));
    return alias;
  },
);

/** Refreshes the entry of the canonical Party of a Party id in the business transaction it is bound to. */
export type IndexParty = (partyId: string) => Effect.Effect<void, PartyPersistenceUnavailableError>;

/**
 * The Party staff index of an Action's business transaction, bound to the staff writers
 * composition binds to Party Registry: a refresh writes through the writer of exactly this
 * transaction, so the corpus changes in the commit that changes the Party.
 */
export const partyStaffIndexForTransaction = Effect.fn('PartyStaffIndex.forTransaction')(
  function* partyStaffIndexForTransaction(transaction: PartyStaffIndexTransaction, scope: OperationalScope) {
    const context = yield* Effect.context<CoreSearchStaffWriters>();
    const indexParty: IndexParty = (partyId) =>
      refreshPartyStaffEntry(transaction, scope, partyId).pipe(Effect.provideContext(context));
    return indexParty;
  },
);

/**
 * Refreshes the entry of the Party `partyId` after `effect` succeeded, in the same business
 * transaction: the Action's change and the Party's entry commit or roll back together.
 */
export const indexingParty =
  (indexParty: IndexParty, partyId: string) =>
  <Value, Failure, Requirements>(
    effect: Effect.Effect<Value, Failure, Requirements>,
  ): Effect.Effect<Value, Failure | PartyPersistenceUnavailableError, Requirements> =>
    Effect.tap(effect, () => indexParty(partyId));

/**
 * Opens one short owner transaction installed for exactly `scope` (the tenant-wide scope of the
 * rebuild), runs `use` in it with the staff writers composition binds to Party Registry, and
 * commits on success; a failure of `use` or of the driver (`DriverError`) rolls it back.
 */
export type PartyStaffIndexTransactionRunner<DriverError, DriverRequirements> = <Value, Failure>(
  scope: OperationalScope,
  use: (transaction: PartyStaffIndexTransaction) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
) => Effect.Effect<Value, DriverError | Failure, DriverRequirements>;

/** What the governed rebuild driver supplies. */
export interface PartyStaffIndexRebuild<DriverError, DriverRequirements> {
  /** The tenant's Legal Entities: their Counterparties are read in each one's own scope. */
  readonly companies: Effect.Effect<readonly string[], DriverError, DriverRequirements>;
  /** The trusted tenant-wide scope of the rebuild. */
  readonly scope: OperationalScope;
  readonly transaction: PartyStaffIndexTransactionRunner<DriverError, DriverRequirements>;
}

/**
 * One page of canonical Parties after `afterPartyId` (ascending), backfilled into the building
 * epoch: one statement reads the page's revisions, names and archive states in one owner snapshot,
 * without a lock, and each entry is written at exactly the revision its facts were read with. A
 * Party changed after that snapshot carries a newer revision, and its live refresh has written the
 * building epoch. Archived Parties are skipped: a backfill writes upserts only, and the new epoch
 * holds no entry of them. Answers the page's Party ids.
 */
const backfillPage = Effect.fn('PartyStaffIndex.backfillPage')(function* backfillPage(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  buildingEpoch: string,
  afterPartyId: string | null,
) {
  yield* requireScope(transaction, scope);
  const page = yield* transaction
    .select(sourceColumns)
    .from(parties)
    .where(
      and(
        eq(parties.tenantId, scope.tenantId),
        afterPartyId === null ? undefined : gt(parties.partyId, afterPartyId),
        isCanonical(transaction),
      ),
    )
    .orderBy(asc(parties.partyId))
    .limit(PARTY_STAFF_INDEX_PAGE_SIZE)
    .pipe(Effect.mapError(sourceUnavailable));
  const upserts = page.flatMap((row): StaffWrite[] => {
    const source = sourceOf(row);
    return source.archived ? [] : [backfillPartyStaffIndexEntry(partyStaffIndexEntry(source), buildingEpoch, scope)];
  });
  if (upserts.length > 0) {
    yield* writeEntries(transaction, upserts);
  }
  return page.map(({ partyId }) => partyId);
});

/**
 * Backfills every canonical unarchived Party into the opened `buildingEpoch` page by page, then serves
 * it by compare-and-set on `servingEpoch`.
 */
const backfillAndFlip = Effect.fn('PartyStaffIndex.backfillAndFlip')(function* backfillAndFlip<
  DriverError,
  DriverRequirements,
>(rebuild: PartyStaffIndexRebuild<DriverError, DriverRequirements>, servingEpoch: string, buildingEpoch: string) {
  const { scope, transaction } = rebuild;
  const backfillFrom = (
    after: string | null,
  ): Effect.Effect<void, DriverError | PartyPersistenceUnavailableError, DriverRequirements> =>
    transaction(scope, (owner) => backfillPage(owner, scope, buildingEpoch, after)).pipe(
      Effect.flatMap((partyIds) => {
        const last = partyIds.at(-1);
        return partyIds.length < PARTY_STAFF_INDEX_PAGE_SIZE || last === undefined ? Effect.void : backfillFrom(last);
      }),
    );
  yield* backfillFrom(null);
  return yield* transaction(scope, (owner) =>
    changeEpoch(owner, scope, flipPartyStaffIndexRebuild(servingEpoch, buildingEpoch, scope)),
  );
});

/** Counterparties one alias page reads and names in one owner transaction. */
const ALIAS_PAGE_SIZE = 500;

/**
 * One page of a company's Counterparties after `afterCounterpartyId` (ascending), each named as an alias of its
 * canonical Party, in the company's own scope. Answers the page's Counterparty ids.
 */
const aliasPage = Effect.fn('PartyStaffIndex.aliasPage')(function* aliasPage(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  afterCounterpartyId: string | null,
) {
  yield* requireScope(transaction, scope);
  const { legalEntityId, tenantId } = scope;
  const page = yield* transaction
    .select({ counterpartyId: counterparties.counterpartyId, partyId: counterparties.partyId })
    .from(counterparties)
    .where(
      and(
        eq(counterparties.tenantId, tenantId),
        legalEntityId === undefined ? undefined : eq(counterparties.legalEntityId, legalEntityId),
        afterCounterpartyId === null ? undefined : gt(counterparties.counterpartyId, afterCounterpartyId),
      ),
    )
    .orderBy(asc(counterparties.counterpartyId))
    .limit(ALIAS_PAGE_SIZE)
    .pipe(Effect.mapError(sourceUnavailable));
  const resolved = yield* Effect.forEach(
    [...new Set(page.map(({ partyId }) => partyId))],
    (partyId) => Effect.map(resolveCanonicalPartyId(transaction, tenantId, partyId), (id) => [partyId, id] as const),
    { concurrency: 1 },
  );
  const canonical = new Map(resolved);
  if (page.length > 0) {
    const aliases = page.map(({ counterpartyId, partyId }) => ({
      aliasKey: counterpartyId,
      recordKey: canonical.get(partyId) ?? partyId,
    }));
    yield* writeEntries(transaction, [aliasWrite({ aliases, unit: partyStaffIndexUnit }, scope)]);
  }
  return page.map(({ counterpartyId }) => counterpartyId);
});

/**
 * Names every Counterparty of the Tenant as an alias of its canonical Party, company by company, once per unit
 * incarnation: a later Counterparty is named by the transaction that creates it, a merge moves the aliases.
 */
const buildCounterpartyAliases = Effect.fn('PartyStaffIndex.buildAliases')(function* buildCounterpartyAliases<
  DriverError,
  DriverRequirements,
>(rebuild: PartyStaffIndexRebuild<DriverError, DriverRequirements>) {
  const { scope, transaction } = rebuild;
  const state = yield* transaction(scope, (owner) =>
    requireScope(owner, scope).pipe(
      Effect.andThen(
        CoreSearchStaffWriters.pipe(
          Effect.flatMap((writers) => writers.forTransaction(owner)),
          Effect.flatMap((writer) => writer.alias({ unit: partyStaffIndexUnit }, scope)),
          Effect.mapError(staffWriteUnavailable),
        ),
      ),
    ),
  );
  if (state.complete) {
    return;
  }
  const aliasFrom = (
    companyScope: OperationalScope,
    after: string | null,
  ): Effect.Effect<void, DriverError | PartyPersistenceUnavailableError, DriverRequirements> =>
    transaction(companyScope, (owner) => aliasPage(owner, companyScope, after)).pipe(
      Effect.flatMap((ids) => {
        const last = ids.at(-1);
        return ids.length < ALIAS_PAGE_SIZE || last === undefined ? Effect.void : aliasFrom(companyScope, last);
      }),
    );
  yield* Effect.forEach(yield* rebuild.companies, (legalEntityId) => aliasFrom({ ...scope, legalEntityId }, null), {
    concurrency: 1,
    discard: true,
  });
  yield* transaction(scope, (owner) =>
    writeEntries(owner, [aliasWrite({ complete: true, unit: partyStaffIndexUnit }, scope)]),
  );
});

/**
 * The first build of the Party unit Core provisioned for the Tenant: exactly a rebuild, but it opens
 * or resumes its building epoch while the unit has never served (`begin-first`). A unit already
 * served is left alone.
 */
export const firstBuildPartyStaffIndex = Effect.fn('PartyStaffIndex.firstBuild')(function* firstBuildPartyStaffIndex<
  DriverError,
  DriverRequirements,
>(rebuild: PartyStaffIndexRebuild<DriverError, DriverRequirements>) {
  const { scope, transaction } = rebuild;
  if (scope.legalEntityId !== undefined) {
    return yield* unavailable('A Party staff search rebuild runs under a tenant-wide scope');
  }
  const opened = yield* transaction(scope, (owner) =>
    changeEpoch(
      owner,
      scope,
      CoreSearchStaffWriter.pipe(
        Effect.flatMap((writer) => writer.changeEpoch({ kind: 'begin-first', unit: partyStaffIndexUnit }, scope)),
      ),
    ),
  );
  const { buildingEpoch, servingEpoch } = opened;
  const built = buildingEpoch === undefined ? opened : yield* backfillAndFlip(rebuild, servingEpoch, buildingEpoch);
  yield* buildCounterpartyAliases(rebuild);
  return built;
});
