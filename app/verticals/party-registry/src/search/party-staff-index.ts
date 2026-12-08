import type { OperationalScope } from '@app/core-runtime/operations/context';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import { compareCoreSearchText } from '@app/core-runtime/search/structured/contracts';
import { and, asc, eq, gt, inArray, notExists, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import type { PartyPersistenceUnavailableError } from '../../shared/domain/identity-contracts.ts';
import { parties, partyAliases, partyContactPoints, partyOfficialIdentifiers } from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';
import { PARTY_STAFF_INDEX_FACTS, partyStaffIndexUnit } from './party-staff-search-registration.ts';

export { partyStaffIndexUnit } from './party-staff-search-registration.ts';

/*
 * The Party unit of the OntOS Search staff corpus (F-3, F-8).
 *
 * A Party is a tenant-wide record: it has no Legal Entity, and its staff LIST read (Party Search,
 * `party.registry.party.search`) is decided with `legalEntityScope: 'optional'`. Every Party entry
 * therefore carries no Legal Entity and is visible exactly to a caller whose Party LIST decision
 * admits the tenant-wide context. That read has no row selector, so the visibility is complete in
 * the record key.
 *
 * One entry per canonical, unarchived Party: its display name (title, weight class A), the display
 * names of the Parties merged into it (secondary, B), and the current official identifiers and the
 * current PUBLIC e-mail and phone contacts of the Party and of those aliases (body, C). The
 * identifiers and contacts are body text, not exact codes: the Party name field grant
 * (`party.registry.party-search-identity.read`) hides the name, the alias names and the identity
 * evidence together (O17, O25), so all three roles carry exactly that one gate, and a hidden weight
 * class can hide them where an exact code could not. Private or business-sensitive contacts,
 * addresses, provenance and display values are never read here.
 *
 * Every Party Registry Action that changes one of those facts (or archives, unarchives or merges a
 * Party) refreshes the entry of its canonical Party in its own business transaction
 * (`partyStaffIndexForTransaction`), so a revoked contact or identifier, a renamed Party or an
 * archived Party leaves the corpus in the same commit. A refresh locks the canonical Party row and
 * only then reads the facts and the entry version (`clock_timestamp()` in microseconds), so two
 * refreshes of one Party, and a refresh and a rebuild page, are serialized and the later one
 * carries both the later facts and the larger version. An archived Party and a Party merged into
 * another are tombstoned.
 *
 * A rebuild (`rebuildPartyStaffIndex`) opens a new unit epoch tenant-wide, backfills every
 * canonical unarchived Party page by page from the owner (each page locks its Party rows for
 * share before it reads them) and serves the epoch by compare-and-set; live refreshes reach both
 * epochs meanwhile, and a backfill never replaces a newer live entry.
 */

/** The neutral staff profile roles the Party facts fill. */
const ROLES = { body: 'body', secondary: 'secondary', title: 'title' } as const;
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
/** Every value of a Party is shown and matched for every caller who sees the Party and its name. */
const SHOWN = { display: true, match: true } as const;
const PUBLIC_CONTACT_TYPES = ['EMAIL', 'PHONE'] as const;
const ACTIVE = 'ACTIVE';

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
 * tables and writes the entry through the granted Core definer routines of the same transaction.
 */
export type PartyStaffIndexTransaction = Pick<PartyTransaction, 'select'> & CoreSearchStaffWriterTransaction;

/** The facts of one Party identity the entry indexes. */
export interface PartyStaffIndexIdentity {
  /** Current ACTIVE official identifiers, normalized by the owner. */
  readonly identifiers: readonly string[];
  readonly displayName: string | null;
  /** Current ACTIVE PUBLIC e-mail and phone contacts, normalized by the owner. */
  readonly publicContacts: readonly string[];
}

/** One canonical Party with the identities merged into it, as the staff corpus indexes it. */
export interface PartyStaffIndexSource extends PartyStaffIndexIdentity {
  readonly aliases: readonly PartyStaffIndexIdentity[];
  readonly archived: boolean;
  readonly partyId: string;
}

type StaffUpsert = Extract<CoreSearchStaffEntryWriteInput, { readonly kind: 'upsert' }>;
type StaffFields = StaffUpsert['structured']['fields'];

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

/** Distinct non-empty values in ordinal text order: an equal-version replay is the same content. */
const canonicalValues = (values: readonly (string | null)[]): readonly string[] =>
  [...new Set(values.flatMap((value) => (value === null || value === '' ? [] : [value])))].toSorted(
    compareCoreSearchText,
  );

const textFields = (role: string, fact: string, values: readonly string[], revision: string): StaffFields =>
  values.map((text) => ({ role, source: { fact, grants: SHOWN, revision }, text }));

/**
 * The staff write of one canonical Party at `version`: the upsert of its entry, or a tombstone
 * when the Party is archived. The entry names no Legal Entity: a Party has none.
 */
export const partyStaffIndexWrite = (
  source: PartyStaffIndexSource,
  version: string,
): CoreSearchStaffEntryWriteInput => {
  if (source.archived) {
    return { kind: 'tombstone', resourceId: source.partyId, unit: partyStaffIndexUnit, version };
  }
  const identities = [source, ...source.aliases];
  const fields: StaffFields = [
    ...textFields(ROLES.title, PARTY_STAFF_INDEX_FACTS.displayName, canonicalValues([source.displayName]), version),
    ...textFields(
      ROLES.secondary,
      PARTY_STAFF_INDEX_FACTS.aliasName,
      canonicalValues(source.aliases.map(({ displayName }) => displayName)),
      version,
    ),
    ...textFields(
      ROLES.body,
      PARTY_STAFF_INDEX_FACTS.officialIdentifier,
      canonicalValues(identities.flatMap(({ identifiers }) => identifiers)),
      version,
    ),
    ...textFields(
      ROLES.body,
      PARTY_STAFF_INDEX_FACTS.publicContact,
      canonicalValues(identities.flatMap(({ publicContacts }) => publicContacts)),
      version,
    ),
  ];
  return {
    columns: { listAccess: { recordKey: source.partyId, teamIds: [] }, unit: partyStaffIndexUnit },
    kind: 'upsert',
    resourceId: source.partyId,
    structured: { codes: [], facets: [], fields, members: [], metrics: [] },
    title: partyStaffIndexTitle(source.displayName),
    version,
  };
};

/** The transaction runs exactly in `scope`: the same Tenant and the same Legal Entity, or none for a tenant-wide one. */
const requireScope = (
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
): Effect.Effect<void, PartyPersistenceUnavailableError> =>
  transaction.scope.tenantId === scope.tenantId && transaction.scope.legalEntityId === scope.legalEntityId
    ? Effect.void
    : Effect.fail(unavailable(SCOPE_MISMATCH));

/**
 * The entry version: the database clock in microseconds, read in its own statement after the
 * canonical Party rows are locked, so a later holder of the lock reads a larger version.
 */
const readVersion = (transaction: PartyStaffIndexTransaction) =>
  transaction
    .select({ version: sql<string>`(floor(extract(epoch from clock_timestamp()) * 1000000))::bigint::text` })
    .from(sql`(values (1)) as party_staff_index_clock(value)`)
    .pipe(
      Effect.mapError(sourceUnavailable),
      Effect.flatMap(([row]) =>
        row === undefined ? Effect.fail(unavailable(SOURCE_UNAVAILABLE)) : Effect.succeed(row.version),
      ),
    );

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

/** Locks the rows of `partyIds` for the rest of the transaction: for update on a live change, for share on a rebuild page. */
const lockParties = (
  transaction: PartyStaffIndexTransaction,
  tenantId: string,
  partyIds: readonly string[],
  strength: 'share' | 'update',
) =>
  transaction
    .select({ partyId: parties.partyId })
    .from(parties)
    .where(and(eq(parties.tenantId, tenantId), inArray(parties.partyId, partyIds)))
    .orderBy(asc(parties.partyId))
    .for(strength)
    .pipe(Effect.mapError(sourceUnavailable), Effect.asVoid);

/**
 * Every Party merged into one of `canonicalIds`, directly or through a chain, with its canonical
 * Party: one merge level per step, at most `MAX_ALIAS_DEPTH` levels; a Party reached twice is
 * broken data.
 */
const readAliasFamilies = (
  transaction: PartyStaffIndexTransaction,
  tenantId: string,
  frontier: readonly string[],
  canonicalOf: ReadonlyMap<string, string>,
  depth = 0,
): Effect.Effect<ReadonlyMap<string, string>, PartyPersistenceUnavailableError> => {
  if (frontier.length === 0) {
    return Effect.succeed(canonicalOf);
  }
  if (depth >= MAX_ALIAS_DEPTH) {
    return Effect.fail(unavailable(BROKEN_MERGE_CHAIN));
  }
  return transaction
    .select({ aliasPartyId: partyAliases.aliasPartyId, canonicalPartyId: partyAliases.canonicalPartyId })
    .from(partyAliases)
    .where(and(eq(partyAliases.tenantId, tenantId), inArray(partyAliases.canonicalPartyId, [...frontier])))
    .pipe(
      Effect.mapError(sourceUnavailable),
      Effect.flatMap((rows) => {
        const next = new Map(canonicalOf);
        for (const { aliasPartyId, canonicalPartyId } of rows) {
          const root = next.get(canonicalPartyId);
          if (root === undefined || next.has(aliasPartyId)) {
            return Effect.fail(unavailable(BROKEN_MERGE_CHAIN));
          }
          next.set(aliasPartyId, root);
        }
        return readAliasFamilies(
          transaction,
          tenantId,
          rows.map(({ aliasPartyId }) => aliasPartyId),
          next,
          depth + 1,
        );
      }),
    );
};

/**
 * The staff index sources of the canonical Parties `canonicalIds` of the transaction's Tenant,
 * read after their rows are locked: each Party's own facts and those of every Party merged into
 * it. A canonical id without a Party row has no source.
 */
const readSources = Effect.fn('PartyStaffIndex.readSources')(function* readSources(
  transaction: PartyStaffIndexTransaction,
  tenantId: string,
  canonicalIds: readonly string[],
) {
  if (canonicalIds.length === 0) {
    return new Map<string, PartyStaffIndexSource>();
  }
  const canonicalOf = yield* readAliasFamilies(
    transaction,
    tenantId,
    canonicalIds,
    new Map(canonicalIds.map((id) => [id, id])),
  );
  const familyIds = [...canonicalOf.keys()];
  const [rows, identifiers, contacts] = yield* Effect.all(
    [
      transaction
        .select({
          archivedAt: parties.archivedAt,
          displayName: parties.currentDisplayName,
          partyId: parties.partyId,
        })
        .from(parties)
        .where(and(eq(parties.tenantId, tenantId), inArray(parties.partyId, familyIds)))
        .pipe(Effect.mapError(sourceUnavailable)),
      transaction
        .select({ partyId: partyOfficialIdentifiers.partyId, value: partyOfficialIdentifiers.normalizedValue })
        .from(partyOfficialIdentifiers)
        .where(
          and(
            eq(partyOfficialIdentifiers.tenantId, tenantId),
            inArray(partyOfficialIdentifiers.partyId, familyIds),
            eq(partyOfficialIdentifiers.state, ACTIVE),
            eq(partyOfficialIdentifiers.isCurrent, true),
          ),
        )
        .pipe(Effect.mapError(sourceUnavailable)),
      // Never select ADDRESS columns, display values, provenance or non-PUBLIC contact values.
      transaction
        .select({ partyId: partyContactPoints.partyId, value: partyContactPoints.normalizedValue })
        .from(partyContactPoints)
        .where(
          and(
            eq(partyContactPoints.tenantId, tenantId),
            inArray(partyContactPoints.partyId, familyIds),
            inArray(partyContactPoints.contactPointType, [...PUBLIC_CONTACT_TYPES]),
            eq(partyContactPoints.privacyClassification, 'PUBLIC'),
            eq(partyContactPoints.state, ACTIVE),
            eq(partyContactPoints.isCurrent, true),
          ),
        )
        .pipe(Effect.mapError(sourceUnavailable)),
    ],
    { concurrency: 1 },
  );
  const identity = (partyId: string, displayName: string | null): PartyStaffIndexIdentity => ({
    displayName,
    identifiers: identifiers.flatMap((row) => (row.partyId === partyId ? [row.value] : [])),
    publicContacts: contacts.flatMap((row) => (row.partyId === partyId && row.value !== null ? [row.value] : [])),
  });
  const sources = new Map<string, PartyStaffIndexSource>();
  for (const canonicalId of canonicalIds) {
    const row = rows.find(({ partyId }) => partyId === canonicalId);
    if (row !== undefined) {
      sources.set(canonicalId, {
        ...identity(canonicalId, row.displayName),
        aliases: rows
          .filter(({ partyId }) => partyId !== canonicalId && canonicalOf.get(partyId) === canonicalId)
          .toSorted((left, right) => compareCoreSearchText(left.partyId, right.partyId))
          .map(({ displayName, partyId }) => identity(partyId, displayName)),
        archived: row.archivedAt !== null,
        partyId: canonicalId,
      });
    }
  }
  return sources;
});

/**
 * Runs `writes` with the staff writer composition binds to Party Registry for exactly this owner
 * transaction, in order; any failure fails the owner's change.
 */
const writeEntries = Effect.fn('PartyStaffIndex.writeEntries')(function* writeEntries(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  writes: readonly CoreSearchStaffEntryWriteInput[],
) {
  const writers = yield* CoreSearchStaffWriters;
  yield* writers.forTransaction(transaction).pipe(
    Effect.flatMap((writer) =>
      Effect.forEach(writes, (write) => writer.write(write, scope), { concurrency: 1, discard: true }),
    ),
    Effect.mapError(staffWriteUnavailable),
  );
});

/** Runs one epoch command of a rebuild with the staff writer of `transaction`. */
const changeEpoch = Effect.fn('PartyStaffIndex.changeEpoch')(function* changeEpoch(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  command: CoreSearchStaffEpochCommandInput,
) {
  yield* requireScope(transaction, scope);
  const writers = yield* CoreSearchStaffWriters;
  return yield* writers.forTransaction(transaction).pipe(
    Effect.flatMap((writer) => writer.changeEpoch(command, scope)),
    Effect.mapError(staffWriteUnavailable),
  );
});

/**
 * The facts of the canonical Parties `canonicalIds` and the entry version, read after the rows are
 * locked, in that order: the version and the facts are of one locked state.
 */
const readLockedSources = (
  transaction: PartyStaffIndexTransaction,
  tenantId: string,
  canonicalIds: readonly string[],
) => Effect.all([readVersion(transaction), readSources(transaction, tenantId, canonicalIds)], { concurrency: 1 });

/**
 * Refreshes the staff entry of the canonical Party of `partyId` in the owner's business
 * transaction: locks the canonical Party, reads its facts and the version, and upserts the entry
 * (or tombstones an archived Party). A Party merged into another is tombstoned in the same write
 * set. A Party that does not exist leaves nothing to index and asks for no writer.
 */
const refreshPartyStaffEntry = Effect.fn('PartyStaffIndex.refresh')(function* refreshPartyStaffEntry(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  partyId: string,
) {
  yield* requireScope(transaction, scope);
  const { tenantId } = scope;
  const canonicalId = yield* resolveCanonicalPartyId(transaction, tenantId, partyId);
  yield* lockParties(transaction, tenantId, canonicalId === partyId ? [partyId] : [partyId, canonicalId], 'update');
  const [version, sources] = yield* readLockedSources(transaction, tenantId, [canonicalId]);
  const source = sources.get(canonicalId);
  const writes: CoreSearchStaffEntryWriteInput[] = [
    ...(canonicalId === partyId
      ? []
      : [{ kind: 'tombstone' as const, resourceId: partyId, unit: partyStaffIndexUnit, version }]),
    ...(source === undefined ? [] : [partyStaffIndexWrite(source, version)]),
  ];
  if (writes.length > 0) {
    yield* writeEntries(transaction, scope, writes);
  }
});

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
  /** The trusted tenant-wide scope of the rebuild. */
  readonly scope: OperationalScope;
  readonly transaction: PartyStaffIndexTransactionRunner<DriverError, DriverRequirements>;
}

