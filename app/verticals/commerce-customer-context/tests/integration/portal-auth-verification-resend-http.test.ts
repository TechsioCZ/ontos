import { randomUUID } from 'node:crypto';

import { ContextAccessLive, DatabaseConfigLive } from '@app/core-runtime';
import { EmailDeliveryAcceptanceIndeterminate } from '@app/email-delivery/server';
import { ResendEmailDeliveryConfig, ResendEmailDeliveryLive } from '@app/email-delivery/resend';
import { eq } from 'drizzle-orm';
import { Config, ConfigProvider, Effect, Layer, Option, Redacted, Schedule, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  commercePortalAuthRealmLive,
  configuredGatewayAssertionRedemptionLive,
  makeCommerceCustomerContextApiRuntime,
  productionActionRuntimeLive,
  productionReadRuntimeLive,
} from '../../api/index.ts';
import { COMMERCE_PORTAL_ACCOUNT_CORRELATION_HEADERS } from '../../api/portal-auth/provider/auth.ts';
import { CommercePortalAuthConfig } from '../../api/portal-auth/provider/config-service.ts';
import { parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import {
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentTenantIdSchema,
} from '../../shared/enrollment-contracts.ts';
import { user } from '../../src/portal-auth/persistence/portal-auth-tables.ts';
import { headersOf, makeRoutedRealm, PASSWORD, PORTAL_ORIGIN } from '../support/portal-auth-communications-world.ts';

/**
 * #1616: the public request for a new verification e-mail, over the real API composition of the Customer Context (the
 * routes, the origin guard, the durable budget, the realm of a declared e-mail route) and the real `commerce_auth` schema.
 * The only double is the e-mail provider's HTTP endpoint, a LABELLED `fetch`. Accounts are committed on a realm over the
 * same database. Every address is FICTIONAL.
 */

const SECRET = 's'.repeat(64);
const SEND_PATH = '/api/portal-auth/send-verification-email';

const databaseUrl = Config.Redacted('COMMERCE_PORTAL_AUTH_DATABASE_URL').pipe(
  Config.orElse(() => Config.Redacted('DATABASE_URL')),
);

const ProviderRequestSchema = Schema.Struct({ text: Schema.String, to: Schema.Array(Schema.String) });

/** The production API over a realm declared on `route`, with the provider double behind its transport. */
const api = Effect.fn('VerificationResendHttp.api')(function* buildApi(options: {
  readonly route: 'COMMUNICATIONS' | 'DIRECT';
  readonly tenantId: string;
}) {
  // what the LABELLED provider double was given, and how it answers
  const received: (typeof ProviderRequestSchema.Type)[] = [];
  const answer = { current: () => Promise.resolve(Response.json({ id: 'fictional-accepted' })) };
  const deliveryFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    received.push(Schema.decodeUnknownSync(ProviderRequestSchema)(await request.json()));
    return await answer.current();
  };
  const textsTo = (address: string) => received.filter(({ to }) => to.includes(address)).map(({ text }) => text);
  const provider = { answer, receivedCount: () => received.length, textsTo };
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(yield* databaseUrl),
    COMMERCE_PORTAL_AUTH_SECRET: SECRET,
    COMMERCE_PORTAL_AUTH_URL: PORTAL_ORIGIN,
  });
  // The issuance Read and the realm share one trusted scope for this deployment.
  const deployment = ConfigProvider.layerAdd(
    ConfigProvider.fromUnknown({
      COMMERCE_PORTAL_AUTH_EMAIL_ROUTE: options.route,
      COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID: options.tenantId,
    }),
    { asPrimary: true },
  );
  const realmLive = commercePortalAuthRealmLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        ResendEmailDeliveryLive.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(ResendEmailDeliveryConfig, {
              apiKey: Redacted.make('re_fictional_verification_resend'),
              endpoint: 'https://api.resend.com/emails',
              from: 'no-reply@commerce.example.test',
            }),
          ),
        ),
        Layer.succeed(FetchHttpClient.Fetch, deliveryFetch),
        deployment,
      ),
    ),
    Layer.provideMerge(Layer.succeed(CommercePortalAuthConfig, configuration)),
  );
  const runtime = yield* Effect.acquireRelease(
    Effect.sync(() =>
      makeCommerceCustomerContextApiRuntime(
        productionReadRuntimeLive.pipe(Layer.provide(deployment)),
        productionActionRuntimeLive.pipe(Layer.provide(deployment)),
        configuredGatewayAssertionRedemptionLive,
        realmLive,
        Layer.empty,
        DatabaseConfigLive,
        ContextAccessLive,
      ).createHandler(),
    ),
    (built) => Effect.promise(async () => await built.dispose()),
  );
  const handle = (request: Request) =>
    Effect.promise(async () => {
      const response = await runtime.handler(request);
      const body: unknown = await response.clone().json();
      return {
        body,
        cacheControl: response.headers.get('cache-control'),
        contentType: response.headers.get('content-type'),
        setCookie: response.headers.getSetCookie(),
        status: response.status,
      };
    });
  const requestNewMessage = (payload: Readonly<Record<string, string>>, origin: string | undefined = PORTAL_ORIGIN) =>
    handle(
      new Request(`${PORTAL_ORIGIN}${SEND_PATH}`, {
        body: JSON.stringify(payload),
        headers:
          origin === undefined
            ? { 'content-type': 'application/json' }
            : { 'content-type': 'application/json', origin },
        method: 'POST',
      }),
    );
  return { handle, provider, requestNewMessage };
});

