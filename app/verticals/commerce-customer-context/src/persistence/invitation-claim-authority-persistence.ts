import { defineScopedRoutine } from '@app/core-runtime';
import type {
  OperationalScope,
  ScopedRoutineDefinition,
  ScopedRoutineInputValues,
  ScopedRoutineInvocationError,
  ScopedRoutineParameter,
} from '@app/core-runtime';
import { Effect, Match, Redacted, Schema } from 'effect';
import type { CommerceAuthSha256 } from '../portal-auth/sha256.ts';
import type { SecureRandom } from 'effect/crypto';

import type {
  AccessInstant,
  CounterpartyPermissionScope,
  CounterpartyRef,
  PrincipalRef,
} from '../../shared/domain/access-contract.ts';
import type { CounterpartyPermissionCode } from '../../shared/domain/permission-catalog.ts';
import type { CounterpartyAccessDomainError } from '../../shared/domain/access-error.ts';
import {
  CounterpartyAccessContractViolation,
  CounterpartyAccessUnavailable,
} from '../../shared/domain/access-error.ts';
import type { CounterpartyInvitationClaimRedemptionService } from '../../shared/domain/invitation-claim-redemption.ts';
import type { CounterpartyInvitationProofSealerService } from '../../shared/domain/invitation-proof-sealer.ts';
import type { CounterpartyInvitationClaimAuthorityService } from '../../shared/domain/invitation-claim-authority.ts';
import type {
  CounterpartyInvitationProofLifecycleService,
  CounterpartyInvitationProofRegistrationInput,
} from '../../shared/domain/invitation-proof-lifecycle.ts';
import {
  B2B_REGISTRATION_APPROVAL_CAPABILITY,
  CounterpartyAccessInvitationDeliveryMethodSchema,
  InvitationClaimProofReferenceSchema,
} from '../../shared/domain/invitation-contract.ts';
import type {
  InviterAuthorityPermission,
  VerifiedInvitationClaimAttestation,
} from '../../shared/domain/invitation-contract.ts';
import { InvitationContactRuleSchema } from '../../shared/domain/invitation-contact-reference.ts';
import { CounterpartyPermissionCodeSchema } from '../../shared/domain/permission-catalog.ts';

const ownerModuleKey = 'commerce.customer-context';
const proofVersion = 'commerce-invitation-proof.v1' as const;
const invitationExpiredReason = 'The invitation has expired';
const invitationClaimProofInvalidReason = 'The invitation claim proof is invalid';
const accessManagementPermission = 'counterparty.access.manage' as const;
// Core checks a routine row against its decoded type, so no codec can turn SQL NULL into anything else here: every
// nullable column below states its own suppression.
const timestamp = Schema.Union([Schema.Date, Schema.String]);
type ClaimVerificationInput = Parameters<CounterpartyInvitationClaimAuthorityService['verifyAndConsume']>[0];
type ClaimRedemptionInput = Parameters<CounterpartyInvitationClaimRedemptionService['redeem']>[0];

export interface InvitationClaimScopedRoutineInvoker {
  readonly invoke: <
    RowSchema extends Schema.ConstraintDecoder<object>,
    const Parameters extends readonly ScopedRoutineParameter[],
  >(
    routine: ScopedRoutineDefinition<RowSchema, Parameters>,
    values: ScopedRoutineInputValues<Parameters>,
  ) => Effect.Effect<readonly RowSchema['Type'][], ScopedRoutineInvocationError>;
}

const CurrentOwnerAccessDecisionSchema = Schema.Literals(['ALLOWED', 'DENIED', 'UNAVAILABLE']);
export type CurrentOwnerAccessDecision = typeof CurrentOwnerAccessDecisionSchema.Type;

export interface CurrentOwnerAccessDecisionInput {
  readonly counterpartyRef: CounterpartyRef;
  readonly legalEntityId: string;
  readonly permission: CounterpartyPermissionCode;
  readonly principal: PrincipalRef;
  readonly scope: CounterpartyPermissionScope;
}

/** Exact owner-local grant authorization, after the registered entrypoint admits its actor. */
export type CurrentOwnerAccessDecisionReader = (
  input: CurrentOwnerAccessDecisionInput,
) => Effect.Effect<CurrentOwnerAccessDecision>;

