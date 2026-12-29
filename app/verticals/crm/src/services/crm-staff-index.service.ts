import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { and, eq } from 'drizzle-orm';
import { Effect, Match, Option, Schema } from 'effect';

import { CrmPersistenceUnavailable } from '../../shared/actions/apply-command.ts';
import type { Client, ContactPerson } from '../../shared/domain/clients.ts';
import { CrmStateSchema, withDefaultSlices } from '../../shared/domain/state.ts';
import type { CrmState } from '../../shared/domain/state.ts';
import { crmStates } from '../database/schema.ts';
import {
  backfillClientStaffIndexEntry,
  clientStaffIndexUnit,
  tombstoneClientStaffIndexEntry,
  upsertClientStaffIndexEntry,
} from '../search/client.staff-index.ts';
import type { ClientStaffIndexContradictoryGrants, ClientStaffIndexEntry } from '../search/client.staff-index.ts';
import {
  backfillContactStaffIndexEntry,
  contactStaffIndexUnit,
  tombstoneContactStaffIndexEntry,
  upsertContactStaffIndexEntry,
} from '../search/contact.staff-index.ts';
import type { ContactStaffIndexEntry } from '../search/contact.staff-index.ts';

/*
 * The CRM client (`demo.crm.client`) and contact person (`demo.crm.contact`) units of the OntOS Search staff corpus.
 * Both live in the company's CRM document and are listed under their staff LIST reads (`demo.crm.client.list`,
 * `demo.crm.contact.list`) in that company with the CRM record selectors: `all` admits every client, `assigned` and
 * `entrusted` admit the clients the caller's active salesperson owns. An entry's `assigned` and `entrusted` holders
 * are therefore the Principal of the client's owner salesperson while that salesperson is active, exactly the reach
 * the CRM records read applies in SQL; a contact carries its client's holders. A client shows its name (title), IČO
 * and DIČ (exact codes), e-mail, phone and address (secondary) and its note (body), and is related to its Party in
 * Party Registry; a contact shows its name (title), role, e-mail and phone (secondary) and its client's name and note
 * (body), so it is found by its client's name. A removed contact leaves the corpus. Every CRM write writes the
 * entries whose content it changed (a salesperson's deactivation changes the holders of every client it owns) in its
 * own transaction, versioned by the document revision it commits; a first build fills every company's records.
 */

/** Every indexed fact is shown on the client card to every caller who may read the client. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string | undefined) => (value === undefined ? undefined : { grants: SHOWN, value });

/** An IČO or DIČ as staff type it: without spaces, upper case. */
const code = (value: string | undefined) =>
  value === undefined ? [] : [{ grants: SHOWN, value: value.replaceAll(/\s+/gu, '').toUpperCase() }];

/** The holders of a client's records: the Principal of its active owner salesperson, when it has one. */
const holdersOf = (state: CrmState, client: Client, recordKey: string) => {
  const owner = state.salespeople.find(
    (person) => person.id === client.ownerSalespersonId && person.active && person.principalId !== undefined,
  );
  if (owner?.principalId === undefined) {
    return { recordKey };
  }
  const holder = { _tag: 'Principal', principalId: owner.principalId } as const;
  return { assigned: holder, entrusted: holder, recordKey };
};

/** The staff entry of one client of company `legalEntityId` at document revision `revision`. */
export const clientStaffIndexEntry = (
  state: CrmState,
  client: Client,
  legalEntityId: string,
  revision: number,
): ClientStaffIndexEntry => {
  const entry: ClientStaffIndexEntry = {
    fields: {
      address: shown(client.address),
      email: shown(client.email),
      name: { grants: SHOWN, value: client.name },
      note: shown(client.note),
      phone: shown(client.phone),
      regNo: code(client.regNo),
      vatNo: code(client.vatNo),
    },
    legalEntityId,
    listAccess: holdersOf(state, client, client.id),
    related: { party: client.partyRef?.partyId },
    resourceId: client.id,
    title: client.name,
    version: String(revision),
  };
  return entry;
};

