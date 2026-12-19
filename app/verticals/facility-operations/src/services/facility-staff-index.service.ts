import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import {
  staffOwnerFirstBuildSweep,
  staffVersionFromZeroBasedRevision,
  withStaffWriterOf,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Option } from 'effect';
import type { Schema } from 'effect';

import type { Asset, AssetsState } from '../../shared/domain/assets.ts';
import type { DocumentRecord, DocumentsState } from '../../shared/domain/documents.ts';
import type { Meter, MeterMedium, MetersState } from '../../shared/domain/meters.ts';
import type { SecurityDevice, SecurityDeviceType, SecurityState } from '../../shared/domain/security.ts';
import { FacilityOperationsPersistenceUnavailable } from '../../shared/errors/facility-operations-persistence-unavailable.ts';
import {
  assetStaffIndexUnit,
  backfillAssetStaffIndexEntry,
  tombstoneAssetStaffIndexEntry,
  upsertAssetStaffIndexEntry,
} from '../search/asset.staff-index.ts';
import type { AssetStaffIndexEntry } from '../search/asset.staff-index.ts';
import {
  backfillDeviceStaffIndexEntry,
  deviceStaffIndexUnit,
  tombstoneDeviceStaffIndexEntry,
  upsertDeviceStaffIndexEntry,
} from '../search/device.staff-index.ts';
import type { DeviceStaffIndexEntry } from '../search/device.staff-index.ts';
import {
  backfillDocumentStaffIndexEntry,
  documentStaffIndexUnit,
  tombstoneDocumentStaffIndexEntry,
  upsertDocumentStaffIndexEntry,
} from '../search/document.staff-index.ts';
import type { DocumentStaffIndexEntry } from '../search/document.staff-index.ts';
import {
  backfillMeterStaffIndexEntry,
  meterStaffIndexUnit,
  tombstoneMeterStaffIndexEntry,
  upsertMeterStaffIndexEntry,
} from '../search/meter.staff-index.ts';
import type { MeterStaffIndexEntry } from '../search/meter.staff-index.ts';
import {
  assetAgenda,
  deviceAgenda,
  documentAgenda,
  facilityAgendaRecords,
  facilityStaffResourceId,
  loadCompanyFacilityRecords,
  meterAgenda,
} from './facility-staff-records.ts';
import type { CompanyFacilityRecords, FacilityRecordAgenda } from './facility-staff-records.ts';

/*
 * The facility units of the OntOS Search staff corpus: assets (`facility.operations.asset`), security devices
 * (`facility.operations.device`), documents (`facility.operations.document`) and meters (`facility.operations.meter`).
 * Each is decided under its own staff read (`facility.operations.<kind>.read`) in its company, so an entry carries
 * the company and `<company>.<record id>` as its record key. An entry shows what that read opens:
 * - an asset by its name (title), inventory and serial numbers (text and exact codes), category and location, and the
 *   titles of its services;
 * - a device by its name, serial number (text and exact code), type and location, and its supplier;
 * - a document by its title, category and current file name, and its description;
 * - a meter by its serial number (title and exact code), medium, supply point (text and exact code) and location;
 *   never its supplier, consumer, contract, note or readings, which its operational read does not open.
 * Every facility command saves one agenda row; the save of a searched agenda writes the entry of each record whose
 * indexed facts it changed, in the same transaction, versioned by the row's new revision. An archived asset, a
 * decommissioned device and a retired meter leave the corpus, and a removed record is tombstoned. A first build
 * fills every company's records of each unit.
 */

/** Every indexed fact is shown by the record's staff read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const present = (values: readonly (string | undefined)[]) =>
  values.flatMap((value) => (value === undefined || value.trim() === '' ? [] : [value.trim()]));
const shown = (value: string) => ({ grants: SHOWN, value });
const shownIf = (...values: readonly (string | undefined)[]) => {
  const text = present(values).join(' ');
  return text === '' ? undefined : shown(text);
};
const codes = (...values: readonly (string | undefined)[]) => present(values).map(shown);

/** A device type and a meter medium as the agendas name them. */
const DEVICE_TYPE_TEXT = {
  access: 'Přístupový systém',
  alarm: 'Alarm / EZS',
  camera: 'Kamera',
  other: 'Jiné zařízení',
} as const satisfies Readonly<Record<SecurityDeviceType, string>>;
const MEDIUM_TEXT = {
  ELECTRICITY: 'Elektřina',
  GAS: 'Plyn',
  HEAT: 'Teplo',
  OTHER: 'Jiné médium',
  WATER: 'Voda',
} as const satisfies Readonly<Record<MeterMedium, string>>;

