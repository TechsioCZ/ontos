import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Equal } from 'effect';

import { PropertyUnavailable } from '../../shared/actions/apply-command.ts';
import type { PropertyState } from '../../shared/apis/records.ts';
import {
  assetStaffIndexUnit,
  backfillAssetStaffIndexEntry,
  tombstoneAssetStaffIndexEntry,
  upsertAssetStaffIndexEntry,
} from '../search/asset.staff-index.ts';
import type { AssetStaffIndexContradictoryGrants, AssetStaffIndexEntry } from '../search/asset.staff-index.ts';
import {
  backfillPropertyStaffIndexEntry,
  propertyStaffIndexUnit,
  tombstonePropertyStaffIndexEntry,
  upsertPropertyStaffIndexEntry,
} from '../search/property.staff-index.ts';
import type { PropertyStaffIndexContradictoryGrants, PropertyStaffIndexEntry } from '../search/property.staff-index.ts';
import {
  backfillUnitStaffIndexEntry,
  tombstoneUnitStaffIndexEntry,
  unitStaffIndexUnit,
  upsertUnitStaffIndexEntry,
} from '../search/unit.staff-index.ts';
import type { UnitStaffIndexContradictoryGrants, UnitStaffIndexEntry } from '../search/unit.staff-index.ts';
import { loadPropertyState } from './persistence.service.ts';

/*
 * The Property, Unit and Asset units (`property.portfolio.property|unit|asset`) of the OntOS Search staff corpus. Each
 * record is decided under its staff detail read (`property.portfolio.<record>.read`) in its company, so an entry
 * carries that company and the record id as its record key. It shows what the register shows: the name (title), the
 * code (exact code, an Asset also by its serial number), the address and type of a Property, the Property of a Unit
 * or Asset, the kind of a Unit, the category and Unit of an Asset, and the lifecycle state. An archived Property or
 * Unit (and a Unit or Asset of an archived Property) leaves every register unless asked for, so it leaves staff search
 * too; restoring it writes it again.
 *
 * The whole company portfolio is one owner aggregate: every command writes, in its own transaction, exactly the
 * entries whose content it changed and tombstones the records it took out, all at the aggregate's new revision. A
 * company's first build fills every listed record at the aggregate's current revision.
 */

const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });
const optional = (value: string | null | undefined) =>
  value === null || value === undefined || value.trim() === '' ? undefined : shown(value);

const PROPERTY_STATE = { ACTIVE: 'Aktivní', DISPOSED: 'Vyřazeno', INACTIVE: 'Neaktivní', PLANNED: 'Plánováno' };
const UNIT_STATE = { ACTIVE: 'Aktivní', OUT_OF_SERVICE: 'Mimo provoz', RETIRED: 'Vyřazeno' };
const ASSET_STATE = { ACTIVE: 'Aktivní', DISPOSED: 'Vyřazeno', IN_SERVICE: 'V servisu', OUT_OF_SERVICE: 'Mimo provoz' };

type Unversioned<Entry> = Omit<Entry, 'version'>;

