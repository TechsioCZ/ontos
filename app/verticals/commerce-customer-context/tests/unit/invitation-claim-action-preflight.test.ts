import { ActionPermissionCheckError } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ClaimCounterpartyAccessInvitationPayloadSchema } from '../../shared/actions/claim-counterparty-access-invitation.ts';
import type { ActionAuthorizationPreflightDatabaseService } from '@app/core-runtime';
import {
  makeInvitationClaimActionAuthorizationPreflight,
  verifyInvitationClaimSnapshotSequence,
} from '../../src/persistence/invitation-claim-action-preflight.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const otherTenantId = '20000000-0000-4000-8000-000000000002';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const claimantId = '50000000-0000-4000-8000-000000000001';
const otherClaimantId = '50000000-0000-4000-8000-000000000002';
const invitationId = '60000000-0000-4000-8000-000000000001';
const counterpartyId = 'counterparty-one';
const storefrontId = 'storefront-one';

const principal = {
  authBindingId: '80000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:claim-preflight-test',
  authMethod: 'session',
  correlationId: 'claim-preflight-test',
  legalEntityId,
  principalId: claimantId,
  tenantId,
  trustedStorefrontId: storefrontId,
} as const;

const payload = {
  claimant: { principalId: claimantId, tenantId },
  claimProofReference: 'safe-proof-reference',
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  },
  expectedRevision: 1,
  invitationRef: {
    moduleId: 'commerce.customer-context',
    resourceId: invitationId,
    resourceType: 'commerce.customer-context.counterparty-access-invitation',
    tenantId,
  },
  scope: { kind: 'storefront', storefrontKey: storefrontId },
} as const;

const input = {
  actionInvocationId: '70000000-0000-4000-8000-000000000001',
  actionKey: 'commerce.customer-context.claim-counterparty-access-invitation',
  correlationId: principal.correlationId,
  payload,
  principal,
  scope: principal,
} as const;

const eligible = {
  resolve: (candidate: { readonly principalId: string; readonly tenantId: string }) =>
    Effect.succeed({
      decision: 'eligible' as const,
      principal: candidate,
      reason: 'active' as const,
    }),
};

const noReadDatabase: ActionAuthorizationPreflightDatabaseService = {
  read: () => Effect.die('Unexpected scoped preflight read'),
  transaction: () => Effect.die('Unexpected database access'),
};

/** Two released owner snapshots that agree: the inviter's invitation, its owner proof and current authority. */
const inviter = { principalId: '40000000-0000-4000-8000-000000000009', tenantId };
const stableOwnerDatabase: ActionAuthorizationPreflightDatabaseService = {
  read: () => Effect.die('Unexpected scoped preflight read'),
  transaction: <Value, Failure>(): Effect.Effect<Value, Failure> =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: The preflight reads only these fields of its own snapshot.
    Effect.succeed({ invitation: { invitedBy: inviter }, owner: { decision: 'ALLOWED' }, proof: { inviter } } as Value),
};

const failedDatabase = new ActionPermissionCheckError({
  code: 'action_permission_check_failed',
  reason: 'preflight database failure',
});

const unavailableDatabase: ActionAuthorizationPreflightDatabaseService = {
  read: () => Effect.die('Unexpected scoped preflight read'),
  transaction: <Value, Failure>(): Effect.Effect<Value, Failure | ActionPermissionCheckError> =>
    // @ts-expect-error -- This deliberately invalid database double injects a permission-check failure to verify fail-closed preflight mapping.
    Effect.fail(failedDatabase),
};

const preflight = makeInvitationClaimActionAuthorizationPreflight(noReadDatabase, eligible);

it.effect('keeps unrelated Actions on the explicit executor path', () =>
  Effect.gen(function* unrelatedAction() {
    const decision = yield* preflight.prepare({ ...input, actionKey: 'other.action' });
    expect(decision).toEqual({ outcome: 'not_applicable' });
  }),
);

it.effect('denies a wrong invitee, Tenant, or storefront before the owner proof routine', () =>
  Effect.gen(function* mismatchedClaim() {
    const wrongInvitee = yield* preflight.prepare({
      ...input,
      payload: {
        ...payload,
        claimant: { principalId: otherClaimantId, tenantId },
      },
    });
    const wrongTenant = yield* preflight.prepare({
      ...input,
      payload: {
        ...payload,
        counterpartyRef: { ...payload.counterpartyRef, tenantId: otherTenantId },
      },
    });
    const wrongStorefront = yield* preflight.prepare({
      ...input,
      payload: {
        ...payload,
        scope: { kind: 'storefront', storefrontKey: 'storefront-two' },
      },
    });
    expect(wrongInvitee).toEqual({ outcome: 'denied' });
    expect(wrongTenant).toEqual({ outcome: 'denied' });
    expect(wrongStorefront).toEqual({ outcome: 'denied' });
  }),
);