const RegistrationRowSchema = Schema.Struct({
  operation_outcome: Schema.Literals(['INVALID', 'EXPIRED', 'REGISTERED', 'REPLAYED']),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL when no proof was registered or replayed; tracked in: #1663; expires: 2027-03-31.
  proof_reference: Schema.NullOr(Schema.String),
});
type RegistrationRow = typeof RegistrationRowSchema.Type;

const registerProofRoutine = defineScopedRoutine({
  name: 'register_invitation_claim_proof',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'text[]' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: RegistrationRowSchema,
  routineKey: 'counterparty-invitation-proof.register',
  schema: 'commerce_customer_context',
});

const DeliveryStageRowSchema = Schema.Struct({
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL when nothing was staged; tracked in: #1663; expires: 2027-03-31.
  issued_at: Schema.NullOr(timestamp),
  operation_outcome: Schema.Literals(['INVALID', 'STAGED', 'REPLAYED']),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL when nothing was staged; tracked in: #1663; expires: 2027-03-31.
  proof_reference: Schema.NullOr(Schema.String),
});
type DeliveryStageRow = typeof DeliveryStageRowSchema.Type;

const stageDeliveryRoutine = defineScopedRoutine({
  name: 'stage_invitation_claim_proof_delivery',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: DeliveryStageRowSchema,
  routineKey: 'counterparty-invitation-proof.stage-delivery',
  schema: 'commerce_customer_context',
});

/** Every fact is SQL NULL for a proof the routine does not find releasable: none of them may be presented then.
 * A scoped routine decodes its rows against the TYPE side of this schema (`Schema.toType`), so a transforming schema such as
 * `OptionFromNullOr` makes every release `scoped_routine_result_invalid`: the facts stay plain nullable fields. */
const ReleaseRowSchema = Schema.Struct({
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL for a proof it does not find releasable; tracked in: #1663; expires: 2027-03-31.
  contact_rule: Schema.NullOr(InvitationContactRuleSchema),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL for a proof it does not find releasable; tracked in: #1663; expires: 2027-03-31.
  delivery_method: Schema.NullOr(CounterpartyAccessInvitationDeliveryMethodSchema),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL for a proof it does not find releasable; tracked in: #1663; expires: 2027-03-31.
  delivery_reference: Schema.NullOr(Schema.String),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL for a proof it does not find releasable; tracked in: #1663; expires: 2027-03-31.
  expires_at: Schema.NullOr(timestamp),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL for a proof it does not find releasable; tracked in: #1663; expires: 2027-03-31.
  inviter_principal_id: Schema.NullOr(Schema.String),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL for a proof it does not find releasable; tracked in: #1663; expires: 2027-03-31.
  sealed_delivery_material: Schema.NullOr(Schema.String),
  verdict: Schema.Literals([
    'BINDING_MISMATCH',
    'CLAIMED',
    'EXPIRED',
    'RELEASABLE',
    'REVOKED',
    'SUPERSEDED',
    'UNCONFIRMED',
  ]),
});

/** The owner's read-only judgement of one exact, committed invitation proof (#1662). It writes and locks nothing. */
const readProofReleaseRoutine = defineScopedRoutine({
  name: 'read_invitation_proof_release',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
  ],
  resultSchema: ReleaseRowSchema,
  routineKey: 'counterparty-invitation-proof.read-release',
  schema: 'commerce_customer_context',
});

/** The exact invitation operation a release is asked about. Anything that differs from the stored row is refused. */
export interface CounterpartyInvitationReleaseSubject {
  readonly counterpartyResourceId: string;
  readonly invitationId: string;
  readonly issueActionInvocationId: string;
  readonly proofReference: string;
  readonly storefrontResourceId: string | null;
}

const RedemptionRowSchema = Schema.Struct({
  counterparty_resource_id: Schema.String,
  expires_at: timestamp,
  intended_permission_codes: Schema.Array(CounterpartyPermissionCodeSchema),
  operation_outcome: Schema.Literals(['EXPIRED', 'INVALID', 'RATE_LIMITED', 'REDEEMED', 'REPLAYED']),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL unless the proof was redeemed or replayed; tracked in: #1663; expires: 2027-03-31.
  proof_reference: Schema.NullOr(Schema.String),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL for an invitation that names no Storefront; tracked in: #1663; expires: 2027-03-31.
  storefront_resource_id: Schema.NullOr(Schema.String),
});

