import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Equal } from 'effect';

import { OccupancyPersistenceUnavailable } from '../../shared/actions/apply-command.ts';
import type { Occupancy, OccupancyState } from '../../shared/apis/records.ts';
import {
  backfillOccupancyStaffIndexEntry,
  occupancyStaffIndexUnit,
  tombstoneOccupancyStaffIndexEntry,
  upsertOccupancyStaffIndexEntry,
} from '../search/occupancy.staff-index.ts';
import type {
  OccupancyStaffIndexContradictoryGrants,
  OccupancyStaffIndexEntry,
} from '../search/occupancy.staff-index.ts';
import { persistenceService } from './persistence.service.ts';

/*
 * The Occupancy unit (`property.leasing.occupancy`) of the OntOS Search staff corpus: every lease and every short stay
 * of a company. An Occupancy is decided under its staff detail read `property.leasing.occupancy.read` in its company,
 * so an entry carries that company and the Occupancy id as its record key. It shows what the lease register shows:
 * the kind and dates (title), the state and period, and finds the Occupancy by its id, its external booking
 * reference and the numbers of its registration sheets. Rent, notes, notices and dossiers are not indexed.
 *
 * The Occupancy is related to its tenant (the customer Counterparty, which Party Registry names as an alias of its
 * Party, or the guest's Party) and to its Unit in Property Portfolio: staff who may see that Party or Unit and its
 * name find the Occupancy by it, under the related entry's own grants; the name is never copied.
 *
 * The company's leasing state is one owner aggregate: every command writes, in its own transaction, exactly the
 * entries whose content it changed and tombstones the Occupancies it removed, all at the aggregate's new revision. A
 * company's first build fills every Occupancy at the aggregate's current revision.
 */

const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

const KIND = { LONG_TERM_LEASE: 'Dlouhodobý nájem', SHORT_STAY: 'Krátkodobý pobyt' } as const;
const TITLE_KIND = { LONG_TERM_LEASE: 'Nájem', SHORT_STAY: 'Pobyt' } as const;
const STATE = {
  ACTIVE: 'Aktivní',
  CANCELLED: 'Zrušeno',
  COMPLETED: 'Dokončeno',
  CONFIRMED: 'Potvrzeno',
  DRAFT: 'Návrh',
} as const satisfies Record<Occupancy['state'], string>;

/** A calendar date as the register shows it: `1. 2. 2026`. */
const dateLabel = (value: string) => {
  const [year, month, day] = value.split('-');
  return `${Number(day)}. ${Number(month)}. ${year}`;
};

const occupancyTitle = (occupancy: Occupancy) =>
  `${TITLE_KIND[occupancy.kind]} od ${dateLabel(occupancy.startDate)}${
    occupancy.endDate === null ? ' na dobu neurčitou' : ` do ${dateLabel(occupancy.endDate)}`
  }`;

type Unversioned = Omit<OccupancyStaffIndexEntry, 'version'>;

/** Every Occupancy of one company aggregate as a staff entry, by resource id, without its version. */
export const leasingStaffEntries = (state: OccupancyState, legalEntityId: string): ReadonlyMap<string, Unversioned> =>
  new Map(
    state.occupancies.map((occupancy): readonly [string, Unversioned] => {
      const id = occupancy.occupancyRef.resourceId;
      const sheets = (state.registrationSheets ?? []).filter(({ occupancyId }) => occupancyId === id);
      const party = occupancy.customerCounterpartyRef?.resourceId ?? occupancy.guestPartyRef?.resourceId;
      return [
        id,
        {
          fields: {
            code: [
              shown(id),
              ...(occupancy.externalBookingCorrelation === null ? [] : [shown(occupancy.externalBookingCorrelation)]),
              ...sheets.map(({ number }) => shown(number)),
            ],
            kind: shown(KIND[occupancy.kind]),
            period: shown(`${occupancy.startDate} – ${occupancy.endDate ?? ''}`.trim()),
            state: shown(STATE[occupancy.state]),
            title: shown(occupancyTitle(occupancy)),
          },
          legalEntityId,
          listAccess: { recordKey: id },
          related: { party, unit: occupancy.unitRef.resourceId },
          resourceId: id,
          title: occupancyTitle(occupancy),
        },
      ];
    }),
  );

/** An entry version of the aggregate at `revision`: it grows with every command of the company. */
const staffVersion = (revision: number) => String(revision + 1);

const unavailable = (reason: string) =>
  new OccupancyPersistenceUnavailable({ code: 'occupancy_persistence_unavailable', reason });

/** A refused staff write fails the command: the aggregate and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | OccupancyStaffIndexContradictoryGrants) =>
  Effect.logWarning('A Property Leasing staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable('The Occupancy change could not be written to staff search'))),
  );

/**
 * Writes, in the business transaction `transaction`, the staff entries a command changed from `before` to `after`,
 * the aggregate's state at its new `revision`: an upsert of every entry whose content changed and a tombstone of every
 * Occupancy the command removed, so they change in the commit that changes the leases.
 */
export const writeLeasingStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  before: OccupancyState,
  after: OccupancyState,
  revision: number,
): Effect.Effect<void, OccupancyPersistenceUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(unavailable('A Legal Entity is required'));
  }
  const version = staffVersion(revision);
  const previous = leasingStaffEntries(before, legalEntityId);
  const next = leasingStaffEntries(after, legalEntityId);
  const writes = [
    ...[...next].flatMap(([resourceId, entry]) => {
      const stored = previous.get(resourceId);
      return stored !== undefined && Equal.equals(stored, entry)
        ? []
        : [upsertOccupancyStaffIndexEntry({ ...entry, version }, scope)];
    }),
    ...[...previous.keys()].flatMap((resourceId) =>
      next.has(resourceId) ? [] : [tombstoneOccupancyStaffIndexEntry(resourceId, version, legalEntityId, scope)],
    ),
  ];
  return writes.length === 0
    ? Effect.void
    : withStaffWriterOf(transaction, Effect.all(writes, { concurrency: 1, discard: true })).pipe(
        Effect.catchTags({
          CoreSearchProjectionInvalid: refused,
          CoreSearchProjectionUnavailable: refused,
          CoreSearchStaffNotProvisioned: refused,
          OccupancyStaffIndexContradictoryGrants: refused,
        }),
      );
};

/** Occupancies backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** One page of a company's Occupancies, in resource id order, read in that company's session. */
const occupancyPage = Effect.fn('LeasingStaffIndex.occupancyPage')(function* occupancyPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const { legalEntityId } = transaction.scope;
  if (legalEntityId === undefined) {
    return yield* unavailable('A company-scoped first build page needs its company');
  }
  const persistence = yield* persistenceService(transaction, transaction.scope);
  const { revision, snapshot } = yield* persistence.load();
  return [...leasingStaffEntries(snapshot, legalEntityId).values()]
    .filter(({ resourceId }) => afterResourceId === undefined || resourceId > afterResourceId)
    .toSorted((left, right) => (left.resourceId < right.resourceId ? -1 : 1))
    .slice(0, limit)
    .map((entry) => ({ ...entry, version: staffVersion(revision) }));
});

/** The first build of the Occupancy unit: every company's Occupancies, read in that company's session. */
export const LeasingStaffFirstBuildLive = [
  staffOwnerFirstBuildSweep({
    backfill: (entry: OccupancyStaffIndexEntry, rebuildEpoch, scope) =>
      backfillOccupancyStaffIndexEntry(entry, rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c002',
    readPage: occupancyPage,
    resourceId: (entry) => entry.resourceId,
    unit: occupancyStaffIndexUnit,
  }),
] as const;