/**
 * One page of canonical Parties after `afterPartyId` (ascending), locked for share and backfilled
 * into the building epoch. Archived Parties are skipped: a backfill writes upserts only, and the
 * new epoch holds no entry of them. Answers the page's Party ids.
 */
const backfillPage = Effect.fn('PartyStaffIndex.backfillPage')(function* backfillPage(
  transaction: PartyStaffIndexTransaction,
  scope: OperationalScope,
  buildingEpoch: string,
  afterPartyId: string | null,
) {
  yield* requireScope(transaction, scope);
  const { tenantId } = scope;
  const page = yield* transaction
    .select({ partyId: parties.partyId })
    .from(parties)
    .where(
      and(
        eq(parties.tenantId, tenantId),
        afterPartyId === null ? undefined : gt(parties.partyId, afterPartyId),
        notExists(
          transaction
            .select({ aliasPartyId: partyAliases.aliasPartyId })
            .from(partyAliases)
            .where(and(eq(partyAliases.tenantId, parties.tenantId), eq(partyAliases.aliasPartyId, parties.partyId))),
        ),
      ),
    )
    .orderBy(asc(parties.partyId))
    .limit(PARTY_STAFF_INDEX_PAGE_SIZE)
    .pipe(Effect.mapError(sourceUnavailable));
  const partyIds = page.map(({ partyId }) => partyId);
  if (partyIds.length === 0) {
    return partyIds;
  }
  yield* lockParties(transaction, tenantId, partyIds, 'share');
  const [version, sources] = yield* readLockedSources(transaction, tenantId, partyIds);
  const upserts = partyIds.flatMap((partyId): CoreSearchStaffEntryWriteInput[] => {
    const source = sources.get(partyId);
    if (source === undefined || source.archived) {
      return [];
    }
    const write = partyStaffIndexWrite(source, version);
    return write.kind === 'upsert' ? [{ ...write, rebuildEpoch: buildingEpoch }] : [];
  });
  if (upserts.length > 0) {
    yield* writeEntries(transaction, scope, upserts);
  }
  return partyIds;
});

