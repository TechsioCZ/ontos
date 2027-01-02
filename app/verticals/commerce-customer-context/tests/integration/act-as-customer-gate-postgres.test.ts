import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Cause, Effect, Layer, Option, Result, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import {
  ActionPermissionCheckError,
  ActionPermissionDenied,
} from '../../../../packages/core-runtime/src/actions/errors.ts';
import { computeCanonicalValueHash } from '../../../../packages/core-runtime/src/actions/canonical-value-hash.ts';
import { CustomerImpersonationRejected } from '../../shared/actions/start-customer-impersonation.ts';
import {
  ActAsCustomerWorld,
  ActAsCustomerWorldLive,
  actAsCustomerKey,
  STAFF_BROWSER,
} from '../support/act-as-customer-world.spec.ts';

/*
 * The nine conditions of staff acting as a customer, over real PostgreSQL and SpiceDB in a database made for this file
 * alone: the real gate, the real start Action, the realm's own routes and the production writers of the grant.
 */

const nodeLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layerSecureRandom),
);
const isDenied = Schema.is(ActionPermissionDenied);
const isUnavailable = Schema.is(ActionPermissionCheckError);
const isRejected = Schema.is(CustomerImpersonationRejected);
const codeOf = (failure: { readonly _tag: string }) => (isRejected(failure) ? failure.code : failure._tag);

const tenantOf = ActAsCustomerWorld.pipe(Effect.flatMap(({ makeTenant }) => makeTenant()));
/** A Tenant whose shared account holds the right for shop A, signed in to the administration. */
const grantedTenant = Effect.gen(function* grantedTenant() {
  const tenant = yield* tenantOf;
  const { revoke } = yield* tenant.grant(tenant.staff, 'shop-a');
  const signedIn = yield* tenant.signIn();
  return { ...tenant, revoke, signedIn };
});
const openSession = Effect.gen(function* openSession() {
  const tenant = yield* grantedTenant;
  const { code } = yield* tenant.start({}, tenant.signedIn);
  const opened = yield* tenant.redeem(code);
  expect(opened.status).toBe(200);
  expect(yield* tenant.read(opened.cookie)).toEqual({ said: 'authenticated', status: 200 });
  return { ...tenant, code, cookie: opened.cookie };
});

