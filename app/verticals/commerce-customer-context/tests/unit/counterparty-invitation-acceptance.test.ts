import {
  ModuleStateCheckUnavailableError,
  ModuleStateDeniedError,
  ScopedRoutineInvocationError,
} from '@app/core-runtime';
import type { ScopedRoutineDefinition, ScopedRoutineParameter } from '@app/core-runtime';
import { Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  acceptCounterpartyAccessInvitationProblem,
  mapAcceptCounterpartyAccessInvitationProblem,
} from '../../api/accept-counterparty-access-invitation-problems.ts';
import type { ClaimCounterpartyAccessInvitationPayload } from '../../shared/actions/claim-counterparty-access-invitation.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/access-error.ts';
import {
  acceptCounterpartyAccessInvitation,
  InvitationAcceptanceRefused,
} from '../../src/invitation-acceptance/accept-invitation.ts';
import type {
  InvitationAcceptanceInput,
  InvitationAcceptanceTransaction,
} from '../../src/invitation-acceptance/accept-invitation.ts';
import { invitationRecipientDigest } from '../../src/invitation-acceptance/recipient-digest.ts';
import { invitationAcceptanceRoutineAllowlist } from '../../src/persistence/invitation-acceptance-persistence.ts';
import type { InvitationClaimScopedRoutineInvoker } from '../../src/persistence/invitation-claim-authority-persistence.ts';
import { makeCommerceAuthSha256 } from '../../src/portal-auth/sha256.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

/*
 * Accepting a Counterparty access invitation as a signed-in customer (product owner, 8 December 2026), against the
 * owner routines' answers. Every invitation the secret does not open is one NOT_FOUND; only a verified secret learns
 * that the invitation expired or went to another address, and such a refusal rolls the redemption back.
 */

const tenantId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const customerId = '50000000-0000-4000-8000-000000000001';
const invitationId = '60000000-0000-4000-8000-000000000001';
const inviterId = '40000000-0000-4000-8000-000000000001';
const counterpartyId = 'counterparty-one';
const proofReference = 'safe-proof-reference';
const secretText = 'invitation-secret-value-0123456789';
const secret = Redacted.make(secretText);
const invitedAddress = 'invitee@example.test';

const digest = makeCommerceAuthSha256(globalThis.crypto);

const customerOn = (trustedStorefrontId: string) =>
  ({
    authBindingId: '80000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:acceptance-test',
    authMethod: 'session',
    correlationId: 'acceptance-test',
    legalEntityId,
    principalId: customerId,
    tenantId,
    trustedStorefrontId,
  }) as const;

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
): Effect.Effect<readonly RowSchema['Type'][], ScopedRoutineInvocationError> =>
  Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))(rows).pipe(
    Effect.mapError(() => routineFailure(routine.routineKey)),
  );

const RedeemOutcomeSchema = Schema.Literals(['EXPIRED', 'INVALID', 'RATE_LIMITED', 'REDEEMED', 'REPLAYED']);

const claimInvocationId = '90000000-0000-4000-8000-000000000001';

interface World {
  /** The first request's claim commits while this one waits on the invitation in the redemption. */
  claimedMeanwhile?: boolean;
  claimFailure?: CounterpartyAccessContractViolation;
  readonly claims: ClaimCounterpartyAccessInvitationPayload[];
  /** The claim invocation this request's Idempotency-Key committed, if any. */
  committedUnderThisKey?: string;
  /** The routines asked, the owner transaction's end, and the seams run, in order. */
  readonly events: string[];
  /** How many times the module-state gate of the claim Action's entrypoint was asked; it never writes to `events`. */
  moduleStateAsked: number;
  /** What the gate answers when Customer Context is not usable for the Tenant; absent means it allows. */
  moduleStateRefusal?: ModuleStateCheckUnavailableError | ModuleStateDeniedError;
  /** The digest the release recorded for the proof; absent for a proof released before addresses were recorded. */
  recipientDigest?: string;
  redeemOutcome: typeof RedeemOutcomeSchema.Type;
  replayed: boolean;
  storefront: string | null;
}

