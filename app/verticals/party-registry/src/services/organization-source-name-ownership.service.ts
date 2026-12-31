import { trustedNow } from '@app/core-runtime';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import { PartySourceNameAssertionSelectorSchema } from '../../shared/actions/update-party.ts';
import type { PartySourceNameAssertionSelector } from '../../shared/actions/update-party.ts';
import { OrganizationSourceNameOwnershipSchema } from '../../shared/apis/organization-record-facts.ts';
import type { OrganizationSourceRecordSchema } from '../../shared/apis/organization-record-facts.ts';
import { endedPartyFactTransition } from '../../shared/domain/fact-lifecycle.ts';
import { PartyEvidenceInsufficient, PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import {
  parties,
  partyAliases,
  partyCreateSourceReceipts,
  partyFactAssertions,
  partyMatchDecisions,
  partySourceEffectReceipts,
} from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';

type SourceRecord = typeof OrganizationSourceRecordSchema.Type;
type Transaction = Pick<PartyTransaction, 'select'>;
export interface OrganizationSourceNameSnapshot {
  readonly acceptedByActionInvocationId: string;
  readonly owned: boolean;
  readonly partyRevision: number;
  readonly selector: PartySourceNameAssertionSelector;
  readonly validFrom: Date;
}
const unavailable = (cause?: unknown) =>
  Object.assign(
    new PartyPersistenceUnavailable({
      code: 'party_persistence_unavailable',
      reason: 'Current organization source-name ownership is unavailable',
    }),
    { cause },
  );

/** Opaque concurrency version of owner metadata ONLY: no name, evidence, or free-text provenance is hashed. */
const assertionRevision = sql<string>`encode(sha256(convert_to(jsonb_build_object(
  'assertionId',${partyFactAssertions.assertionId},'tenantId',${partyFactAssertions.tenantId},'partyId',${partyFactAssertions.partyId},
  'state',${partyFactAssertions.state},'isCurrent',${partyFactAssertions.isCurrent},
  'validFrom',extract(epoch from ${partyFactAssertions.validFrom}),'validTo',extract(epoch from ${partyFactAssertions.validTo}),
  'recordedAt',extract(epoch from ${partyFactAssertions.recordedAt}),
  'acceptedByActionInvocationId',${partyFactAssertions.acceptedByActionInvocationId},'acceptedByPrincipalId',${partyFactAssertions.acceptedByPrincipalId},
  'supersedesAssertionId',${partyFactAssertions.supersedesAssertionId},'retractsAssertionId',${partyFactAssertions.retractsAssertionId}
)::text,'UTF8')),'hex')`;

const sourceJson = (record: SourceRecord) =>
  sql`jsonb_build_object('issuer',${record.source.issuer}::text,'namespace',${record.source.namespace}::text,'recordType',${record.source.recordType}::text,'routeRef',${record.source.routeRef}::text)`;

/** The accepted invocation, not an original Party citation or provenance string, identifies the current name's owner. */
const readAcceptedNameOwnership = Effect.fn('OrganizationSourceName.readAcceptedOwnership')(function* receiptOwnership(
  transaction: Transaction,
  tenantId: string,
  partyId: string,
  actionInvocationId: string,
  principalId: string,
  assertionId: string,
  record: SourceRecord,
) {
  const created = transaction
    .select({
      owns: sql<boolean>`coalesce(${partyCreateSourceReceipts.principalId}=${principalId}::uuid
      and ${partyMatchDecisions.partyId}=${partyId}::uuid and ${partyMatchDecisions.actionInvocationId}=${actionInvocationId}::uuid
      and ${partyMatchDecisions.operation}='CREATE' and ${partyMatchDecisions.outcome}='CREATED'
      and (select count(*) from jsonb_array_elements(case when jsonb_typeof(${partyMatchDecisions.evidenceEvaluation}->'evidence')='array' then ${partyMatchDecisions.evidenceEvaluation}->'evidence' else '[]'::jsonb end) e
        where e->>'kind'='CLIENT_SOURCE_ASSERTION')=1
      and exists(select 1 from jsonb_array_elements(case when jsonb_typeof(${partyMatchDecisions.evidenceEvaluation}->'evidence')='array' then ${partyMatchDecisions.evidenceEvaluation}->'evidence' else '[]'::jsonb end) e
        where e->>'kind'='CLIENT_SOURCE_ASSERTION' and e->'source'=${sourceJson(record)} and e->>'recordId'=${record.recordId}::text),false)`,
    })
    .from(partyCreateSourceReceipts)
    .innerJoin(
      partyMatchDecisions,
      and(
        eq(partyMatchDecisions.tenantId, partyCreateSourceReceipts.tenantId),
        eq(partyMatchDecisions.matchDecisionId, partyCreateSourceReceipts.matchDecisionId),
      ),
    )
    .where(
      and(
        eq(partyCreateSourceReceipts.tenantId, tenantId),
        eq(partyCreateSourceReceipts.actionInvocationId, actionInvocationId),
      ),
    )
    .limit(2)
    .pipe(Effect.mapError(unavailable));
  const mutated = transaction
    .select({
      owns: sql<boolean>`coalesce(${partySourceEffectReceipts.principalId}=${principalId}::uuid and ${partySourceEffectReceipts.partyId}=${partyId}::uuid
      and ${partySourceEffectReceipts.sourceReference}->'source'=${sourceJson(record)} and ${partySourceEffectReceipts.sourceReference}->>'recordId'=${record.recordId}::text
      and ${partySourceEffectReceipts.result}->'partyRef'->>'tenantId'=${tenantId}::text and ${partySourceEffectReceipts.result}->'partyRef'->>'resourceId'=${partyId}::text
      and ((${partySourceEffectReceipts.operation}='UPDATE') or (${partySourceEffectReceipts.operation}='CORRECTION'
        and ${partySourceEffectReceipts.result}->>'factKind'='BUSINESS_NAME' and ${partySourceEffectReceipts.result}->>'replacementAssertionId'=${assertionId}::text)),false)`,
    })
    .from(partySourceEffectReceipts)
    .where(
      and(
        eq(partySourceEffectReceipts.tenantId, tenantId),
        eq(partySourceEffectReceipts.actionInvocationId, actionInvocationId),
      ),
    )
    .limit(2)
    .pipe(Effect.mapError(unavailable));
  // Both receipt kinds must be counted; serialize reads on the same transaction connection.
  const [createReceipts, mutationReceipts] = yield* Effect.all([created, mutated], { concurrency: 1 });
  const receipts = [...createReceipts, ...mutationReceipts];
  return receipts.length === 1 && receipts[0]?.owns === true;
});

/** READ is metadata-only. WRITE is called only after the native tenant/Party lock and fresh source/Privacy prepare. */
export const resolveOrganizationSourceName = Effect.fn('OrganizationSourceName.resolve')(function* resolve(
  transaction: Transaction,
  tenantId: string,
  partyId: string,
  record: SourceRecord,
  lock: boolean,
) {
  const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
  const query = transaction
    .select({
      acceptedByActionInvocationId: partyFactAssertions.acceptedByActionInvocationId,
      acceptedByPrincipalId: partyFactAssertions.acceptedByPrincipalId,
      assertionId: partyFactAssertions.assertionId,
      assertionRevision,
      matchesCurrentName: sql<boolean>`coalesce(${partyFactAssertions.normalizedValue}=${parties.businessName},false)`,
      partyRevision: parties.revision,
      validFrom: partyFactAssertions.validFrom,
      validTo: partyFactAssertions.validTo,
    })
    .from(partyFactAssertions)
    .innerJoin(
      parties,
      and(eq(parties.tenantId, partyFactAssertions.tenantId), eq(parties.partyId, partyFactAssertions.partyId)),
    )
    .where(
      and(
        eq(parties.tenantId, tenantId),
        eq(parties.partyId, partyId),
        eq(parties.currentType, 'ORGANIZATION'),
        isNull(parties.archivedAt),
        eq(partyFactAssertions.factKind, 'BUSINESS_NAME'),
        eq(partyFactAssertions.state, 'ACTIVE'),
        eq(partyFactAssertions.isCurrent, true),
        sql`not exists(select 1 from ${partyAliases} where ${partyAliases.tenantId}=${parties.tenantId} and ${partyAliases.aliasPartyId}=${parties.partyId})`,
      ),
    )
    .limit(2);
  const rows = yield* (lock ? query.for('update') : query).pipe(Effect.mapError(unavailable));
  const [row] = rows;
  // Include future/current assertions in cardinality, so a source can never end somebody else's scheduled fact.
  if (
    rows.length !== 1 ||
    row === undefined ||
    !row.matchesCurrentName ||
    row.validFrom > now ||
    (row.validTo !== null && row.validTo <= now)
  ) {
    return Option.none<OrganizationSourceNameSnapshot>();
  }
  const selector = yield* Schema.decodeUnknownEffect(PartySourceNameAssertionSelectorSchema)({
    assertionId: row.assertionId,
    assertionRevision: row.assertionRevision,
  }).pipe(Effect.mapError(unavailable));
  const owned = yield* readAcceptedNameOwnership(
    transaction,
    tenantId,
    partyId,
    row.acceptedByActionInvocationId,
    row.acceptedByPrincipalId,
    row.assertionId,
    record,
  );
  return Option.some<OrganizationSourceNameSnapshot>({
    acceptedByActionInvocationId: row.acceptedByActionInvocationId,
    owned,
    partyRevision: row.partyRevision,
    selector,
    validFrom: row.validFrom,
  });
});

export const organizationSourceNameProof = (
  snapshot: Option.Option<OrganizationSourceNameSnapshot>,
  record: SourceRecord,
) => {
  if (Option.isNone(snapshot)) {
    return Schema.decodeUnknownEffect(OrganizationSourceNameOwnershipSchema)({
      outcome: 'NOT_SOURCE_OWNED',
      currentAssertion: null,
    }).pipe(Effect.mapError(unavailable));
  }
  const current = snapshot.value;
  return Schema.decodeUnknownEffect(OrganizationSourceNameOwnershipSchema)(
    current.owned
      ? {
          ...current.selector,
          acceptedByActionInvocationId: current.acceptedByActionInvocationId,
          outcome: 'SOURCE_OWNED',
          sourceRecord: record,
        }
      : { currentAssertion: current.selector, outcome: 'NOT_SOURCE_OWNED' },
  ).pipe(Effect.mapError(unavailable));
};

export const sourceNameSelectorMatches = (
  snapshot: OrganizationSourceNameSnapshot,
  expected?: PartySourceNameAssertionSelector,
) =>
  expected !== undefined &&
  expected.assertionId === snapshot.selector.assertionId &&
  expected.assertionRevision === snapshot.selector.assertionRevision;

/** Must fail the transaction on a changed row; returning conflict after earlier writes would commit partial state. */
export const endOwnedOrganizationName = Effect.fn('OrganizationSourceName.endOwned')(function* endOwned(
  transaction: Pick<PartyTransaction, 'update'>,
  tenantId: string,
  partyId: string,
  snapshot: OrganizationSourceNameSnapshot,
  validTo: Date,
) {
  if (!snapshot.owned) {
    return yield* new PartyEvidenceInsufficient({
      code: 'party_evidence_insufficient',
      reason: 'client_source_current_business_name_ownership_required',
    });
  }
  const ended = yield* transaction
    .update(partyFactAssertions)
    .set({ ...endedPartyFactTransition, validTo })
    .where(
      and(
        eq(partyFactAssertions.tenantId, tenantId),
        eq(partyFactAssertions.partyId, partyId),
        eq(partyFactAssertions.assertionId, snapshot.selector.assertionId),
        eq(partyFactAssertions.factKind, 'BUSINESS_NAME'),
        eq(partyFactAssertions.state, 'ACTIVE'),
        eq(partyFactAssertions.isCurrent, true),
        sql`${assertionRevision}=${snapshot.selector.assertionRevision}`,
      ),
    )
    .returning({ assertionId: partyFactAssertions.assertionId })
    .pipe(Effect.mapError(unavailable));
  if (ended.length !== 1) {
    return yield* unavailable();
  }
});