/** The staff entry of one asset of the company `legalEntityId`, at its agenda revision `revision`. */
export const assetStaffIndexEntry = (asset: Asset, legalEntityId: string, revision: number): AssetStaffIndexEntry => {
  const resourceId = facilityStaffResourceId(legalEntityId, asset.id);
  return {
    fields: {
      assetCategory: shownIf(asset.category),
      assetInventoryNumber: codes(asset.inventoryNumber),
      assetLocation: shownIf(asset.location?.label),
      assetName: shown(asset.name),
      assetNumbers: shownIf(asset.inventoryNumber, asset.serialNumber),
      assetSerialNumber: codes(asset.serialNumber),
      assetServices: shownIf(...(asset.services ?? []).map(({ title }) => title)),
    },
    legalEntityId,
    listAccess: { recordKey: resourceId },
    resourceId,
    title: `${asset.name} (${asset.inventoryNumber})`,
    version: staffVersionFromZeroBasedRevision(revision),
  };
};

/** The staff entry of one security device of the company `legalEntityId`, at its agenda revision `revision`. */
export const deviceStaffIndexEntry = (
  device: SecurityDevice,
  legalEntityId: string,
  revision: number,
): DeviceStaffIndexEntry => {
  const resourceId = facilityStaffResourceId(legalEntityId, device.id);
  return {
    fields: {
      deviceLocation: shownIf(device.location?.label, device.locationDetail),
      deviceName: shown(device.name),
      deviceNumbers: shownIf(device.serialNumber),
      deviceSerialNumber: codes(device.serialNumber),
      deviceSupplier: shownIf(device.supplier),
      deviceType: shown(DEVICE_TYPE_TEXT[device.deviceType]),
    },
    legalEntityId,
    listAccess: { recordKey: resourceId },
    resourceId,
    title: device.name,
    version: staffVersionFromZeroBasedRevision(revision),
  };
};

/** The staff entry of one document of the company `legalEntityId`, at its agenda revision `revision`. */
export const documentStaffIndexEntry = (
  document: DocumentRecord,
  legalEntityId: string,
  revision: number,
): DocumentStaffIndexEntry => {
  const resourceId = facilityStaffResourceId(legalEntityId, document.id);
  return {
    fields: {
      documentCategory: shownIf(document.category),
      documentDescription: shownIf(document.description),
      documentFileName: shownIf(document.versions.at(-1)?.file.name),
      documentTitle: shown(document.title),
    },
    legalEntityId,
    listAccess: { recordKey: resourceId },
    resourceId,
    title: document.title,
    version: staffVersionFromZeroBasedRevision(revision),
  };
};

