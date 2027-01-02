import { webCryptoDigestFixture } from '@app/core-runtime/testing/webcrypto-digest';
import { ScopedRoutineInvocationError } from '@app/core-runtime';
import type { ScopedRoutineDefinition, ScopedRoutineParameter } from '@app/core-runtime';
import { Effect, Exit, Fiber, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { CommerceAuthSha256, makeCommerceAuthSha256 } from '../../src/portal-auth/sha256.ts';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';

import { CounterpartyAccessContractViolation, CounterpartyAccessUnavailable } from '../../shared/domain/access-port.ts';
import type { CounterpartyAccessDomainError } from '../../shared/domain/access-port.ts';
import { unavailableCounterpartyInvitationProofSealer } from '../../shared/domain/invitation-proof-sealer.ts';
import type {
  CounterpartyInvitationProofSealBinding,
  CounterpartyInvitationProofSealerService,
} from '../../shared/domain/invitation-proof-sealer.ts';
import {
  counterpartyInvitationClaimRedemptionForTransaction,
  counterpartyInvitationClaimServicesForTransaction,
  readInvitationProofRelease,
  verifyCounterpartyInvitationClaimAuthorityForOwnerScope,
} from '../../src/persistence/invitation-claim-authority-persistence.ts';
import type {
  CurrentOwnerAccessDecisionInput,
  InvitationClaimScopedRoutineInvoker,
} from '../../src/persistence/invitation-claim-authority-persistence.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const otherTenantId = '20000000-0000-4000-8000-000000000002';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const inviterId = '40000000-0000-4000-8000-000000000001';
const claimantId = '50000000-0000-4000-8000-000000000001';
const invitationId = '60000000-0000-4000-8000-000000000001';
const actionInvocationId = '70000000-0000-4000-8000-000000000001';
const counterpartyId = 'counterparty-one';
const storefrontId = 'storefront-one';
const rawProofText = 'ab'.repeat(32);
const proofDigest = 'cd'.repeat(32);

const invitationRef = {
  moduleId: 'commerce.customer-context',
  resourceId: invitationId,
  resourceType: 'commerce.customer-context.counterparty-access-invitation',
  tenantId,
} as const;
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: counterpartyId,
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const inviter = { principalId: inviterId, tenantId } as const;
const claimant = { principalId: claimantId, tenantId } as const;
const intendedPermissions = ['counterparty.access.read', 'counterparty.purchase.prepare'] as const;
const permissionScope = { kind: 'storefront', storefrontKey: storefrontId } as const;
const expiresAt = '2026-09-10T09:00:00.000Z';
const proofReference = 'safe-proof-reference';

const crypto = SecureRandom.make((size) => new Uint8Array(size).fill(size === 32 ? 0xab : 0x11));
const digest = CommerceAuthSha256.of({
  hash: () => Effect.succeed(new Uint8Array(32).fill(0xcd)),
});

const routineFailure = (routineKey: string) =>
  new ScopedRoutineInvocationError({
    code: 'scoped_routine_result_invalid',
    constraint: Option.none(),
    ownerModuleKey: 'commerce.customer-context',
    postgresCode: Option.none(),
    reason: 'The test routine row did not satisfy its declared result schema',
    routineKey,
  });

const decodeRoutineRows = <
  RowSchema extends Schema.ConstraintDecoder<object>,
  const Parameters extends readonly ScopedRoutineParameter[],
>(
  routine: ScopedRoutineDefinition<RowSchema, Parameters>,
  rows: readonly object[],
): Effect.Effect<readonly RowSchema['Type'][], ScopedRoutineInvocationError> => {
  const resultRowsSchema = Schema.Array(Schema.toType(routine.resultSchema));
  return Schema.decodeUnknownEffect(resultRowsSchema)(rows).pipe(
    Effect.mapError(() => routineFailure(routine.routineKey)),
  );
};

type RoutineHandler = (routineKey: string, values: readonly unknown[]) => readonly object[];

const routineNames = new Map([
  ['counterparty-invitation-proof.read-b2b-approval', 'read_invitation_b2b_approval'],
  ['counterparty-invitation-proof.consume', 'consume_invitation_claim_proof'],
  ['counterparty-invitation-proof.read-release', 'read_invitation_proof_release'],
  ['counterparty-invitation-proof.redeem', 'redeem_invitation_claim_secret'],
  ['counterparty-invitation-proof.register', 'register_invitation_claim_proof'],
  ['counterparty-invitation-proof.stage-delivery', 'stage_invitation_claim_proof_delivery'],
  ['counterparty-invitation-proof.verify-claim-authority', 'verify_invitation_claim_authority'],
]);

const invokerWith = (handler: RoutineHandler): InvitationClaimScopedRoutineInvoker => ({
  invoke: (routine, values) =>
    Effect.sync(() => {
      expect(routine.ownerModuleKey).toBe('commerce.customer-context');
      expect(routine.schema).toBe('commerce_customer_context');
      expect(routine.name).toBe(routineNames.get(routine.routineKey));
      expect(routine.parameters.slice(0, 2)).toEqual([
        { source: 'tenantId', type: 'uuid' },
        { source: 'legalEntityId', type: 'uuid' },
      ]);
      return handler(routine.routineKey, values);
    }).pipe(Effect.flatMap((rows) => decodeRoutineRows(routine, rows))),
});

const allowedOwnerAccess = () => Effect.succeed('ALLOWED' as const);

const sealedMaterial = 'v1.c2VhbA.bWF0ZXJpYWw';
const issuedAt = '2026-09-09T09:00:00.000Z';
const stagedRow = { issued_at: issuedAt, operation_outcome: 'STAGED', proof_reference: 'safe-proof-reference' };

interface ObservedSeal {
  readonly binding: CounterpartyInvitationProofSealBinding;
  readonly rawProof: Redacted.Redacted;
}

/** A labelled double of the owner sealer: it records what it was asked to seal and answers a fixed envelope. */
const sealerDouble = (observe?: ObservedSeal[]): CounterpartyInvitationProofSealerService => ({
  open: () => Effect.die('Issuing a proof never opens one'),
  seal: (binding, rawProof) =>
    Effect.sync(() => {
      observe?.push({ binding, rawProof });
      return sealedMaterial;
    }),
});

const registrationInput = {
  actionInvocationId,
  counterpartyRef,
  deliveryMethod: 'VERIFIED_CONTACT_POINT',
  deliveryReference: 'verified-contact-point-one',
  expiresAt,
  intendedPermissions,
  invitationRef,
  inviter,
  legalEntityId,
  scope: permissionScope,
} as const;

const verificationInput = {
  actionInvocationId,
  claimant,
  claimProofReference: proofReference,
  counterpartyRef,
  intendedPermissions,
  invitationRef,
  inviter,
  legalEntityId,
  scope: permissionScope,
} as const;

const redemptionInput = {
  invitationRef,
  proofReference,
  rawProof: Redacted.make(rawProofText),
} as const;
const trustedRedemptionScope = {
  authBindingId: '80000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:test',
  authMethod: 'session',
  correlationId: 'invitation-redemption-test',
  legalEntityId,
  principalId: claimantId,
  tenantId,
} as const;

const expectUnavailable = (failure: CounterpartyAccessDomainError) => {
  expect(Schema.is(CounterpartyAccessUnavailable)(failure)).toBe(true);
  if (Schema.is(CounterpartyAccessUnavailable)(failure)) {
    expect(failure.code).toBe('counterparty_access_unavailable');
  }
};

const expectViolation = (failure: CounterpartyAccessDomainError, code: CounterpartyAccessContractViolation['code']) => {
  expect(Schema.is(CounterpartyAccessContractViolation)(failure)).toBe(true);
  if (Schema.is(CounterpartyAccessContractViolation)(failure)) {
    expect(failure.code).toBe(code);
  }
};

it.effect('checks the exact issue binding and withholds sealed material for a revoked proof', () =>
  Effect.gen(function* revokedRelease() {
    const transaction = invokerWith((key, values) => {
      expect(key).toBe('counterparty-invitation-proof.read-release');
      expect(values).toEqual([invitationId, proofReference, actionInvocationId, counterpartyId, storefrontId]);
      return [
        {
          contact_rule: 'PARTY_READ',
          delivery_method: 'VERIFIED_CONTACT_POINT',
          delivery_reference: registrationInput.deliveryReference,
          expires_at: expiresAt,
          inviter_principal_id: inviterId,
          sealed_delivery_material: sealedMaterial,
          verdict: 'REVOKED',
        },
      ];
    });
    const release = yield* readInvitationProofRelease(transaction, {
      counterpartyResourceId: counterpartyId,
      invitationId,
      issueActionInvocationId: actionInvocationId,
      proofReference,
      storefrontResourceId: storefrontId,
    });
    expect(release).toEqual({ verdict: 'REVOKED' });
  }),
);

it.effect('registers, seals and stages one proof without handing its raw value to either routine', () =>
  Effect.gen(function* issueProof() {
    const routineCalls: { readonly key: string; readonly values: readonly unknown[] }[] = [];
    const seals: ObservedSeal[] = [];
    const transaction = invokerWith((key, values) => {
      routineCalls.push({ key, values });
      if (key === 'counterparty-invitation-proof.register') {
        return [{ operation_outcome: 'REGISTERED', proof_reference: proofReference }];
      }
      return [stagedRow];
    });
    const { proofLifecycle } = counterpartyInvitationClaimServicesForTransaction(
      transaction,
      crypto,
      digest,
      sealerDouble(seals),
    );

    const result = yield* proofLifecycle.issueAndStageDelivery({ ...registrationInput, contactRule: 'PARTY_READ' });

    expect(result).toEqual({
      issuedAt,
      proofReference,
      proofVersion: 'commerce-invitation-proof.v1',
      state: 'DELIVERY_STAGED',
    });
    expect(routineCalls.map(({ key }) => key)).toEqual([
      'counterparty-invitation-proof.register',
      'counterparty-invitation-proof.stage-delivery',
    ]);
    const [seal] = seals;
    assert.isDefined(seal);
    expect(Redacted.value(seal.rawProof)).toBe(rawProofText);
    expect(seal.binding).toEqual({
      counterpartyResourceId: counterpartyId,
      deliveryMethod: 'VERIFIED_CONTACT_POINT',
      deliveryReference: 'verified-contact-point-one',
      expiresAt,
      invitationId,
      issueActionInvocationId: actionInvocationId,
      legalEntityId,
      proofReference,
      storefrontResourceId: storefrontId,
      tenantId,
    });
    expect(routineCalls.map(({ values }) => JSON.stringify(values)).join('')).not.toContain(rawProofText);
    expect(routineCalls[0]?.values).toEqual([
      invitationId,
      counterpartyId,
      storefrontId,
      intendedPermissions,
      inviterId,
      'VERIFIED_CONTACT_POINT',
      'verified-contact-point-one',
      expiresAt,
      actionInvocationId,
      '11111111-1111-4111-9111-111111111111',
      proofDigest,
      'ISSUE',
    ]);
    expect(routineCalls[1]?.values).toEqual([
      invitationId,
      proofReference,
      actionInvocationId,
      proofDigest,
      sealedMaterial,
      // the rule that admitted the contact is recorded with the staged proof (T2-9)
      'PARTY_READ',
    ]);
  }),
);

it.effect('returns an issue replay without sealing again or replacing its safe reference', () =>
  Effect.gen(function* replayIssue() {
    const calls: string[] = [];
    const seals: ObservedSeal[] = [];
    const { proofLifecycle } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith((key) => {
        calls.push(key);
        return [{ operation_outcome: 'REPLAYED', proof_reference: 'existing-proof-reference' }];
      }),
      crypto,
      digest,
      sealerDouble(seals),
    );

    const result = yield* proofLifecycle.issueAndStageDelivery({ ...registrationInput, contactRule: 'PARTY_READ' });

    expect(result).toEqual({
      proofReference: 'existing-proof-reference',
      proofVersion: 'commerce-invitation-proof.v1',
      state: 'DELIVERY_STAGE_REPLAYED',
    });
    expect(calls).toEqual(['counterparty-invitation-proof.register']);
    expect(seals).toEqual([]);
  }),
);

