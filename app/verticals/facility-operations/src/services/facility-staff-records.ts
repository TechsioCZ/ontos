import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { AssetsStateSchema } from '../../shared/domain/assets.ts';
import type { Asset, AssetsState } from '../../shared/domain/assets.ts';
import { DocumentsStateSchema } from '../../shared/domain/documents.ts';
import type { DocumentRecord, DocumentsState } from '../../shared/domain/documents.ts';
import { MetersStateSchema } from '../../shared/domain/meters.ts';
import type { Meter, MetersState } from '../../shared/domain/meters.ts';
import { SecurityStateSchema } from '../../shared/domain/security.ts';
import type { SecurityDevice, SecurityState } from '../../shared/domain/security.ts';
import { agendaStates } from '../database/schema.ts';

/*
 * The facility records staff search finds, as their agendas store them: assets (Majetek), security devices
 * (Zabezpečení), documents (Dokumenty) and meters (Měřidla). Each agenda keeps one row per company; a record is named
 * across companies by `<company>.<record id>`, the identity its search hits carry.
 */

/** How one searched agenda stores its state and lists its records. */
export interface FacilityRecordAgenda<State, Record> {
  readonly agenda: 'assets' | 'documents' | 'meters' | 'security';
  readonly records: (state: State) => readonly Record[];
  readonly state: Schema.Codec<State, unknown>;
}

export const assetAgenda: FacilityRecordAgenda<AssetsState, Asset> = {
  agenda: 'assets',
  records: ({ assets }) => assets,
  state: AssetsStateSchema,
};
export const deviceAgenda: FacilityRecordAgenda<SecurityState, SecurityDevice> = {
  agenda: 'security',
  records: ({ devices }) => devices,
  state: SecurityStateSchema,
};
export const documentAgenda: FacilityRecordAgenda<DocumentsState, DocumentRecord> = {
  agenda: 'documents',
  records: ({ documents }) => documents,
  state: DocumentsStateSchema,
};
export const meterAgenda: FacilityRecordAgenda<MetersState, Meter> = {
  agenda: 'meters',
  records: ({ meters }) => meters,
  state: MetersStateSchema,
};

/** The records an agenda state lists, decoded from the state as stored. */
export const facilityAgendaRecords = <State, Record>(
  agenda: FacilityRecordAgenda<State, Record>,
  stored: Schema.Json,
) => Schema.decodeUnknownEffect(agenda.state)(stored).pipe(Effect.map(agenda.records));

/** The identity of a record across companies: `<company>.<record id>`. */
export const facilityStaffResourceId = (legalEntityId: string, recordId: string) => [legalEntityId, recordId].join('.');

/** The records of one agenda of the company a transaction is scoped to, with the row revision they were read at. */
export interface CompanyFacilityRecords<Record> {
  readonly legalEntityId: string;
  readonly records: readonly Record[];
  readonly revision: number;
}

/**
 * The records `agenda` lists for the company `transaction` is scoped to, as its row stores them: none while the
 * company never saved that agenda. Row security already narrows the table to that company; the filter names it again.
 */
export const loadCompanyFacilityRecords = Effect.fn('FacilityOperations.loadCompanyRecords')(function* loadRecords<
  State,
  Record,
>(transaction: ScopedTransactionExecutor, agenda: FacilityRecordAgenda<State, Record>) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return Option.none<CompanyFacilityRecords<Record>>();
  }
  const [row] = yield* transaction
    .select({ revision: agendaStates.revision, state: agendaStates.state })
    .from(agendaStates)
    .where(
      and(
        eq(agendaStates.tenantId, tenantId),
        eq(agendaStates.legalEntityId, legalEntityId),
        eq(agendaStates.agenda, agenda.agenda),
      ),
    )
    .limit(1);
  if (row === undefined) {
    return Option.none<CompanyFacilityRecords<Record>>();
  }
  const state = yield* Schema.decodeUnknownEffect(agenda.state)(row.state);
  const records = agenda.records(state);
  return Option.some<CompanyFacilityRecords<Record>>({ legalEntityId, records, revision: row.revision });
});

/** The assets, security devices, documents and meters of the company a transaction is scoped to. */
export const loadCompanyAssets = (transaction: ScopedTransactionExecutor) =>
  loadCompanyFacilityRecords(transaction, assetAgenda);
export const loadCompanyDevices = (transaction: ScopedTransactionExecutor) =>
  loadCompanyFacilityRecords(transaction, deviceAgenda);
export const loadCompanyDocuments = (transaction: ScopedTransactionExecutor) =>
  loadCompanyFacilityRecords(transaction, documentAgenda);
export const loadCompanyMeters = (transaction: ScopedTransactionExecutor) =>
  loadCompanyFacilityRecords(transaction, meterAgenda);