const redeemProofRoutine = defineScopedRoutine({
  name: 'redeem_invitation_claim_secret',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: RedemptionRowSchema,
  routineKey: 'counterparty-invitation-proof.redeem',
  schema: 'commerce_customer_context',
});

const ConsumptionRowSchema = Schema.Struct({
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL unless the proof was consumed or replayed; tracked in: #1663; expires: 2027-03-31.
  attestation_reference: Schema.NullOr(Schema.String),
  operation_outcome: Schema.Literals([
    'CONSUMED',
    'EXPIRED',
    'INVALID',
    'RATE_LIMITED',
    'REPLAYED',
    'USED_BY_ANOTHER_ACTION',
  ]),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL before successful consumption.
  verified_at: Schema.NullOr(timestamp),
});
type ConsumptionRow = typeof ConsumptionRowSchema.Type;

const consumeProofRoutine = defineScopedRoutine({
  name: 'consume_invitation_claim_proof',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'text[]' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: ConsumptionRowSchema,
  routineKey: 'counterparty-invitation-proof.consume',
  schema: 'commerce_customer_context',
});

const InvitationClaimPreflightRowSchema = Schema.Struct({
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL when the routine finds no invitation proof to verify; tracked in: #1663; expires: 2027-03-31.
  counterparty_resource_id: Schema.NullOr(Schema.String),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL when no intended permission projection exists; verification fails closed without changing the external codec; expires: 2027-03-31.
  intended_permission_codes: CounterpartyPermissionCodeSchema.pipe(Schema.Array, Schema.NullOr),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL when the routine finds no invitation proof to verify; tracked in: #1663; expires: 2027-03-31.
  inviter_principal_id: Schema.NullOr(Schema.String),
  operation_outcome: Schema.Literals(['CONSUMED', 'EXPIRED', 'INVALID', 'REVOKED', 'VERIFIED']),
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- PostgreSQL returns SQL NULL when there is no proof to verify or the invitation names no Storefront; tracked in: #1663; expires: 2027-03-31.
  storefront_resource_id: Schema.NullOr(Schema.String),
});
type InvitationClaimPreflightRow = typeof InvitationClaimPreflightRowSchema.Type;

const verifyInvitationClaimAuthorityRoutine = defineScopedRoutine({
  name: 'verify_invitation_claim_authority',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: InvitationClaimPreflightRowSchema,
  routineKey: 'counterparty-invitation-proof.verify-claim-authority',
  schema: 'commerce_customer_context',
});

const B2bApprovalRowSchema = Schema.Struct({ approved: Schema.Boolean });

/** Whether the approval of a B2B registration issued this invitation (#2493). A later resend does not change it. */
const readInvitationB2bApprovalRoutine = defineScopedRoutine({
  name: 'read_invitation_b2b_approval',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: B2bApprovalRowSchema,
  routineKey: 'counterparty-invitation-proof.read-b2b-approval',
  schema: 'commerce_customer_context',
});

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const unavailable = (cause?: unknown) => {
  const error = new CounterpartyAccessUnavailable({
    code: 'counterparty_access_unavailable',
    reason: 'Invitation claim verification is temporarily unavailable',
  });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { enumerable: false, value: cause });
};

const digestRawProof = (digest: CommerceAuthSha256['Service'], rawProof: Redacted.Redacted) =>
  digest.hash(Redacted.value(rawProof)).pipe(Effect.mapError(unavailable), Effect.map(bytesToHex));

const violation = (
  code: ConstructorParameters<typeof CounterpartyAccessContractViolation>[0]['code'],
  reason: string,
) => new CounterpartyAccessContractViolation({ code, reason });

const routineFailure = (failure: ScopedRoutineInvocationError) => unavailable(failure);

const storefrontId = (scope: CounterpartyPermissionScope): string | null =>
  scope.kind === 'storefront' ? scope.storefrontKey : null;

const permissionScope = (storefrontResourceId: string | null): CounterpartyPermissionScope =>
  storefrontResourceId === null
    ? { kind: 'counterparty' }
    : { kind: 'storefront', storefrontKey: storefrontResourceId };

const instant = (value: Date | string): string => (Schema.is(Schema.String)(value) ? value : value.toISOString());