it.effect('uses the explicit rotate operation before staging the replacement proof', () =>
  Effect.gen(function* rotateProof() {
    const operations: unknown[] = [];
    const transaction = invokerWith((key, values) => {
      if (key === 'counterparty-invitation-proof.register') {
        operations.push(values.at(-1));
        return [{ operation_outcome: 'REGISTERED', proof_reference: proofReference }];
      }
      return [stagedRow];
    });
    const { proofLifecycle } = counterpartyInvitationClaimServicesForTransaction(
      transaction,
      crypto,
      digest,
      sealerDouble(),
    );

    const result = yield* proofLifecycle.rotateAndStageDelivery(registrationInput);

    expect(operations).toEqual(['ROTATE']);
    expect(result.state).toBe('DELIVERY_STAGED');
  }),
);

it.effect('fails closed when the proof cannot be sealed and never marks it staged', () =>
  Effect.gen(function* sealFailure() {
    const calls: string[] = [];
    const { proofLifecycle } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith((key) => {
        calls.push(key);
        return [{ operation_outcome: 'REGISTERED', proof_reference: proofReference }];
      }),
      crypto,
      digest,
      unavailableCounterpartyInvitationProofSealer(),
    );

    const failure = yield* Effect.flip(proofLifecycle.issueAndStageDelivery(registrationInput));

    expectUnavailable(failure);
    expect(calls).toEqual(['counterparty-invitation-proof.register']);
  }),
);

