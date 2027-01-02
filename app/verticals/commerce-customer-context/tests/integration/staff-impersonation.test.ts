import { HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { CUSTOMER_OPERATION_HEADER } from '@app/commerce-customer-context-contracts/portal-session';
import { eq } from 'drizzle-orm';
import { Config, ConfigProvider, Context, DateTime, Effect, Layer, Option, Redacted } from 'effect';
import type { Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { acquireOutlivingCleanup } from '../../../../packages/core-runtime/tests/support/database.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { makeCommercePortalAuth } from '../../api/portal-auth/provider/auth.ts';
import { CommercePortalAuthConfig } from '../../api/portal-auth/provider/config-service.ts';
import { parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import { CommercePortalAuthRecoveryRateLimitService } from '../../api/portal-auth/rate-limit-service.ts';
import { CommercePortalAuthService } from '../../api/portal-auth/session/auth-service.ts';
import { portalAuthSessionStandaloneApiLive } from '../../api/portal-auth/session/http.ts';
import {
  CommercePortalAuthSessionLifecycle,
  makeCommercePortalAuthSessionLifecycle,
} from '../../api/portal-auth/session/lifecycle.ts';
import { makeCommercePortalAuthSessionProvider } from '../../api/portal-auth/session/provider.ts';
import { CommercePortalAuthSessionApi } from '../../shared/portal-auth/session-api.ts';
import { StaffServingShop } from '../../api/portal-auth/session/staff-serving-shop-service.ts';
import { portalAuthAuditEvent } from '../../src/portal-auth/audit/audit-tables.ts';
import { CommercePortalAuthAudit, makeCommercePortalAuthAuditRecorder } from '../../src/portal-auth/audit/audit.ts';
import { StaffImpersonations } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import { staffImpersonationEnabled } from '../../src/portal-auth/impersonation/staff-impersonation-switch.ts';
import { makeStaffImpersonationStore } from '../../src/portal-auth/impersonation/staff-impersonation-store.ts';
import { endSwitchedOffStaffSessions } from '../../src/portal-auth/impersonation/staff-impersonation-off.ts';
import { staffImpersonation } from '../../src/portal-auth/impersonation/staff-impersonation-tables.ts';
import { StaffStanding } from '../../src/portal-auth/impersonation/staff-standing-service.ts';
import { makeCommercePortalAuthDatabase } from '../../src/portal-auth/persistence/portal-auth-database.ts';
import { makeCommercePortalAuthSessionStore } from '../../src/portal-auth/persistence/portal-auth-session-store.ts';
import { session, user } from '../../src/portal-auth/persistence/portal-auth-tables.ts';
import { removePortalAuthAuditRows } from '../support/portal-auth-audit-cleanup.spec.ts';

/*
 * A staff member acting as a customer, over the real realm database, session provider and session routes: one code opens
 * one session, which names both people on every row, is never renewed and leaves the customer's own session alone. The
 * right, the shop's own proof and what ends a session are proven over real access in `act-as-customer-gate-postgres`.
 */

const ORIGIN = 'http://localhost:3020';
const requestContextWith = (enabled: string) =>
  Context.makeUnsafe<unknown>(
    new Map([
      [ConfigProvider.ConfigProvider.key, ConfigProvider.fromUnknown({ ONTOS_STAFF_IMPERSONATION_ENABLED: enabled })],
    ]),
  );
const DATABASE_URL = Config.Redacted('COMMERCE_PORTAL_AUTH_DATABASE_URL').pipe(
  Config.orElse(() => Config.Redacted('DATABASE_URL')),
);

const makeFixture = Effect.gen(function* makeFixture() {
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(yield* DATABASE_URL),
    COMMERCE_PORTAL_AUTH_SECRET: 's'.repeat(64),
    COMMERCE_PORTAL_AUTH_URL: ORIGIN,
  });
  const database = yield* acquireOutlivingCleanup(makeCommercePortalAuthDatabase(configuration));
  const { executor } = database;
  const random = yield* SecureRandom.SecureRandom;
  const auth = yield* makeCommercePortalAuth({
    configuration,
    databaseAdapter: database.adapter,
    emailDelivery: {
      sendOTP: () => Promise.resolve(),
      sendResetPassword: () => Promise.resolve(),
      sendVerificationEmail: () => Promise.resolve(),
    },
  });
  const providerSubjectId = `impersonated-${randomUUID()}`;
  const now = yield* DateTime.nowAsDate;
  yield* executor.insert(user).values({
    email: `${providerSubjectId}@example.test`,
    emailVerified: true,
    id: providerSubjectId,
    name: 'Jan Zákazník',
  });
  const ownSessionId = `own-${randomUUID()}`;
  yield* executor.insert(session).values({
    createdAt: now,
    expiresAt: new Date(now.getTime() + 86_400_000),
    id: ownSessionId,
    token: randomUUID(),
    updatedAt: now,
    userId: providerSubjectId,
  });
  yield* Effect.addFinalizer(() =>
    Effect.all(
      [
        removePortalAuthAuditRows('provider_subject_id', providerSubjectId),
        executor.delete(staffImpersonation).where(eq(staffImpersonation.providerSubjectId, providerSubjectId)),
        executor.delete(user).where(eq(user.id, providerSubjectId)),
      ],
      { concurrency: 1, discard: true },
    ).pipe(Effect.orDie),
  );
  const store = makeStaffImpersonationStore(executor, random);
  const shop = { legalEntityId: randomUUID(), storefrontAppId: 'shop-a', tenantId: randomUUID() };
  const fromShop = () => Effect.succeed(Option.some(shop));
  const recorder = makeCommercePortalAuthAuditRecorder(executor);
  const lifecycle = makeCommercePortalAuthSessionLifecycle(
    makeCommercePortalAuthSessionStore(executor, random),
    makeCommercePortalAuthSessionProvider(auth),
    recorder,
  );
  const app = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(CommercePortalAuthSessionApi).pipe(
          Layer.provide(portalAuthSessionStandaloneApiLive),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(StaffImpersonations, store),
              Layer.succeed(StaffServingShop, { redeem: fromShop, verify: fromShop }),
              // The switch is the one part of the standing this suite is about.
              Layer.succeed(StaffStanding, {
                of: () =>
                  staffImpersonationEnabled.pipe(Effect.map((enabled) => (enabled ? 'STANDING' : 'SWITCHED_OFF'))),
              }),
              Layer.succeed(CommercePortalAuthSessionLifecycle, lifecycle),
              Layer.succeed(CommercePortalAuthService, { api: auth.api }),
              Layer.succeed(CommercePortalAuthAudit, recorder),
              Layer.succeed(CommercePortalAuthConfig, configuration),
              Layer.succeed(CommercePortalAuthRecoveryRateLimitService, { consume: () => Effect.succeed(true) }),
            ),
          ),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    (webHandler) => Effect.promise(webHandler.dispose.bind(webHandler)).pipe(Effect.orDie),
  );
  let requestContext = requestContextWith('true');
  const switchTo = (enabled: 'false' | 'true') =>
    Effect.sync(() => {
      requestContext = requestContextWith(enabled);
    });
  const ask = (path: string, init: RequestInit) =>
    Effect.promise(() => app.handler(new Request(`${ORIGIN}/api/portal-auth${path}`, init), requestContext));
  const headersOf = (headers: Record<string, string>) => ({
    'content-type': 'application/json',
    origin: ORIGIN,
    'x-correlation-id': randomUUID(),
    ...headers,
  });
  const get = (path: string, headers: Record<string, string>) =>
    ask(path, { headers: headersOf({ [CUSTOMER_OPERATION_HEADER]: 'me.read', ...headers }) });
  const post = (path: string, headers: Record<string, string>, body: Schema.JsonObject = {}) =>
    ask(path, { body: JSON.stringify(body), headers: headersOf(headers), method: 'POST' });
  const staffPrincipalId = randomUUID();
  const company = { legalEntityId: shop.legalEntityId, tenantId: shop.tenantId };
  const code = randomBytes(32).toString('base64url');
  const start = Effect.fn('StaffImpersonationTest.start')(function* start(handoffCode: string = code) {
    const started = yield* store.start({
      ...shop,
      actionInvocationId: randomUUID(),
      client: { deviceId: null, ip: '203.0.113.9', userAgent: null },
      customerPrincipalId: randomUUID(),
      handoffDigest: createHash('sha256').update(handoffCode).digest('hex'),
      providerSubjectId,
      reason: 'Ověření firemních cen',
      staffName: 'Eva Obsluha',
      staffPrincipalId,
      staffSessionRef: 'better-auth-session:staff-sign-in',
      testOrders: true,
    });
    if (Option.isSome(started)) {
      yield* store.arm(started.value.impersonationId);
    }
    return started;
  });
  const redeem = (handoffCode = code) => post('/sign-in/staff-impersonation', {}, { code: handoffCode });
  const rows = executor
    .select({
      actingStaffPrincipalId: portalAuthAuditEvent.actingStaffPrincipalId,
      eventType: portalAuthAuditEvent.eventType,
      operation: portalAuthAuditEvent.operation,
      providerSubjectId: portalAuthAuditEvent.providerSubjectId,
    })
    .from(portalAuthAuditEvent)
    .where(eq(portalAuthAuditEvent.providerSubjectId, providerSubjectId))
    .orderBy(portalAuthAuditEvent.recordedAt);
  return {
    company,
    executor,
    get,
    ownSessionId,
    post,
    providerSubjectId,
    redeem,
    rows,
    staffPrincipalId,
    start,
    store,
    switchTo,
  };
});