/** The listed records of one company aggregate as staff entries, by resource id, without their version. */
export const portfolioStaffEntries = (state: PropertyState, legalEntityId: string) => {
  const properties = new Map(state.properties.map((property) => [property.propertyRef.resourceId, property]));
  const units = new Map(state.units.map((unit) => [unit.unitRef.resourceId, unit]));
  const listedProperty = (propertyId: string) => {
    const property = properties.get(propertyId);
    return property !== undefined && property.archive === undefined ? property : undefined;
  };
  return {
    asset: new Map(
      state.assets.flatMap((asset): (readonly [string, Unversioned<AssetStaffIndexEntry>])[] => {
        const property = listedProperty(asset.propertyRef.resourceId);
        if (property === undefined) {
          return [];
        }
        const unit = asset.unitRef === null ? undefined : units.get(asset.unitRef.resourceId);
        const id = asset.assetRef.resourceId;
        return [
          [
            id,
            {
              fields: {
                category: optional(asset.category),
                code: [shown(asset.code)],
                name: shown(asset.name),
                property: shown(property.name),
                serialNumber: asset.serialNumber === null ? [] : [shown(asset.serialNumber)],
                state: shown(ASSET_STATE[asset.lifecycleState]),
                unit: optional(unit?.name),
              },
              legalEntityId,
              listAccess: { recordKey: id },
              resourceId: id,
              title: asset.name,
            },
          ],
        ];
      }),
    ),
    property: new Map(
      state.properties.flatMap((property): (readonly [string, Unversioned<PropertyStaffIndexEntry>])[] => {
        const id = property.propertyRef.resourceId;
        return property.archive === undefined
          ? [
              [
                id,
                {
                  fields: {
                    address: optional(property.address),
                    code: [shown(property.code)],
                    name: shown(property.name),
                    propertyType: optional(property.propertyType),
                    state: shown(PROPERTY_STATE[property.lifecycleState]),
                  },
                  legalEntityId,
                  listAccess: { recordKey: id },
                  resourceId: id,
                  title: property.name,
                },
              ],
            ]
          : [];
      }),
    ),
    unit: new Map(
      state.units.flatMap((unit): (readonly [string, Unversioned<UnitStaffIndexEntry>])[] => {
        const property = listedProperty(unit.propertyRef.resourceId);
        const id = unit.unitRef.resourceId;
        return unit.archive === undefined && property !== undefined
          ? [
              [
                id,
                {
                  fields: {
                    code: [shown(unit.code)],
                    name: shown(unit.name),
                    property: shown(property.name),
                    state: shown(UNIT_STATE[unit.lifecycleState]),
                    unitKind: optional(unit.unitKind),
                  },
                  legalEntityId,
                  listAccess: { recordKey: id },
                  resourceId: id,
                  title: unit.name,
                },
              ],
            ]
          : [];
      }),
    ),
  };
};

/** An entry version of the aggregate at `revision`: it grows with every command of the company. */
const staffVersion = (revision: number) => String(revision + 1);

type StaffWriteFailure =
  | CoreSearchStaffWriteFailure
  | AssetStaffIndexContradictoryGrants
  | PropertyStaffIndexContradictoryGrants
  | UnitStaffIndexContradictoryGrants;

/**
 * The changes of one kind of record between two states of the aggregate: every entry whose content changed (to
 * upsert) and every record the change took out of the registers (to tombstone).
 */
const staffChanges = <Entry>(before: ReadonlyMap<string, Entry>, after: ReadonlyMap<string, Entry>) => ({
  changed: [...after].flatMap(([resourceId, entry]) => {
    const stored = before.get(resourceId);
    return stored !== undefined && Equal.equals(stored, entry) ? [] : [entry];
  }),
  removed: [...before.keys()].filter((resourceId) => !after.has(resourceId)),
});

const unavailable = (cause: unknown) =>
  new PropertyUnavailable({
    cause,
    code: 'property_unavailable',
    reason: 'The Property change could not be written to staff search',
  });

/** A refused staff write fails the command: the aggregate and its entries commit or roll back together. */
const refused = (failure: StaffWriteFailure) =>
  Effect.logWarning('A Property Portfolio staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes, in the business transaction `transaction`, the staff entries a command changed from `before` to `after`,
 * the aggregate's state at its new `revision`, so they change in the commit that changes the portfolio.
 */
export const writePortfolioStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  before: PropertyState,
  after: PropertyState,
  revision: number,
): Effect.Effect<void, PropertyUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(unavailable('A Legal Entity is required'));
  }
  const version = staffVersion(revision);
  const previous = portfolioStaffEntries(before, legalEntityId);
  const next = portfolioStaffEntries(after, legalEntityId);
  const properties = staffChanges(previous.property, next.property);
  const units = staffChanges(previous.unit, next.unit);
  const assets = staffChanges(previous.asset, next.asset);
  const writes = [
    ...properties.changed.map((entry) => upsertPropertyStaffIndexEntry({ ...entry, version }, scope)),
    ...properties.removed.map((id) => tombstonePropertyStaffIndexEntry(id, version, legalEntityId, scope)),
    ...units.changed.map((entry) => upsertUnitStaffIndexEntry({ ...entry, version }, scope)),
    ...units.removed.map((id) => tombstoneUnitStaffIndexEntry(id, version, legalEntityId, scope)),
    ...assets.changed.map((entry) => upsertAssetStaffIndexEntry({ ...entry, version }, scope)),
    ...assets.removed.map((id) => tombstoneAssetStaffIndexEntry(id, version, legalEntityId, scope)),
  ];
  return writes.length === 0
    ? Effect.void
    : withStaffWriterOf(transaction, Effect.all(writes, { concurrency: 1, discard: true })).pipe(
        Effect.catchTags({
          AssetStaffIndexContradictoryGrants: refused,
          CoreSearchProjectionInvalid: refused,
          CoreSearchProjectionUnavailable: refused,
          CoreSearchStaffNotProvisioned: refused,
          PropertyStaffIndexContradictoryGrants: refused,
          UnitStaffIndexContradictoryGrants: refused,
        }),
      );
};