it.effect('fails closed when the owner refuses the staged proof', () =>
  Effect.gen(function* stageConflict() {
    const { proofLifecycle } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith((key) =>
        key === 'counterparty-invitation-proof.register'
          ? [{ operation_outcome: 'REGISTERED', proof_reference: proofReference }]
          : [{ issued_at: null, operation_outcome: 'INVALID', proof_reference: null }],
      ),
      crypto,
      digest,
      sealerDouble(),
    );

    expectUnavailable(yield* Effect.flip(proofLifecycle.issueAndStageDelivery(registrationInput)));
  }),
);

it.effect('calls persistence only once the invitation-proof hash is answered, however late', () =>
  Effect.gen(function* lateInvitationHash() {
    const answered = Promise.withResolvers<ArrayBuffer>();
    const lateDigest = makeCommerceAuthSha256(webCryptoDigestFixture(() => answered.promise));
    const routineCalls: string[] = [];
    const redemption = counterpartyInvitationClaimRedemptionForTransaction(
      invokerWith((key) => {
        routineCalls.push(key);
        return [];
      }),
      lateDigest,
      trustedRedemptionScope,
    );
    const fiber = yield* redemption.redeem(redemptionInput).pipe(Effect.exit, Effect.forkChild);
    yield* TestClock.adjust('30 seconds');
    expect(fiber.pollUnsafe()).toBeUndefined();
    expect(routineCalls).toEqual([]);
    answered.resolve(new ArrayBuffer(32));
    yield* Fiber.join(fiber);
    expect(routineCalls).toEqual(['counterparty-invitation-proof.redeem']);
  }),
);