const LONG_AGO = new Date('2026-01-01T00:00:00.000Z');
const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.slice(0, cookie.indexOf(';')))
    .join('; ');
const stateOf = (response: Response) =>
  Effect.promise(() => response.json()).pipe(Effect.map((body: { readonly state?: string }) => body.state));

it.layer(commercePortalAuthPlatformCryptoLive, { excludeTestServices: true })((suite) => {
  suite.effect('opens one session once, attributes its writes to both people, and ending it signs out', () =>
    Effect.gen(function* openWriteEnd() {
      const fixture = yield* makeFixture;
      expect(Option.isSome(yield* fixture.start())).toBe(true);
      const opened = yield* fixture.redeem();
      expect(opened.status).toBe(200);
      expect(opened.headers.getSetCookie()[0]).toContain('HttpOnly');
      expect((yield* fixture.redeem()).status).toBe(401);
      const cookie = cookieOf(opened);
      expect(yield* stateOf(yield* fixture.get('/get-session', { cookie }))).toBe('authenticated');

      yield* fixture.get('/get-session', { cookie, [CUSTOMER_OPERATION_HEADER]: 'cart.save' });
      // Never renewed: the customer's own sessions slide, this one does not.
      expect((yield* fixture.post('/refresh', { cookie })).status).toBe(401);

      const ended = yield* fixture.post('/sign-out', { cookie });
      expect(ended.status).toBe(200);
      expect(ended.headers.getSetCookie().some((value) => value.includes('Max-Age=0'))).toBe(true);
      expect(yield* stateOf(yield* fixture.get('/get-session', { cookie }))).toBe('anonymous');

      const named = (yield* fixture.rows).map(({ eventType, operation }) => [eventType, operation]);
      expect(named).toEqual([
        ['commerce.portal-auth.staff-impersonation-started.v1', 'staff-impersonation'],
        ['commerce.portal-auth.staff-impersonation-opened.v1', 'staff-impersonation'],
        ['commerce.portal-auth.staff-impersonation-read.v1', 'me.read'],
        ['commerce.portal-auth.staff-impersonation-write.v1', 'cart.save'],
        ['commerce.portal-auth.staff-impersonation-ended.v1', 'staff-impersonation'],
      ]);
      // Every row of the customer's subject names the staff member behind it as well.
      for (const row of yield* fixture.rows) {
        expect(row.actingStaffPrincipalId).toBe(fixture.staffPrincipalId);
      }
      const [listed] = yield* fixture.store.list(fixture.company);
      expect(listed).toMatchObject({
        customerName: 'Jan Zákazník',
        endReason: 'ENDED',
        reason: 'Ověření firemních cen',
        staffName: 'Eva Obsluha',
        writes: [{ operation: 'cart.save' }],
      });
      const own = yield* fixture.executor
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, fixture.providerSubjectId));
      expect(own).toEqual([{ id: fixture.ownSessionId }]);
    }),
  );

  suite.effect('switched off, redeems no code and stops honouring a session that is already open', () =>
    Effect.gen(function* switchedOff() {
      const fixture = yield* makeFixture;
      yield* fixture.start();
      yield* fixture.switchTo('false');
      expect((yield* fixture.redeem()).status).toBe(401);
      yield* fixture.switchTo('true');
      const cookie = cookieOf(yield* fixture.redeem());
      expect(yield* stateOf(yield* fixture.get('/get-session', { cookie }))).toBe('authenticated');
      yield* fixture.switchTo('false');
      expect((yield* fixture.get('/get-session', { cookie })).status).toBe(401);
      // It ended there: switched on again, nothing of it is left.
      yield* fixture.switchTo('true');
      expect(yield* stateOf(yield* fixture.get('/get-session', { cookie }))).toBe('anonymous');
    }),
  );

  suite.effect('a boot with the switch off ends what is open; a boot with it on ends nothing', () =>
    Effect.gen(function* boots() {
      const fixture = yield* makeFixture;
      yield* fixture.start();
      const cookie = cookieOf(yield* fixture.redeem());
      const bootWith = (enabled: string) =>
        endSwitchedOffStaffSessions.pipe(
          Effect.provideService(StaffImpersonations, fixture.store),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ ONTOS_STAFF_IMPERSONATION_ENABLED: enabled }),
          ),
        );
      yield* bootWith('true');
      expect(yield* stateOf(yield* fixture.get('/get-session', { cookie }))).toBe('authenticated');
      yield* bootWith('false');
      expect(yield* stateOf(yield* fixture.get('/get-session', { cookie }))).toBe('anonymous');
    }),
  );

  suite.effect('ends by itself when its time is up, and the expiry is on record', () =>
    Effect.gen(function* expires() {
      const fixture = yield* makeFixture;
      yield* fixture.start();
      const cookie = cookieOf(yield* fixture.redeem());
      yield* fixture.executor
        .update(staffImpersonation)
        .set({ expiresAt: LONG_AGO })
        .where(eq(staffImpersonation.providerSubjectId, fixture.providerSubjectId));
      expect((yield* fixture.get('/get-session', { cookie })).status).toBe(401);
      yield* fixture.store.settleExpired;
      expect(yield* stateOf(yield* fixture.get('/get-session', { cookie }))).toBe('anonymous');
      const last = (yield* fixture.rows).at(-1);
      expect(last).toMatchObject({
        actingStaffPrincipalId: fixture.staffPrincipalId,
        eventType: 'commerce.portal-auth.staff-impersonation-expired.v1',
      });
    }),
  );

  suite.effect('refuses a late code and an account its customer could not use', () =>
    Effect.gen(function* refuses() {
      const fixture = yield* makeFixture;
      yield* fixture.start();
      yield* fixture.executor
        .update(staffImpersonation)
        .set({ handoffExpiresAt: LONG_AGO })
        .where(eq(staffImpersonation.providerSubjectId, fixture.providerSubjectId));
      expect((yield* fixture.redeem()).status).toBe(401);
      yield* fixture.executor.update(user).set({ emailVerified: false }).where(eq(user.id, fixture.providerSubjectId));
      expect(Option.isNone(yield* fixture.start('another'))).toBe(true);
    }),
  );
});