it.effect('checks Core authority only between released, identical proof and owner snapshots', () =>
  Effect.gen(function* exactSequence() {
    const calls: string[] = [];
    const owner = { invitationRevision: 3, inviter: 'owner', ownerGrantRevision: 9, proof: 'verified' };
    const load = () =>
      Effect.sync(() => {
        calls.push('snapshot');
        return owner;
      });
    const check = () =>
      Effect.sync(() => {
        calls.push('remote');
      });
    yield* verifyInvitationClaimSnapshotSequence(load, check);
    expect(calls).toEqual(['snapshot', 'remote', 'snapshot']);
    let version = 0;
    const changed = () =>
      Effect.sync(() => {
        version += 1;
        return { ...owner, ownerGrantRevision: version };
      });
    const failure = yield* Effect.flip(verifyInvitationClaimSnapshotSequence(changed, check));
    expect(Schema.is(ActionPermissionCheckError)(failure)).toBe(true);
  }),
);

it.effect('fails closed when Core denies or proof expires before revalidation', () =>
  Effect.gen(function* deniedOrExpired() {
    let reads = 0;
    const snapshot = { proof: 'verified' };
    const denied = new ActionPermissionCheckError({ code: 'action_permission_check_failed', reason: 'denied' });
    const rejected = yield* Effect.flip(
      verifyInvitationClaimSnapshotSequence(
        () =>
          Effect.sync(() => {
            reads += 1;
            return snapshot;
          }),
        () => Effect.fail(denied),
      ),
    );
    expect(rejected).toBe(denied);
    expect(reads).toBe(1);
    reads = 0;
    const expired = yield* Effect.flip(
      verifyInvitationClaimSnapshotSequence(
        () =>
          Effect.suspend(() => {
            reads += 1;
            return reads === 1 ? Effect.succeed(snapshot) : Effect.fail(denied);
          }),
        () => Effect.void,
      ),
    );
    expect(expired).toBe(denied);
    expect(reads).toBe(2);
  }),
);

it.effect('fails closed on a partial owner/database failure', () =>
  Effect.gen(function* partialFailure() {
    const unavailable = makeInvitationClaimActionAuthorizationPreflight(unavailableDatabase, eligible);
    const failure = yield* Effect.flip(unavailable.prepare(input));
    expect(Schema.is(ActionPermissionCheckError)(failure)).toBe(true);
  }),
);

it('keeps the governed claim payload contract exact', () => {
  expect(Schema.is(ClaimCounterpartyAccessInvitationPayloadSchema)(payload)).toBe(true);
  expect(Schema.is(ClaimCounterpartyAccessInvitationPayloadSchema)(input.payload)).toBe(true);
});

it.effect(
  'admits a Counterparty-wide claim on any Storefront of the company and a Storefront one only on its own',
  () =>
    Effect.gen(function* storefrontRule() {
      const currentOwner = makeInvitationClaimActionAuthorizationPreflight(stableOwnerDatabase, eligible);
      const counterpartyWide = { ...payload, scope: { kind: 'counterparty' } } as const;
      const { trustedStorefrontId: _storefront, ...enrollmentPrincipal } = principal;
      // an accepting customer, signed in through one Storefront of the inviting company
      const onStorefront = yield* currentOwner.prepare({ ...input, payload: counterpartyWide });
      // an enrolling recipient, who acts through no Storefront at all
      const withoutStorefront = yield* currentOwner.prepare({
        ...input,
        payload: counterpartyWide,
        principal: enrollmentPrincipal,
        scope: enrollmentPrincipal,
      });
      const storefrontInvitationWithoutStorefront = yield* currentOwner.prepare({
        ...input,
        principal: enrollmentPrincipal,
        scope: enrollmentPrincipal,
      });
      expect(onStorefront.outcome).toBe('allowed');
      expect(withoutStorefront.outcome).toBe('allowed');
      expect(storefrontInvitationWithoutStorefront).toEqual({ outcome: 'denied' });
    }),
);