/** The staff entry of one meter of the company `legalEntityId`, at its agenda revision `revision`. */
export const meterStaffIndexEntry = (meter: Meter, legalEntityId: string, revision: number): MeterStaffIndexEntry => {
  const resourceId = facilityStaffResourceId(legalEntityId, meter.id);
  return {
    fields: {
      meterLocation: shownIf(meter.location?.label),
      meterMedium: shown(MEDIUM_TEXT[meter.medium]),
      meterSerial: codes(meter.serialNumber),
      meterSerialNumber: shown(meter.serialNumber),
      meterSupplyPoint: codes(meter.supplyPoint),
      meterSupplyPointText: shownIf(meter.supplyPoint),
    },
    legalEntityId,
    listAccess: { recordKey: resourceId },
    resourceId,
    title: `Měřidlo ${meter.serialNumber} (${MEDIUM_TEXT[meter.medium]})`,
    version: staffVersionFromZeroBasedRevision(revision),
  };
};

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new FacilityOperationsPersistenceUnavailable({
      code: 'facility_operations_persistence_unavailable',
      reason: 'Facility operations could not be written to staff search',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/** A refused staff write is logged by its tag; it fails the facility change, which then commits nothing. */
const logRefusal = (failure: { readonly _tag: string }) =>
  Effect.logWarning('A facility staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
  );

/** One staff write of a facility unit, run on the writer of the business transaction. */
type StaffWrite = Effect.Effect<unknown, { readonly _tag: string }, CoreSearchStaffWriter>;

/** How one facility unit indexes the records of its agenda. */
interface FacilityStaffUnit<State, Record extends { readonly id: string }> {
  readonly agenda: FacilityRecordAgenda<State, Record>;
  /** What the record's entry is made of, so a save that changes none of it writes nothing. */
  readonly facts: (record: Record) => readonly (string | undefined)[];
  /** Whether the record is listed, so searched: an archived, decommissioned or retired record is not. */
  readonly listed: (record: Record) => boolean;
  readonly tombstone: (
    resourceId: string,
    version: string,
    legalEntityId: string,
    scope: OperationalScope,
  ) => StaffWrite;
  readonly upsert: (record: Record, legalEntityId: string, revision: number, scope: OperationalScope) => StaffWrite;
}

const assetUnit: FacilityStaffUnit<AssetsState, Asset> = {
  agenda: assetAgenda,
  facts: (asset) => [
    asset.name,
    asset.inventoryNumber,
    asset.serialNumber,
    asset.category,
    asset.location?.label,
    ...(asset.services ?? []).map(({ title }) => title),
  ],
  listed: (asset) => asset.archive === undefined,
  tombstone: tombstoneAssetStaffIndexEntry,
  upsert: (asset, legalEntityId, revision, scope) =>
    upsertAssetStaffIndexEntry(assetStaffIndexEntry(asset, legalEntityId, revision), scope),
};
const deviceUnit: FacilityStaffUnit<SecurityState, SecurityDevice> = {
  agenda: deviceAgenda,
  facts: (device) => [
    device.name,
    device.serialNumber,
    device.deviceType,
    device.location?.label,
    device.locationDetail,
    device.supplier,
  ],
  listed: (device) => device.state !== 'decommissioned',
  tombstone: tombstoneDeviceStaffIndexEntry,
  upsert: (device, legalEntityId, revision, scope) =>
    upsertDeviceStaffIndexEntry(deviceStaffIndexEntry(device, legalEntityId, revision), scope),
};
const documentUnit: FacilityStaffUnit<DocumentsState, DocumentRecord> = {
  agenda: documentAgenda,
  facts: (document) => [document.title, document.category, document.description, document.versions.at(-1)?.file.name],
  listed: () => true,
  tombstone: tombstoneDocumentStaffIndexEntry,
  upsert: (document, legalEntityId, revision, scope) =>
    upsertDocumentStaffIndexEntry(documentStaffIndexEntry(document, legalEntityId, revision), scope),
};
const meterUnit: FacilityStaffUnit<MetersState, Meter> = {
  agenda: meterAgenda,
  facts: (meter) => [meter.serialNumber, meter.medium, meter.supplyPoint, meter.location?.label],
  listed: (meter) => meter.status !== 'RETIRED',
  tombstone: tombstoneMeterStaffIndexEntry,
  upsert: (meter, legalEntityId, revision, scope) =>
    upsertMeterStaffIndexEntry(meterStaffIndexEntry(meter, legalEntityId, revision), scope),
};

/** The fingerprint of a record's indexed facts and listing. */
const fingerprint = <State, Record extends { readonly id: string }>(
  unit: FacilityStaffUnit<State, Record>,
  record: Record,
) => [unit.listed(record) ? 'listed' : 'hidden', ...unit.facts(record).map((fact) => fact ?? '')].join('\u001F');

/**
 * The staff writes of one save of `unit`'s agenda from `before` to `after` (both as stored): every record whose
 * indexed facts or listing changed is upserted while listed and tombstoned otherwise; a removed record is tombstoned.
 */
const unitWrites = <State, Record extends { readonly id: string }>(
  unit: FacilityStaffUnit<State, Record>,
  scope: OperationalScope,
  legalEntityId: string,
  change: { readonly after: Schema.Json; readonly before: Schema.Json; readonly revision: number },
) =>
  Effect.all([facilityAgendaRecords(unit.agenda, change.before), facilityAgendaRecords(unit.agenda, change.after)], {
    concurrency: 1,
  }).pipe(
    Effect.map(([before, after]) => {
      const version = staffVersionFromZeroBasedRevision(change.revision);
      const previous = new Map(before.map((record) => [record.id, fingerprint(unit, record)]));
      const kept = new Set(after.map(({ id }) => id));
      const tombstone = (id: string) =>
        unit.tombstone(facilityStaffResourceId(legalEntityId, id), version, legalEntityId, scope);
      return [
        ...after.flatMap((record) => {
          if (previous.get(record.id) === fingerprint(unit, record)) {
            return [];
          }
          return [
            unit.listed(record) ? unit.upsert(record, legalEntityId, change.revision, scope) : tombstone(record.id),
          ];
        }),
        ...before.flatMap(({ id }) => (kept.has(id) ? [] : [tombstone(id)])),
      ];
    }),
  );

/**
 * Writes, in the business transaction `transaction` that saved the company's agenda `agenda` at `revision`, the entry
 * of every searched record whose indexed facts the save changed. An agenda whose records are not searched writes
 * nothing.
 */
export const writeFacilityStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  change: {
    readonly after: Schema.Json;
    readonly agenda: string;
    readonly before: Schema.Json;
    readonly revision: number;
  },
): Effect.Effect<void, FacilityOperationsPersistenceUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  const writes =
    legalEntityId === undefined
      ? Effect.fail(unavailable('A facility staff entry needs the company of its agenda row'))
      : {
          assets: unitWrites(assetUnit, scope, legalEntityId, change),
          documents: unitWrites(documentUnit, scope, legalEntityId, change),
          meters: unitWrites(meterUnit, scope, legalEntityId, change),
          security: unitWrites(deviceUnit, scope, legalEntityId, change),
        }[change.agenda];
  return writes === undefined
    ? Effect.void
    : writes.pipe(
        Effect.mapError(unavailable),
        Effect.flatMap((pending) =>
          Effect.forEach(
            pending,
            (write) =>
              withStaffWriterOf(transaction, write).pipe(Effect.tapError(logRefusal), Effect.mapError(unavailable)),
            {
              concurrency: 1,
              discard: true,
            },
          ),
        ),
      );
};