/** Asked only for an inviter without access management: the approval itself is then the invitation's authority. */
export const invitationIssuedByB2bApproval = (
  transaction: InvitationClaimScopedRoutineInvoker,
  invitationId: string,
): Effect.Effect<boolean, CounterpartyAccessUnavailable> =>
  transaction.invoke(readInvitationB2bApprovalRoutine, [invitationId]).pipe(
    Effect.mapError(routineFailure),
    Effect.map(([row]) => row?.approved === true),
  );

type ReleaseRow = typeof ReleaseRowSchema.Type;
type ProofReleaseRow =
  | { readonly verdict: Exclude<ReleaseRow['verdict'], 'RELEASABLE'> }
  | {
      readonly contactRule: typeof InvitationContactRuleSchema.Type;
      readonly deliveryMethod: typeof CounterpartyAccessInvitationDeliveryMethodSchema.Type;
      readonly deliveryReference: string;
      readonly expiresAt: AccessInstant;
      readonly inviterPrincipalId: string;
      readonly sealed: string;
      readonly verdict: 'RELEASABLE';
    };

/** A releasable row names all of its facts; one that does not is an owner that cannot answer, never a refusal. */
const proofReleaseOf = (row: ReleaseRow | undefined): Effect.Effect<ProofReleaseRow, CounterpartyAccessUnavailable> => {
  if (row === undefined) {
    return Effect.fail(unavailable());
  }
  const { verdict } = row;
  if (verdict !== 'RELEASABLE') {
    return Effect.succeed({ verdict });
  }
  if (
    row.contact_rule === null ||
    row.delivery_method === null ||
    row.delivery_reference === null ||
    row.expires_at === null ||
    row.inviter_principal_id === null ||
    row.sealed_delivery_material === null
  ) {
    return Effect.fail(unavailable());
  }
  return Effect.succeed({
    contactRule: row.contact_rule,
    deliveryMethod: row.delivery_method,
    deliveryReference: row.delivery_reference,
    expiresAt: instant(row.expires_at),
    inviterPrincipalId: row.inviter_principal_id,
    sealed: row.sealed_delivery_material,
    verdict,
  });
};

export const readInvitationProofRelease = (
  transaction: InvitationClaimScopedRoutineInvoker,
  subject: CounterpartyInvitationReleaseSubject,
) =>
  transaction
    .invoke(readProofReleaseRoutine, [
      subject.invitationId,
      subject.proofReference,
      subject.issueActionInvocationId,
      subject.counterpartyResourceId,
      subject.storefrontResourceId,
    ])
    .pipe(
      Effect.mapError(routineFailure),
      Effect.flatMap(([row]) => proofReleaseOf(row)),
    );

const counterpartyRef = (tenantId: string, resourceId: string): CounterpartyRef => ({
  moduleId: 'party.registry',
  resourceId,
  resourceType: 'party.registry.counterparty',
  tenantId,
});

const proofReference = (value: string) =>
  Schema.decodeEffect(InvitationClaimProofReferenceSchema)(value).pipe(Effect.mapError(unavailable));

/** Who still stands behind an invitation: an inviter who manages the company's access, or the B2B approval. */
export const requireInviterAuthority = (
  ownerScope: Pick<ClaimAuthorityOwnerScope, 'currentOwnerAccess' | 'transaction'>,
  input: {
    readonly counterpartyRef: CounterpartyRef;
    readonly invitationId: string;
    readonly inviter: PrincipalRef;
    readonly legalEntityId: string;
    readonly scope: CounterpartyPermissionScope;
  },
): Effect.Effect<InviterAuthorityPermission, CounterpartyAccessDomainError> => {
  if (ownerScope.currentOwnerAccess === undefined) {
    // Invitation authority is owner-governed (O67-Q1). Missing current-owner state must fail
    // closed: the owner's grant ledger is the only authority there is.
    return Effect.fail(unavailable());
  }
  return ownerScope
    .currentOwnerAccess({
      counterpartyRef: input.counterpartyRef,
      legalEntityId: input.legalEntityId,
      permission: accessManagementPermission,
      principal: input.inviter,
      scope: input.scope,
    })
    .pipe(
      Effect.flatMap((decision): Effect.Effect<InviterAuthorityPermission, CounterpartyAccessDomainError> => {
        if (decision === 'DENIED') {
          return invitationIssuedByB2bApproval(ownerScope.transaction, input.invitationId).pipe(
            Effect.flatMap((approved) =>
              approved
                ? Effect.succeed(B2B_REGISTRATION_APPROVAL_CAPABILITY)
                : Effect.fail(
                    violation(
                      'inviter_authority_denied',
                      'The invitation grantor no longer has current administrative authority',
                    ),
                  ),
            ),
          );
        }
        if (decision === 'UNAVAILABLE') {
          return Effect.fail(unavailable());
        }
        return Effect.succeed(accessManagementPermission);
      }),
    );
};