/** The send runs detached from the answer, so a test waits for what it caused. */
const eventually = <Value>(read: Effect.Effect<Value>, done: (value: Value) => boolean) =>
  read.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done }), Effect.timeout('20 seconds'));
/** Long enough for a detached send that was going to happen to have reached the provider double. */
const settle = Effect.sleep('1500 millis');

const ANSWER = {
  body: { outcome: 'EMAIL_VERIFICATION_REQUESTED' },
  cacheControl: 'no-store',
  setCookie: [],
  status: 200,
};

/** One enrollment account committed on `route` with nothing sent, as the gateway commits it. */
const enrolledAccount = Effect.fn('VerificationResendHttp.account')(function* account(
  route: 'COMMUNICATIONS' | 'DIRECT',
  tenantId: string,
) {
  const deployment = yield* makeRoutedRealm({
    caseName: `http-${route.toLowerCase()}`,
    declaration: route,
    tenantId,
  });
  const { email } = deployment.realm;
  const invocation = yield* Schema.decodeEffect(EnrollmentActionInvocationIdSchema)(randomUUID());
  const headers = new Headers({
    ...Object.fromEntries(headersOf(deployment.realm.ip)),
    [COMMERCE_PORTAL_ACCOUNT_CORRELATION_HEADERS.attempt]:
      yield* Schema.decodeEffect(EnrollmentAttemptIdSchema)(randomUUID()),
    [COMMERCE_PORTAL_ACCOUNT_CORRELATION_HEADERS.ownerInvocation]: invocation,
    [COMMERCE_PORTAL_ACCOUNT_CORRELATION_HEADERS.tenant]:
      yield* Schema.decodeEffect(EnrollmentTenantIdSchema)(tenantId),
  });
  yield* Effect.promise(
    async () =>
      await deployment.realm.auth.api.signUpEmail({
        body: { email, name: 'Verification request fixture', password: PASSWORD },
        headers,
      }),
  );
  const [row] = yield* deployment.realm.accountOf(email);
  const providerSubjectId = row?.id ?? (yield* Effect.die('the account was not committed'));
  const setVerified = deployment.realm.database.executor
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, providerSubjectId));
  return { deployment, email, providerSubjectId, setVerified };
});

const verifyByLink = (handle: (request: Request) => Effect.Effect<{ readonly body: unknown }>, text: string) => {
  const link = new URL(/https?:\/\/[^\s]+/u.exec(text)?.[0] ?? PORTAL_ORIGIN);
  return handle(
    new Request(`${PORTAL_ORIGIN}/api/portal-auth/verify-email?token=${link.searchParams.get('token') ?? ''}`),
  );
};