const worldOf = (overrides: Partial<World> = {}): World => ({
  claims: [],
  events: [],
  moduleStateAsked: 0,
  redeemOutcome: 'REDEEMED',
  replayed: false,
  storefront: null,
  ...overrides,
});

const invitationRow = (world: World) => ({
  claimed_at: null,
  claimed_by_principal_id: null,
  counterparty_resource_id: counterpartyId,
  created_at: '2026-12-08T09:00:00.000Z',
  delivery_method: 'VERIFIED_CONTACT_POINT',
  delivery_reference: 'safe-delivery-reference',
  expires_at: '2099-12-09T09:00:00.000Z',
  grant_progress: [],
  invitation_id: invitationId,
  invited_by: inviterId,
  reason: 'Invite a buyer',
  requested_permission_codes: ['counterparty.access.read'],
  revision: 4,
  state: 'PENDING',
  storefront_resource_id: world.storefront,
});

const answer = (world: World, routineKey: string, values: readonly unknown[]): readonly object[] => {
  world.events.push(routineKey);
  if (routineKey === 'counterparty-invitation-proof.read-acceptance-replay') {
    return world.replayed
      ? [
          {
            claim_invocation_id: claimInvocationId,
            counterparty_resource_id: counterpartyId,
            intended_permission_codes: ['counterparty.access.read'],
            storefront_resource_id: world.storefront,
          },
        ]
      : [];
  }
  if (routineKey === 'counterparty-invitation-proof.redeem') {
    if (world.claimedMeanwhile === true) {
      world.replayed = true;
    }
    const opened = world.redeemOutcome === 'REDEEMED' || world.redeemOutcome === 'REPLAYED';
    return [
      {
        counterparty_resource_id: counterpartyId,
        expires_at: '2099-12-09T09:00:00.000Z',
        intended_permission_codes: ['counterparty.access.read'],
        operation_outcome: world.redeemOutcome,
        proof_reference: opened ? proofReference : null,
        storefront_resource_id: world.storefront,
      },
    ];
  }
  if (routineKey === 'counterparty-invitation-proof.verify-recipient') {
    return [{ operation_outcome: values[2] === world.recipientDigest ? 'MATCH' : 'MISMATCH' }];
  }
  if (routineKey === 'counterparty-access.read-invitation') {
    return [invitationRow(world)];
  }
  throw new Error(`Unexpected routine ${routineKey}`);
};

const transactionOf =
  (world: World): InvitationAcceptanceTransaction =>
  (operation) => {
    const invoker: InvitationClaimScopedRoutineInvoker = {
      invoke: (routine, values) =>
        Effect.sync(() => answer(world, routine.routineKey, values)).pipe(
          Effect.flatMap((rows) => decodeRoutineRows(routine, rows)),
        ),
    };
    return operation(invoker).pipe(
      Effect.tap(() => Effect.sync(() => world.events.push('commit'))),
      Effect.tapError(() => Effect.sync(() => world.events.push('rollback'))),
    );
  };

const accept = (world: World, input: Partial<InvitationAcceptanceInput> = {}) =>
  acceptCounterpartyAccessInvitation(
    {
      admitRecipient: () =>
        Effect.sync(() => {
          world.events.push('admit');
        }),
      claimCommittedUnderKey: Effect.sync(() => {
        world.events.push('key?');
        return Option.fromUndefinedOr(world.committedUnderThisKey);
      }),
      digest,
      moduleStateGate: Effect.suspend(() => {
        world.moduleStateAsked += 1;
        return world.moduleStateRefusal === undefined ? Effect.void : Effect.fail(world.moduleStateRefusal);
      }),
      runClaimAction: (payload) =>
        Effect.suspend(() => {
          world.events.push('claim');
          world.claims.push(payload);
          return world.claimFailure === undefined ? Effect.succeed('claimed') : Effect.fail(world.claimFailure);
        }),
      transaction: transactionOf(world),
    },
    {
      customer: customerOn('storefront-one'),
      customerVerifiedEmail: Option.some(Redacted.make(invitedAddress)),
      invitationId,
      proofReference,
      secret,
      ...input,
    },
  );