interface ProofLifecycleOwnerScope {
  readonly crypto: SecureRandom.SecureRandom['Service'];
  readonly digest: CommerceAuthSha256['Service'];
  readonly seal: CounterpartyInvitationProofSealerService['seal'];
  readonly transaction: InvitationClaimScopedRoutineInvoker;
}

interface ClaimAuthorityOwnerScope {
  readonly crypto: SecureRandom.SecureRandom['Service'];
  readonly currentOwnerAccess?: CurrentOwnerAccessDecisionReader | undefined;
  readonly transaction: InvitationClaimScopedRoutineInvoker;
}

export interface CounterpartyInvitationClaimPreflightInput {
  readonly claimant: PrincipalRef;
  readonly claimProofReference: string;
  readonly counterpartyRef: CounterpartyRef;
  readonly invitationRef: {
    readonly resourceId: string;
    readonly tenantId: string;
  };
  readonly legalEntityId: string;
  readonly scope: CounterpartyPermissionScope;
}

const validatePreflightTenant = (
  input: CounterpartyInvitationClaimPreflightInput,
): Effect.Effect<void, CounterpartyAccessContractViolation> =>
  input.claimant.tenantId !== input.invitationRef.tenantId ||
  input.counterpartyRef.tenantId !== input.invitationRef.tenantId
    ? Effect.fail(violation('invitation_claimant_mismatch', 'The invitation claim proof is outside the trusted Tenant'))
    : Effect.void;

const validateRegistrationTenant = (
  input: CounterpartyInvitationProofRegistrationInput,
): Effect.Effect<void, CounterpartyAccessContractViolation> =>
  input.counterpartyRef.tenantId !== input.invitationRef.tenantId ||
  input.inviter.tenantId !== input.invitationRef.tenantId
    ? Effect.fail(
        violation('counterparty_scope_mismatch', 'The invitation proof registration is outside the trusted Tenant'),
      )
    : Effect.void;

const validateClaimTenant = (input: ClaimVerificationInput): Effect.Effect<void, CounterpartyAccessContractViolation> =>
  input.claimant.tenantId !== input.invitationRef.tenantId ||
  input.counterpartyRef.tenantId !== input.invitationRef.tenantId ||
  input.inviter.tenantId !== input.invitationRef.tenantId
    ? Effect.fail(violation('invitation_claimant_mismatch', 'The invitation claim proof is outside the trusted Tenant'))
    : Effect.void;

const validatePreflightOutcome = (
  row: InvitationClaimPreflightRow | undefined,
): Effect.Effect<InvitationClaimPreflightRow, CounterpartyAccessContractViolation> => {
  if (row === undefined) {
    return Effect.fail(violation('invitation_claim_proof_invalid', invitationClaimProofInvalidReason));
  }
  return Match.value(row.operation_outcome).pipe(
    Match.whenOr('INVALID', 'REVOKED', () =>
      Effect.fail(violation('invitation_claim_proof_invalid', invitationClaimProofInvalidReason)),
    ),
    Match.when('EXPIRED', () => Effect.fail(violation('invitation_expired', invitationExpiredReason))),
    Match.when('CONSUMED', () =>
      Effect.fail(violation('invitation_claim_proof_consumed', 'The invitation claim proof has already been consumed')),
    ),
    Match.when('VERIFIED', () => Effect.succeed(row)),
    Match.exhaustive,
  );
};

