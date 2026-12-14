import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Equal } from 'effect';

import { AgreementsPersistenceUnavailable } from '../../shared/actions/apply-command.ts';
import type { AgreementsState, Contract, Document } from '../../shared/apis/records.ts';
import {
  backfillContractStaffIndexEntry,
  contractStaffIndexUnit,
  tombstoneContractStaffIndexEntry,
  upsertContractStaffIndexEntry,
} from '../search/contract.staff-index.ts';
import type { ContractStaffIndexContradictoryGrants, ContractStaffIndexEntry } from '../search/contract.staff-index.ts';
import {
  backfillDocumentStaffIndexEntry,
  documentStaffIndexUnit,
  tombstoneDocumentStaffIndexEntry,
  upsertDocumentStaffIndexEntry,
} from '../search/document.staff-index.ts';
import type { DocumentStaffIndexContradictoryGrants, DocumentStaffIndexEntry } from '../search/document.staff-index.ts';
import { loadAgreementsState } from './persistence.service.ts';

/*
 * The Contract and Document units (`legal.agreements.contract|document`) of the OntOS Search staff corpus. Each record
 * is decided under its staff detail read (`legal.agreements.<record>.read`) in its company, so an entry carries that
 * company and the record id as its record key. A Contract shows its subject or kind and start (title), its kind,
 * lifecycle and signature state, period and responsible person, and is found by its id; it is related to its
 * Counterparty (which Party Registry names as an alias of its Party) and to its Unit in Property Portfolio, so staff
 * who may see them and their names find the Contract by them, under their own grants. A Document
 * shows its title, file name, kind, state, signer and the title of its Contract, and is found by its id and its
 * signed document reference. Rent and notes are not indexed.
 *
 * The company's agreements are one owner aggregate: every command writes, in its own transaction, exactly the entries
 * whose content it changed and tombstones the records it removed, all at the aggregate's new revision. A company's
 * first build fills every record at the aggregate's current revision.
 */

const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });
const optional = (value: string | null | undefined) =>
  value === null || value === undefined || value.trim() === '' ? undefined : shown(value);

const CONTRACT_KIND = { LEASE: 'Nájemní smlouva', OTHER: 'Smlouva' } as const satisfies Record<
  Contract['kind'],
  string
>;
const CONTRACT_STATE = {
  ACTIVE: 'Aktivní',
  DRAFT: 'Návrh',
  EXPIRED: 'Vypršelo',
  TERMINATED: 'Ukončeno',
} as const satisfies Record<Contract['lifecycleState'], string>;
const SIGNATURE_STATE = {
  DECLINED: 'Podpis odmítnut',
  NOT_SENT: 'Neodesláno k podpisu',
  SENT: 'Odesláno k podpisu',
  SIGNED: 'Podepsáno',
} as const satisfies Record<Contract['signatureState'], string>;
const DOCUMENT_STATE = { ARCHIVED: 'Archivováno', DRAFT: 'Návrh', FINAL: 'Finální' } as const satisfies Record<
  Document['lifecycleState'],
  string
>;

/** A calendar date as the register shows it: `1. 2. 2026`. */
const dateLabel = (value: string) => {
  const [year, month, day] = value.split('-');
  return `${Number(day)}. ${Number(month)}. ${year}`;
};

const contractTitle = (contract: Contract) =>
  contract.subject ?? `${CONTRACT_KIND[contract.kind]} od ${dateLabel(contract.startDate)}`;

type UnversionedContract = Omit<ContractStaffIndexEntry, 'version'>;
type UnversionedDocument = Omit<DocumentStaffIndexEntry, 'version'>;

/** Every Contract and Document of one company aggregate as staff entries, by resource id, without their version. */
export const agreementsStaffEntries = (state: AgreementsState, legalEntityId: string) => {
  const contracts = new Map(state.contracts.map((contract) => [contract.contractRef.resourceId, contract]));
  return {
    contract: new Map(
      state.contracts.map((contract): readonly [string, UnversionedContract] => {
        const id = contract.contractRef.resourceId;
        return [
          id,
          {
            fields: {
              code: [shown(id)],
              kind: shown(CONTRACT_KIND[contract.kind]),
              period: shown(`${contract.startDate} – ${contract.endDate ?? ''}`.trim()),
              responsible: optional(contract.responsiblePerson),
              state: shown(`${CONTRACT_STATE[contract.lifecycleState]}, ${SIGNATURE_STATE[contract.signatureState]}`),
              subject: optional(contract.subject),
              title: shown(contractTitle(contract)),
            },
            legalEntityId,
            listAccess: { recordKey: id },
            related: {
              party: contract.counterpartyRef.resourceId,
              unit: contract.unitRef?.resourceId,
            },
            resourceId: id,
            title: contractTitle(contract),
          },
        ];
      }),
    ),
    document: new Map(
      state.documents.map((document): readonly [string, UnversionedDocument] => {
        const id = document.documentRef.resourceId;
        const contract = document.contractRef === null ? undefined : contracts.get(document.contractRef.resourceId);
        return [
          id,
          {
            fields: {
              contract: optional(contract === undefined ? undefined : contractTitle(contract)),
              fileName: optional(document.fileName),
              kind: optional(document.kind),
              reference: [
                shown(id),
                ...(document.signedDocumentReference === null ? [] : [shown(document.signedDocumentReference)]),
              ],
              signedBy: optional(document.signedBy),
              state: shown(DOCUMENT_STATE[document.lifecycleState]),
              title: shown(document.title),
            },
            legalEntityId,
            listAccess: { recordKey: id },
            resourceId: id,
            title: document.title,
          },
        ];
      }),
    ),
  };
};