it.effect('reports an unavailable host digest before consuming the invitation', () =>
  Effect.gen(function* rejectedDigest() {
    const routineCalls: string[] = [];
    const redemption = counterpartyInvitationClaimRedemptionForTransaction(
      invokerWith((key) => {
        routineCalls.push(key);
        return [];
      }),
      makeCommerceAuthSha256(webCryptoDigestFixture(() => Promise.reject(new Error('Host digest unavailable')))),
      trustedRedemptionScope,
    );
    expectUnavailable(yield* Effect.flip(redemption.redeem(redemptionInput)));
    expect(routineCalls).toEqual([]);
  }),
);

it.effect('preserves a broken native digest as a defect without calling persistence', () =>
  Effect.gen(function* brokenNativeInvitationDigest() {
    const brokenDigest = CommerceAuthSha256.of({
      hash: () => Effect.die('broken-digest'),
    });
    const routineCalls: string[] = [];
    const redemption = counterpartyInvitationClaimRedemptionForTransaction(
      invokerWith((key) => {
        routineCalls.push(key);
        return [];
      }),
      brokenDigest,
      trustedRedemptionScope,
    );
    const result = yield* Effect.exit(redemption.redeem(redemptionInput));
    expect(Exit.hasDies(result)).toBe(true);
    expect(Exit.hasFails(result)).toBe(false);
    expect(routineCalls).toEqual([]);
  }),
);