const validatePreflightBinding = (
  row: InvitationClaimPreflightRow,
  input: CounterpartyInvitationClaimPreflightInput,
): Effect.Effect<PrincipalRef, CounterpartyAccessContractViolation> => {
  if (
    row.counterparty_resource_id === null ||
    row.inviter_principal_id === null ||
    row.intended_permission_codes === null ||
    row.storefront_resource_id !== storefrontId(input.scope)
  ) {
    return Effect.fail(violation('invitation_claim_proof_invalid', invitationClaimProofInvalidReason));
  }
  if (row.counterparty_resource_id !== input.counterpartyRef.resourceId) {
    return Effect.fail(violation('invitation_claim_proof_invalid', invitationClaimProofInvalidReason));
  }
  return Effect.succeed({
    principalId: row.inviter_principal_id,
    tenantId: input.invitationRef.tenantId,
  });
};

const validateRegistration = Effect.fn('InvitationClaimAuthorityPersistence.validateRegistration')(
  function* validateInvitationProofRegistration(registration: RegistrationRow | undefined) {
    if (
      registration === undefined ||
      registration.proof_reference === null ||
      registration.operation_outcome === 'INVALID'
    ) {
      return yield* violation('invitation_invalid', 'The invitation proof cannot be registered');
    }
    if (registration.operation_outcome === 'EXPIRED') {
      return yield* violation('invitation_expired', invitationExpiredReason);
    }
    return {
      proofReference: yield* proofReference(registration.proof_reference),
      replayed: registration.operation_outcome === 'REPLAYED',
    };
  },
);

/** When the sealed proof was stored. Anything else than a staged row rolls the issuing transaction back. */
const stagedAt = (staged: DeliveryStageRow | undefined) =>
  staged === undefined || staged.operation_outcome === 'INVALID' || staged.issued_at === null
    ? Effect.fail(unavailable())
    : Effect.succeed(instant(staged.issued_at));

const validateConsumption = Effect.fn('InvitationClaimAuthorityPersistence.validateConsumption')(
  function* validateInvitationProofConsumption(row: ConsumptionRow | undefined): Effect.fn.Return<
    // oxlint-disable-next-line effect-native/no-string-timestamp-schema -- The PostgreSQL routine returns the verified timestamp as an external transport string before the owning result Schema decodes it.
    { readonly attestationReference: typeof InvitationClaimProofReferenceSchema.Type; readonly verifiedAt: string },
    CounterpartyAccessDomainError
  > {
    if (row === undefined || row.operation_outcome === 'INVALID') {
      return yield* violation('invitation_claim_proof_invalid', invitationClaimProofInvalidReason);
    }
    if (row.operation_outcome === 'EXPIRED') {
      return yield* violation('invitation_expired', invitationExpiredReason);
    }
    if (row.operation_outcome === 'RATE_LIMITED') {
      return yield* violation('invitation_rate_limited', 'Invitation claim attempts are temporarily rate limited');
    }
    if (row.operation_outcome === 'USED_BY_ANOTHER_ACTION') {
      return yield* violation(
        'invitation_claim_proof_consumed',
        'The invitation claim proof has already been consumed',
      );
    }
    if (row.attestation_reference === null || row.verified_at === null) {
      return yield* unavailable();
    }
    return {
      attestationReference: yield* proofReference(row.attestation_reference),
      verifiedAt: instant(row.verified_at),
    };
  },
);

/**
 * Read-only owner proof gate used before Core's Action executor check.  It intentionally does
 * not redeem, consume, or retain the raw proof.  The claim Action repeats the authoritative
 * one-time consume inside its handler transaction, so a concurrent revoke/claim still fails at
 * the existing linearization point.
 */
export const readVerifiedInvitationClaimProof = Effect.fn('InvitationClaimAuthorityPersistence.readVerifiedClaimProof')(
  function* readVerifiedClaimProof(
    transaction: InvitationClaimScopedRoutineInvoker,
    input: CounterpartyInvitationClaimPreflightInput,
  ) {
    yield* validatePreflightTenant(input);
    const [row] = yield* transaction
      .invoke(verifyInvitationClaimAuthorityRoutine, [
        input.invitationRef.resourceId,
        input.claimProofReference,
        input.counterpartyRef.resourceId,
        storefrontId(input.scope),
        input.claimant.principalId,
      ])
      .pipe(Effect.mapError(routineFailure));
    const proof = yield* validatePreflightOutcome(row);
    const inviter = yield* validatePreflightBinding(proof, input);
    return { inviter, proof };
  },
);