it.layer(ActAsCustomerWorldLive.pipe(Layer.provideMerge(nodeLayer)), {
  excludeTestServices: true,
  timeout: '240 seconds',
})((suite) => {
  suite.effect('1, 4: only the one granted account starts, in the one granted shop, and taking it away ends it', () =>
    Effect.gen(function* ownRight() {
      const tenant = yield* tenantOf;
      const signedIn = yield* tenant.signIn();
      const attempt = (as: string, shop = 'shop-a') => Effect.result(tenant.start({ as, shop }, signedIn));
      // Before the grant nobody may: not the owner, who holds the whole catalog in "Plný přístup", nor an administrator.
      for (const person of [tenant.owner, tenant.companyAdmin, tenant.staff]) {
        const refused = yield* attempt(person);
        assert(Result.isFailure(refused));
        expect(isDenied(refused.failure)).toBe(true);
      }
      const { revoke } = yield* tenant.grant(tenant.staff, 'shop-a');
      expect(Result.isSuccess(yield* attempt(tenant.staff))).toBe(true);
      for (const [person, shop] of [
        [tenant.staff, 'shop-b'],
        [tenant.owner, 'shop-a'],
        [tenant.companyAdmin, 'shop-a'],
      ] as const) {
        const refused = yield* attempt(person, shop);
        assert(Result.isFailure(refused));
        expect(isDenied(refused.failure)).toBe(true);
      }
      yield* revoke;
      const after = yield* attempt(tenant.staff);
      assert(Result.isFailure(after));
      expect(isDenied(after.failure)).toBe(true);
    }),
  );

  suite.effect('2: a silent SpiceDB refuses the start, the code and the session, and ends nothing', () =>
    Effect.gen(function* silentEngine() {
      const tenant = yield* openSession;
      const before = (yield* tenant.records).length;
      const start = yield* Effect.result(tenant.start({ engine: 'silent' }, tenant.signedIn));
      assert(Result.isFailure(start));
      expect(isUnavailable(start.failure)).toBe(true);
      expect(yield* tenant.records).toHaveLength(before);

      const { code } = yield* tenant.start({}, tenant.signedIn);
      expect((yield* tenant.redeem(code, { engine: 'silent' })).status).toBe(503);
      expect((yield* tenant.read(tenant.cookie, { engine: 'silent' })).status).toBe(503);
      expect((yield* tenant.audit).filter(({ refusal_code: why }) => why === 'standing_unavailable')).toHaveLength(2);
      // An outage is no revocation: both work once the engine answers again.
      expect((yield* tenant.read(tenant.cookie)).status).toBe(200);
      expect((yield* tenant.redeem(code)).status).toBe(200);
    }),
  );

  suite.effect('2: a right taken away between the start and the redemption leaves a dead code', () =>
    Effect.gen(function* revokedBeforeRedemption() {
      const tenant = yield* grantedTenant;
      const { code } = yield* tenant.start({}, tenant.signedIn);
      yield* tenant.revoke;
      expect((yield* tenant.redeem(code)).status).toBe(401);
      expect(yield* tenant.records).toMatchObject([{ end_reason: 'REVOKED', live_sessions: 0 }]);
    }),
  );

  suite.effect(
    '3: a foreign, unknown or staff target answers the same, and another shop knows no code and no cookie',
    () =>
      Effect.gen(function* shopAndCustomer() {
        const tenant = yield* grantedTenant;
        for (const customer of [
          tenant.foreignCustomer,
          '00000000-0000-4000-8000-00000000dead',
          tenant.owner,
          tenant.shoppingEmployee,
          tenant.staff,
        ]) {
          const refused = yield* Effect.result(tenant.start({ customer }, tenant.signedIn));
          assert(Result.isFailure(refused));
          expect(codeOf(refused.failure)).toBe('customer_impersonation_account_ineligible');
        }
        const { code } = yield* tenant.start({}, tenant.signedIn);
        const elsewhere = ['shop-b', 'other-company', 'other-tenant', 'none'];
        for (const shop of elsewhere) {
          expect(yield* tenant.redeem(code, { shop })).toEqual(yield* tenant.redeem('x'.repeat(43), { shop }));
        }
        const { cookie, status } = yield* tenant.redeem(code);
        expect(status).toBe(200);
        for (const shop of elsewhere) {
          expect(yield* tenant.read(cookie, { shop })).toEqual({ said: 'session_expired', status: 401 });
        }
        // The verifier of Core is told only the Tenant, and knows the session in no other one.
        const sessionId = (yield* tenant.records).at(-1)?.session_id ?? '';
        expect(Option.isSome(yield* tenant.verify(sessionId, tenant.tenantId))).toBe(true);
        expect(Option.isNone(yield* tenant.verify(sessionId, tenant.otherCompany))).toBe(true);
        expect((yield* tenant.read(cookie)).status).toBe(200);
      }),
  );

  suite.effect('5: each thing the right rests on ends the running session at the next request, for good', () =>
    Effect.gen(function* revocation() {
      type Open = Effect.Success<typeof openSession>;
      const endings: readonly {
        readonly happen: (tenant: Open) => Effect.Effect<void>;
        readonly reason: string;
        readonly switchedTo?: string;
      }[] = [
        { happen: ({ revoke }) => revoke.pipe(Effect.orDie, Effect.asVoid), reason: 'REVOKED' },
        {
          happen: ({ run, signedIn }) => run(`delete from auth.session where id = '${signedIn}'`),
          reason: 'STAFF_SESSION_ENDED',
        },
        {
          happen: ({ run, staffUser }) =>
            run(`update auth.account set password = 'hash-2' where user_id = '${staffUser}'`),
          reason: 'STAFF_CREDENTIAL_CHANGED',
        },
        {
          happen: ({ run, staff }) =>
            run(`update core.principal_company_memberships set status = 'disabled' where principal_id = '${staff}'`),
          reason: 'STAFF_DISABLED',
        },
        { happen: () => Effect.void, reason: 'SWITCHED_OFF', switchedTo: 'false' },
      ];
      for (const { happen, reason, switchedTo } of endings) {
        const tenant = yield* openSession;
        yield* happen(tenant);
        const next = yield* tenant.read(tenant.cookie, switchedTo === undefined ? {} : { switchedTo });
        expect([reason, next.status]).toEqual([reason, 401]);
        expect(yield* tenant.records).toMatchObject([{ end_reason: reason, live_sessions: 0 }]);
        // For good: nothing of it is left to come back to, the switch turned on again included.
        expect(yield* tenant.read(tenant.cookie)).toEqual({ said: 'anonymous', status: 200 });
      }
    }),
  );

  suite.effect('5: a process that boots switched off ends every open session, and switching on revives none', () =>
    Effect.gen(function* bootedOff() {
      const tenant = yield* openSession;
      const { store } = yield* ActAsCustomerWorld;
      expect(yield* store.endAll('SWITCHED_OFF')).toBeGreaterThan(0);
      expect(yield* tenant.read(tenant.cookie)).toEqual({ said: 'anonymous', status: 200 });
      expect((yield* tenant.audit).at(-1)).toMatchObject({ event: 'ended', refusal_code: 'SWITCHED_OFF' });
    }),
  );

  suite.effect(
    '6: a code opens once, in its time, only after its start was recorded; the session is never renewed',
    () =>
      Effect.gen(function* limits() {
        const tenant = yield* openSession;
        expect((yield* tenant.redeem(tenant.code)).status).toBe(401);
        expect((yield* tenant.ask('/refresh', { body: {}, cookie: tenant.cookie })).status).toBe(401);

        const unarmed = yield* tenant.start({ unarmed: true }, tenant.signedIn);
        expect((yield* tenant.redeem(unarmed.code)).status).toBe(401);

        const late = yield* tenant.start({}, tenant.signedIn);
        yield* tenant.admin.unsafe(
          `update commerce_auth.staff_impersonation set handoff_expires_at = now() - interval '1 second' where impersonation_id = '${late.impersonationId}'`,
        );
        expect((yield* tenant.redeem(late.code)).status).toBe(401);

        const [{ seconds } = { seconds: 0 }] = yield* tenant.admin.unsafe<{ readonly seconds: number }>(
          `select extract(epoch from expires_at - started_at)::int as seconds from commerce_auth.staff_impersonation where tenant_id = '${tenant.tenantId}' limit 1`,
        );
        expect(seconds).toBe(30 * 60);
        yield* tenant.admin.unsafe(
          `update commerce_auth.staff_impersonation set expires_at = now() - interval '1 second' where tenant_id = '${tenant.tenantId}'`,
        );
        expect((yield* tenant.read(tenant.cookie)).status).toBe(401);
      }),
  );

  suite.effect('7: start, redemption, read, change, refusal and end each leave a row that names everyone', () =>
    Effect.gen(function* audited() {
      const tenant = yield* openSession;
      yield* tenant.read(tenant.cookie, { operation: 'order.place' });
      yield* tenant.read(tenant.cookie, { operation: 'consent.update' });
      yield* tenant.redeem(tenant.code);
      yield* Effect.result(
        tenant.start({ customer: tenant.foreignCustomer, reason: 'Cizí zákazník' }, tenant.signedIn),
      );
      expect((yield* tenant.ask('/sign-out', { body: {}, cookie: tenant.cookie })).status).toBe(200);

      const rows = yield* tenant.audit;
      const everyone = {
        company: tenant.akros,
        customer: tenant.customer,
        device_id: computeCanonicalValueHash(STAFF_BROWSER['ontos-shopper-device']),
        ip: '203.0.113.7',
        reason: 'Ověření cen',
        shop: 'shop-a',
        staff: tenant.staff,
        staff_session_ref: `better-auth-session:${tenant.signedIn}`,
        user_agent: STAFF_BROWSER['ontos-shopper-agent'],
      };
      const admin = { ip: '203.0.113.9', user_agent: 'Mozilla/5.0 (admin) Chrome/140' };
      const shopA = rows.filter(({ shop }) => shop === 'shop-a');
      expect(shopA).toEqual([
        { ...everyone, ...admin, event: 'started', operation: 'staff-impersonation', refusal_code: null },
        { ...everyone, event: 'opened', operation: 'staff-impersonation', refusal_code: null },
        { ...everyone, event: 'read', operation: 'me.read', refusal_code: null },
        { ...everyone, event: 'write', operation: 'order.place', refusal_code: null },
        { ...everyone, event: 'refused', operation: 'consent.update', refusal_code: 'operation_not_allowed' },
        // A used code names nobody it can prove: the shop is known, the rest is null, and the code is nowhere.
        {
          ...everyone,
          customer: null,
          event: 'refused',
          operation: 'redeem-code',
          reason: null,
          refusal_code: 'code_unknown',
          staff: null,
          staff_session_ref: null,
        },
        {
          ...everyone,
          ...admin,
          customer: tenant.foreignCustomer,
          event: 'refused',
          operation: 'start',
          reason: 'Cizí zákazník',
          refusal_code: 'customer_impersonation_account_ineligible',
        },
        { ...everyone, event: 'ended', operation: 'staff-impersonation', refusal_code: null },
      ]);
      expect(JSON.stringify(rows)).not.toContain(tenant.code);
      const short = yield* Effect.result(tenant.start({ reason: 'x' }, tenant.signedIn));
      expect(Result.isFailure(short)).toBe(true);
    }),
  );

  suite.effect(
    '7: the login the realm runs as adds to the trail and reads it, and can change or remove nothing of it',
    () =>
      Effect.gen(function* appendOnly() {
        const tenant = yield* openSession;
        const { runtime } = yield* ActAsCustomerWorld;
        const before = yield* tenant.audit;
        expect(before.length).toBeGreaterThan(0);
        const trail = 'commerce_auth.portal_auth_audit_event';
        expect(yield* runtime.unsafe(`select 1 from ${trail} where tenant_id = '${tenant.tenantId}'`)).toHaveLength(
          before.length,
        );
        for (const statement of [
          `update ${trail} set reason = 'jiný' where tenant_id = '${tenant.tenantId}'`,
          `update ${trail} set acting_staff_principal_id = null`,
          `delete from ${trail} where tenant_id = '${tenant.tenantId}'`,
          `truncate ${trail}`,
        ]) {
          const refused = yield* Effect.result(runtime.unsafe(statement));
          assert(Result.isFailure(refused));
          expect(Cause.pretty(Cause.fail(refused.failure))).toContain('permission denied');
        }
        expect(yield* tenant.audit).toEqual(before);
      }),
  );

  suite.effect('7: the record of a change in Core and the one of the realm join to exactly one pair', () =>
    Effect.gen(function* joined() {
      const tenant = yield* openSession;
      const operation = 'retail-address-book.add';
      // Twice, so that a join by anything wider than the request would answer more than one pair.
      const acting = { cookie: tenant.cookie, operation };
      const requests = [yield* tenant.changeAddress(acting), yield* tenant.changeAddress(acting)];
      // The customer's own change, outside any staff session.
      yield* tenant.changeAddress();
      const pairs = yield* tenant.joinedChanges;
      expect(pairs).toHaveLength(2);
      expect(new Set(pairs.map(({ invocation }) => invocation)).size).toBe(2);
      for (const [index, correlation] of requests.entries()) {
        expect(pairs.filter((pair) => pair['correlation'] === correlation)).toEqual([pairs[index]]);
        expect(pairs[index]).toMatchObject({
          action: 'commerce.customer-context.add-saved-address',
          core_principal: tenant.customer,
          customer: tenant.customer,
          operation,
          staff: tenant.staff,
          staff_session_ref: `better-auth-session:${tenant.signedIn}`,
        });
      }
      // A change whose request could not be found again is not admitted; a read needs no such thing.
      expect(yield* tenant.read(tenant.cookie, { correlation: 'none', operation })).toEqual({
        said: 'staff_session_refused',
        status: 403,
      });
      expect((yield* tenant.audit).at(-1)).toMatchObject({ event: 'refused', refusal_code: 'correlation_missing' });
      expect((yield* tenant.read(tenant.cookie, { correlation: 'none' })).status).toBe(200);
    }),
  );

  suite.effect('8: what only the customer does is refused on record, a request without a named operation too', () =>
    Effect.gen(function* mustNot() {
      const tenant = yield* openSession;
      const forbidden = [
        'consent.update',
        'password.change',
        'payment.start',
        'order.change-payment',
        'invitation-acceptance.accept',
        'counterparty-invitation.create',
        'counterparty-access-change.grant',
        'account.delete',
        'email.change',
        'profile.update',
      ];
      for (const operation of forbidden) {
        expect([operation, yield* tenant.read(tenant.cookie, { operation })]).toEqual([
          operation,
          { said: 'staff_session_refused', status: 403 },
        ]);
      }
      const unnamed = yield* tenant.ask('/get-session', { cookie: tenant.cookie });
      expect(unnamed.status).toBe(403);
      const refused = (yield* tenant.audit).filter(({ event }) => event === 'refused');
      expect(refused.map(({ operation }) => operation)).toEqual([...forbidden, 'unnamed']);
      expect(refused.every(({ customer, staff }) => staff === tenant.staff && customer === tenant.customer)).toBe(true);
      // The session itself stands: only those operations are not for staff.
      expect((yield* tenant.read(tenant.cookie)).status).toBe(200);
    }),
  );

  suite.effect('9: an API key, a connected app and a support impersonation start nothing with the right in hand', () =>
    Effect.gen(function* allPaths() {
      const tenant = yield* grantedTenant;
      for (const via of [
        { authContextRef: 'better-auth-api-key:key-1', authMethod: 'api_key' },
        { authMethod: 'support_impersonation', impersonatedByPrincipalId: tenant.owner },
        { authContextRef: 'session-of-something-else' },
        // An application connected by the very person who holds the right.
        {
          authContextRef: `oauth-grant:${tenant.owner}`,
          authMethod: 'oauth_connection',
          connection: {
            clientId: 'https://agent.example.test/client',
            clientName: 'Agent',
            grantId: tenant.owner,
            modules: 'all',
            writePolicy: 'direct',
          },
        },
      ] as const) {
        const refused = yield* Effect.result(tenant.start({ via }, tenant.signedIn));
        assert(Result.isFailure(refused));
        expect(codeOf(refused.failure)).toBe('customer_impersonation_staff_session_required');
      }
      const off = yield* Effect.result(tenant.start({ switchedTo: 'false' }, tenant.signedIn));
      assert(Result.isFailure(off));
      expect(codeOf(off.failure)).toBe('customer_impersonation_disabled');
      expect(yield* tenant.records).toEqual([]);
      expect(actAsCustomerKey).not.toContain('impersonate');
    }),
  );
});