it.effect('binds redemption claimant and owner scope only from authenticated context', () =>
  Effect.gen(function* authenticatedRedemptionScope() {
    const routineValues: (readonly unknown[])[] = [];
    const redemption = counterpartyInvitationClaimRedemptionForTransaction(
      invokerWith((key, values) => {
        expect(key).toBe('counterparty-invitation-proof.redeem');
        routineValues.push(values);
        return [
          {
            counterparty_resource_id: counterpartyId,
            expires_at: expiresAt,
            intended_permission_codes: intendedPermissions,
            operation_outcome: 'REDEEMED',
            proof_reference: proofReference,
            storefront_resource_id: storefrontId,
          },
        ];
      }),
      digest,
      trustedRedemptionScope,
    );

    const result = yield* redemption.redeem(redemptionInput);

    expect(result.invitationRef).toEqual(invitationRef);
    expect(result.counterpartyRef.tenantId).toBe(trustedRedemptionScope.tenantId);
    expect(routineValues).toEqual([[invitationId, proofReference, proofDigest, claimantId]]);

    const crossTenantFailure = yield* Effect.flip(
      redemption.redeem({
        ...redemptionInput,
        invitationRef: { ...invitationRef, tenantId: otherTenantId },
      }),
    );
    expectViolation(crossTenantFailure, 'invitation_claimant_mismatch');
    expect(routineValues).toHaveLength(1);
  }),
);

it.effect('rejects a cross-Tenant claimant before authority or persistence can run', () =>
  Effect.gen(function* crossTenantClaim() {
    const routineCalls: string[] = [];
    const { claimAuthority } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith((key) => {
        routineCalls.push(key);
        return [];
      }),
      crypto,
      digest,
      sealerDouble(),
    );

    const failure = yield* Effect.flip(
      claimAuthority.verifyAndConsume({
        ...verificationInput,
        claimant: { ...claimant, tenantId: otherTenantId },
      }),
    );

    expectViolation(failure, 'invitation_claimant_mismatch');
    expect(routineCalls).toEqual([]);
  }),
);

it.effect('rechecks current inviter authority and stops before consumption when it is denied', () =>
  Effect.gen(function* deniedInviter() {
    const routineCalls: string[] = [];
    const ownerChecks: CurrentOwnerAccessDecisionInput[] = [];
    const { claimAuthority } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith((key) => {
        routineCalls.push(key);
        return [];
      }),
      crypto,
      digest,
      sealerDouble(),
      (input) => {
        ownerChecks.push(input);
        return Effect.succeed('DENIED' as const);
      },
    );

    const failure = yield* Effect.flip(claimAuthority.verifyAndConsume(verificationInput));

    expectViolation(failure, 'inviter_authority_denied');
    expect(ownerChecks).toEqual([
      {
        counterpartyRef,
        legalEntityId,
        permission: 'counterparty.access.manage',
        principal: inviter,
        scope: permissionScope,
      },
    ]);
    expect(routineCalls).toEqual(['counterparty-invitation-proof.read-b2b-approval']);
  }),
);

it.effect('owner pending revoke denies invitation claim before Core authority can race', () =>
  Effect.gen(function* denyOwnerRevokeBeforeCoreCheck() {
    const { claimAuthority } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith(() => []),
      crypto,
      digest,
      sealerDouble(),
      () => Effect.succeed('DENIED' as const),
    );

    const failure = yield* Effect.flip(claimAuthority.verifyAndConsume(verificationInput));

    expectViolation(failure, 'inviter_authority_denied');
  }),
);