/** One company record of a first build, with the agenda row revision it was read at. */
interface FacilityStaffRow<Record> {
  readonly legalEntityId: string;
  readonly record: Record;
  readonly revision: number;
}

/** Records backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The system principal every facility first build runs as; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';

/** The listed records of `unit` in a company's loaded records, after `afterResourceId`, at most `limit`. */
const listedPage = <State, Record extends { readonly id: string }>(
  unit: FacilityStaffUnit<State, Record>,
  loaded: Option.Option<CompanyFacilityRecords<Record>>,
  afterResourceId: string | undefined,
  limit: number,
): readonly FacilityStaffRow<Record>[] =>
  Option.match(loaded, {
    onNone: () => [],
    onSome: ({ legalEntityId, records, revision }) =>
      records
        .filter(
          (record) =>
            unit.listed(record) &&
            (afterResourceId === undefined || facilityStaffResourceId(legalEntityId, record.id) > afterResourceId),
        )
        .toSorted((left, right) => (left.id < right.id ? -1 : 1))
        .slice(0, limit)
        .map((record) => ({ legalEntityId, record, revision })),
  });

/** One page of the listed Assets of the company `transaction` is scoped to. */
const assetPage = Effect.fn('FacilityStaffIndex.assetPage')(function* assetPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const loaded = yield* loadCompanyFacilityRecords(transaction, assetUnit.agenda).pipe(Effect.mapError(unavailable));
  return listedPage(assetUnit, loaded, afterResourceId, limit);
});

/** One page of the listed security devices of the company `transaction` is scoped to. */
const devicePage = Effect.fn('FacilityStaffIndex.devicePage')(function* devicePage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const loaded = yield* loadCompanyFacilityRecords(transaction, deviceUnit.agenda).pipe(Effect.mapError(unavailable));
  return listedPage(deviceUnit, loaded, afterResourceId, limit);
});

/** One page of the listed documents of the company `transaction` is scoped to. */
const documentPage = Effect.fn('FacilityStaffIndex.documentPage')(function* documentPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const loaded = yield* loadCompanyFacilityRecords(transaction, documentUnit.agenda).pipe(Effect.mapError(unavailable));
  return listedPage(documentUnit, loaded, afterResourceId, limit);
});

/** One page of the listed Meters of the company `transaction` is scoped to. */
const meterPage = Effect.fn('FacilityStaffIndex.meterPage')(function* meterPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const loaded = yield* loadCompanyFacilityRecords(transaction, meterUnit.agenda).pipe(Effect.mapError(unavailable));
  return listedPage(meterUnit, loaded, afterResourceId, limit);
});

const resourceIdOf = <Record extends { readonly id: string }>(row: FacilityStaffRow<Record>) =>
  facilityStaffResourceId(row.legalEntityId, row.record.id);

/** The first builds of the facility staff units: every company's listed records, read in that company's session. */
export const AssetStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: FacilityStaffRow<Asset>, rebuildEpoch, scope) =>
    backfillAssetStaffIndexEntry(
      assetStaffIndexEntry(row.record, row.legalEntityId, row.revision),
      rebuildEpoch,
      scope,
    ),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: assetPage,
  resourceId: resourceIdOf,
  unit: assetStaffIndexUnit,
});
export const DeviceStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: FacilityStaffRow<SecurityDevice>, rebuildEpoch, scope) =>
    backfillDeviceStaffIndexEntry(
      deviceStaffIndexEntry(row.record, row.legalEntityId, row.revision),
      rebuildEpoch,
      scope,
    ),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: devicePage,
  resourceId: resourceIdOf,
  unit: deviceStaffIndexUnit,
});
export const DocumentStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: FacilityStaffRow<DocumentRecord>, rebuildEpoch, scope) =>
    backfillDocumentStaffIndexEntry(
      documentStaffIndexEntry(row.record, row.legalEntityId, row.revision),
      rebuildEpoch,
      scope,
    ),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: documentPage,
  resourceId: resourceIdOf,
  unit: documentStaffIndexUnit,
});
export const MeterStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: FacilityStaffRow<Meter>, rebuildEpoch, scope) =>
    backfillMeterStaffIndexEntry(
      meterStaffIndexEntry(row.record, row.legalEntityId, row.revision),
      rebuildEpoch,
      scope,
    ),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: meterPage,
  resourceId: resourceIdOf,
  unit: meterStaffIndexUnit,
});
