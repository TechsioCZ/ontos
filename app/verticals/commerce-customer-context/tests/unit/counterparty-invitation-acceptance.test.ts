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