/** The digest the release records for the address the message was sent to, as Party Registry spelled it. */
const releasedTo = (address: string) => invitationRecipientDigest(digest, secret, Redacted.make(address));

const refusalOf = (world: World, input: Partial<InvitationAcceptanceInput> = {}) =>
  accept(world, input).pipe(
    Effect.flip,
    Effect.map((failure) => (Schema.is(InvitationAcceptanceRefused)(failure) ? failure.reason : failure._tag)),
  );

it('lists the acceptance routines with their stable keys', () => {
  expect(invitationAcceptanceRoutineAllowlist.map(({ name, routineKey }) => [name, routineKey])).toEqual([
    ['record_invitation_proof_recipient', 'counterparty-invitation-proof.record-recipient'],
    ['verify_invitation_proof_recipient', 'counterparty-invitation-proof.verify-recipient'],
    ['read_invitation_acceptance_replay', 'counterparty-invitation-proof.read-acceptance-replay'],
  ]);
});

it.effect('accepts for the invited address, compared trimmed and case-insensitively, and claims as the customer', () =>
  Effect.gen(function* matchingAddress() {
    const world = worldOf({ recipientDigest: yield* releasedTo('  Invitee@Example.TEST ') });
    const accepted = yield* accept(world);
    expect(accepted).toStrictEqual({
      counterpartyResourceId: counterpartyId,
      invitationId,
      outcome: 'ACCEPTED',
      permissions: ['counterparty.access.read'],
      scope: { kind: 'counterparty' },
    });
    expect(world.events).toStrictEqual([
      'counterparty-invitation-proof.read-acceptance-replay',
      'counterparty-invitation-proof.redeem',
      'counterparty-invitation-proof.verify-recipient',
      'key?',
      'counterparty-access.read-invitation',
      'commit',
      'admit',
      'claim',
    ]);
    expect(world.claims).toStrictEqual([
      {
        claimant: { principalId: customerId, tenantId },
        claimProofReference: proofReference,
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: counterpartyId,
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        expectedRevision: 4,
        invitationRef: {
          moduleId: 'commerce.customer-context',
          resourceId: invitationId,
          resourceType: 'commerce.customer-context.counterparty-access-invitation',
          tenantId,
        },
        scope: { kind: 'counterparty' },
      },
    ]);
    expect(JSON.stringify({ accepted, claims: world.claims })).not.toContain(secretText);
  }),
);

it.effect('refuses another address only after the secret was verified, and keeps nothing redeemed', () =>
  Effect.gen(function* mismatch() {
    const world = worldOf({ recipientDigest: yield* releasedTo(invitedAddress) });
    expect(yield* refusalOf(world, { customerVerifiedEmail: Option.some(Redacted.make('someone@example.test')) })).toBe(
      'RECIPIENT_MISMATCH',
    );
    expect(world.events).toStrictEqual([
      'counterparty-invitation-proof.read-acceptance-replay',
      'counterparty-invitation-proof.redeem',
      'counterparty-invitation-proof.verify-recipient',
      'rollback',
    ]);
  }),
);

