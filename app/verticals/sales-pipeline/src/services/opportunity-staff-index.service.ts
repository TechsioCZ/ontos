import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { and, eq } from 'drizzle-orm';
import { Effect, Match, Schema } from 'effect';

import { SalesPipelineStateSchema } from '../../shared/apis/records.ts';
import type { SalesPipelineState } from '../../shared/apis/records.ts';
import { SalesPipelinePersistenceUnavailable } from '../../shared/errors/sales-pipeline-persistence-unavailable.ts';
import type { Opportunity } from '../../shared/model/opportunity.ts';
import { salesPipelineStates } from '../database/schema.ts';
import {
  backfillOpportunityStaffIndexEntry,
  opportunityStaffIndexUnit,
  tombstoneOpportunityStaffIndexEntry,
  upsertOpportunityStaffIndexEntry,
} from '../search/opportunity.staff-index.ts';
import type { OpportunityStaffIndexEntry } from '../search/opportunity.staff-index.ts';

/*
 * The Opportunity unit (`demo.sales-pipeline.opportunity`) of the OntOS Search staff corpus. An Opportunity lives in
 * its company's pipeline document and is listed under `demo.sales-pipeline.opportunity.list` in that company: every
 * open Opportunity to a caller with the `all` reach, the Opportunities entrusted to the caller to one with the
 * `entrusted` reach. The entry carries exactly the projection the Sales Pipeline records read decides on: the
 * entrusted Principal and the amount, so an amount ceiling on the caller's cell applies to the entry too. It shows what
 * the pipeline page shows: the title (title), stage and amount (secondary) and the note (body). It is related to its
 * customer Party, so staff who may see the Party find its Opportunities by its name. An archived Opportunity is listed
 * nowhere and leaves the corpus. Every command writes the entries the command changed in its own transaction,
 * versioned by the document revision it commits; a first build fills every company's Opportunities.
 */

/** Every indexed fact is shown on the pipeline page to every caller who may list the Opportunity. */
const SHOWN = { display: true, match: true } as const;

const STAGE_TEXT = {
  LEAD: 'Nová',
  LOST: 'Prohraná',
  NEGOTIATION: 'Vyjednávání',
  PROPOSAL: 'Nabídka',
  QUALIFIED: 'Kvalifikovaná',
  WON: 'Vyhraná',
} as const;

const amountText = ({ amountMinor, currency }: Opportunity) => `${String(amountMinor / 100)} ${currency}`;

/** The staff entry of one open Opportunity of company `legalEntityId` at document revision `revision`. */
export const opportunityStaffIndexEntry = (
  opportunity: Opportunity,
  tenantId: string,
  legalEntityId: string,
  revision: number,
): OpportunityStaffIndexEntry => {
  const recordKey = opportunity.id;
  const amount = { currency: opportunity.currency, minor: opportunity.amountMinor };
  const entrusted = opportunity.entrustedPrincipalRef;
  const entry: OpportunityStaffIndexEntry = {
    fields: {
      amount: { grants: SHOWN, value: amountText(opportunity) },
      note: opportunity.note === undefined ? undefined : { grants: SHOWN, value: opportunity.note },
      stage: { grants: SHOWN, value: STAGE_TEXT[opportunity.stage] },
      title: { grants: SHOWN, value: opportunity.title },
    },
    legalEntityId,
    listAccess:
      entrusted?.tenantId === tenantId
        ? { amount, entrusted: { _tag: 'Principal', principalId: entrusted.principalId }, recordKey }
        : { amount, recordKey },
    related: { party: opportunity.partyId },
    resourceId: recordKey,
    title: opportunity.title,
    version: String(revision),
  };
  return entry;
};

type StaffHolder = NonNullable<OpportunityStaffIndexEntry['listAccess']['entrusted']>;

/** The identity of an entry's holder, to compare two entries' holders. */
const holderKey = (holder: StaffHolder | undefined) =>
  holder === undefined
    ? undefined
    : Match.value(holder).pipe(
        Match.tagsExhaustive({
          Agent: ({ agentId }) => `agent:${agentId}`,
          Principal: ({ principalId }) => `principal:${principalId}`,
        }),
      );

/** Whether two entries of one Opportunity show the same text. */
const sameText = (left: OpportunityStaffIndexEntry, right: OpportunityStaffIndexEntry) =>
  left.title === right.title &&
  left.fields.title.value === right.fields.title.value &&
  left.fields.stage?.value === right.fields.stage?.value &&
  left.fields.amount?.value === right.fields.amount?.value &&
  left.fields.note?.value === right.fields.note?.value;