it.effect('a B2B approval stands for an inviter without access management, and its attestation says so', () =>
  Effect.gen(function* approvedRegistration() {
    const asked: unknown[] = [];
    const { claimAuthority } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith((key, values) => {
        if (key === 'counterparty-invitation-proof.read-b2b-approval') {
          asked.push(values);
          return [{ approved: true }];
        }
        return [{ attestation_reference: 'attested', operation_outcome: 'CONSUMED', verified_at: issuedAt }];
      }),
      crypto,
      digest,
      sealerDouble(),
      () => Effect.succeed('DENIED' as const),
    );

    const attestation = yield* claimAuthority.verifyAndConsume(verificationInput);

    expect(asked).toEqual([[invitationId]]);
    expect(attestation.inviterAuthority.permission).toBe('commerce.customer-context.b2b-registration.approve');
  }),
);

it.effect('fails closed when invitation authority has no owner reader', () =>
  Effect.gen(function* missingOwnerReader() {
    const { claimAuthority } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith(() => []),
      crypto,
      digest,
      sealerDouble(),
    );

    const failure = yield* Effect.flip(claimAuthority.verifyAndConsume(verificationInput));

    expect(Schema.is(CounterpartyAccessUnavailable)(failure)).toBe(true);
  }),
);

it.effect('preflights the exact claimant, invitation, counterparty, and proof without consuming it', () =>
  Effect.gen(function* preflightExactness() {
    const routineCalls: { readonly key: string; readonly values: readonly unknown[] }[] = [];
    const result = yield* verifyCounterpartyInvitationClaimAuthorityForOwnerScope(
      {
        currentOwnerAccess: allowedOwnerAccess,
        transaction: invokerWith((key, values) => {
          routineCalls.push({ key, values });
          return [
            {
              counterparty_resource_id: counterpartyId,
              intended_permission_codes: intendedPermissions,
              inviter_principal_id: inviterId,
              operation_outcome: 'VERIFIED',
              storefront_resource_id: storefrontId,
            },
          ];
        }),
      },
      {
        claimant,
        claimProofReference: proofReference,
        counterpartyRef,
        invitationRef,
        legalEntityId,
        scope: permissionScope,
      },
    );

    expect(result).toBeUndefined();
    expect(routineCalls).toEqual([
      {
        key: 'counterparty-invitation-proof.verify-claim-authority',
        values: [invitationId, proofReference, counterpartyId, storefrontId, claimantId],
      },
    ]);
  }),
);

it.effect('preflight denies wrong claimant or Tenant before touching the owner routine', () =>
  Effect.gen(function* preflightScopeMismatch() {
    const calls: string[] = [];
    const ownerScope = {
      currentOwnerAccess: allowedOwnerAccess,
      transaction: invokerWith((key, values) => {
        calls.push(key);
        return values.at(-1) === claimantId
          ? [
              {
                counterparty_resource_id: counterpartyId,
                intended_permission_codes: intendedPermissions,
                inviter_principal_id: inviterId,
                operation_outcome: 'VERIFIED',
                storefront_resource_id: storefrontId,
              },
            ]
          : [
              {
                counterparty_resource_id: counterpartyId,
                intended_permission_codes: intendedPermissions,
                inviter_principal_id: inviterId,
                operation_outcome: 'INVALID',
                storefront_resource_id: storefrontId,
              },
            ];
      }),
    };
    const wrongClaimant = yield* Effect.flip(
      verifyCounterpartyInvitationClaimAuthorityForOwnerScope(ownerScope, {
        claimant: { ...claimant, principalId: inviterId },
        claimProofReference: proofReference,
        counterpartyRef,
        invitationRef,
        legalEntityId,
        scope: permissionScope,
      }),
    );
    expectViolation(wrongClaimant, 'invitation_claim_proof_invalid');
    const wrongTenant = yield* Effect.flip(
      verifyCounterpartyInvitationClaimAuthorityForOwnerScope(ownerScope, {
        claimant: { ...claimant, tenantId: otherTenantId },
        claimProofReference: proofReference,
        counterpartyRef,
        invitationRef,
        legalEntityId,
        scope: permissionScope,
      }),
    );
    expectViolation(wrongTenant, 'invitation_claimant_mismatch');
    expect(calls).toEqual(['counterparty-invitation-proof.verify-claim-authority']);
  }),
);