/** The staff entry of one contact person of `client` at document revision `revision`. */
export const contactStaffIndexEntry = (
  state: CrmState,
  client: Client,
  contact: ContactPerson,
  legalEntityId: string,
  revision: number,
): ContactStaffIndexEntry => {
  const entry: ContactStaffIndexEntry = {
    fields: {
      client: { grants: SHOWN, value: client.name },
      email: shown(contact.email),
      name: { grants: SHOWN, value: contact.name },
      note: shown(contact.note),
      phone: shown(contact.phone),
      role: shown(contact.role),
    },
    legalEntityId,
    listAccess: holdersOf(state, client, contact.id),
    resourceId: contact.id,
    title: contact.name,
    version: String(revision),
  };
  return entry;
};

/** The client entries of one company's CRM document, by client id. */
const clientEntriesOf = (state: CrmState, legalEntityId: string, revision: number) =>
  new Map<string, ClientStaffIndexEntry>(
    state.clients.items.map((client) => [client.id, clientStaffIndexEntry(state, client, legalEntityId, revision)]),
  );

/** The entries of the contacts that are not removed, of the clients of one company's CRM document, by contact id. */
const contactEntriesOf = (state: CrmState, legalEntityId: string, revision: number) => {
  const clients = new Map(state.clients.items.map((client) => [client.id, client]));
  return new Map<string, ContactStaffIndexEntry>(
    state.clients.contacts.flatMap((contact) => {
      const client = clients.get(contact.clientId);
      return client === undefined || contact.status !== 'active'
        ? []
        : [[contact.id, contactStaffIndexEntry(state, client, contact, legalEntityId, revision)] as const];
    }),
  );
};

type StaffValue = { readonly value: string } | undefined;

/** The texts of several values, in one comparable text. */
const textsOf = (values: readonly StaffValue[]) => values.map((value) => value?.value ?? '\u0000').join('\u001F');

/** The holder of an entry's records, in one comparable text. */
const holderOf = ({ assigned }: ClientStaffIndexEntry['listAccess']) =>
  assigned === undefined
    ? ''
    : Match.value(assigned).pipe(
        Match.tagsExhaustive({
          Agent: ({ agentId }) => `agent:${agentId}`,
          Principal: ({ principalId }) => `principal:${principalId}`,
        }),
      );

/** A client entry's content without its version, in one comparable text. */
const clientContent = ({ fields, listAccess, related, title }: ClientStaffIndexEntry) =>
  textsOf([
    { value: title },
    fields.name,
    fields.address,
    fields.email,
    fields.note,
    fields.phone,
    { value: textsOf(fields.regNo) },
    { value: textsOf(fields.vatNo) },
    { value: holderOf(listAccess) },
    { value: related?.party ?? '' },
  ]);

/** A contact entry's content without its version, in one comparable text. */
const contactContent = ({ fields, listAccess, title }: ContactStaffIndexEntry) =>
  textsOf([
    { value: title },
    fields.name,
    fields.client,
    fields.email,
    fields.note,
    fields.phone,
    fields.role,
    { value: holderOf(listAccess) },
  ]);