/** Records backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;
/** The system principal of the Portfolio first builds; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';

/** A company's Portfolio staff entries and the revision they were read at, in that company's session. */
const companyEntries = Effect.fn('PortfolioStaffIndex.companyEntries')(function* companyEntries(
  transaction: ScopedTransactionExecutor,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return yield* unavailable('A company-scoped first build page needs its company');
  }
  const { revision, state } = yield* loadPropertyState(transaction, { legalEntityId, tenantId });
  return { entries: portfolioStaffEntries(state, legalEntityId), revision };
});

/** One page of `entries` in resource id order, after `afterResourceId`, at most `limit`. */
const pageOf = <Entry extends { readonly resourceId: string }>(
  entries: ReadonlyMap<string, Entry>,
  revision: Parameters<typeof staffVersion>[0],
  afterResourceId: string | undefined,
  limit: number,
) =>
  [...entries.values()]
    .filter(({ resourceId }) => afterResourceId === undefined || resourceId > afterResourceId)
    .toSorted((left, right) => (left.resourceId < right.resourceId ? -1 : 1))
    .slice(0, limit)
    .map((entry) => ({ ...entry, version: staffVersion(revision) }));

/** One page of the company's Properties, read in that company's session. */
const propertyPage = Effect.fn('PortfolioStaffIndex.propertyPage')(function* propertyPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const { entries, revision } = yield* companyEntries(transaction);
  return pageOf(entries.property, revision, afterResourceId, limit);
});

/** One page of the company's Units, read in that company's session. */
const unitPage = Effect.fn('PortfolioStaffIndex.unitPage')(function* unitPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const { entries, revision } = yield* companyEntries(transaction);
  return pageOf(entries.unit, revision, afterResourceId, limit);
});

/** One page of the company's Assets, read in that company's session. */
const assetPage = Effect.fn('PortfolioStaffIndex.assetPage')(function* assetPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const { entries, revision } = yield* companyEntries(transaction);
  return pageOf(entries.asset, revision, afterResourceId, limit);
});

/** The first builds of the Property, Unit and Asset units: every company's listed records, read in its session. */
export const PortfolioStaffFirstBuildLive = [
  staffOwnerFirstBuildSweep({
    backfill: (entry: PropertyStaffIndexEntry, rebuildEpoch, scope) =>
      backfillPropertyStaffIndexEntry(entry, rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: FIRST_BUILD_PRINCIPAL,
    readPage: propertyPage,
    resourceId: (entry) => entry.resourceId,
    unit: propertyStaffIndexUnit,
  }),
  staffOwnerFirstBuildSweep({
    backfill: (entry: UnitStaffIndexEntry, rebuildEpoch, scope) =>
      backfillUnitStaffIndexEntry(entry, rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: FIRST_BUILD_PRINCIPAL,
    readPage: unitPage,
    resourceId: (entry) => entry.resourceId,
    unit: unitStaffIndexUnit,
  }),
  staffOwnerFirstBuildSweep({
    backfill: (entry: AssetStaffIndexEntry, rebuildEpoch, scope) =>
      backfillAssetStaffIndexEntry(entry, rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: FIRST_BUILD_PRINCIPAL,
    readPage: assetPage,
    resourceId: (entry) => entry.resourceId,
    unit: assetStaffIndexUnit,
  }),
] as const;