/**
 * Rebuilds the Party unit into a new unit epoch under the trusted tenant-wide scope: commits the
 * opened epoch first, then backfills every canonical unarchived Party of the Tenant from the owner
 * in short keyset-paged transactions, and only after the last page serves the epoch by
 * compare-and-set on the epoch it replaces. Parties changed meanwhile reach the new epoch as live
 * refreshes, which a stale backfill never replaces. A source failure or a lost compare-and-set
 * leaves the serving epoch untouched.
 */
export const rebuildPartyStaffIndex = Effect.fn('PartyStaffIndex.rebuild')(function* rebuildPartyStaffIndex<
  DriverError,
  DriverRequirements,
>(rebuild: PartyStaffIndexRebuild<DriverError, DriverRequirements>) {
  const { scope, transaction } = rebuild;
  if (scope.legalEntityId !== undefined) {
    return yield* unavailable('A Party staff search rebuild runs under a tenant-wide scope');
  }
  const { buildingEpoch, servingEpoch } = yield* transaction(scope, (owner) =>
    changeEpoch(owner, scope, { kind: 'begin', unit: partyStaffIndexUnit }),
  );
  if (buildingEpoch === undefined) {
    return yield* unavailable('The Party staff search rebuild did not open an epoch');
  }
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
    changeEpoch(owner, scope, {
      expectedEpoch: servingEpoch,
      kind: 'flip',
      nextEpoch: buildingEpoch,
      unit: partyStaffIndexUnit,
    }),
  );
});