/** Whether two entries of one Opportunity are decided and related the same way. */
const sameAccess = ({ listAccess: left, related }: OpportunityStaffIndexEntry, right: OpportunityStaffIndexEntry) =>
  left.amount?.minor === right.listAccess.amount?.minor &&
  left.amount?.currency === right.listAccess.amount?.currency &&
  holderKey(left.entrusted) === holderKey(right.listAccess.entrusted) &&
  related?.party === right.related?.party;

/** Whether two entries of one Opportunity index the same content, whatever their versions: then nothing is written. */
const sameContent = (left: OpportunityStaffIndexEntry, right: OpportunityStaffIndexEntry) =>
  sameText(left, right) && sameAccess(left, right);

/** The entries of the open Opportunities of one company's document. */
const entriesOf = (state: SalesPipelineState, tenantId: string, legalEntityId: string, revision: number) =>
  new Map<string, OpportunityStaffIndexEntry>(
    state.opportunities.flatMap((opportunity) =>
      opportunity.archivedAt === undefined
        ? [[opportunity.id, opportunityStaffIndexEntry(opportunity, tenantId, legalEntityId, revision)] as const]
        : [],
    ),
  );

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new SalesPipelinePersistenceUnavailable({
      code: 'sales_pipeline_persistence_unavailable',
      reason: 'Opportunities could not be written to staff search',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** A refused staff write fails the pipeline change: the document and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure) =>
  Effect.logWarning('An Opportunity staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes, in the business transaction that commits revision `revision` of the company's pipeline document, the entry
 * of every open Opportunity whose indexed content `next` changed against `previous`, and a tombstone for every
 * Opportunity it removed or archived.
 */
export const writeOpportunityStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  legalEntityId: string,
  previous: SalesPipelineState,
  next: SalesPipelineState,
  revision: number,
): Effect.Effect<void, SalesPipelinePersistenceUnavailable, CoreSearchStaffWriters> => {
  const before = entriesOf(previous, scope.tenantId, legalEntityId, revision);
  const after = entriesOf(next, scope.tenantId, legalEntityId, revision);
  const changed = [...after.values()].filter((entry) => {
    const prior = before.get(entry.resourceId);
    return prior === undefined || !sameContent(prior, entry);
  });
  const removed = [...before.keys()].filter((resourceId) => !after.has(resourceId));
  if (changed.length === 0 && removed.length === 0) {
    return Effect.void;
  }
  return withStaffWriterOf(
    transaction,
    Effect.all(
      [
        Effect.forEach(changed, (entry) => upsertOpportunityStaffIndexEntry(entry, scope), {
          concurrency: 1,
          discard: true,
        }),
        Effect.forEach(
          removed,
          (resourceId) => tombstoneOpportunityStaffIndexEntry(resourceId, String(revision), legalEntityId, scope),
          { concurrency: 1, discard: true },
        ),
      ],
      { concurrency: 1, discard: true },
    ),
  ).pipe(
    Effect.catchTags({
      CoreSearchProjectionInvalid: refused,
      CoreSearchProjectionUnavailable: refused,
      CoreSearchStaffNotProvisioned: refused,
    }),
  );
};

/** The entries of the company the first-build `transaction` is scoped to, in resource id order after `afterId`. */
const readOpportunityEntryPage = Effect.fn('OpportunityStaffIndex.readPage')(function* readPage(
  transaction: ScopedTransactionExecutor,
  afterId: string | undefined,
  limit: number,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return [];
  }
  const [row] = yield* transaction
    .select({ revision: salesPipelineStates.revision, state: salesPipelineStates.state })
    .from(salesPipelineStates)
    .where(and(eq(salesPipelineStates.tenantId, tenantId), eq(salesPipelineStates.legalEntityId, legalEntityId)))
    .limit(1);
  if (row === undefined) {
    return [];
  }
  const state = yield* Schema.decodeUnknownEffect(SalesPipelineStateSchema)(row.state);
  return [...entriesOf(state, tenantId, legalEntityId, row.revision).values()]
    .filter(({ resourceId }) => afterId === undefined || resourceId > afterId)
    .toSorted((left, right) => (left.resourceId < right.resourceId ? -1 : 1))
    .slice(0, limit);
}, Effect.mapError(unavailable));

/** Opportunities backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The first build of the Opportunity staff unit: every company's open Opportunities, read in that company's session. */
export const OpportunityStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (entry: OpportunityStaffIndexEntry, rebuildEpoch, scope) =>
    backfillOpportunityStaffIndexEntry(entry, rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: readOpportunityEntryPage,
  resourceId: (entry) => entry.resourceId,
  unit: opportunityStaffIndexUnit,
});