/** The entries `next` changed or added against `previous`, and the record ids it removed. */
const changesOf = <Entry extends { readonly resourceId: string }>(
  previous: ReadonlyMap<string, Entry>,
  next: ReadonlyMap<string, Entry>,
  content: (entry: Entry) => string,
) => {
  const changed = [...next.values()].filter((entry) => {
    const prior = previous.get(entry.resourceId);
    return prior === undefined || content(prior) !== content(entry);
  });
  const removed = [...previous.keys()].filter((resourceId) => !next.has(resourceId));
  return { changed, removed };
};

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new CrmPersistenceUnavailable({
      code: 'crm_persistence_unavailable',
      reason: 'CRM records could not be written to staff search',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** A refused staff write fails the CRM change: the document and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | ClientStaffIndexContradictoryGrants) =>
  Effect.logWarning('A CRM staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes, in the business transaction that commits revision `revision` of the company's CRM document, the client and
 * contact entries whose indexed content `next` changed against `previous`, and a tombstone for every client or
 * contact it removed.
 */
export const writeCrmStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  legalEntityId: string,
  previous: CrmState,
  next: CrmState,
  revision: number,
): Effect.Effect<void, CrmPersistenceUnavailable, CoreSearchStaffWriters> => {
  const clients = changesOf(
    clientEntriesOf(previous, legalEntityId, revision),
    clientEntriesOf(next, legalEntityId, revision),
    clientContent,
  );
  const contacts = changesOf(
    contactEntriesOf(previous, legalEntityId, revision),
    contactEntriesOf(next, legalEntityId, revision),
    contactContent,
  );
  const version = String(revision);
  const each = { concurrency: 1, discard: true } as const;
  return withStaffWriterOf(
    transaction,
    Effect.all(
      [
        Effect.forEach(clients.changed, (entry) => upsertClientStaffIndexEntry(entry, scope), each),
        Effect.forEach(
          clients.removed,
          (id) => tombstoneClientStaffIndexEntry(id, version, legalEntityId, scope),
          each,
        ),
        Effect.forEach(contacts.changed, (entry) => upsertContactStaffIndexEntry(entry, scope), each),
        Effect.forEach(
          contacts.removed,
          (id) => tombstoneContactStaffIndexEntry(id, version, legalEntityId, scope),
          each,
        ),
      ],
      each,
    ),
  ).pipe(
    Effect.catchTags({
      ClientStaffIndexContradictoryGrants: refused,
      CoreSearchProjectionInvalid: refused,
      CoreSearchProjectionUnavailable: refused,
      CoreSearchStaffNotProvisioned: refused,
    }),
  );
};

/** The company's CRM document the first-build `transaction` is scoped to, with its revision. */
const scopedDocument = Effect.fn('CrmStaffIndex.document')(function* scopedDocument(
  transaction: ScopedTransactionExecutor,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  const rows =
    legalEntityId === undefined
      ? []
      : yield* transaction
          .select({ revision: crmStates.revision, state: crmStates.state })
          .from(crmStates)
          .where(and(eq(crmStates.tenantId, tenantId), eq(crmStates.legalEntityId, legalEntityId)))
          .limit(1);
  const [row] = rows;
  if (row === undefined || legalEntityId === undefined) {
    return Option.none();
  }
  const state = yield* Schema.decodeUnknownEffect(CrmStateSchema)(withDefaultSlices(row.state));
  return Option.some({ legalEntityId, revision: row.revision, state });
}, Effect.mapError(unavailable));

/** One page of entries in resource id order after `afterId`. */
const pageOf = <Entry extends { readonly resourceId: string }>(
  entries: ReadonlyMap<string, Entry>,
  afterId: string | undefined,
  limit: number,
) =>
  [...entries.values()]
    .filter(({ resourceId }) => afterId === undefined || resourceId > afterId)
    .toSorted((left, right) => (left.resourceId < right.resourceId ? -1 : 1))
    .slice(0, limit);

/** CRM records backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';

/** The first build of the client staff unit: every company's clients, read in that company's session. */
export const ClientStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (entry: ClientStaffIndexEntry, rebuildEpoch, scope) =>
    backfillClientStaffIndexEntry(entry, rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: (transaction, afterId, limit) =>
    scopedDocument(transaction).pipe(
      Effect.map(
        Option.match({
          onNone: () => [],
          onSome: (document) =>
            pageOf(clientEntriesOf(document.state, document.legalEntityId, document.revision), afterId, limit),
        }),
      ),
    ),
  resourceId: (entry) => entry.resourceId,
  unit: clientStaffIndexUnit,
});

/** The first build of the contact staff unit: every company's contact persons, read in that company's session. */
export const ContactStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (entry: ContactStaffIndexEntry, rebuildEpoch, scope) =>
    backfillContactStaffIndexEntry(entry, rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: (transaction, afterId, limit) =>
    scopedDocument(transaction).pipe(
      Effect.map(
        Option.match({
          onNone: () => [],
          onSome: (document) =>
            pageOf(contactEntriesOf(document.state, document.legalEntityId, document.revision), afterId, limit),
        }),
      ),
    ),
  resourceId: (entry) => entry.resourceId,
  unit: contactStaffIndexUnit,
});
