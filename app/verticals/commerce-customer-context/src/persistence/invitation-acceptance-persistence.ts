import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvocationError } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { CounterpartyPermissionCodeSchema } from '../../shared/domain/permission-catalog.ts';
import type { InvitationClaimScopedRoutineInvoker } from './invitation-claim-authority-persistence.ts';

/**
 * The owner routines of accepting an invitation as a signed-in customer (product owner, 8 December 2026): the address a
 * released proof went to, the comparison with the customer's own one, and an acceptance the same customer already made.
 * Every address side is a digest keyed by the raw proof (`../invitation-acceptance/recipient-digest.ts`).
 */
const ownerModuleKey = 'commerce.customer-context';

const routineUnavailable = (cause: ScopedRoutineInvocationError) =>
  Object.defineProperty(
    new CounterpartyAccessUnavailable({
      code: 'counterparty_access_unavailable',
      reason: 'The invitation acceptance state cannot be read',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

const OutcomeRowSchema = <const Outcomes extends readonly [string, ...string[]]>(outcomes: Outcomes) =>
  Schema.Struct({ operation_outcome: Schema.Literals(outcomes) });

const recordRecipientRoutine = defineScopedRoutine({
  name: 'record_invitation_proof_recipient',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: OutcomeRowSchema(['CONFLICT', 'NOT_FOUND', 'RECORDED', 'REPLAYED']),
  routineKey: 'counterparty-invitation-proof.record-recipient',
  schema: 'commerce_customer_context',
});

const verifyRecipientRoutine = defineScopedRoutine({
  name: 'verify_invitation_proof_recipient',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: OutcomeRowSchema(['MATCH', 'MISMATCH']),
  routineKey: 'counterparty-invitation-proof.verify-recipient',
  schema: 'commerce_customer_context',
});

const AcceptanceReplayRowSchema = Schema.Struct({
  claim_invocation_id: Schema.String.check(Schema.isUUID()),
  counterparty_resource_id: Schema.String,
  intended_permission_codes: Schema.Array(CounterpartyPermissionCodeSchema),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL for an invitation that names no Storefront; tracked in: #1663; expires: 2027-03-31.
  storefront_resource_id: Schema.NullOr(Schema.String),
});

const readAcceptanceReplayRoutine = defineScopedRoutine({
  name: 'read_invitation_acceptance_replay',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: AcceptanceReplayRowSchema,
  routineKey: 'counterparty-invitation-proof.read-acceptance-replay',
  schema: 'commerce_customer_context',
});

interface ProofAddress {
  readonly invitationId: string;
  readonly proofReference: string;
  readonly recipientDigest: string;
}

/** `RECORDED` or `REPLAYED` let the release go on; `CONFLICT` and `NOT_FOUND` release nothing. */
export const recordInvitationProofRecipient = (transaction: InvitationClaimScopedRoutineInvoker, input: ProofAddress) =>
  transaction.invoke(recordRecipientRoutine, [input.invitationId, input.proofReference, input.recipientDigest]).pipe(
    Effect.mapError(routineUnavailable),
    Effect.map(([row]) => row?.operation_outcome ?? 'NOT_FOUND'),
  );

/** Whether the customer's address is the one recorded for the proof; a proof with no recorded address matches nobody. */
export const verifyInvitationProofRecipient = (transaction: InvitationClaimScopedRoutineInvoker, input: ProofAddress) =>
  transaction.invoke(verifyRecipientRoutine, [input.invitationId, input.proofReference, input.recipientDigest]).pipe(
    Effect.mapError(routineUnavailable),
    Effect.map(([row]) => row?.operation_outcome === 'MATCH'),
  );

export interface InvitationAcceptanceReplay {
  /** The claim Action invocation that completed the acceptance. */
  readonly claimInvocationId: string;
  readonly counterpartyResourceId: string;
  readonly intendedPermissions: readonly (typeof CounterpartyPermissionCodeSchema.Type)[];
  readonly storefrontResourceId: string | null;
}

/** The claimed invitation this same Principal accepted with this same proof and secret, if it did. */
export const readInvitationAcceptanceReplay = (
  transaction: InvitationClaimScopedRoutineInvoker,
  input: {
    readonly claimantPrincipalId: string;
    readonly invitationId: string;
    readonly proofReference: string;
    readonly secretDigest: string;
  },
) =>
  transaction
    .invoke(readAcceptanceReplayRoutine, [
      input.invitationId,
      input.proofReference,
      input.secretDigest,
      input.claimantPrincipalId,
    ])
    .pipe(
      Effect.mapError(routineUnavailable),
      Effect.map(([row]) =>
        row === undefined
          ? undefined
          : ({
              claimInvocationId: row.claim_invocation_id,
              counterpartyResourceId: row.counterparty_resource_id,
              intendedPermissions: row.intended_permission_codes,
              storefrontResourceId: row.storefront_resource_id,
            } satisfies InvitationAcceptanceReplay),
      ),
    );

export const invitationAcceptanceRoutineAllowlist = Object.freeze([
  recordRecipientRoutine,
  verifyRecipientRoutine,
  readAcceptanceReplayRoutine,
]);