/** An entry version of the aggregate at `revision`: it grows with every command of the company. */
const staffVersion = (revision: number) => String(revision + 1);

type StaffWriteFailure =
  | CoreSearchStaffWriteFailure
  | ContractStaffIndexContradictoryGrants
  | DocumentStaffIndexContradictoryGrants;

/**
 * The changes of one kind of record between two states of the aggregate: every entry whose content changed (to
 * upsert) and every record the command removed (to tombstone).
 */
const staffChanges = <Entry>(before: ReadonlyMap<string, Entry>, after: ReadonlyMap<string, Entry>) => ({
  changed: [...after].flatMap(([resourceId, entry]) => {
    const stored = before.get(resourceId);
    return stored !== undefined && Equal.equals(stored, entry) ? [] : [entry];
  }),
  removed: [...before.keys()].filter((resourceId) => !after.has(resourceId)),
});

const unavailable = (reason: string) =>
  new AgreementsPersistenceUnavailable({ code: 'agreements_persistence_unavailable', reason });

/** A refused staff write fails the command: the aggregate and its entries commit or roll back together. */
const refused = (failure: StaffWriteFailure) =>
  Effect.logWarning('A Legal Agreements staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable('The Agreements change could not be written to staff search'))),
  );

/**
 * Writes, in the business transaction `transaction`, the staff entries a command changed from `before` to `after`,
 * the aggregate's state at its new `revision`, so they change in the commit that changes the agreements.
 */
export const writeAgreementsStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  before: AgreementsState,
  after: AgreementsState,
  revision: number,
): Effect.Effect<void, AgreementsPersistenceUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(unavailable('A Legal Entity is required'));
  }
  const version = staffVersion(revision);
  const previous = agreementsStaffEntries(before, legalEntityId);
  const next = agreementsStaffEntries(after, legalEntityId);
  const contracts = staffChanges(previous.contract, next.contract);
  const documents = staffChanges(previous.document, next.document);
  const writes = [
    ...contracts.changed.map((entry) => upsertContractStaffIndexEntry({ ...entry, version }, scope)),
    ...contracts.removed.map((id) => tombstoneContractStaffIndexEntry(id, version, legalEntityId, scope)),
    ...documents.changed.map((entry) => upsertDocumentStaffIndexEntry({ ...entry, version }, scope)),
    ...documents.removed.map((id) => tombstoneDocumentStaffIndexEntry(id, version, legalEntityId, scope)),
  ];
  return writes.length === 0
    ? Effect.void
    : withStaffWriterOf(transaction, Effect.all(writes, { concurrency: 1, discard: true })).pipe(
        Effect.catchTags({
          ContractStaffIndexContradictoryGrants: refused,
          CoreSearchProjectionInvalid: refused,
          CoreSearchProjectionUnavailable: refused,
          CoreSearchStaffNotProvisioned: refused,
          DocumentStaffIndexContradictoryGrants: refused,
        }),
      );
};

/** Records backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;
/** The system principal of the Agreements first builds; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';

/** A company's Agreements staff entries and the revision they were read at, in that company's session. */
const companyEntries = Effect.fn('AgreementsStaffIndex.companyEntries')(function* companyEntries(
  transaction: ScopedTransactionExecutor,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return yield* unavailable('A company-scoped first build page needs its company');
  }
  const { revision, snapshot } = yield* loadAgreementsState(transaction, { legalEntityId, tenantId });
  return { entries: agreementsStaffEntries(snapshot, legalEntityId), revision };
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

/** One page of the company's Contracts, read in that company's session. */
const contractPage = Effect.fn('AgreementsStaffIndex.contractPage')(function* contractPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const { entries, revision } = yield* companyEntries(transaction);
  return pageOf(entries.contract, revision, afterResourceId, limit);
});

/** One page of the company's documents, read in that company's session. */
const documentPage = Effect.fn('AgreementsStaffIndex.documentPage')(function* documentPage(
  transaction: ScopedTransactionExecutor,
  afterResourceId: string | undefined,
  limit: number,
) {
  const { entries, revision } = yield* companyEntries(transaction);
  return pageOf(entries.document, revision, afterResourceId, limit);
});

/** The first builds of the Contract and Document units: every company's records, read in its session. */
export const AgreementsStaffFirstBuildLive = [
  staffOwnerFirstBuildSweep({
    backfill: (entry: ContractStaffIndexEntry, rebuildEpoch, scope) =>
      backfillContractStaffIndexEntry(entry, rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: FIRST_BUILD_PRINCIPAL,
    readPage: contractPage,
    resourceId: (entry) => entry.resourceId,
    unit: contractStaffIndexUnit,
  }),
  staffOwnerFirstBuildSweep({
    backfill: (entry: DocumentStaffIndexEntry, rebuildEpoch, scope) =>
      backfillDocumentStaffIndexEntry(entry, rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: FIRST_BUILD_PRINCIPAL,
    readPage: documentPage,
    resourceId: (entry) => entry.resourceId,
    unit: documentStaffIndexUnit,
  }),
] as const;