export const verifyCounterpartyInvitationClaimAuthorityForOwnerScope = Effect.fn(
  'InvitationClaimAuthorityPersistence.verifyClaimAuthority',
)(function* verifyClaimAuthority(
  ownerScope: Pick<ClaimAuthorityOwnerScope, 'currentOwnerAccess' | 'transaction'>,
  input: CounterpartyInvitationClaimPreflightInput,
): Effect.fn.Return<void, CounterpartyAccessDomainError> {
  const { inviter } = yield* readVerifiedInvitationClaimProof(ownerScope.transaction, input);
  yield* requireInviterAuthority(ownerScope, {
    counterpartyRef: input.counterpartyRef,
    invitationId: input.invitationRef.resourceId,
    inviter,
    legalEntityId: input.legalEntityId,
    scope: input.scope,
  });
});

const registerAndStage = Effect.fn('InvitationClaimAuthorityPersistence.registerAndStage')(
  function* registerInvitationProof(
    ownerScope: ProofLifecycleOwnerScope,
    operation: 'ISSUE' | 'ROTATE',
    input: CounterpartyInvitationProofRegistrationInput,
  ) {
    yield* validateRegistrationTenant(input);
    const rawProofBytes = yield* ownerScope.crypto.randomBytes(32);
    const rawProof = Redacted.make(bytesToHex(rawProofBytes));
    const [digest, reference] = yield* Effect.all(
      [
        digestRawProof(ownerScope.digest, rawProof),
        Effect.suspend(() => ownerScope.crypto.uuidV4().pipe(Effect.flatMap(proofReference))),
      ],
      { concurrency: 1 },
    );
    const [registration] = yield* ownerScope.transaction
      .invoke(registerProofRoutine, [
        input.invitationRef.resourceId,
        input.counterpartyRef.resourceId,
        storefrontId(input.scope),
        input.intendedPermissions,
        input.inviter.principalId,
        input.deliveryMethod,
        input.deliveryReference,
        input.expiresAt,
        input.actionInvocationId,
        reference,
        digest,
        operation,
      ])
      .pipe(Effect.mapError(routineFailure));
    const validatedRegistration = yield* validateRegistration(registration);
    if (validatedRegistration.replayed) {
      return {
        proofReference: validatedRegistration.proofReference,
        proofVersion,
        state: 'DELIVERY_STAGE_REPLAYED' as const,
      };
    }
    // Sealed material, safe state and the Action's outbox reference commit together (#1661): the sealer needs no external
    // store, so nothing usable exists when this transaction does not commit.
    const sealedMaterial = yield* ownerScope.seal(
      {
        counterpartyResourceId: input.counterpartyRef.resourceId,
        deliveryMethod: input.deliveryMethod,
        deliveryReference: input.deliveryReference,
        expiresAt: input.expiresAt,
        invitationId: input.invitationRef.resourceId,
        issueActionInvocationId: input.actionInvocationId,
        legalEntityId: input.legalEntityId,
        proofReference: validatedRegistration.proofReference,
        storefrontResourceId: storefrontId(input.scope),
        tenantId: input.invitationRef.tenantId,
      },
      rawProof,
    );
    const [staged] = yield* ownerScope.transaction
      .invoke(stageDeliveryRoutine, [
        input.invitationRef.resourceId,
        validatedRegistration.proofReference,
        input.actionInvocationId,
        digest,
        sealedMaterial,
        input.contactRule ?? 'COMPANY_TIE',
      ])
      .pipe(Effect.mapError(routineFailure));
    return {
      issuedAt: yield* stagedAt(staged),
      proofReference: validatedRegistration.proofReference,
      proofVersion,
      state: 'DELIVERY_STAGED' as const,
    };
  },
);

const proofLifecycleForOwnerScope = (
  ownerScope: ProofLifecycleOwnerScope,
): CounterpartyInvitationProofLifecycleService =>
  Object.freeze({
    issueAndStageDelivery: (input: CounterpartyInvitationProofRegistrationInput) =>
      registerAndStage(ownerScope, 'ISSUE', input),
    rotateAndStageDelivery: (input: CounterpartyInvitationProofRegistrationInput) =>
      registerAndStage(ownerScope, 'ROTATE', input),
  });