it.effect('tells a customer without a verified address so, only once the secret was verified', () =>
  Effect.gen(function* unverifiedAddress() {
    const unverified = worldOf({ recipientDigest: yield* releasedTo(invitedAddress) });
    expect(yield* refusalOf(unverified, { customerVerifiedEmail: Option.none() })).toBe('EMAIL_UNVERIFIED');
    expect(unverified.events).toStrictEqual([
      'counterparty-invitation-proof.read-acceptance-replay',
      'counterparty-invitation-proof.redeem',
      'rollback',
    ]);

    // a wrong secret stays the neutral answer, verified address or not
    const wrong = worldOf({ redeemOutcome: 'INVALID' });
    expect(yield* refusalOf(wrong, { customerVerifiedEmail: Option.none() })).toBe('NOT_FOUND');
  }),
);

it.effect('refuses a proof released before addresses were recorded as another address', () =>
  Effect.gen(function* noRecordedAddress() {
    const unrecorded = worldOf();
    expect(yield* refusalOf(unrecorded)).toBe('RECIPIENT_MISMATCH');
    expect(unrecorded.events).not.toContain('claim');
  }),
);

it.effect(
  'answers one not-found for a wrong, unknown, revoked, used or other company secret, counting the attempt',
  () =>
    Effect.gen(function* wrongSecret() {
      const world = worldOf({ recipientDigest: yield* releasedTo(invitedAddress), redeemOutcome: 'INVALID' });
      expect(yield* refusalOf(world)).toBe('NOT_FOUND');
      // the routine's attempt count commits after one more replay read under the lock; the address is never compared
      expect(world.events).toStrictEqual([
        'counterparty-invitation-proof.read-acceptance-replay',
        'counterparty-invitation-proof.redeem',
        'counterparty-invitation-proof.read-acceptance-replay',
        'commit',
      ]);
    }),
);

it.effect('tells an expired invitation only to the holder of its secret', () =>
  Effect.gen(function* expired() {
    const world = worldOf({ recipientDigest: yield* releasedTo(invitedAddress), redeemOutcome: 'EXPIRED' });
    expect(yield* refusalOf(world)).toBe('EXPIRED');
    expect(world.events.at(-1)).toBe('commit');
    expect(world.events).not.toContain('claim');
  }),
);

it.effect('keeps the redemption rate limit', () =>
  Effect.gen(function* rateLimited() {
    const world = worldOf({ redeemOutcome: 'RATE_LIMITED' });
    expect(yield* refusalOf(world)).toBe('RATE_LIMITED');
    expect(world.events).not.toContain('counterparty-invitation-proof.verify-recipient');
  }),
);

it.effect('accepts a Storefront invitation only on its Storefront and a Counterparty-wide one on any', () =>
  Effect.gen(function* storefronts() {
    const recipientDigest = yield* releasedTo(invitedAddress);
    const elsewhere = worldOf({ recipientDigest, storefront: 'storefront-two' });
    expect(yield* refusalOf(elsewhere)).toBe('NOT_FOUND');
    expect(elsewhere.events.at(-1)).toBe('rollback');

    const ownStorefront = worldOf({ recipientDigest, storefront: 'storefront-two' });
    const accepted = yield* accept(ownStorefront, { customer: customerOn('storefront-two') });
    expect(accepted.scope).toStrictEqual({ kind: 'storefront', storefrontKey: 'storefront-two' });

    const anyStorefront = worldOf({ recipientDigest });
    expect((yield* accept(anyStorefront, { customer: customerOn('storefront-three') })).scope).toStrictEqual({
      kind: 'counterparty',
    });
  }),
);

it.effect('answers a repeated acceptance from the claimed invitation, redeeming nothing again', () =>
  Effect.gen(function* replay() {
    const world = worldOf({ replayed: true });
    const repeated = yield* accept(world);
    expect(repeated).toStrictEqual({
      counterpartyResourceId: counterpartyId,
      invitationId,
      outcome: 'ALREADY_ACCEPTED',
      permissions: ['counterparty.access.read'],
      scope: { kind: 'counterparty' },
    });
    expect(world.events).toStrictEqual(['counterparty-invitation-proof.read-acceptance-replay', 'commit', 'key?']);

    // the same request again, under the key its claim committed with, is the replay of that request
    const sameKey = worldOf({ committedUnderThisKey: claimInvocationId, replayed: true });
    expect((yield* accept(sameKey)).outcome).toBe('REPLAYED');
  }),
);