it.effect('preflight maps expired, revoked, consumed, and partial failures fail closed', () =>
  Effect.gen(function* preflightLifecycle() {
    const outcomes = ['EXPIRED', 'REVOKED', 'CONSUMED'] as const;
    for (const operationOutcome of outcomes) {
      const failure = yield* Effect.flip(
        verifyCounterpartyInvitationClaimAuthorityForOwnerScope(
          {
            currentOwnerAccess: allowedOwnerAccess,
            transaction: invokerWith(() => [
              {
                counterparty_resource_id: counterpartyId,
                intended_permission_codes: intendedPermissions,
                inviter_principal_id: inviterId,
                operation_outcome: operationOutcome,
                storefront_resource_id: storefrontId,
              },
            ]),
          },
          {
            claimant,
            claimProofReference: proofReference,
            counterpartyRef,
            invitationRef,
            legalEntityId,
            scope: permissionScope,
          },
        ),
      );
      if (operationOutcome === 'EXPIRED') {
        expectViolation(failure, 'invitation_expired');
      } else if (operationOutcome === 'CONSUMED') {
        expectViolation(failure, 'invitation_claim_proof_consumed');
      } else {
        expectViolation(failure, 'invitation_claim_proof_invalid');
      }
    }
    const unavailableFailure = yield* Effect.flip(
      verifyCounterpartyInvitationClaimAuthorityForOwnerScope(
        {
          currentOwnerAccess: () => Effect.succeed('UNAVAILABLE' as const),
          transaction: invokerWith(() => [
            {
              counterparty_resource_id: counterpartyId,
              intended_permission_codes: intendedPermissions,
              inviter_principal_id: inviterId,
              operation_outcome: 'VERIFIED',
              storefront_resource_id: storefrontId,
            },
          ]),
        },
        {
          claimant,
          claimProofReference: proofReference,
          counterpartyRef,
          invitationRef,
          legalEntityId,
          scope: permissionScope,
        },
      ),
    );
    expectUnavailable(unavailableFailure);
  }),
);

it.effect('replays the stored same-Action attestation while preserving the exact claim tuple', () =>
  Effect.gen(function* sameActionReplay() {
    const routineValues: (readonly unknown[])[] = [];
    const { claimAuthority } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith((key, values) => {
        if (key === 'counterparty-invitation-proof.consume') {
          routineValues.push(values);
        }
        return [
          {
            attestation_reference: 'stored-attestation-reference',
            operation_outcome: 'REPLAYED',
            verified_at: '2026-09-09T09:01:00.000Z',
          },
        ];
      }),
      crypto,
      digest,
      sealerDouble(),
      allowedOwnerAccess,
    );

    const result = yield* claimAuthority.verifyAndConsume(verificationInput);

    expect(result.attestationReference).toBe('stored-attestation-reference');
    expect(result.state).toBe('VERIFIED_AND_CONSUMED');
    expect(routineValues).toEqual([
      [
        invitationId,
        proofReference,
        counterpartyId,
        storefrontId,
        intendedPermissions,
        inviterId,
        claimantId,
        actionInvocationId,
        '11111111-1111-4111-9111-111111111111',
      ],
    ]);
  }),
);

it.effect('rejects reuse by a conflicting Action without releasing an attestation', () =>
  Effect.gen(function* conflictingAction() {
    const { claimAuthority } = counterpartyInvitationClaimServicesForTransaction(
      invokerWith(() => [
        {
          attestation_reference: null,
          operation_outcome: 'USED_BY_ANOTHER_ACTION',
          verified_at: null,
        },
      ]),
      crypto,
      digest,
      sealerDouble(),
      allowedOwnerAccess,
    );

    const failure = yield* Effect.flip(claimAuthority.verifyAndConsume(verificationInput));

    expectViolation(failure, 'invitation_claim_proof_consumed');
  }),
);
