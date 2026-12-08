import { ScopedRoutineInvocationError } from '@app/core-runtime';
import type { ScopedRoutineDefinition, ScopedRoutineParameter } from '@app/core-runtime';
import { Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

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

interface World {
  claimFailure?: CounterpartyAccessContractViolation;
  readonly claims: ClaimCounterpartyAccessInvitationPayload[];
  /** The routines asked, the owner transaction's end, and the seams run, in order. */
  readonly events: string[];
  /** The digest the release recorded for the proof; absent for a proof released before addresses were recorded. */
  recipientDigest?: string;
  redeemOutcome: typeof RedeemOutcomeSchema.Type;
  replayed: boolean;
  storefront: string | null;
}

const worldOf = (overrides: Partial<World> = {}): World => ({
  claims: [],
  events: [],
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
            counterparty_resource_id: counterpartyId,
            intended_permission_codes: ['counterparty.access.read'],
            storefront_resource_id: world.storefront,
          },
        ]
      : [];
  }
  if (routineKey === 'counterparty-invitation-proof.redeem') {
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
      digest,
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
      permissions: ['counterparty.access.read'],
      replayed: false,
      scope: { kind: 'counterparty' },
    });
    expect(world.events).toStrictEqual([
      'counterparty-invitation-proof.read-acceptance-replay',
      'counterparty-invitation-proof.redeem',
      'counterparty-invitation-proof.verify-recipient',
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

it.effect('refuses a customer without a verified address, and a proof released before addresses were recorded', () =>
  Effect.gen(function* noAddress() {
    const unverified = worldOf({ recipientDigest: yield* releasedTo(invitedAddress) });
    expect(yield* refusalOf(unverified, { customerVerifiedEmail: Option.none() })).toBe('RECIPIENT_MISMATCH');
    expect(unverified.events).not.toContain('counterparty-invitation-proof.verify-recipient');
    expect(unverified.events.at(-1)).toBe('rollback');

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
      // the routine's attempt count commits; the address is never compared
      expect(world.events).toStrictEqual([
        'counterparty-invitation-proof.read-acceptance-replay',
        'counterparty-invitation-proof.redeem',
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
      permissions: ['counterparty.access.read'],
      replayed: true,
      scope: { kind: 'counterparty' },
    });
    expect(world.events).toStrictEqual(['counterparty-invitation-proof.read-acceptance-replay', 'commit']);
  }),
);

it.effect('continues a redemption the same customer made earlier and did not finish', () =>
  Effect.gen(function* resumed() {
    const world = worldOf({ recipientDigest: yield* releasedTo(invitedAddress), redeemOutcome: 'REPLAYED' });
    expect((yield* accept(world)).replayed).toBe(false);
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