it.effect(
  'refuses a key that already committed another acceptance, once the secret was verified, keeping nothing',
  () =>
    Effect.gen(function* keyReused() {
      const world = worldOf({
        committedUnderThisKey: claimInvocationId,
        recipientDigest: yield* releasedTo(invitedAddress),
      });
      expect(yield* refusalOf(world)).toBe('KEY_REUSED');
      expect(world.events.slice(-2)).toStrictEqual(['key?', 'rollback']);
      expect(world.claims).toStrictEqual([]);
      // a wrong secret under the same key stays the neutral answer: the secret is checked first
      const wrong = worldOf({ committedUnderThisKey: claimInvocationId, redeemOutcome: 'INVALID' });
      expect(yield* refusalOf(wrong)).toBe('NOT_FOUND');
      expect(wrong.events).not.toContain('key?');
    }),
);

it.effect('answers a repeat that waited on the invitation while the first claim committed, counting no attempt', () =>
  Effect.gen(function* doubleSubmit() {
    // Request 2 read no acceptance, then waited on the invitation's lock in the redemption while request 1's claim
    // committed; the redemption then found the invitation claimed. Read again with the lock held, it is request 1's
    // acceptance: the same key is its replay, and the attempt the redemption counted is rolled back.
    const world = worldOf({
      claimedMeanwhile: true,
      committedUnderThisKey: claimInvocationId,
      recipientDigest: yield* releasedTo(invitedAddress),
      redeemOutcome: 'INVALID',
    });
    expect(yield* accept(world)).toStrictEqual({
      counterpartyResourceId: counterpartyId,
      invitationId,
      outcome: 'REPLAYED',
      permissions: ['counterparty.access.read'],
      scope: { kind: 'counterparty' },
    });
    expect(world.events).toStrictEqual([
      'counterparty-invitation-proof.read-acceptance-replay',
      'counterparty-invitation-proof.redeem',
      'counterparty-invitation-proof.read-acceptance-replay',
      'rollback',
      'key?',
    ]);
    expect(world.claims).toStrictEqual([]);
  }),
);

it.effect('continues a redemption the same customer made earlier and did not finish', () =>
  Effect.gen(function* resumed() {
    const world = worldOf({ recipientDigest: yield* releasedTo(invitedAddress), redeemOutcome: 'REPLAYED' });
    expect((yield* accept(world)).outcome).toBe('ACCEPTED');
    expect(world.events).toContain('claim');
  }),
);

it.effect('reads an invitation the claim finds gone or expired as the redemption would have', () =>
  Effect.gen(function* claimRefusals() {
    const recipientDigest = yield* releasedTo(invitedAddress);
    const consumed = worldOf({
      claimFailure: new CounterpartyAccessContractViolation({
        code: 'invitation_claim_proof_consumed',
        reason: 'consumed',
      }),
      recipientDigest,
    });
    expect(yield* refusalOf(consumed)).toBe('NOT_FOUND');
    const expired = worldOf({
      claimFailure: new CounterpartyAccessContractViolation({ code: 'invitation_expired', reason: 'expired' }),
      recipientDigest,
    });
    expect(yield* refusalOf(expired)).toBe('EXPIRED');
    const notDelegable = worldOf({
      claimFailure: new CounterpartyAccessContractViolation({ code: 'permission_not_delegable', reason: 'denied' }),
      recipientDigest,
    });
    expect(yield* refusalOf(notDelegable)).toBe('CounterpartyAccessContractViolation');
  }),
);

const moduleStateDenied = new ModuleStateDeniedError({
  code: 'module_state_denied',
  reason: 'The module entrypoint is unavailable in the current module state',
});
const moduleStateUnavailable = new ModuleStateCheckUnavailableError({
  code: 'module_state_check_unavailable',
  reason: 'Module state could not be checked safely',
});