describe('the public request for a new verification e-mail (#1616)', () => {
  it.effect('lets a user whose first message has an unknown outcome get a new link and verify with it', () =>
    TestClock.withLive(
      Effect.gen(function* lockedOut() {
        const tenantId = randomUUID();
        const failure = new EmailDeliveryAcceptanceIndeterminate({ reason: 'timeout' });
        const enrolling = yield* makeRoutedRealm({
          caseName: 'http-locked-out',
          declaration: 'DIRECT',
          tenantId,
          transport: () => Option.some(failure),
        });
        const enrollment = {
          email: enrolling.realm.email,
          enrollmentAttemptId: yield* Schema.decodeEffect(EnrollmentAttemptIdSchema)(randomUUID()),
          name: 'Locked out fixture',
          ownerInvocationId: yield* Schema.decodeEffect(EnrollmentActionInvocationIdSchema)(randomUUID()),
          password: Redacted.make(PASSWORD),
          tenantId: yield* Schema.decodeEffect(EnrollmentTenantIdSchema)(tenantId),
          verificationOrigin: new URL('https://storefront.example.test'),
        };
        yield* Effect.flip(enrolling.gateway.create(enrollment));
        // nothing automatic sends again
        const [created] = yield* enrolling.realm.accountOf(enrollment.email);
        expect(yield* enrolling.continuation({ ownerInvocationId: enrollment.ownerInvocationId })).toEqual(
          Option.some({ providerSubjectId: created?.id, verified: false }),
        );
        expect(yield* enrolling.sent).toBe(1);

        const { handle, provider, requestNewMessage } = yield* api({ route: 'DIRECT', tenantId });
        expect(yield* requestNewMessage({ email: enrollment.email })).toMatchObject(ANSWER);
        const [text] = yield* eventually(
          Effect.sync(() => provider.textsTo(enrollment.email)),
          (texts) => texts.length > 0,
        );
        expect((yield* verifyByLink(handle, text ?? '')).body).toMatchObject({
          outcome: 'EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT',
        });
        const [account] = yield* enrolling.realm.database.executor
          .select({ emailVerified: user.emailVerified })
          .from(user)
          .where(eq(user.email, enrollment.email));
        expect(account?.emailVerified).toBe(true);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect('answers unknown, unverified and verified addresses alike and sends only to the unverified one', () =>
    TestClock.withLive(
      Effect.gen(function* enumeration() {
        const tenantId = randomUUID();
        const unverified = yield* enrolledAccount('DIRECT', tenantId);
        const verified = yield* enrolledAccount('DIRECT', tenantId);
        yield* verified.setVerified;
        const unknown = `absent-${randomUUID()}@example.test`;
        const { provider, requestNewMessage } = yield* api({ route: 'DIRECT', tenantId });

        const answers = yield* Effect.forEach(
          [unknown, verified.email, unverified.email],
          (email) => requestNewMessage({ email }),
          { concurrency: 1 },
        );
        expect(answers[0]).toMatchObject(ANSWER);
        expect(answers[1]).toEqual(answers[0]);
        expect(answers[2]).toEqual(answers[0]);
        yield* eventually(
          Effect.sync(() => provider.textsTo(unverified.email)),
          (texts) => texts.length > 0,
        );
        yield* settle;
        expect([
          provider.textsTo(unknown).length,
          provider.textsTo(verified.email).length,
          provider.textsTo(unverified.email).length,
        ]).toEqual([0, 0, 1]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect('answers before the provider does, and alike when the provider fails', () =>
    TestClock.withLive(
      Effect.gen(function* timing() {
        const tenantId = randomUUID();
        const account = yield* enrolledAccount('DIRECT', tenantId);
        const { provider, requestNewMessage } = yield* api({ route: 'DIRECT', tenantId });
        const held = Promise.withResolvers<Response>();
        provider.answer.current = () => held.promise;

        // the answer arrives while the provider has not answered: its time cannot tell an account from none
        expect(yield* requestNewMessage({ email: account.email }).pipe(Effect.timeout('10 seconds'))).toMatchObject(
          ANSWER,
        );
        yield* eventually(
          Effect.sync(() => provider.textsTo(account.email)),
          (texts) => texts.length === 1,
        );
        held.resolve(new Response('temporarily unavailable', { status: 503 }));
        provider.answer.current = () => Promise.resolve(new Response('temporarily unavailable', { status: 503 }));
        expect(yield* requestNewMessage({ email: account.email })).toMatchObject(ANSWER);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect('spends the configured budget alike for a known and an unknown address', () =>
    TestClock.withLive(
      Effect.gen(function* rateLimited() {
        const tenantId = randomUUID();
        const account = yield* enrolledAccount('DIRECT', tenantId);
        const unknown = `absent-${randomUUID()}@example.test`;
        const { provider, requestNewMessage } = yield* api({ route: 'DIRECT', tenantId });
        const four = (email: string) =>
          Effect.forEach(
            [email, email, email.toUpperCase(), email],
            (address) => requestNewMessage({ email: address }),
            {
              concurrency: 1,
            },
          );

        const known = yield* four(account.email);
        const absent = yield* four(unknown);
        expect(known.map(({ status }) => status)).toEqual([200, 200, 200, 429]);
        expect(absent).toEqual(known);
        expect(known[3]?.body).toMatchObject({ code: 'rate_limited' });
        yield* eventually(
          Effect.sync(() => provider.textsTo(account.email)),
          (texts) => texts.length === 3,
        ).pipe(
          Effect.tapError(() =>
            Effect.logWarning('Verification resend provider counts at timeout', {
              matching: provider.textsTo(account.email).length,
              total: provider.receivedCount(),
            }),
          ),
        );
        yield* settle;
        // the refused request sent nothing
        expect(provider.textsTo(account.email).length).toBe(3);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect('refuses a missing or foreign origin and a body that is more than the address', () =>
    TestClock.withLive(
      Effect.gen(function* guarded() {
        const tenantId = randomUUID();
        const account = yield* enrolledAccount('DIRECT', tenantId);
        const { provider, requestNewMessage } = yield* api({ route: 'DIRECT', tenantId });

        for (const origin of ['', 'https://attacker.example.test']) {
          expect(yield* requestNewMessage({ email: account.email }, origin)).toMatchObject({
            body: { code: 'origin_not_trusted' },
            status: 403,
          });
        }
        for (const payload of [
          { callbackURL: 'https://attacker.example.test', email: account.email },
          { email: 'x' },
          {},
        ]) {
          expect((yield* requestNewMessage(payload)).status).toBe(400);
        }
        yield* settle;
        expect(provider.textsTo(account.email)).toEqual([]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect('on DIRECT sends nothing for an account that started on COMMUNICATIONS', () =>
    TestClock.withLive(
      Effect.gen(function* otherRouteDirect() {
        const tenantId = randomUUID();
        const account = yield* enrolledAccount('COMMUNICATIONS', tenantId);
        const { provider, requestNewMessage } = yield* api({ route: 'DIRECT', tenantId });
        expect(yield* requestNewMessage({ email: account.email })).toMatchObject(ANSWER);
        yield* settle;
        expect(provider.textsTo(account.email)).toEqual([]);
        expect((yield* account.deployment.committedFor(account.providerSubjectId)).requests).toEqual([]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect('on COMMUNICATIONS commits one new request for its own account and none for a DIRECT one', () =>
    TestClock.withLive(
      Effect.gen(function* communicationsRoute() {
        const tenantId = randomUUID();
        const direct = yield* enrolledAccount('DIRECT', tenantId);
        const own = yield* enrolledAccount('COMMUNICATIONS', tenantId);
        const { provider, requestNewMessage } = yield* api({ route: 'COMMUNICATIONS', tenantId });

        expect(yield* requestNewMessage({ email: direct.email })).toMatchObject(ANSWER);
        expect(yield* requestNewMessage({ email: own.email })).toMatchObject(ANSWER);
        const requests = Effect.orDie(own.deployment.committedFor(own.providerSubjectId)).pipe(
          Effect.map((committed) => committed.requests.length),
        );
        yield* eventually(requests, (count) => count === 1);
        yield* settle;
        expect(yield* requests).toBe(1);
        expect((yield* direct.deployment.committedFor(direct.providerSubjectId)).issuances).toEqual([]);
        expect([...provider.textsTo(direct.email), ...provider.textsTo(own.email)]).toEqual([]);
      }).pipe(Effect.scoped),
    ),
  );
});
