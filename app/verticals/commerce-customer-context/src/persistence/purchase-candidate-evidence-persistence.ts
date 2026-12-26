/** The candidate-bound evidence of Customer Context (E29 #1950, #1959, #1960), reached only through scoped owner routines. */
import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvocationError } from '@app/core-runtime';
import type { CandidateEvidenceKind } from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import { Context, DateTime, Effect, Option, Schema } from 'effect';

import type { ProfileScopedRoutineInvoker } from './profile-persistence.ts';

const CandidateEvidenceHolderKindSchema = Schema.Literals(['GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY']);
export type CandidateEvidenceHolderKind = typeof CandidateEvidenceHolderKindSchema.Type;

const timestamp = Schema.Union([Schema.Date, Schema.String]);
const scopeParameters = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'legalEntityId', type: 'uuid' },
] as const;
const owner = { ownerModuleKey: 'commerce.customer-context', schema: 'commerce_customer_context' } as const;

const recordRoutine = defineScopedRoutine({
  ...owner,
  name: 'record_purchase_candidate_evidence',
  parameters: [
    ...scopeParameters,
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'jsonb' },
  ] as const,
  resultSchema: Schema.Struct({ evidence_id: Schema.String }),
  routineKey: 'purchase-candidate-evidence.record',
});

const readRoutine = defineScopedRoutine({
  ...owner,
  name: 'read_purchase_candidate_evidence',
  parameters: [...scopeParameters, { source: 'input', type: 'text' }, { source: 'input', type: 'uuid' }] as const,
  resultSchema: Schema.Struct({
    basis: Schema.Struct({ owner: Schema.Json }),
    candidate_digest: Schema.String,
    context_digest: Schema.String,
    holder_kind: CandidateEvidenceHolderKindSchema,
    holder_ref: Schema.String,
    issued_at: timestamp,
    operation: Schema.Literals(['READ', 'PREPARE']),
    outcome_digest: Schema.String,
    storefront_id: Schema.String,
    valid_until: timestamp,
  }),
  routineKey: 'purchase-candidate-evidence.read',
});

export type CandidateEvidenceStoreKind = CandidateEvidenceKind;

/** One issuance of evidence, as Customer Context keeps it. */
export interface CandidateEvidenceRecord {
  /** What the resolution was decided from: the request and the owner facts it rests on, as the kind's own schema encoded it. */
  readonly basis: Schema.Json;
  readonly candidateDigest: string;
  readonly contextDigest: string;
  readonly holderKind: CandidateEvidenceHolderKind;
  readonly holderRef: string;
  readonly issuedAt: DateTime.Utc;
  readonly operation: 'PREPARE' | 'READ';
  readonly outcomeDigest: string;
  readonly storefrontId: string;
  readonly validUntil: DateTime.Utc;
}

export interface CandidateEvidenceStore {
  /** `none`: this Tenant and company hold no evidence of that kind with that identity. */
  readonly read: (
    kind: CandidateEvidenceStoreKind,
    evidenceId: string,
  ) => Effect.Effect<Option.Option<CandidateEvidenceRecord>, ScopedRoutineInvocationError>;
  readonly record: (
    kind: CandidateEvidenceStoreKind,
    record: CandidateEvidenceRecord,
  ) => Effect.Effect<string, ScopedRoutineInvocationError>;
}

/** The Context tag of the store; its `Service` is the type of the transaction-bound implementation. */
class CandidateEvidenceStoreTag extends Context.Service<CandidateEvidenceStoreTag, CandidateEvidenceStore>()(
  '@app/commerce-customer-context/persistence/purchase-candidate-evidence-persistence/CandidateEvidenceStoreTag',
) {}

const instant = (value: Date | string) => DateTime.makeUnsafe(value);

export const candidateEvidenceStoreForTransaction = (
  transaction: ProfileScopedRoutineInvoker,
): CandidateEvidenceStoreTag['Service'] => ({
  read: (kind, evidenceId) =>
    transaction.invoke(readRoutine, [kind, evidenceId]).pipe(
      Effect.map(([row]) =>
        Option.map(Option.fromUndefinedOr(row), (found) => ({
          basis: found.basis.owner,
          candidateDigest: found.candidate_digest,
          contextDigest: found.context_digest,
          holderKind: found.holder_kind,
          holderRef: found.holder_ref,
          issuedAt: instant(found.issued_at),
          operation: found.operation,
          outcomeDigest: found.outcome_digest,
          storefrontId: found.storefront_id,
          validUntil: instant(found.valid_until),
        })),
      ),
    ),
  record: (kind, record) =>
    transaction
      .invoke(recordRoutine, [
        record.storefrontId,
        kind,
        record.candidateDigest,
        record.contextDigest,
        record.operation,
        record.holderKind,
        record.holderRef,
        record.outcomeDigest,
        DateTime.formatIso(record.issuedAt),
        DateTime.formatIso(record.validUntil),
        { owner: record.basis },
      ])
      .pipe(
        Effect.flatMap(([row]) =>
          row === undefined
            ? Effect.die('The purchase candidate evidence was not stored')
            : Effect.succeed(row.evidence_id),
        ),
      ),
});