it.effect('redeems nothing and admits nobody while the module state refuses, whatever the secret', () =>
  Effect.gen(function* moduleStateRefuses() {
    for (const refusal of [moduleStateDenied, moduleStateUnavailable]) {
      for (const redeemOutcome of ['REDEEMED', 'INVALID'] as const) {
        const world = worldOf({
          moduleStateRefusal: refusal,
          recipientDigest: yield* releasedTo(invitedAddress),
          redeemOutcome,
        });
        const failure = yield* accept(world).pipe(Effect.flip);
        expect(failure).toBe(refusal);
        // only the replay read was asked: the gate refuses inside the owner transaction before the redemption routine,
        // so nothing was redeemed or counted, nobody was admitted and the claim never ran
        expect(world.events).toStrictEqual(['counterparty-invitation-proof.read-acceptance-replay', 'commit']);
        expect(world.claims).toStrictEqual([]);
        expect(world.moduleStateAsked).toBe(1);
      }
    }
  }),
);

it.effect('answers a repeat of an accepted invitation as before while the module state refuses', () =>
  Effect.gen(function* repeatWhileRefused() {
    for (const refusal of [moduleStateDenied, moduleStateUnavailable]) {
      const repeated = worldOf({ moduleStateRefusal: refusal, replayed: true });
      expect(yield* accept(repeated)).toStrictEqual({
        counterpartyResourceId: counterpartyId,
        invitationId,
        outcome: 'ALREADY_ACCEPTED',
        permissions: ['counterparty.access.read'],
        scope: { kind: 'counterparty' },
      });
      // the redemption routine was never asked and the gate is not asked for a replay
      expect(repeated.events).toStrictEqual(['counterparty-invitation-proof.read-acceptance-replay', 'commit', 'key?']);
      expect(repeated.moduleStateAsked).toBe(0);

      // the same request again, under the key its claim committed with, is still the replay of that request
      const sameKey = worldOf({
        committedUnderThisKey: claimInvocationId,
        moduleStateRefusal: refusal,
        replayed: true,
      });
      expect((yield* accept(sameKey)).outcome).toBe('REPLAYED');
      expect(sameKey.moduleStateAsked).toBe(0);
    }
  }),
);

it('keeps the pre-gate valid only while Customer Context declares no intrinsic dependencies', () => {
  // The acceptance asks the module state before the claim Action does, without the intrinsic dependencies the Action
  // runtime passes to the same check. Both agree only while the module declares none: give the module an intrinsic
  // dependency and the pre-gate must derive it as the runtime does before this test is changed.
  expect(commerceCustomerContextManifest.requirements?.intrinsic ?? []).toStrictEqual([]);
});

it('answers the module-state refusals as the route already answers them', () => {
  expect(mapAcceptCounterpartyAccessInvitationProblem(moduleStateDenied)).toStrictEqual(
    acceptCounterpartyAccessInvitationProblem.forbidden('module_state_denied'),
  );
  expect(mapAcceptCounterpartyAccessInvitationProblem(moduleStateUnavailable)).toStrictEqual(
    acceptCounterpartyAccessInvitationProblem.unavailable('module_state_check_unavailable'),
  );
});

it.effect('asks the module state once, before the redemption, and keeps the order of an allowed acceptance', () =>
  Effect.gen(function* moduleStateAllows() {
    const world = worldOf({ recipientDigest: yield* releasedTo(invitedAddress) });
    yield* accept(world);
    expect(world.moduleStateAsked).toBe(1);
    expect(world.events.slice(-3)).toStrictEqual(['commit', 'admit', 'claim']);

    // a repeat is answered from the claimed invitation before the module state is asked
    const repeated = worldOf({ replayed: true });
    yield* accept(repeated);
    expect(repeated.moduleStateAsked).toBe(0);
  }),
);
