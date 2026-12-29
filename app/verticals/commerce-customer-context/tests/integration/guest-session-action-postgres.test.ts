import { randomUUID } from 'node:crypto';

import {
  ActionAlreadyCommitted,
  ActionRequestHashConflict,
  ActionTrustedContextValidationError,
  makeActiveApplicationCompositionService,
  runAction,
} from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Context, Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';

import { IssueGuestSessionRejected } from '../../shared/actions/issue-guest-session.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { issueGuestSessionAction } from '../../src/actions/issue-guest-session.action.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { makeVerifiedGatewayPrincipals } from '../support/verified-gateway-principal.ts';

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const lifetime = ConfigProvider.fromUnknown({ ONTOS_GUEST_SESSION_LIFETIME: '1 hour' });
const STOREFRONT = 'guest-shop';

/**
 * #1931 through the real Action runtime: the principal is a redeemed signed Gateway assertion that carries the trusted
 * Storefront (the only way the runtime accepts one), and the Action runs in its own Core transaction on PostgreSQL.
 */
it.layer(platform, { excludeTestServices: true })((suite) => {
  suite.effect(
    'issues, verifies, replaces and replays a Guest session through the Action runtime without inventing a Principal',
    () =>
      Effect.gen(function* guestSessionThroughActionRuntime() {
        const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, []);
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'implementation-1197-profile-ico',
        });
        const adminContext = yield* Layer.build(
          PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
            Layer.provideMerge(Reactivity.layer),
          ),
        );
        const admin = Context.get(adminContext, PgClient.PgClient);
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionExecutor: 'manager-only',
            actionKeys: [issueGuestSessionAction.descriptor.actionKey],
            adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
            allowedAudiences: ['commerce-customer-context'],
            applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: snapshot.composition.revision,
            expectedDeployment: ultramodernApiMarker,
            moduleKeys: ['commerce.customer-context'],
            ownerRegistration: commerceCustomerContextRegistration,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
          }),
          (resource) => resource.close().pipe(Effect.orDie),
        );
        const context = yield* Layer.build(fixture.layer);
        const redeem = yield* makeVerifiedGatewayPrincipals({
          runtimeConnectionString: isolated.connections.runtime.connectionString,
          snapshot,
        });
        const actor = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
        const shop = yield* redeem({ ...actor, trustedStorefrontId: STOREFRONT });
        const otherShop = yield* redeem({ ...actor, trustedStorefrontId: 'other-shop' });
        const noShop = yield* redeem(actor);
        const call = (
          principal: typeof shop,
          payload: { readonly presentedGuestSessionRef?: string },
          idempotencyKey = randomUUID(),
          savedReply?: 'answer',
        ) =>
          runAction({
            payload,
            principal,
            registration: issueGuestSessionAction,
            savedReply,
            transport: { correlationId: randomUUID(), idempotencyKey, targetModuleKey: 'commerce.customer-context' },
          }).pipe(Effect.provideContext(context), Effect.provideService(ConfigProvider.ConfigProvider, lifetime));
        const sessionRows = () =>
          admin<{ actor: string; id: string; revision: number; revoked_at: string | null; storefront: string }>`
            select guest_session_id::text as id, current_revision as revision, revoked_at::text as revoked_at,
                   actor_principal_id::text as actor, storefront_app_id as storefront
            from commerce_customer_context.guest_sessions order by issued_at`;
        const principalCount = () =>
          admin<{ n: number }>`select (select count(*) from core.principals)::integer as n`.pipe(
            Effect.map(([row]) => row?.n),
          );
        const principalsBefore = yield* principalCount();
        // Neither an account nor a Profile, a binding or a permission grant of any kind is created for a Guest.
        const identityRows = () =>
          admin<{ n: number; table_name: string }>`
            select 'customer_profiles' as table_name, count(*)::integer as n from commerce_customer_context.customer_profiles
            union all select 'retail_customer_profiles', count(*)::integer from commerce_customer_context.retail_customer_profiles
            union all select 'counterparty_purchasing_profiles', count(*)::integer from commerce_customer_context.counterparty_purchasing_profiles
            union all select 'retail_portal_profile_bindings', count(*)::integer from commerce_customer_context.retail_portal_profile_bindings
            union all select 'retail_portal_permission_grant_transitions', count(*)::integer from commerce_customer_context.retail_portal_permission_grant_transitions
            union all select 'counterparty_commerce_access_grants', count(*)::integer from commerce_customer_context.counterparty_commerce_access_grants
            union all select 'principal_auth_bindings', count(*)::integer from core.principal_auth_bindings
            union all select 'access_grant_incarnations', count(*)::integer from core.access_grant_incarnations
            union all select 'access_mandate_grants', count(*)::integer from core.access_mandate_grants
            order by table_name`;
        const identityRowsBefore = yield* identityRows();
        expect(identityRowsBefore).toHaveLength(9);

        // A plain (unredeemed) principal that claims a trusted Storefront is refused by the runtime: no weaker path.
        const forged = yield* runAction({
          payload: {},
          principal: { ...actor, trustedStorefrontId: STOREFRONT },
          registration: issueGuestSessionAction,
          transport: {
            correlationId: randomUUID(),
            idempotencyKey: randomUUID(),
            targetModuleKey: 'commerce.customer-context',
          },
        }).pipe(
          Effect.provideContext(context),
          Effect.provideService(ConfigProvider.ConfigProvider, lifetime),
          Effect.flip,
        );
        expect(Schema.is(ActionTrustedContextValidationError)(forged)).toBe(true);
        expect(yield* sessionRows()).toHaveLength(0);

        // A redeemed principal without a trusted Storefront cannot ask for a Guest session.
        const noStorefront = yield* call(noShop, {}).pipe(Effect.flip);
        expect(Schema.is(IssueGuestSessionRejected)(noStorefront)).toBe(true);
        expect(noStorefront).toMatchObject({ code: 'GUEST_SESSION_NOT_PERMITTED', retryable: false });
        expect(yield* sessionRows()).toHaveLength(0);

        // First call: nothing presented, one session is issued for the trusted Storefront.
        const firstKey = randomUUID();
        const first = yield* call(shop, {}, firstKey);
        expect(first).toMatchObject({ continuity: 'ISSUED', revision: 1 });
        expect(first.guestSessionRef.startsWith('ccc:guest-session:')).toBe(true);
        const afterFirst = yield* sessionRows();
        expect(afterFirst).toHaveLength(1);
        expect(afterFirst[0]).toMatchObject({ revision: 1, revoked_at: null, storefront: STOREFRONT });
        // The record is attributed to the calling Principal, and no Principal was invented for the Guest.
        expect(afterFirst[0]?.actor).toBe(actor.principalId);
        expect(yield* principalCount()).toBe(principalsBefore);
        expect(JSON.stringify(first)).not.toContain(actor.principalId);

        // Replay of the same invocation: an in-process caller is stopped by ActionAlreadyCommitted, a transport that asks
        // for the saved reply gets the original answer, and neither records a second session.
        const stopped = yield* call(shop, {}, firstKey).pipe(Effect.flip);
        expect(Schema.is(ActionAlreadyCommitted)(stopped)).toBe(true);
        const replay = yield* call(shop, {}, firstKey, 'answer');
        expect(replay).toStrictEqual(first);
        expect(yield* sessionRows()).toHaveLength(1);
        // The same key with another payload is a conflict, never a second issue.
        const conflict = yield* call(shop, { presentedGuestSessionRef: first.guestSessionRef }, firstKey).pipe(
          Effect.flip,
        );
        expect(Schema.is(ActionRequestHashConflict)(conflict)).toBe(true);
        expect(yield* sessionRows()).toHaveLength(1);

        // Presenting the Current session verifies it: the same reference, nothing new recorded.
        const verified = yield* call(shop, { presentedGuestSessionRef: first.guestSessionRef });
        expect(verified).toStrictEqual({ ...first, continuity: 'VERIFIED' });
        expect(yield* sessionRows()).toHaveLength(1);

        // A session of another Storefront, and an unknown one, are not continuity: a new session replaces them.
        const foreign = yield* call(otherShop, { presentedGuestSessionRef: first.guestSessionRef });
        expect(foreign.continuity).toBe('REPLACED_NOT_CURRENT');
        expect(foreign.guestSessionRef).not.toBe(first.guestSessionRef);
        const unknown = yield* call(shop, { presentedGuestSessionRef: `ccc:guest-session:${randomUUID()}` });
        expect(unknown.continuity).toBe('REPLACED_NOT_CURRENT');
        expect(yield* sessionRows()).toHaveLength(3);

        // A revoked session is replaced, never revived.
        yield* admin`update commerce_customer_context.guest_sessions set revoked_at = now(), current_revision = 2
                     where guest_session_id = ${first.guestSessionRef.replace('ccc:guest-session:', '')}::uuid`;
        const replaced = yield* call(shop, { presentedGuestSessionRef: first.guestSessionRef });
        expect(replaced.continuity).toBe('REPLACED_NOT_CURRENT');
        expect(replaced.guestSessionRef).not.toBe(first.guestSessionRef);
        const afterReplace = yield* sessionRows();
        expect(afterReplace).toHaveLength(4);
        expect(afterReplace.find(({ id }) => first.guestSessionRef.endsWith(id))?.revoked_at).not.toBeNull();

        // An unreadable owner record fails the Action and issues nothing (a real PostgreSQL routine failure).
        yield* admin`do $$ declare f regprocedure; begin
          for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                   where n.nspname = 'commerce_customer_context' and p.proname = 'read_guest_session' loop
            execute 'alter function ' || f || ' rename to read_guest_session_unreadable';
          end loop; end $$`;
        const unreadable = yield* call(shop, { presentedGuestSessionRef: replaced.guestSessionRef }).pipe(Effect.flip);
        expect(Schema.is(IssueGuestSessionRejected)(unreadable)).toBe(true);
        expect(unreadable).toMatchObject({
          code: 'GUEST_SESSION_UNAVAILABLE',
          retryable: true,
        });
        const unreadableFirst = yield* call(shop, {}).pipe(Effect.exit);
        expect(Exit.isSuccess(unreadableFirst)).toBe(true);
        yield* admin`do $$ declare f regprocedure; begin
          for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                   where n.nspname = 'commerce_customer_context' and p.proname = 'read_guest_session_unreadable' loop
            execute 'alter function ' || f || ' rename to read_guest_session';
          end loop; end $$`;
        // Only the call that presented nothing could skip the read; the presented one issued nothing.
        expect(yield* sessionRows()).toHaveLength(5);
        const stillCurrent = yield* call(shop, { presentedGuestSessionRef: replaced.guestSessionRef });
        expect(stillCurrent.continuity).toBe('VERIFIED');
        expect(yield* principalCount()).toBe(principalsBefore);

        // One visitor's second visit presents its own session and keeps it while it is Current; once its lifetime has
        // ended it is replaced, whatever any Cart's inactivity says.
        const secondVisit = yield* call(shop, { presentedGuestSessionRef: stillCurrent.guestSessionRef });
        expect(secondVisit).toStrictEqual({ ...stillCurrent, continuity: 'VERIFIED' });
        // Two visitors reach the owner through one Storefront actor and so share every external key of it. A visitor
        // that presents nothing is a new visitor: it is issued its own session and never receives another visitor's,
        // whatever the Current session of the first one is.
        const rowsBeforeSecondVisitor = (yield* sessionRows()).length;
        const sharedKey = randomUUID();
        const visitorA = yield* call(shop, {}, sharedKey);
        expect(visitorA.continuity).toBe('ISSUED');
        const visitorB = yield* call(shop, {}, randomUUID());
        expect(visitorB.continuity).toBe('ISSUED');
        expect(visitorB.guestSessionRef).not.toBe(visitorA.guestSessionRef);
        expect(visitorB.guestSessionRef).not.toBe(stillCurrent.guestSessionRef);
        expect(yield* sessionRows()).toHaveLength(rowsBeforeSecondVisitor + 2);
        // A second visitor that uses the first visitor's key is stopped by the Action idempotency, not handed the
        // first visitor's session.
        const sameKey = yield* call(shop, {}, sharedKey).pipe(Effect.flip);
        expect(Schema.is(ActionAlreadyCommitted)(sameKey)).toBe(true);
        expect(yield* sessionRows()).toHaveLength(rowsBeforeSecondVisitor + 2);
        yield* admin`update commerce_customer_context.guest_sessions
                     set issued_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
                     where guest_session_id = ${stillCurrent.guestSessionRef.replace('ccc:guest-session:', '')}::uuid`;
        const expired = yield* call(shop, { presentedGuestSessionRef: stillCurrent.guestSessionRef });
        expect(expired.continuity).toBe('REPLACED_NOT_CURRENT');
        expect(expired.guestSessionRef).not.toBe(stillCurrent.guestSessionRef);
        expect(yield* principalCount()).toBe(principalsBefore);
        expect(yield* identityRows()).toEqual(identityRowsBefore);
      }),
    { timeout: 300_000 },
  );
});
