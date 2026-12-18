import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontInvitationDeliveryStateSchema } from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-invitation.ts';
import { StorefrontCounterpartyAccessListResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-access.ts';
import { StorefrontInvitationAcceptanceResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/invitation-acceptance.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  decodedAs,
  expectStatus,
  INVITED_PERMISSIONS,
  named,
  startInvitationChain,
} from '../support/commerce-storefront-invitation-chain.ts';
import type { ChainSession, InvitationChain } from '../support/commerce-storefront-invitation-chain.ts';
import { seedPortalCustomer, seedPortalIdentity, sqlOf } from '../support/commerce-storefront-customer.ts';
import { keepsSecretsOutOfLogs, logsOf, remember } from '../support/commerce-storefront-evidence.ts';
import {
  customerContext,
  edge,
  expectProblem,
  makeWorld,
  partyRegistry,
  registry,
  uuid,
} from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The invitation chain of the Commerce Storefront API, end to end (#1427 row ACT-06; #326; product owner, 9 December 2026).
 * Nothing of an invitation is seeded through SQL: an administrator creates it over the storefront API against the real
 * Party Registry, the owner's own protected release of the proof is asked in process (it records the recipient the
 * acceptance later compares), and a different signed-in customer whose verified address is the invited one accepts it
 * with the proof the release carried. The negatives run through the same owners: expiry, revocation, a resend, a
 * grantor who lost authority, an address the provider no longer holds as verified, a wrong person.
 *
 * Doubles: see `commerce-storefront-invitation-chain.ts`. In short, the Communications workload's signed context and the
 * grant engine of the owner's Read gate, the company name, the claim link and the original-address fact.
 */

interface Person {
  readonly email: string;
  readonly principalId: string;
}

const INVITED = [...INVITED_PERMISSIONS].toSorted();

/** Nothing the owner holds opens anything for the person: no grant row, no Counterparty on `/me`. */
const holdsNothing = Effect.fn(function* holdsNothing(chain: InvitationChain, person: Person, session: ChainSession) {
  expect(yield* chain.owner.grantRowsOf(person.principalId)).toBe(0);
  expect(yield* chain.counterpartiesOf(session)).toStrictEqual([]);
});

/** The person holds exactly the invited permissions of the company, as the owner's grants and `/me` say. */
const holdsExactlyTheInvited = Effect.fn(function* holdsExactlyTheInvited(
  chain: InvitationChain,
  person: Person,
  session: ChainSession,
) {
  expect(yield* chain.owner.grantsOf(person.principalId)).toStrictEqual(INVITED);
  expect(yield* chain.owner.grantRowsOf(person.principalId)).toBe(INVITED.length);
  const subjects = yield* chain.counterpartiesOf(session);
  expect(subjects).toHaveLength(1);
  expect(subjects[0]).toMatchObject({ counterpartyId: chain.company.counterpartyId });
  expect(subjects[0]?.permissions.toSorted()).toStrictEqual(INVITED);
});

/**
 * The whole chain once: create over the API, the owner's release, acceptance by another signed-in customer, the explicit
 * grants, replay, a wrong person and a used secret.
 */
const completesTheChain = Effect.fn(function* completesTheChain(
  chain: InvitationChain,
  invitee: Person,
  other: Person,
) {
  const { world } = chain;
  const [inviterSession] = chain.inviters;
  const session = yield* chain.signedIn(invitee.email);
  const stranger = yield* chain.signedIn(other.email);
  yield* holdsNothing(chain, invitee, session);

  const { created, invitationId } = yield* chain.create({ address: invitee.email, inviter: inviterSession });
  // CREATED is not DELIVERED, CLAIMED or GRANTED: the invitee holds nothing, and the owner says so
  expect(created.notices).toMatchObject([{ code: 'INVITATION_DELIVERY_UNCONFIRMED' }]);
  // the owner recorded nothing about the new message, and no state of the storefront says "delivered" at all
  expect(created.delivery).toStrictEqual({ state: 'NOT_OBSERVED' });
  expect(created.delivery.state).not.toBe('DELIVERED');
  expect(Schema.is(StorefrontInvitationDeliveryStateSchema)('DELIVERED')).toBe(false);
  yield* holdsNothing(chain, invitee, session);
  const staged = yield* chain.owner.proofsOf(invitationId);
  expect(staged).toHaveLength(1);
  expect(staged[0]).toMatchObject({ consumed: false, recipient_recorded: false, redeemed: false });
  // the committed, reference-only delivery message exists and names no secret
  const messages = yield* chain.owner.deliveriesOf(invitationId);
  expect(messages).toHaveLength(1);
  expect(messages[0]?.proofReference).toBe(staged[0]?.proof_reference);

  // the owner's protected release of that very message records the recipient and carries the proof
  const { claim, delivery, released } = yield* chain.releasedClaim(invitationId);
  // This line only echoes the address the test seeded into the release's own address fact (double D2); the evidence that
  // the release recorded the recipient is `recipient_recorded` below (the recipient digest) and the mismatch refusal.
  expect(Redacted.value(released.endpoint)).toBe(invitee.email);
  expect(claim.proofReference).toBe(delivery.proofReference);
  expect((yield* chain.owner.proofsOf(invitationId))[0]).toMatchObject({
    consumed: false,
    recipient_recorded: true,
    redeemed: false,
  });
  // releasing the same proof again is the original proof, never a new one
  const again = yield* chain.release(invitationId);
  expect(again.claim).toStrictEqual(claim);
  // a released proof is not a claim: nothing was granted
  yield* holdsNothing(chain, invitee, session);
  expect(yield* chain.owner.invitationOf(invitationId)).toMatchObject({ claimed_by: '', lifecycle: 'PENDING' });

  // another signed-in person holding the right proof is told only that the address differs, and redeems nothing
  yield* expectProblem(world, yield* chain.accept(stranger, invitationId, claim), 403, 'INVITATION_RECIPIENT_MISMATCH');
  expect((yield* chain.owner.proofsOf(invitationId))[0]).toMatchObject({ consumed: false, redeemed: false });
  yield* holdsNothing(chain, invitee, session);

  // the invitee accepts, once
  const intent = yield* uuid;
  const first = yield* chain.accept(session, invitationId, claim, intent);
  const accepted = yield* decodedAs(world, first, StorefrontInvitationAcceptanceResponseSchema);
  expect(accepted).toStrictEqual({
    counterpartyId: chain.company.counterpartyId,
    invitationId,
    permissions: expect.arrayContaining([...INVITED]),
    scope: 'COUNTERPARTY',
  });
  expect(accepted.permissions.toSorted()).toStrictEqual(INVITED);
  expect(first.headers.get('idempotent-replayed')).toBeNull();
  expect(first.text).not.toContain(claim.claimProof);
  yield* holdsExactlyTheInvited(chain, invitee, session);
  expect(yield* chain.owner.invitationOf(invitationId)).toMatchObject({
    claimed_by: invitee.principalId,
    lifecycle: 'CLAIMED',
  });
  const [consumed] = yield* chain.owner.proofsOf(invitationId);
  expect(consumed?.consumed).toBe(true);

  // replay: the same request answers the same, a new key answers the same acceptance, and nothing is granted twice
  const repeated = yield* chain.accept(session, invitationId, claim, intent);
  expect(yield* decodedAs(world, repeated, StorefrontInvitationAcceptanceResponseSchema)).toStrictEqual(accepted);
  expect(repeated.headers.get('idempotent-replayed')).toBe('true');
  const another = yield* chain.accept(session, invitationId, claim);
  expect(yield* decodedAs(world, another, StorefrontInvitationAcceptanceResponseSchema)).toStrictEqual(accepted);
  expect(yield* chain.owner.grantRowsOf(invitee.principalId)).toBe(INVITED.length);

  // one-time: the used secret opens nothing for anybody else, the right proof or not, and the owner releases no more
  yield* expectProblem(world, yield* chain.accept(stranger, invitationId, claim), 404, 'INVITATION_NOT_FOUND');
  yield* holdsNothing(chain, other, stranger);
  const after = yield* chain.release(invitationId);
  expect(after.released).toStrictEqual({ kind: 'REFUSED', reason: 'CLAIMED' });
  // the committed delivery reference carries no secret
  expect(yield* chain.owner.outboxMentions(claim.claimProof)).toBe(0);
});

/** A person with no portal role in the company at all accepts through the same chain (ADR-0034 amendment). */
const aNewcomerAcceptsTheChain = Effect.fn(function* aNewcomerAcceptsTheChain(
  chain: InvitationChain,
  newcomer: Person,
) {
  const { world } = chain;
  const [inviterSession] = chain.inviters;
  const session = yield* chain.signedIn(newcomer.email);
  yield* expectProblem(world, yield* session.call('me'), 403, 'PROFILE_ACCESS_DENIED');
  const { invitationId } = yield* chain.create({ address: newcomer.email, inviter: inviterSession });
  const { claim } = yield* chain.releasedClaim(invitationId);
  expect(claim).toBeDefined();
  const accepted = yield* decodedAs(
    world,
    yield* chain.accept(session, invitationId, claim),
    StorefrontInvitationAcceptanceResponseSchema,
  );
  expect(accepted.permissions.toSorted()).toStrictEqual(INVITED);
  yield* holdsExactlyTheInvited(chain, newcomer, session);
});

/**
 * Expiry: an invitation of a short lifetime is released while it lives; once the owner's clock passed its expiry the
 * acceptance is `422 INVITATION_EXPIRED`, nothing is granted and the owner releases no more.
 */
const refusesAnExpiredInvitation = Effect.fn(function* refusesAnExpiredInvitation(
  chain: InvitationChain,
  invitee: Person,
) {
  const { world } = chain;
  const [inviterSession] = chain.inviters;
  const session = yield* chain.signedIn(invitee.email);
  const { expiresAt, invitationId } = yield* chain.create({
    address: invitee.email,
    inviter: inviterSession,
    lifetime: '20 seconds',
  });
  const { claim, released } = yield* chain.releasedClaim(invitationId);
  expect(released.kind).toBe('RELEASED');
  yield* chain.untilPassed(expiresAt);
  yield* expectProblem(world, yield* chain.accept(session, invitationId, claim), 422, 'INVITATION_EXPIRED');
  yield* holdsNothing(chain, invitee, session);
  expect((yield* chain.owner.proofsOf(invitationId))[0]?.consumed).toBe(false);
  expect((yield* chain.release(invitationId)).released).toStrictEqual({ kind: 'REFUSED', reason: 'EXPIRED' });
});

/** Revocation before the claim: the invitation is the neutral `404`, nothing is granted, the owner releases no more. */
const refusesARevokedInvitation = Effect.fn(function* refusesARevokedInvitation(
  chain: InvitationChain,
  invitee: Person,
) {
  const { world } = chain;
  const [inviterSession] = chain.inviters;
  const session = yield* chain.signedIn(invitee.email);
  const { created, invitationId } = yield* chain.create({ address: invitee.email, inviter: inviterSession });
  const { claim } = yield* chain.releasedClaim(invitationId);
  yield* chain.revoke(inviterSession, { invitationId }, created.invitation.revision);
  expect(yield* chain.owner.invitationOf(invitationId)).toMatchObject({ lifecycle: 'REVOKED' });
  yield* expectProblem(world, yield* chain.accept(session, invitationId, claim), 404, 'INVITATION_NOT_FOUND');
  yield* holdsNothing(chain, invitee, session);
  expect((yield* chain.release(invitationId)).released).toStrictEqual({ kind: 'REFUSED', reason: 'REVOKED' });
});

/**
 * A resend rotates the proof: the owner supersedes the old one at the release and at the acceptance, and the new one is
 * the original of the new delivery.
 */
const rotatesTheProofOnResend = Effect.fn(function* rotatesTheProofOnResend(chain: InvitationChain, invitee: Person) {
  const { world } = chain;
  const [inviterSession] = chain.inviters;
  const session = yield* chain.signedIn(invitee.email);
  const { created, invitationId } = yield* chain.create({ address: invitee.email, inviter: inviterSession });
  expect(created.delivery).toStrictEqual({ state: 'NOT_OBSERVED' });
  const old = yield* chain.releasedClaim(invitationId);
  // the first message's outcome, as the owner's observer would record it (double D6: no Communications request exists)
  yield* chain.owner.recordOutcomeOfNewestProof(invitationId, 'SENT');
  const before = yield* chain.read(inviterSession, { invitationId });
  expect(before.delivery).toMatchObject({ state: 'PROVIDER_ACCEPTED' });
  expect(before.delivery.observedAt).toBeDefined();
  // the resend is a new message: its delivery is the new message's (nothing recorded yet), never the earlier one's
  const resent = yield* chain.resend(inviterSession, { invitationId }, created.invitation.revision);
  expect(resent.delivery).toStrictEqual({ state: 'NOT_OBSERVED' });
  expect((yield* chain.read(inviterSession, { invitationId })).delivery).toStrictEqual({ state: 'NOT_OBSERVED' });
  yield* chain.owner.recordOutcomeOfNewestProof(invitationId, 'FAILED');
  const after = yield* chain.read(inviterSession, { invitationId });
  expect(after.delivery).toMatchObject({ state: 'FAILED' });
  expect(after.delivery.state).not.toBe('DELIVERED');
  const messages = yield* chain.owner.deliveriesOf(invitationId);
  expect(messages).toHaveLength(2);
  const fresh = yield* chain.releasedClaim(invitationId);
  expect(fresh.claim.claimProof).not.toBe(old.claim.claimProof);
  expect(fresh.claim.proofReference).not.toBe(old.claim.proofReference);
  // the earlier delivery's proof is superseded at the release, and refused as unknown at the acceptance
  expect(yield* chain.owner.release(old.delivery)).toStrictEqual({ kind: 'REFUSED', reason: 'SUPERSEDED' });
  yield* expectProblem(world, yield* chain.accept(session, invitationId, old.claim), 404, 'INVITATION_NOT_FOUND');
  yield* holdsNothing(chain, invitee, session);
  const accepted = yield* decodedAs(
    world,
    yield* chain.accept(session, invitationId, fresh.claim),
    StorefrontInvitationAcceptanceResponseSchema,
  );
  expect(accepted.permissions.toSorted()).toStrictEqual(INVITED);
  yield* holdsExactlyTheInvited(chain, invitee, session);
});

/**
 * An address the provider no longer holds as verified has no usable portal session: the edge refuses the acceptance
 * before the owner is asked, the proof stays unspent and acceptance works once the address is verified again.
 */
const refusesAnUnverifiedAddress = Effect.fn(function* refusesAnUnverifiedAddress(
  chain: InvitationChain,
  invitee: Person,
) {
  const { world } = chain;
  const [inviterSession] = chain.inviters;
  const session = yield* chain.signedIn(invitee.email);
  const { invitationId } = yield* chain.create({ address: invitee.email, inviter: inviterSession });
  const { claim } = yield* chain.releasedClaim(invitationId);
  const sql = sqlOf(world.accessCase);
  yield* sql(`update commerce_auth."user" set email_verified = false where email = '${invitee.email}'`);
  yield* expectProblem(world, yield* chain.accept(session, invitationId, claim), 401, 'CUSTOMER_SESSION_EXPIRED');
  yield* holdsNothing(chain, invitee, session);
  expect((yield* chain.owner.proofsOf(invitationId))[0]).toMatchObject({ consumed: false, redeemed: false });
  yield* sql(`update commerce_auth."user" set email_verified = true where email = '${invitee.email}'`);
  const verified = yield* chain.signedIn(invitee.email);
  yield* decodedAs(
    world,
    yield* chain.accept(verified, invitationId, claim),
    StorefrontInvitationAcceptanceResponseSchema,
  );
  yield* holdsExactlyTheInvited(chain, invitee, verified);
});

/**
 * The grantor loses `counterparty.access.manage` after the proof was released: the owner refuses the acceptance, grants
 * nothing and leaves the proof unspent, and releases no more.
 */
const refusesWhenTheGrantorLostAuthority = Effect.fn(function* refusesWhenTheGrantorLostAuthority(
  chain: InvitationChain,
  invitee: Person,
) {
  const { world } = chain;
  const [, grantor] = chain.administrators;
  const [revokerSession, grantorSession] = chain.inviters;
  const session = yield* chain.signedIn(invitee.email);
  const { invitationId } = yield* chain.create({ address: invitee.email, inviter: grantorSession });
  const { claim, released } = yield* chain.releasedClaim(invitationId);
  expect(released.kind).toBe('RELEASED');
  // the other administrator revokes the grantor's administrative grant through the storefront API
  const access = `counterparties/${chain.company.counterpartyId}/access-grants`;
  const listed = yield* revokerSession.call(access);
  yield* expectStatus(world, listed, 200);
  const manage = Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontCounterpartyAccessListResponseSchema))(
    listed.text,
  ).grants.find(
    ({ permission, principalId }) => permission === 'counterparty.access.manage' && principalId === grantor.principalId,
  );
  expect(manage).toBeDefined();
  yield* expectStatus(
    world,
    yield* revokerSession.call(`${access}/${manage?.grantId ?? ''}`, { idempotencyKey: yield* uuid, method: 'DELETE' }),
    204,
  );
  // the owner's release already judges the grantor's Current authority: nothing more would be sent
  expect((yield* chain.release(invitationId)).released).toStrictEqual({ kind: 'REFUSED', reason: 'AUTHORITY_LOST' });
  const refused = yield* chain.accept(session, invitationId, claim);
  // the claim Action's own authorization refuses: the owner no longer finds the grantor's administrative authority
  yield* expectProblem(world, refused, 403, 'ACTION_PERMISSION_DENIED');
  yield* holdsNothing(chain, invitee, session);
  expect(yield* chain.owner.invitationOf(invitationId)).toMatchObject({ claimed_by: '', lifecycle: 'PENDING' });
  // the proof was redeemed for the invitee before the claim Action refused, and it was never consumed
  const [proof] = yield* chain.owner.proofsOf(invitationId);
  expect(proof?.consumed).toBe(false);
  expect(proof?.lifecycle).not.toBe('CONSUMED');
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'Counterparty invitation chain on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'create, release, accept and grant through the real owners; expiry, revocation, rotation, lost authority and an unverified address refuse',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* invitationChain() {
              const chain = yield* startInvitationChain(
                accessCase,
                {
                  makeAuthDatabase,
                  makeAuthenticationServiceDouble,
                  makeCompositionSnapshot,
                  makeExternalIdentityProviderDeployment,
                  makeGatewayIssuerLayer,
                  makeInstalledModuleCatalogLoader,
                  makeShellAuthenticationApiRuntime,
                },
                makeWorld,
              );
              const { ledger, scope } = chain;
              const invitee = yield* seedPortalCustomer(accessCase, scope);
              const other = yield* seedPortalCustomer(accessCase, scope);
              const expiring = yield* seedPortalCustomer(accessCase, scope);
              const revoked = yield* seedPortalCustomer(accessCase, scope);
              const rotated = yield* seedPortalCustomer(accessCase, scope);
              const unverified = yield* seedPortalCustomer(accessCase, scope);
              const abandoned = yield* seedPortalCustomer(accessCase, scope);
              const newcomer = yield* seedPortalIdentity(accessCase, scope);
              for (const person of [invitee, other, expiring, revoked, rotated, unverified, abandoned, newcomer]) {
                remember(ledger, 'personal value', person.email);
              }
              for (const administrator of chain.administrators) {
                remember(ledger, 'personal value', administrator.email);
              }
              yield* named('the chain', completesTheChain(chain, invitee, other));
              yield* named('newcomer', aNewcomerAcceptsTheChain(chain, newcomer));
              yield* named('revoked', refusesARevokedInvitation(chain, revoked));
              yield* named('rotation', rotatesTheProofOnResend(chain, rotated));
              yield* named('unverified', refusesAnUnverifiedAddress(chain, unverified));
              yield* named('expired', refusesAnExpiredInvitation(chain, expiring));
              // last: the grantor's authority is gone for good
              yield* named('grantor', refusesWhenTheGrantorLostAuthority(chain, abandoned));
              const logs = yield* logsOf(chain.world, chain.shellLog);
              keepsSecretsOutOfLogs(ledger, logs, [edge, registry, customerContext, partyRegistry, 'shell']);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
