import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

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
  INVITED_PERMISSIONS,
  named,
  startInvitationChain,
} from '../support/commerce-storefront-invitation-chain.ts';
import type { ChainSession, InvitationChain } from '../support/commerce-storefront-invitation-chain.ts';
import { seedPortalCustomer, sqlOf } from '../support/commerce-storefront-customer.ts';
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
import type { ShellInterceptor } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Recovery of a claim whose grants do not all commit (#1427 row ACT-06; #326 required scenarios "two grants succeed and a
 * third returns indeterminate" and "revoked while #338 has already committed some grants"; product owner, 9 December 2026).
 *
 * What the current owner allows (migration 20261105033911 `owner-final-access-state`, `access-persistence.ts`
 * `claimInvitation`): the claim and EVERY intended #300 grant commit in ONE owner transaction, so there is no committed
 * partial grant state to recover and nothing for a revocation to race with. These cases prove the strongest thing that
 * allows:
 *
 * - a claim that fails after its first grant was written leaves no grant row at all and the proof unspent, and the same
 *   invitation is then accepted by the same customer, under the same secret, with exactly the invited grants;
 * - a claim whose commit is indeterminate (the owner committed and its reply never reached the storefront) is answered
 *   `ACTION_COMMIT_UNCONFIRMED`, and the storefront's repeat under the same Idempotency-Key answers the original result
 *   with no second grant and no second claim.
 *
 * The injected fault is a database trigger that raises on the second grant row of the invitee, test support only.
 */

const INVITED = [...INVITED_PERMISSIONS].toSorted();

interface Person {
  readonly email: string;
  readonly principalId: string;
}

const claimInvocationsOf = (chain: InvitationChain, person: Person) =>
  chain.world.accessCase.admin
    .unsafe<{ readonly idempotency_key: string; readonly status: string }>(
      `select idempotency_key, status from core.action_invocations
       where principal_id = '${person.principalId}' and action_key like '%claim-counterparty-access-invitation'
       order by started_at`,
    )
    .pipe(Effect.orDie);

/**
 * Fails the transaction that writes a SECOND grant row of the person, so that the first one was written in it. The
 * trigger counts each time it fires in a sequence, which a rolled back transaction does not undo: that count is the proof
 * that the fault, and not any other 503, ended the claim.
 */
const failingTheSecondGrantOf = (chain: InvitationChain, person: Person) =>
  Effect.gen(function* installFault() {
    const sql = sqlOf(chain.world.accessCase);
    const name = `ontos_test_second_grant_${person.principalId.replaceAll('-', '')}`;
    const remove = sql(`drop function if exists public.${name}() cascade`).pipe(
      Effect.andThen(sql(`drop sequence if exists public.${name}_fired`)),
      Effect.orDie,
    );
    yield* Effect.addFinalizer(() => remove);
    yield* sql(`create sequence public.${name}_fired`);
    yield* sql(`create function public.${name}() returns trigger language plpgsql security definer as $$
      begin
        if exists (select 1 from commerce_customer_context.counterparty_commerce_access_grants
                   where tenant_id = new.tenant_id and principal_id = new.principal_id) then
          perform nextval('public.${name}_fired');
          raise exception 'FICTIONAL failure of the second grant';
        end if;
        return new;
      end $$`);
    yield* sql(
      `create trigger ${name} before insert on commerce_customer_context.counterparty_commerce_access_grants
       for each row when (new.principal_id = '${person.principalId}') execute function public.${name}()`,
    );
    const firedTimes = chain.world.accessCase.admin
      .unsafe<{ readonly fired: string }>(
        `select case when is_called then last_value else 0 end::text as fired from public.${name}_fired`,
      )
      .pipe(
        Effect.map(([row]) => Number(row?.fired)),
        Effect.orDie,
      );
    return { firedTimes, remove };
  });

/**
 * The claim fails after its first grant was written: no grant row stays, the proof stays unspent, the invitation stays
 * usable, and accepting again under the same secret grants exactly the invited permissions, once.
 */
const recoversAClaimThatFailedMidway = Effect.fn(function* recoversAClaimThatFailedMidway(
  chain: InvitationChain,
  invitee: Person,
) {
  const { world } = chain;
  const session: ChainSession = yield* chain.signedIn(invitee.email);
  const { invitationId } = yield* chain.create({ address: invitee.email, inviter: chain.inviters[0] });
  const { claim } = yield* chain.releasedClaim(invitationId);
  const key = yield* uuid;
  const fault = yield* failingTheSecondGrantOf(chain, invitee);
  const failed = yield* chain.accept(session, invitationId, claim, key);
  expect({ status: failed.status, text: failed.text }).toMatchObject({ status: 503 });
  // the injected trigger fired once, on the second grant row: any other 503 would leave the count at zero
  expect(yield* fault.firedTimes).toBe(1);
  // the first grant was written inside the failed transaction and is gone with it
  expect(yield* chain.owner.grantRowsOf(invitee.principalId)).toBe(0);
  expect(yield* chain.counterpartiesOf(session)).toStrictEqual([]);
  expect(yield* chain.owner.invitationOf(invitationId)).toMatchObject({ claimed_by: '', lifecycle: 'PENDING' });
  // the redeem phase committed on its own (the proof is VERIFIED to this principal) but the claim did not consume it
  expect((yield* chain.owner.proofsOf(invitationId))[0]).toMatchObject({
    claimant: invitee.principalId,
    consumed: false,
    lifecycle: 'VERIFIED',
  });
  // so the owner no longer releases a second copy of that proof, which is what keeps the secret single-use
  expect((yield* chain.release(invitationId)).claim).toBeUndefined();

  yield* fault.remove;
  // the storefront repeats the same request, under the same key, now that the owner can commit
  const recovered = yield* chain.accept(session, invitationId, claim, key);
  const accepted = yield* decodedAs(world, recovered, StorefrontInvitationAcceptanceResponseSchema);
  expect(accepted.permissions.toSorted()).toStrictEqual(INVITED);
  expect(yield* chain.owner.grantsOf(invitee.principalId)).toStrictEqual(INVITED);
  expect(yield* chain.owner.grantRowsOf(invitee.principalId)).toBe(INVITED.length);
  expect(yield* chain.owner.invitationOf(invitationId)).toMatchObject({
    claimed_by: invitee.principalId,
    lifecycle: 'CLAIMED',
  });
  expect((yield* chain.owner.proofsOf(invitationId))[0]?.consumed).toBe(true);
  // another repeat is the same acceptance: still two grants, never four
  const repeated = yield* chain.accept(session, invitationId, claim, key);
  expect(yield* decodedAs(world, repeated, StorefrontInvitationAcceptanceResponseSchema)).toStrictEqual(accepted);
  expect(yield* chain.owner.grantRowsOf(invitee.principalId)).toBe(INVITED.length);
});

/** The owner's own reply to the storefront is lost after the owner committed the claim: the outcome is indeterminate. */
const answersTheOriginalResultAfterALostReply = Effect.fn(function* answersTheOriginalResultAfterALostReply(
  chain: InvitationChain,
  invitee: Person,
) {
  const { world } = chain;
  const session: ChainSession = yield* chain.signedIn(invitee.email);
  const { invitationId } = yield* chain.create({ address: invitee.email, inviter: chain.inviters[0] });
  const { claim } = yield* chain.releasedClaim(invitationId);
  const key = yield* uuid;
  const forwarded: number[] = [];
  const loseTheReply: ShellInterceptor = (request, forward) =>
    request.pathname.endsWith('/counterparty-access-invitation-acceptance')
      ? forward.pipe(
          Effect.map((response) => {
            forwarded.push(response.status);
            return new Response(null, { status: 503 });
          }),
        )
      : forward;
  const unconfirmed = yield* Effect.scoped(
    world.intercept(loseTheReply).pipe(Effect.andThen(chain.accept(session, invitationId, claim, key))),
  );
  expect(forwarded).toStrictEqual([200]);
  yield* expectProblem(world, unconfirmed, 503, 'ACTION_COMMIT_UNCONFIRMED');
  // the owner had committed: the grants exist, the claim is consumed, once
  expect(yield* chain.owner.grantsOf(invitee.principalId)).toStrictEqual(INVITED);
  expect(yield* chain.owner.invitationOf(invitationId)).toMatchObject({ lifecycle: 'CLAIMED' });
  const committed = yield* claimInvocationsOf(chain, invitee);
  expect(committed).toStrictEqual([{ idempotency_key: key, status: 'succeeded' }]);

  // the repeat of the same request is answered from that commit under the original invocation: nothing runs twice
  const replayed = yield* chain.accept(session, invitationId, claim, key);
  const accepted = yield* decodedAs(world, replayed, StorefrontInvitationAcceptanceResponseSchema);
  expect(replayed.headers.get('idempotent-replayed')).toBe('true');
  expect(accepted.permissions.toSorted()).toStrictEqual(INVITED);
  expect(yield* chain.owner.grantRowsOf(invitee.principalId)).toBe(INVITED.length);
  expect(yield* claimInvocationsOf(chain, invitee)).toStrictEqual(committed);
  // another key is the same acceptance, not a second claim
  const other = yield* chain.accept(session, invitationId, claim);
  expect(yield* decodedAs(world, other, StorefrontInvitationAcceptanceResponseSchema)).toStrictEqual(accepted);
  expect(yield* chain.owner.grantRowsOf(invitee.principalId)).toBe(INVITED.length);
  expect(yield* claimInvocationsOf(chain, invitee)).toStrictEqual(committed);
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'Counterparty invitation claim recovery on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'a claim that fails after its first grant leaves nothing and recovers; a lost reply replays the original claim',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* claimRecovery() {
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
              const midway = yield* seedPortalCustomer(accessCase, chain.scope);
              const lost = yield* seedPortalCustomer(accessCase, chain.scope);
              for (const person of [midway, lost, ...chain.administrators]) {
                remember(chain.ledger, 'personal value', person.email);
              }
              yield* named('midway', recoversAClaimThatFailedMidway(chain, midway));
              yield* named('lost reply', answersTheOriginalResultAfterALostReply(chain, lost));
              const logs = yield* logsOf(chain.world, chain.shellLog);
              keepsSecretsOutOfLogs(chain.ledger, logs, [edge, registry, customerContext, partyRegistry, 'shell']);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