const claimAuthorityForOwnerScope = (
  ownerScope: ClaimAuthorityOwnerScope,
): CounterpartyInvitationClaimAuthorityService =>
  Object.freeze({
    verifyAndConsume: Effect.fn('InvitationClaimAuthorityPersistence.verifyAndConsume')(
      function* verifyAndConsumeInvitationProof(input: ClaimVerificationInput) {
        yield* validateClaimTenant(input);
        const permission = yield* requireInviterAuthority(ownerScope, {
          ...input,
          invitationId: input.invitationRef.resourceId,
        });
        const attestation = yield* ownerScope.crypto.uuidV4().pipe(Effect.flatMap(proofReference));
        const [row] = yield* ownerScope.transaction
          .invoke(consumeProofRoutine, [
            input.invitationRef.resourceId,
            input.claimProofReference,
            input.counterpartyRef.resourceId,
            storefrontId(input.scope),
            input.intendedPermissions,
            input.inviter.principalId,
            input.claimant.principalId,
            input.actionInvocationId,
            attestation,
          ])
          .pipe(Effect.mapError(routineFailure));
        const consumption = yield* validateConsumption(row);
        return {
          attestationReference: consumption.attestationReference,
          claimant: input.claimant,
          counterpartyRef: input.counterpartyRef,
          invitationRef: input.invitationRef,
          inviterAuthority: {
            decision: 'ALLOWED',
            inviter: input.inviter,
            permission,
            scope: input.scope,
          },
          proofVersion,
          state: 'VERIFIED_AND_CONSUMED',
          verifiedAt: consumption.verifiedAt,
        } satisfies VerifiedInvitationClaimAttestation;
      },
    ),
  });

export const counterpartyInvitationClaimServicesForTransaction = (
  transaction: InvitationClaimScopedRoutineInvoker,
  crypto: SecureRandom.SecureRandom['Service'],
  digest: CommerceAuthSha256['Service'],
  proofSeal: { readonly seal: ProofLifecycleOwnerScope['seal'] },
  currentOwnerAccess?: CurrentOwnerAccessDecisionReader,
) =>
  Object.freeze({
    claimAuthority: claimAuthorityForOwnerScope({
      crypto,
      currentOwnerAccess,
      transaction,
    }),
    proofLifecycle: proofLifecycleForOwnerScope({
      crypto,
      digest,
      seal: proofSeal.seal,
      transaction,
    }),
  });

export const counterpartyInvitationClaimRedemptionForTransaction = (
  transaction: InvitationClaimScopedRoutineInvoker,
  digestService: CommerceAuthSha256['Service'],
  trustedScope: OperationalScope & { readonly legalEntityId: string },
): CounterpartyInvitationClaimRedemptionService => ({
  redeem: Effect.fn('InvitationClaimAuthorityPersistence.redeem')(function* redeemInvitationSecret(
    input: ClaimRedemptionInput,
  ) {
    if (input.invitationRef.tenantId !== trustedScope.tenantId) {
      return yield* violation(
        'invitation_claimant_mismatch',
        'The invitation proof is outside the authenticated Tenant',
      );
    }
    const digest = yield* digestRawProof(digestService, input.rawProof);
    const [row] = yield* transaction
      .invoke(redeemProofRoutine, [
        input.invitationRef.resourceId,
        input.proofReference,
        digest,
        trustedScope.principalId,
      ])
      .pipe(Effect.mapError(routineFailure));
    if (row === undefined || row.operation_outcome === 'INVALID') {
      return yield* violation('invitation_claim_proof_invalid', invitationClaimProofInvalidReason);
    }
    if (row.operation_outcome === 'EXPIRED') {
      return yield* violation('invitation_expired', invitationExpiredReason);
    }
    if (row.operation_outcome === 'RATE_LIMITED') {
      return yield* violation('invitation_rate_limited', 'Invitation claim attempts are temporarily rate limited');
    }
    if (row.proof_reference === null) {
      return yield* unavailable();
    }
    return {
      counterpartyRef: counterpartyRef(trustedScope.tenantId, row.counterparty_resource_id),
      expiresAt: instant(row.expires_at),
      intendedPermissions: row.intended_permission_codes,
      invitationRef: input.invitationRef,
      proofReference: yield* proofReference(row.proof_reference),
      scope: permissionScope(row.storefront_resource_id),
    };
  }),
});
