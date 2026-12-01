import { createHmac, randomUUID } from 'node:crypto';

import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { ActiveApplicationCompositionService, makeActiveApplicationCompositionService } from '@app/core-runtime';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { Clock, ConfigProvider, Context, DateTime, Effect, Layer, Option, Redacted, Result, Schema } from 'effect';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { COMMERCE_PORTAL_AUTH_INTERNAL_BASE_PATH } from '../../shared/deployment-paths.ts';
import type {
  CommercePortalAuthEmailVerificationTokenRegistration,
  CommercePortalAuthRecoveryProvider,
  CommercePortalAuthRecoveryStore,
} from '../../api/portal-auth/provider/recovery/index.ts';
import type { CommercePortalAuthEmailDelivery } from '../../api/portal-auth/provider/auth.ts';
import {
  CommercePortalAuthRecoveryUnavailable,
  CommercePortalAuthRecoveryProviderService,
  CommercePortalAuthRecoveryReconciliationService,
  CommercePortalAuthRecoveryRejected,
  CommercePortalAuthRecoveryService,
  CommercePortalAuthRecoveryStoreService,
  makeCommercePortalAuthEmailDelivery,
  makeCommercePortalAuthRecoveryReconciliation,
  makeCommercePortalAuthRecoveryRateLimit,
  makeCommercePortalAuthRecoveryService,
  portalAuthRecoveryApiLive,
} from '../../api/portal-auth/provider/recovery/index.ts';
import { CommercePortalAuthRecoveryProviderFailure } from '../../api/portal-auth/provider/recovery/provider-failure.ts';
import { CommercePortalAuthConfig } from '../../api/portal-auth/provider/config-service.ts';
import { COMMERCE_PORTAL_AUTH_POLICY, parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import { UNRESOLVED_PORTAL_AUTH_CLIENT_KEY } from '../../api/portal-auth/http-transport.ts';
import { CommercePortalAuthRecoveryRateLimitService } from '../../api/portal-auth/rate-limit-service.ts';
import type { CommercePortalAuthRecoveryRateLimit } from '../../api/portal-auth/rate-limit-service.ts';
import {
  commercePortalAuthRecoveryInvalidCallbackProblem,
  commercePortalAuthRecoveryInvalidProblem,
  commercePortalAuthRecoveryUntrustedOriginProblem,
} from '../../api/portal-auth/provider/recovery/problems.ts';
import { CommercePortalAuthRecoveryApi } from '../../shared/portal-auth/recovery-api.ts';
import {
  CommercePortalAuthRecoveryForbiddenProblemSchema,
  CommercePortalAuthRecoveryInvalidProblemSchema,
} from '../../shared/portal-auth/recovery-problems.ts';
import { unauditedCommercePortalAuthRecorder } from '../../src/portal-auth/audit/audit.ts';
import type { CommercePortalAuthAuditRecorder } from '../../src/portal-auth/audit/audit.ts';
import type { CommercePortalAuthAuditEvent } from '../../src/portal-auth/audit/audit-contracts.ts';
import { CommercePortalAuthAuditUnavailable } from '../../src/portal-auth/audit/audit-unavailable.ts';

const EMAIL = 'customer@example.test';
const BYSTANDER_EMAIL = 'bystander@example.test';
const ORIGIN = 'https://portal.example.test';
const SECRET = 's'.repeat(64);
const ORIGINAL_SUBJECT = 'commerce-user-original';
const REPLACEMENT_SUBJECT = 'commerce-user-replacement';
const VERIFICATION_TOKEN = Redacted.make('verification-token');
const VERIFICATION_TOKEN_EXPIRES_AT = new Date('2099-01-01T00:00:00.000Z');
const RESET_TOKEN_DIGEST = 'reset-token-digest';
const VERIFICATION_TOKEN_DIGEST = 'verification-token-digest';

interface MemoryRecoveryStoreFixture {
  /** Every key the transport spent against, in order: the key *is* the isolation invariant. */
  readonly budgetKeys: () => readonly string[];
  readonly replaceEmail: (email: string) => void;
  readonly replaceSubject: (providerSubjectId: string) => void;
  readonly store: CommercePortalAuthRecoveryStore;
}

const epochMillis = (value: Date): number => {
  const date = DateTime.make(value);
  return Option.isSome(date) ? DateTime.toEpochMillis(date.value) : Number.NaN;
};

const makeMemoryRecoveryStore = (
  initialSubject: string = ORIGINAL_SUBJECT,
  initialEmail: string = EMAIL,
): MemoryRecoveryStoreFixture => {
  let currentEmail = initialEmail;
  let currentSubject = initialSubject;
  let currentVerified = false;
  let token: Redacted.Redacted | null = null;
  let tokenExpiresAt: Date | null = null;
  let tokenSubject: string | null = null;
  let tokenEmail: string | null = null;
  const spentBudgets = new Map<string, number>();

  const replaceEmail = (email: string): void => {
    currentEmail = email;
    currentVerified = false;
  };

  const replaceSubject = (providerSubjectId: string): void => {
    currentSubject = providerSubjectId;
    currentVerified = false;
  };

  const store: CommercePortalAuthRecoveryStore = {
    accountExists: (input) => Effect.succeed(input.providerSubjectId === currentSubject),
    consumeEmailVerificationWithAudit: (input) =>
      Effect.sync(() => {
        if (
          token === null ||
          tokenSubject === null ||
          tokenEmail === null ||
          tokenExpiresAt === null ||
          Redacted.value(token) !== Redacted.value(input.token) ||
          epochMillis(tokenExpiresAt) <= epochMillis(input.now)
        ) {
          return Option.none<string>();
        }
        const consumedSubject = tokenSubject;
        const consumedEmail = tokenEmail;
        token = null;
        tokenExpiresAt = null;
        tokenSubject = null;
        tokenEmail = null;
        if (consumedSubject !== currentSubject || consumedEmail !== currentEmail.toLowerCase() || currentVerified) {
          return Option.none<string>();
        }
        currentVerified = true;
        return Option.some(consumedSubject);
      }),
    consumePasswordResetLedgerWithAudit: () => Effect.void,
    consumeRateLimitBudget: (input) =>
      Effect.sync(() => {
        const counted = spentBudgets.get(input.key) ?? 0;
        if (counted >= input.rule.max) {
          return false;
        }
        spentBudgets.set(input.key, counted + 1);
        return true;
      }),
    locateOtpChallenge: () => Effect.succeed(Option.none()),
    readEmailVerificationIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    readOtpIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    readPasswordResetIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    // This fixture keeps no reset ledger (`peekPasswordResetLedger` answers none), so there is
    // never a row to claim — the provider stays the authority on the token, as it is in
    // production for a token this realm has no row for.
    dispatchPasswordResetLedger: () => Effect.succeed('not-pending' as const),
    findAccountSubjectForEmail: (input) =>
      Effect.succeed(
        input.email.toLowerCase() === currentEmail.toLowerCase() ? Option.some(currentSubject) : Option.none(),
      ),
    peekDispatchedPasswordResetLedger: () => Effect.succeed(Option.none()),
    peekEmailVerificationLedger: () => Effect.succeed(Option.none()),
    peekPasswordResetLedger: () => Effect.succeed(Option.none()),
    recordRecoveryReconciliation: () => Effect.void,
    registerEmailVerificationToken: (
      input: CommercePortalAuthEmailVerificationTokenRegistration & { readonly expiresAt: Date },
    ) =>
      Effect.sync(() => {
        if (input.email.toLowerCase() !== currentEmail.toLowerCase() || input.providerSubjectId !== currentSubject) {
          return false;
        }
        const { expiresAt, providerSubjectId, token: registeredToken } = input;
        token = registeredToken;
        tokenExpiresAt = expiresAt;
        tokenSubject = providerSubjectId;
        tokenEmail = input.email.toLowerCase();
        return true;
      }),
    registerPasswordResetToken: () => Effect.succeed(true),
    releasePasswordResetLedger: () => Effect.void,
  };

  return { budgetKeys: () => [...spentBudgets.keys()], replaceEmail, replaceSubject, store };
};

const successfulProvider = (): CommercePortalAuthRecoveryProvider => ({
  requestPasswordReset: () => Effect.succeed({ message: 'If the account exists, an email was sent.', status: true }),
  resetPassword: () => Effect.succeed({ status: true }),
  sendVerificationEmail: () => Effect.succeed({ status: true }),
});

const verificationEmailData = {
  token: Redacted.value(VERIFICATION_TOKEN),
  url: 'https://portal.example.test/api/portal-auth/verify-email?token=verification-token',
  user: {
    createdAt: new Date(0),
    email: EMAIL,
    emailVerified: false,
    id: ORIGINAL_SUBJECT,
    image: null,
    name: 'Recovery callback user',
    updatedAt: new Date(0),
  },
} satisfies Parameters<CommercePortalAuthEmailDelivery['sendVerificationEmail']>[0];

const resetPasswordEmailData = {
  token: 'reset-callback-token',
  url: 'https://portal.example.test/api/portal-auth/reset-password?token=reset-callback-token',
  user: {
    createdAt: new Date(0),
    email: EMAIL,
    emailVerified: false,
    id: ORIGINAL_SUBJECT,
    image: null,
    name: 'Recovery callback user',
    updatedAt: new Date(0),
  },
} satisfies Parameters<CommercePortalAuthEmailDelivery['sendResetPassword']>[0];

/**
 * The reconciliation collaborator is wired for real here (store-backed, not a stub) so every test
 * — including the hook-wiring tests below — exercises the same composition production uses. Most
 * fixture stores in this file report no ledger binding, so `detect()` finds nothing to reconcile
 * for them, exactly as it did before reconciliation existed; the hook-wiring tests below override
 * the evidence methods to prove detection actually runs and is honored.
 */
const runWithRecovery = <Value>(
  provider: CommercePortalAuthRecoveryProvider,
  store: CommercePortalAuthRecoveryStore,
  invoke: (service: CommercePortalAuthRecoveryService['Service']) => Effect.Effect<Value, unknown>,
) =>
  makeCommercePortalAuthRecoveryService(unauditedCommercePortalAuthRecorder).pipe(
    Effect.provideService(CommercePortalAuthRecoveryProviderService, provider),
    Effect.provideService(CommercePortalAuthRecoveryStoreService, store),
    Effect.provideServiceEffect(
      CommercePortalAuthRecoveryReconciliationService,
      makeCommercePortalAuthRecoveryReconciliation().pipe(
        Effect.provideService(CommercePortalAuthRecoveryStoreService, store),
      ),
    ),
    Effect.flatMap(invoke),
  );

/**
 * The group is mounted on an API carrying the MicroVertical identifier so the recovery routes are
 * driven exactly as the composition root serves them, without the rest of the owner contract.
 */
const recoveryTransportApi = HttpApi.make('CommerceCustomerContextApi').addHttpApi(CommercePortalAuthRecoveryApi);
const transportContext = Context.makeUnsafe<unknown>(new Map());
const recoveryConfiguration = parseCommercePortalAuthConfig({
  COMMERCE_PORTAL_AUTH_DATABASE_URL: 'postgresql://commerce:secret@example.test/commerce_auth',
  COMMERCE_PORTAL_AUTH_SECRET: SECRET,
  COMMERCE_PORTAL_AUTH_URL: ORIGIN,
});

/**
 * The deployment derives this budget from the recovery store, so the transport is driven through
 * the same factory the composition root provides; the fixture store keeps that contract — one
 * budget per key, shared by every holder of the store — without a database.
 */
const makeRecoveryTransport = (
  recovery: CommercePortalAuthRecoveryService['Service'],
  rateLimit: CommercePortalAuthRecoveryRateLimit = makeCommercePortalAuthRecoveryRateLimit(
    makeMemoryRecoveryStore().store,
  ),
) =>
  Effect.gen(function* makeRecoveryTransportEffect() {
    const configuration = yield* recoveryConfiguration;
    const clock = yield* Clock.Clock;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const snapshot = yield* makeApplicationCompositionSnapshotFixture(
      [ultramodernApiMarker.appId],
      ultramodernApiMarker.buildMarker,
    );
    const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
    const publicJwk = {
      ...(yield* Effect.promise(() => exportJWK(publicKey))),
      alg: 'EdDSA',
      kid: 'resend-test',
      use: 'sig',
    };
    const gateway = Layer.mergeAll(
      makeGatewayPrincipalVerifierLayer(
        ConfigProvider.fromUnknown({
          ONTOS_GATEWAY_ISSUER: ORIGIN,
          ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
        }),
      ),
      Layer.succeed(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      ),
      Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
    );
    const issueGatewayAssertion = (principalId = '10000000-0000-4000-8000-000000000010') =>
      Effect.promise(() =>
        new SignJWT({
          compositionRevision: snapshot.composition.revision,
          principal: {
            authBindingId: '10000000-0000-4000-8000-000000000011',
            authContextRef: 'gateway-api-key:resend-test',
            authenticationNamespaceId: 'ontos.staff.gateway-api-key.v1',
            authMethod: 'api_key',
            principalId,
            tenantId: '10000000-0000-4000-8000-000000000002',
          },
          targetBuildMarker: ultramodernApiMarker.buildMarker,
          ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'resend-test', typ: 'JWT' })
          .setIssuer(ORIGIN)
          .setAudience('commerce-customer-context')
          .setSubject(principalId)
          .setIssuedAt(Math.floor(now / 1000))
          .setExpirationTime(Math.floor(now / 1000) + 300)
          .setJti(randomUUID())
          .sign(privateKey),
      );
    const apiLayer = HttpApiBuilder.layer(recoveryTransportApi).pipe(
      Layer.provide(portalAuthRecoveryApiLive),
      Layer.provide(gateway),
      Layer.provide(Layer.succeed(Clock.Clock, clock)),
      Layer.provide(Layer.succeed(CommercePortalAuthRecoveryService, recovery)),
      Layer.provide(Layer.succeed(CommercePortalAuthRecoveryRateLimitService, rateLimit)),
      Layer.provide(Layer.succeed(CommercePortalAuthConfig, configuration)),
      Layer.provide(HttpServer.layerServices),
    );
    const handler = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(apiLayer, { disableLogger: true })),
      (runtime) => Effect.promise(runtime.dispose.bind(runtime)).pipe(Effect.orDie),
    );
    return { ...handler, issueGatewayAssertion };
  }).pipe(Effect.provide(TestClock.layer()));

const recoveryRoute = (route: string): string => `${ORIGIN}${COMMERCE_PORTAL_AUTH_INTERNAL_BASE_PATH}${route}`;

/**
 * The durable budget key the transport spends for one recovery subject, recomputed here from the
 * same deployment secret `provider/recovery/http.ts` keys it under. The subject half is what keeps
 * one caller from denying recovery to everybody: this transport is a web handler with no socket
 * peer, so `resolveClientKey` answers the same unattributable value for every request and a
 * client-only key would be a single deployment-wide counter per route.
 */
const recoveryBudgetKey = (subject: string, route: string): string =>
  `${UNRESOLVED_PORTAL_AUTH_CLIENT_KEY}|${createHmac('sha256', SECRET).update(subject).digest('base64url')}|${route}`;

it.effect('rejects caller-supplied provider identity before verification delivery', () => {
  let providerCalls = 0;
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    sendVerificationEmail: () =>
      Effect.sync(() => {
        providerCalls += 1;
        return { status: true };
      }),
  };
  const input = { email: EMAIL, providerSubjectId: ORIGINAL_SUBJECT };
  return runWithRecovery(provider, makeMemoryRecoveryStore().store, (service) =>
    service.requestEmailVerification(input, new URL('https://storefront.example.test')).pipe(
      Effect.result,
      Effect.tap((result) =>
        Effect.sync(() => {
          expect(Result.isFailure(result)).toBe(true);
          expect(providerCalls).toBe(0);
        }),
      ),
    ),
  );
});

it.effect('consumes a verification token once after binding it to the provider callback subject', () => {
  let providerCalls = 0;
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    sendVerificationEmail: () =>
      Effect.sync(() => {
        providerCalls += 1;
        return { status: true };
      }),
  };
  const fixture = makeMemoryRecoveryStore();
  return runWithRecovery(provider, fixture.store, (service) =>
    Effect.gen(function* verificationLifecycle() {
      const requested = yield* service.requestEmailVerification(
        { email: EMAIL },
        new URL('https://storefront.example.test'),
      );
      expect(requested.outcome).toBe('EMAIL_VERIFICATION_STARTED');
      expect(providerCalls).toBe(1);

      yield* service.registerEmailVerificationToken({
        email: EMAIL,
        providerSubjectId: ORIGINAL_SUBJECT,
        token: VERIFICATION_TOKEN,
      });
      const verified = yield* service.verifyEmail({ token: VERIFICATION_TOKEN });
      expect(verified.outcome).toBe('EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT');

      const replay = yield* Effect.result(service.verifyEmail({ token: VERIFICATION_TOKEN }));
      expect(Result.isFailure(replay)).toBe(true);
      if (Result.isFailure(replay)) {
        expect(replay.failure).toBeInstanceOf(CommercePortalAuthRecoveryRejected);
        if (Schema.is(CommercePortalAuthRecoveryRejected)(replay.failure)) {
          expect(replay.failure.code).toBe('INVALID_TOKEN');
        }
      }
    }),
  );
});

it.effect('rejects a token after the provider identifier is replaced', () => {
  const fixture = makeMemoryRecoveryStore();
  return runWithRecovery(successfulProvider(), fixture.store, (service) =>
    Effect.gen(function* replacementLifecycle() {
      yield* service.registerEmailVerificationToken({
        email: EMAIL,
        providerSubjectId: ORIGINAL_SUBJECT,
        token: VERIFICATION_TOKEN,
      });
      fixture.replaceSubject(REPLACEMENT_SUBJECT);

      const result = yield* Effect.result(service.verifyEmail({ token: VERIFICATION_TOKEN }));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(CommercePortalAuthRecoveryRejected);
        if (Schema.is(CommercePortalAuthRecoveryRejected)(result.failure)) {
          expect(result.failure.code).toBe('INVALID_TOKEN');
        }
      }
    }),
  );
});

it.effect('rejects a token after the same provider subject changes email', () => {
  const fixture = makeMemoryRecoveryStore();
  return runWithRecovery(successfulProvider(), fixture.store, (service) =>
    Effect.gen(function* emailReplacementLifecycle() {
      yield* service.registerEmailVerificationToken({
        email: EMAIL,
        providerSubjectId: ORIGINAL_SUBJECT,
        token: VERIFICATION_TOKEN,
      });
      fixture.replaceEmail('replacement@example.test');

      const result = yield* Effect.result(service.verifyEmail({ token: VERIFICATION_TOKEN }));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(CommercePortalAuthRecoveryRejected);
        if (Schema.is(CommercePortalAuthRecoveryRejected)(result.failure)) {
          expect(result.failure.code).toBe('INVALID_TOKEN');
        }
      }
    }),
  );
});

it.effect(
  'registers verification before delivery, passes OTP through unchanged, and delegates reset through the ledger wrapper',
  () => {
    const events: string[] = [];
    const fixture = makeMemoryRecoveryStore();
    const raw: CommercePortalAuthEmailDelivery = {
      sendOTP: () => Promise.resolve(),
      sendResetPassword: (data) => {
        events.push(`reset:${data.token}`);
        return Promise.resolve();
      },
      sendVerificationEmail: () => {
        events.push('delivered');
        return Promise.resolve();
      },
    };
    const store: CommercePortalAuthRecoveryStore = {
      ...fixture.store,
      registerEmailVerificationToken: (input) =>
        fixture.store.registerEmailVerificationToken(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              events.push('registered');
            }),
          ),
        ),
    };
    return makeCommercePortalAuthEmailDelivery(raw).pipe(
      Effect.provideService(CommercePortalAuthRecoveryStoreService, store),
      Effect.flatMap((delivery) =>
        Effect.tryPromise({
          catch: (cause) => cause,
          try: () => delivery.sendVerificationEmail(verificationEmailData),
        }).pipe(
          Effect.flatMap(() =>
            Effect.tryPromise({
              catch: (cause) => cause,
              try: () => delivery.sendResetPassword(resetPasswordEmailData),
            }),
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              // OTP is never wrapped for a ledger: the raw reference is preserved exactly.
              expect(delivery.sendOTP).toBe(raw.sendOTP);
              expect(events).toStrictEqual(['registered', 'delivered', `reset:${resetPasswordEmailData.token}`]);
            }),
          ),
        ),
      ),
    );
  },
);

it.effect('propagates a verification delivery failure after recording its binding', () => {
  const events: string[] = [];
  const fixture = makeMemoryRecoveryStore();
  const deliveryFailure = new Error('delivery failed');
  const raw: CommercePortalAuthEmailDelivery = {
    sendOTP: () => Promise.resolve(),
    sendResetPassword: () => Promise.resolve(),
    sendVerificationEmail: () => {
      events.push('delivered');
      return Promise.reject(deliveryFailure);
    },
  };
  const store: CommercePortalAuthRecoveryStore = {
    ...fixture.store,
    registerEmailVerificationToken: (input) =>
      fixture.store.registerEmailVerificationToken(input).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            events.push('registered');
          }),
        ),
      ),
  };
  return makeCommercePortalAuthEmailDelivery(raw).pipe(
    Effect.provideService(CommercePortalAuthRecoveryStoreService, store),
    Effect.flatMap((delivery) =>
      Effect.tryPromise({
        catch: (cause) => cause,
        try: () => delivery.sendVerificationEmail(verificationEmailData),
      }).pipe(
        Effect.result,
        Effect.tap((result) =>
          Effect.sync(() => {
            expect(Result.isFailure(result)).toBe(true);
            expect(events).toStrictEqual(['registered', 'delivered']);
          }),
        ),
      ),
    ),
  );
});

it.effect('stops verification delivery when ledger registration fails', () => {
  let providerCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const raw: CommercePortalAuthEmailDelivery = {
    sendOTP: () => Promise.resolve(),
    sendResetPassword: () => Promise.resolve(),
    sendVerificationEmail: () => {
      providerCalls += 1;
      return Promise.resolve();
    },
  };
  const store: CommercePortalAuthRecoveryStore = {
    ...fixture.store,
    registerEmailVerificationToken: () =>
      Effect.fail(
        new CommercePortalAuthRecoveryUnavailable({
          operation: 'verification-token-register',
          reason: 'test registration failure',
        }),
      ),
  };
  return makeCommercePortalAuthEmailDelivery(raw).pipe(
    Effect.provideService(CommercePortalAuthRecoveryStoreService, store),
    Effect.flatMap((delivery) =>
      Effect.tryPromise({
        catch: (cause) => cause,
        try: () => delivery.sendVerificationEmail(verificationEmailData),
      }).pipe(
        Effect.result,
        Effect.tap((result) =>
          Effect.sync(() => {
            expect(Result.isFailure(result)).toBe(true);
            expect(providerCalls).toBe(0);
          }),
        ),
      ),
    ),
  );
});

it.effect('unwraps reset credentials only at the provider boundary and returns a subject-free outcome', () => {
  let receivedPassword: Redacted.Redacted | null = null;
  let receivedToken: Redacted.Redacted | null = null;
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: (input) =>
      input === undefined
        ? Effect.succeed({ status: true })
        : Effect.sync(() => {
            const { body } = input;
            receivedPassword = Redacted.make(body.newPassword);
            if (body.token !== undefined) {
              receivedToken = Redacted.make(body.token);
            }
            return { status: true };
          }),
  };
  const fixture = makeMemoryRecoveryStore();
  return runWithRecovery(provider, fixture.store, (service) =>
    service.resetPassword({ newPassword: Redacted.make('P'.repeat(24)), token: Redacted.make('reset-token') }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          expect(result).toStrictEqual({ outcome: 'ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT' });
          expect(receivedPassword === null ? undefined : Redacted.value(receivedPassword)).toBe('P'.repeat(24));
          expect(receivedToken === null ? undefined : Redacted.value(receivedToken)).toBe('reset-token');
          expect('providerSubjectId' in result).toBe(false);
        }),
      ),
    ),
  );
});

/**
 * The reset ledger as PostgreSQL answers it: one guarded `UPDATE … WHERE state = 'pending'`, so the
 * first caller takes the claim and every later one is told who holds it. The three answers are what
 * the service is allowed to read — a statement that merely succeeded says nothing about which of
 * two racing submissions may spend the token.
 */
const makeClaimingResetLedger = (base: CommercePortalAuthRecoveryStore) => {
  const binding = { email: EMAIL, providerSubjectId: ORIGINAL_SUBJECT, tokenDigest: RESET_TOKEN_DIGEST };
  const recorded: Parameters<CommercePortalAuthRecoveryStore['recordRecoveryReconciliation']>[0][] = [];
  let state: 'consumed' | 'dispatched' | 'pending' = 'pending';
  const store: CommercePortalAuthRecoveryStore = {
    ...base,
    accountExists: () => Effect.succeed(true),
    consumePasswordResetLedgerWithAudit: () =>
      Effect.sync(() => {
        state = 'consumed';
      }),
    dispatchPasswordResetLedger: () =>
      Effect.sync(() => {
        if (state === 'pending') {
          state = 'dispatched';
          return 'claimed' as const;
        }
        return state === 'dispatched' ? ('already-dispatched' as const) : ('not-pending' as const);
      }),
    findAccountSubjectForEmail: () => Effect.succeed(Option.some(ORIGINAL_SUBJECT)),
    locateOtpChallenge: () => Effect.succeed(Option.none()),
    peekDispatchedPasswordResetLedger: () =>
      Effect.succeed(state === 'dispatched' ? Option.some(binding) : Option.none()),
    peekPasswordResetLedger: () => Effect.succeed(state === 'pending' ? Option.some(binding) : Option.none()),
    readEmailVerificationIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    readOtpIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    readPasswordResetIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    recordRecoveryReconciliation: (conflict) =>
      Effect.sync(() => {
        recorded.push(conflict);
      }),
  };
  return { recordedConflicts: () => recorded, state: () => state, store };
};

it.effect('never dispatches a reset twice: a claim somebody else holds answers reconciliation instead', () => {
  let resetCalls = 0;
  let losesAnswer = true;
  const ledger = makeClaimingResetLedger(makeMemoryRecoveryStore().store);
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: () =>
      Effect.suspend(() => {
        resetCalls += 1;
        // A timeout-class failure, so the claim stays with this caller exactly as a lost answer
        // leaves it: no provider code, so nothing is decoded as a rejection of the token.
        return losesAnswer
          ? Effect.fail(new CommercePortalAuthRecoveryProviderFailure({ operation: 'reset-password' }))
          : Effect.succeed({ status: true });
      }),
  };
  return runWithRecovery(provider, ledger.store, (service) => {
    const reset = () =>
      service.resetPassword({ newPassword: Redacted.make('P'.repeat(24)), token: Redacted.make('reset-token') });
    return Effect.gen(function* concurrentResetClaim() {
      const holder = yield* Effect.result(reset());
      expect(Result.isFailure(holder)).toBe(true);
      expect(ledger.state()).toBe('dispatched');
      expect(resetCalls).toBe(1);

      // The second submission of the same link. The claim is already taken, so the provider must
      // not be asked again: a second dispatch is an outcome neither submission could attribute.
      const contender = yield* Effect.result(reset());
      expect(resetCalls).toBe(1);
      expect(Result.isSuccess(contender)).toBe(true);
      if (Result.isSuccess(contender)) {
        expect(contender.success).toStrictEqual({
          conflictClass: 'RESET_OUTCOME_INDETERMINATE',
          outcome: 'ACCOUNT_RECOVERY_RECONCILIATION_REQUIRED',
        });
      }
      expect(ledger.recordedConflicts().map((conflict) => conflict.conflictClass)).toStrictEqual([
        'RESET_OUTCOME_INDETERMINATE',
      ]);

      // A claim nobody holds is still the provider's call: once the row is settled there is nothing
      // to serialize, so the third answer dispatches exactly as an unledgered token does.
      yield* ledger.store.consumePasswordResetLedgerWithAudit({
        audit: {
          eventType: 'commerce.portal-auth.recovery-completed.v1',
          occurredAt: new Date(0),
          outcome: 'success',
        },
        token: Redacted.make('reset-token'),
      });
      losesAnswer = false;
      expect(yield* reset()).toStrictEqual({ outcome: 'ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT' });
      expect(resetCalls).toBe(2);
    });
  });
});

/**
 * Reconciliation runs before the provider ever sees the reset token: a rebound identifier is
 * terminal, and the token must be left unspent for the same reason the callback route already
 * treats it as sensitive — a reconciliation-required outcome is not a completed reset.
 */
it.effect('returns reconciliation-required and never spends the reset token when the identifier was rebound', () => {
  let resetCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: () =>
      Effect.sync(() => {
        resetCalls += 1;
        return { status: true };
      }),
  };
  const store: CommercePortalAuthRecoveryStore = {
    ...fixture.store,
    accountExists: () => Effect.succeed(true),
    findAccountSubjectForEmail: () => Effect.succeed(Option.some(REPLACEMENT_SUBJECT)),
    locateOtpChallenge: () => Effect.succeed(Option.none()),
    peekPasswordResetLedger: () =>
      Effect.succeed(
        Option.some({ email: EMAIL, providerSubjectId: ORIGINAL_SUBJECT, tokenDigest: RESET_TOKEN_DIGEST }),
      ),
    readEmailVerificationIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    readOtpIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    readPasswordResetIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    recordRecoveryReconciliation: () => Effect.void,
  };
  return runWithRecovery(provider, store, (service) =>
    service.resetPassword({ newPassword: Redacted.make('P'.repeat(24)), token: Redacted.make('reset-token') }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          expect(result).toStrictEqual({
            conflictClass: 'IDENTIFIER_REBOUND',
            outcome: 'ACCOUNT_RECOVERY_RECONCILIATION_REQUIRED',
          });
          // Terminal before any token is spent: the provider that would consume it is never reached.
          expect(resetCalls).toBe(0);
        }),
      ),
    ),
  );
});

/**
 * Same terminal contract for email verification: a conflict must be found before the ledger token
 * is consumed, so a reconciliation-required outcome never restores access or marks the account
 * verified.
 */
it.effect(
  'returns reconciliation-required and never consumes the verification ledger when the subject was rebound',
  () => {
    let consumeCalls = 0;
    const fixture = makeMemoryRecoveryStore();
    const store: CommercePortalAuthRecoveryStore = {
      ...fixture.store,
      accountExists: () => Effect.succeed(true),
      consumeEmailVerificationWithAudit: () =>
        Effect.sync(() => {
          consumeCalls += 1;
          return Option.none<string>();
        }),
      findAccountSubjectForEmail: () => Effect.succeed(Option.some(REPLACEMENT_SUBJECT)),
      locateOtpChallenge: () => Effect.succeed(Option.none()),
      peekEmailVerificationLedger: () =>
        Effect.succeed(
          Option.some({ email: EMAIL, providerSubjectId: ORIGINAL_SUBJECT, tokenDigest: VERIFICATION_TOKEN_DIGEST }),
        ),
      readEmailVerificationIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
      readOtpIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
      readPasswordResetIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
      recordRecoveryReconciliation: () => Effect.void,
    };
    return runWithRecovery(successfulProvider(), store, (service) =>
      service.verifyEmail({ token: VERIFICATION_TOKEN }).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            expect(result).toStrictEqual({
              conflictClass: 'VERIFICATION_LEDGER_SUBJECT_MISMATCH',
              outcome: 'ACCOUNT_RECOVERY_RECONCILIATION_REQUIRED',
            });
            // No session change: the ledger token that would flip the account to verified is
            // never consumed, so no subject is ever bound by this call.
            expect(consumeCalls).toBe(0);
          }),
        ),
      ),
    );
  },
);

it.effect('serves only the declared recovery routes and keeps the verification route provider-free', () => {
  let resetCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: () =>
      Effect.sync(() => {
        resetCalls += 1;
        return { status: true };
      }),
  };
  return Effect.gen(function* declaredRecoveryRoutes() {
    const recovery = yield* runWithRecovery(provider, fixture.store, (service) => Effect.succeed(service));
    // The transport runs on the platform clock, so the ledger entry is seeded with a wall-clock expiry.
    expect(
      yield* fixture.store.registerEmailVerificationToken({
        email: EMAIL,
        expiresAt: VERIFICATION_TOKEN_EXPIRES_AT,
        providerSubjectId: ORIGINAL_SUBJECT,
        token: VERIFICATION_TOKEN,
      }),
    ).toBe(true);
    const app = yield* makeRecoveryTransport(recovery);

    const verification = yield* Effect.promise(() =>
      app.handler(
        new Request(
          `${recoveryRoute('/verify-email')}?token=${encodeURIComponent(Redacted.value(VERIFICATION_TOKEN))}`,
        ),
        transportContext,
      ),
    );
    expect(verification.status).toBe(200);
    expect(verification.headers.get('cache-control')).toBe('no-store');
    expect(verification.headers.get('pragma')).toBe('no-cache');
    expect(yield* Effect.promise(verification.json.bind(verification))).toStrictEqual({
      outcome: 'EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT',
    });
    expect(resetCalls).toBe(0);

    const reset = yield* Effect.promise(() =>
      app.handler(
        new Request(recoveryRoute('/reset-password'), {
          body: JSON.stringify({ newPassword: 'P'.repeat(24), token: 'reset-token' }),
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          method: 'POST',
        }),
        transportContext,
      ),
    );
    expect(reset.status).toBe(200);
    expect(yield* Effect.promise(reset.json.bind(reset))).toStrictEqual({
      outcome: 'ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT',
    });
    expect(resetCalls).toBe(1);

    const signUp = yield* Effect.promise(() =>
      app.handler(
        new Request(recoveryRoute('/sign-up/email'), {
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          method: 'POST',
        }),
        transportContext,
      ),
    );
    expect(signUp.status).toBe(404);
    expect(resetCalls).toBe(1);

    const wrongMethod = yield* Effect.promise(() =>
      app.handler(new Request(recoveryRoute('/request-password-reset')), transportContext),
    );
    expect(wrongMethod.status).toBe(404);
    expect(resetCalls).toBe(1);
  });
});

it.effect(
  'rejects expired and invalid email tokens through the typed recovery route without granting a session',
  () => {
    const fixture = makeMemoryRecoveryStore();
    return Effect.gen(function* invalidVerificationLinks() {
      const recovery = yield* runWithRecovery(successfulProvider(), fixture.store, (service) =>
        Effect.succeed(service),
      );
      yield* fixture.store.registerEmailVerificationToken({
        email: EMAIL,
        expiresAt: new Date(0),
        providerSubjectId: ORIGINAL_SUBJECT,
        token: VERIFICATION_TOKEN,
      });
      const app = yield* makeRecoveryTransport(recovery);
      for (const token of [Redacted.value(VERIFICATION_TOKEN), 'never-issued-token']) {
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request(`${recoveryRoute('/verify-email')}?${new URLSearchParams({ token })}`),
            transportContext,
          ),
        );
        expect(response.status).toBe(400);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.has('set-cookie')).toBe(false);
        const body: unknown = yield* Effect.promise(response.json.bind(response));
        expect(body).toMatchObject({ code: 'INVALID_TOKEN' });
        expect(JSON.stringify(body)).not.toContain(token);
      }
    });
  },
);

it.effect('spends the recovery budget before the provider is reached and then answers 429', () => {
  let requestCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    requestPasswordReset: () =>
      Effect.sync(() => {
        requestCalls += 1;
        return { message: 'If the account exists, an email was sent.', status: true };
      }),
  };
  return Effect.gen(function* recoveryBudgetLifecycle() {
    const recovery = yield* runWithRecovery(provider, fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const requestPasswordReset = () =>
      Effect.promise(() =>
        app.handler(
          new Request(recoveryRoute('/request-password-reset'), {
            body: JSON.stringify({ email: EMAIL }),
            headers: { 'content-type': 'application/json', origin: ORIGIN },
            method: 'POST',
          }),
          transportContext,
        ),
      );

    const budget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.recovery.max;
    for (let attempt = 0; attempt < budget; attempt += 1) {
      const granted = yield* requestPasswordReset();
      expect(granted.status).toBe(200);
    }

    const denied = yield* requestPasswordReset();
    expect(denied.status).toBe(429);
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect(requestCalls).toBe(budget);
    // Everything this window spent went to one key, and that key names the address the attempts
    // were for. A key of `${UNRESOLVED_PORTAL_AUTH_CLIENT_KEY}|/request-password-reset` would be
    // one counter for the whole deployment, spendable by any caller against every customer.
    expect(fixture.budgetKeys()).toStrictEqual([recoveryBudgetKey(EMAIL, '/request-password-reset')]);
  });
});

/**
 * This transport is mounted as a web handler, so no request carries a socket peer and the resolved
 * client is the same unattributable value for everybody. A budget keyed on that value alone would
 * be one counter for the whole deployment: the exhaustion above would have left every other
 * customer answering 429 on password recovery for the rest of the hour.
 */
it.effect('keeps one caller from spending every other customer recovery budget', () => {
  const fixture = makeMemoryRecoveryStore();
  return Effect.gen(function* recoveryBudgetIsolation() {
    const recovery = yield* runWithRecovery(successfulProvider(), fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const attempt = (email: string) =>
      Effect.promise(() =>
        app.handler(
          new Request(recoveryRoute('/request-password-reset'), {
            body: JSON.stringify({ email }),
            headers: { 'content-type': 'application/json', origin: ORIGIN },
            method: 'POST',
          }),
          transportContext,
        ),
      ).pipe(Effect.map((response) => response.status));

    const budget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.recovery.max;
    const targeted = yield* Effect.forEach(
      Array.from({ length: budget + 1 }, (_unused, index) => index),
      () => attempt(EMAIL),
      { concurrency: 1 },
    );
    expect(targeted).toStrictEqual([...Array.from({ length: budget }, () => 200), 429]);

    // The same window, a different account: the deployment still recovers its customers.
    expect(yield* attempt(BYSTANDER_EMAIL)).toBe(200);
    // Casing names the same account, so a re-cased address cannot mint itself a fresh budget.
    expect(yield* attempt(EMAIL.toUpperCase())).toBe(429);
    expect(fixture.budgetKeys()).toStrictEqual([
      recoveryBudgetKey(EMAIL, '/request-password-reset'),
      recoveryBudgetKey(BYSTANDER_EMAIL, '/request-password-reset'),
    ]);
  });
});

/**
 * The two token routes name their subject the same way, so one issued token's budget is its own:
 * a submitted token can only spend what its holder was issued.
 */
it.effect('keys the token recovery budgets on the submitted token', () => {
  const fixture = makeMemoryRecoveryStore();
  return Effect.gen(function* tokenScopedRecoveryBudgets() {
    const recovery = yield* runWithRecovery(successfulProvider(), fixture.store, (service) => Effect.succeed(service));
    expect(
      yield* fixture.store.registerEmailVerificationToken({
        email: EMAIL,
        expiresAt: VERIFICATION_TOKEN_EXPIRES_AT,
        providerSubjectId: ORIGINAL_SUBJECT,
        token: VERIFICATION_TOKEN,
      }),
    ).toBe(true);
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const reset = (token: string) =>
      Effect.promise(() =>
        app.handler(
          new Request(recoveryRoute('/reset-password'), {
            body: JSON.stringify({ newPassword: 'P'.repeat(24), token }),
            headers: { 'content-type': 'application/json', origin: ORIGIN },
            method: 'POST',
          }),
          transportContext,
        ),
      ).pipe(Effect.map((response) => response.status));

    expect(yield* reset('reset-token-one')).toBe(200);
    expect(yield* reset('reset-token-two')).toBe(200);
    const verification = yield* Effect.promise(() =>
      app.handler(
        new Request(
          `${recoveryRoute('/verify-email')}?token=${encodeURIComponent(Redacted.value(VERIFICATION_TOKEN))}`,
        ),
        transportContext,
      ),
    );
    expect(verification.status).toBe(200);

    expect(fixture.budgetKeys()).toStrictEqual([
      recoveryBudgetKey('reset-token-one', '/reset-password'),
      recoveryBudgetKey('reset-token-two', '/reset-password'),
      recoveryBudgetKey(Redacted.value(VERIFICATION_TOKEN), '/verify-email'),
    ]);
  });
});

it.effect('spends one store-backed budget across two independent HttpApi runtimes', () => {
  let requestCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    requestPasswordReset: () =>
      Effect.sync(() => {
        requestCalls += 1;
        return { message: 'If the account exists, an email was sent.', status: true };
      }),
  };
  return Effect.gen(function* sharedRecoveryBudgetLifecycle() {
    const recovery = yield* runWithRecovery(provider, fixture.store, (service) => Effect.succeed(service));
    // Two runtimes are built independently and share nothing but the one recovery store, exactly
    // as two replicas of the deployment do.
    const first = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const second = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const budget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.recovery.max;
    const attempts = Array.from({ length: budget + 1 }, (_unused, attempt) => (attempt % 2 === 0 ? first : second));

    const statuses = yield* Effect.forEach(
      attempts,
      (app) =>
        Effect.promise(() =>
          app.handler(
            new Request(recoveryRoute('/request-password-reset'), {
              body: JSON.stringify({ email: EMAIL }),
              headers: { 'content-type': 'application/json', origin: ORIGIN },
              method: 'POST',
            }),
            transportContext,
          ),
        ).pipe(Effect.map((response) => response.status)),
      { concurrency: 1 },
    );

    expect(statuses).toStrictEqual([...Array.from({ length: budget }, () => 200), 429]);
    expect(requestCalls).toBe(budget);
  });
});

it.effect('answers 503 when the recovery budget store cannot decide the step', () => {
  let requestCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    requestPasswordReset: () =>
      Effect.sync(() => {
        requestCalls += 1;
        return { message: 'If the account exists, an email was sent.', status: true };
      }),
  };
  const store: CommercePortalAuthRecoveryStore = {
    ...fixture.store,
    consumeRateLimitBudget: () =>
      Effect.fail(
        new CommercePortalAuthRecoveryUnavailable({
          operation: 'recovery-rate-limit',
          reason: 'test budget store failure',
        }),
      ),
  };
  return Effect.gen(function* unavailableRecoveryBudgetLifecycle() {
    const recovery = yield* runWithRecovery(provider, fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(store));
    const response = yield* Effect.promise(() =>
      app.handler(
        new Request(recoveryRoute('/request-password-reset'), {
          body: JSON.stringify({ email: EMAIL }),
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          method: 'POST',
        }),
        transportContext,
      ),
    );
    expect(response.status).toBe(503);
    expect(requestCalls).toBe(0);
  });
});

it.effect('rejects an untrusted origin before the recovery provider is reached', () => {
  let resetCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: () =>
      Effect.sync(() => {
        resetCalls += 1;
        return { status: true };
      }),
  };
  return Effect.gen(function* untrustedRecoveryOrigin() {
    const recovery = yield* runWithRecovery(provider, fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const response = yield* Effect.promise(() =>
      app.handler(
        new Request(recoveryRoute('/reset-password'), {
          body: JSON.stringify({ newPassword: 'P'.repeat(24), token: 'reset-token' }),
          headers: { 'content-type': 'application/json', origin: 'https://evil.example.test' },
          method: 'POST',
        }),
        transportContext,
      ),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(
      yield* Schema.decodeUnknownEffect(CommercePortalAuthRecoveryForbiddenProblemSchema)(
        yield* Effect.promise(response.json.bind(response)),
      ),
    ).toStrictEqual(commercePortalAuthRecoveryUntrustedOriginProblem);
    expect(resetCalls).toBe(0);
    // The gate runs before the budget: a refused request leaves the token's budget untouched.
    expect(fixture.budgetKeys()).toStrictEqual([]);
  });
});

/**
 * A recovery body is a CORS simple request, so a third-party page can drive a visitor's browser
 * into this handler without a preflight. The trusted-origin list is the only CSRF authority for
 * the route, and it must refuse such a request before the durable budget is touched — otherwise
 * the page could burn the named account's whole 3-per-hour budget and collect its 403 afterwards.
 */
it.effect('refuses a cross-origin recovery request before it can spend the budget', () => {
  let requestCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    requestPasswordReset: () =>
      Effect.sync(() => {
        requestCalls += 1;
        return { message: 'If the account exists, an email was sent.', status: true };
      }),
  };
  return Effect.gen(function* crossOriginRecoveryBudget() {
    const recovery = yield* runWithRecovery(provider, fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const attempt = (origin: string) =>
      Effect.promise(() =>
        app.handler(
          new Request(recoveryRoute('/request-password-reset'), {
            body: JSON.stringify({ email: EMAIL }),
            headers: { 'content-type': 'application/json', origin },
            method: 'POST',
          }),
          transportContext,
        ),
      ).pipe(Effect.map((response) => response.status));

    const budget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.recovery.max;
    const forged = yield* Effect.forEach(
      Array.from({ length: budget + 1 }, (_unused, index) => index),
      () => attempt('https://attacker.example.test'),
      { concurrency: 1 },
    );
    expect(forged).toStrictEqual(Array.from({ length: budget + 1 }, () => 403));
    expect(requestCalls).toBe(0);
    expect(fixture.budgetKeys()).toStrictEqual([]);

    // The victim's own budget is untouched: the first genuine attempt still reaches the provider.
    expect(yield* attempt(ORIGIN)).toBe(200);
    expect(requestCalls).toBe(1);
  });
});

it.effect('rejects an unexpected reset field before the recovery provider is reached', () => {
  let resetCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: () =>
      Effect.sync(() => {
        resetCalls += 1;
        return { status: true };
      }),
  };
  return Effect.gen(function* unexpectedResetField() {
    const recovery = yield* runWithRecovery(provider, fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery);
    const response = yield* Effect.promise(() =>
      app.handler(
        new Request(recoveryRoute('/reset-password'), {
          body: JSON.stringify({ callbackURL: 'https://evil.example.test', newPassword: 'P'.repeat(24), token: 'x' }),
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          method: 'POST',
        }),
        transportContext,
      ),
    );
    expect(response.status).toBe(400);
    expect(
      yield* Schema.decodeUnknownEffect(CommercePortalAuthRecoveryInvalidProblemSchema)(
        yield* Effect.promise(response.json.bind(response)),
      ),
    ).toStrictEqual(commercePortalAuthRecoveryInvalidProblem);
    expect(resetCalls).toBe(0);
  });
});

it.effect('returns a no-store pending response for the password reset callback without echoing its token', () => {
  const fixture = makeMemoryRecoveryStore();
  return Effect.gen(function* resetCallbackLifecycle() {
    const recovery = yield* runWithRecovery(successfulProvider(), fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery);
    const response = yield* Effect.promise(() =>
      app.handler(
        new Request(`${recoveryRoute('/reset-password/raw-reset-token')}?callbackURL=%2Freset-password`),
        transportContext,
      ),
    );
    const body = yield* Effect.promise(response.json.bind(response));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body).toStrictEqual({
      callbackURL: `${ORIGIN}/reset-password`,
      outcome: 'PASSWORD_RESET_PENDING',
    });
    expect(JSON.stringify(body)).not.toContain('raw-reset-token');
  });
});

it.effect('rejects an untrusted password reset callback URL before any provider call', () => {
  let resetCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: () =>
      Effect.sync(() => {
        resetCalls += 1;
        return { status: true };
      }),
  };
  return Effect.gen(function* invalidResetCallbackLifecycle() {
    const recovery = yield* runWithRecovery(provider, fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery);
    const response = yield* Effect.promise(() =>
      app.handler(
        new Request(
          `${recoveryRoute('/reset-password/raw-reset-token')}?callbackURL=https%3A%2F%2Fevil.example.test%2Freset`,
        ),
        transportContext,
      ),
    );
    expect(response.status).toBe(403);
    expect(
      yield* Schema.decodeUnknownEffect(CommercePortalAuthRecoveryForbiddenProblemSchema)(
        yield* Effect.promise(response.json.bind(response)),
      ),
    ).toStrictEqual(commercePortalAuthRecoveryInvalidCallbackProblem);
    expect(resetCalls).toBe(0);
  });
});

it.effect('spends one budget for email verification, which the owner ledger serves alone', () => {
  const fixture = makeMemoryRecoveryStore();
  return Effect.gen(function* verifyEmailBudgetLifecycle() {
    const recovery = yield* runWithRecovery(successfulProvider(), fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const budget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.default.max;
    const submit = (token: string) =>
      Effect.promise(() =>
        app.handler(new Request(`${recoveryRoute('/verify-email')}?token=${token}`), transportContext),
      ).pipe(Effect.map((response) => response.status));
    const statuses = yield* Effect.forEach(
      Array.from({ length: budget + 1 }, (_unused, attempt) => attempt),
      () => submit('replayed-verification-token'),
      { concurrency: 1 },
    );
    // Better Auth never sees this route, so the owner's durable budget is the only ceiling on what
    // one submitted token can drive — the ledger consumes it once and every further submission is
    // a replay the owner has to stop serving.
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.slice(0, budget).every((status) => status !== 429)).toBe(true);
    // And that ceiling is the token's own. A counter shared by the route would be one counter for
    // the whole deployment — this exhausted window would have denied every other customer's
    // verification link, which is precisely what a caller who can pick the token must not be able
    // to do. What bounds *guessing* is the token: it is high-entropy, single-use and consumed by
    // the owner ledger, and a guesser varying the token side-steps any shared counter anyway.
    expect(yield* submit('another-customers-verification-token')).not.toBe(429);
  });
});

it.effect('ignores a forged forwarded-for hop when keying the recovery budget', () => {
  const fixture = makeMemoryRecoveryStore();
  return Effect.gen(function* forgedForwardedForLifecycle() {
    const recovery = yield* runWithRecovery(successfulProvider(), fixture.store, (service) => Effect.succeed(service));
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const budget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.recovery.max;
    const statuses = yield* Effect.forEach(
      Array.from({ length: budget + 1 }, (_unused, attempt) => attempt),
      (attempt) =>
        Effect.promise(() =>
          app.handler(
            new Request(recoveryRoute('/request-password-reset'), {
              body: JSON.stringify({ email: EMAIL }),
              headers: {
                'content-type': 'application/json',
                origin: ORIGIN,
                // A caller-chosen value: with no trusted proxy declared it must not open a budget.
                'x-forwarded-for': `203.0.113.${attempt}`,
              },
              method: 'POST',
            }),
            transportContext,
          ),
        ).pipe(Effect.map((response) => response.status)),
      { concurrency: 1 },
    );
    expect(statuses).toStrictEqual([...Array.from({ length: budget }, () => 200), 429]);
  });
});

/**
 * The recorder these evidence tests drive. `failing` names the one event type whose insert refuses,
 * so a test can prove exactly which row the operation depends on without failing the others.
 */
const makeRecordingRecorder = (failing?: string) => {
  const events: CommercePortalAuthAuditEvent[] = [];
  const recorder: CommercePortalAuthAuditRecorder = {
    record: (event) =>
      event.eventType === failing
        ? Effect.fail(new CommercePortalAuthAuditUnavailable({ operation: 'audit-insert', reason: 'store is down' }))
        : Effect.sync(() => {
            events.push(event);
          }),
  };
  return { events: () => events, recorder };
};

const runAuditedRecovery = <Value>(
  recorder: CommercePortalAuthAuditRecorder,
  provider: CommercePortalAuthRecoveryProvider,
  store: CommercePortalAuthRecoveryStore,
  invoke: (service: CommercePortalAuthRecoveryService['Service']) => Effect.Effect<Value, unknown>,
) =>
  makeCommercePortalAuthRecoveryService(recorder).pipe(
    Effect.provideService(CommercePortalAuthRecoveryProviderService, provider),
    Effect.provideService(CommercePortalAuthRecoveryStoreService, store),
    Effect.provideServiceEffect(
      CommercePortalAuthRecoveryReconciliationService,
      makeCommercePortalAuthRecoveryReconciliation().pipe(
        Effect.provideService(CommercePortalAuthRecoveryStoreService, store),
      ),
    ),
    Effect.flatMap(invoke),
  );

const noConsume = (): void => {};

/**
 * The reset's completion row is written by the ledger transaction rather than by the recorder, so
 * this fixture hands it to the same callback that observes the consumption: the two are one write.
 */
const resetLedgerStore = (
  fixture: MemoryRecoveryStoreFixture,
  onConsume: (audit: CommercePortalAuthAuditEvent) => void,
): CommercePortalAuthRecoveryStore =>
  ({
    ...fixture.store,
    accountExists: () => Effect.succeed(true),
    consumePasswordResetLedgerWithAudit: (input) => Effect.sync(() => onConsume(input.audit)),
    findAccountSubjectForEmail: () => Effect.succeed(Option.some(ORIGINAL_SUBJECT)),
    locateOtpChallenge: () => Effect.succeed(Option.none()),
    peekPasswordResetLedger: () =>
      Effect.succeed(
        Option.some({ email: EMAIL, providerSubjectId: ORIGINAL_SUBJECT, tokenDigest: RESET_TOKEN_DIGEST }),
      ),
    readEmailVerificationIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    readOtpIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
    readPasswordResetIssuanceState: () => Effect.succeed('NOT_LOCATED' as const),
  }) satisfies CommercePortalAuthRecoveryStore;

it.effect('refuses the password reset when the pre-mutation intent row cannot be written', () => {
  let resetCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: () =>
      Effect.sync(() => {
        resetCalls += 1;
        return { status: true };
      }),
  };
  const recording = makeRecordingRecorder('commerce.portal-auth.recovery-reset-requested.v1');
  return Effect.gen(function* resetIntentIsStrict() {
    const outcome = yield* Effect.result(
      runAuditedRecovery(recording.recorder, provider, resetLedgerStore(fixture, noConsume), (service) =>
        service.resetPassword({ newPassword: Redacted.make('P'.repeat(24)), token: Redacted.make('reset-token') }),
      ),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toBeInstanceOf(CommercePortalAuthRecoveryUnavailable);
    }
    // A deployment that cannot record the attempt does not make it: the customer's password is
    // never changed behind an audit trail that would have no row for it.
    expect(resetCalls).toBe(0);
  });
});

it.effect('refuses a recovery request when its intent row cannot be written, before the provider is asked', () => {
  let requestCalls = 0;
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    requestPasswordReset: () =>
      Effect.sync(() => {
        requestCalls += 1;
        return { message: 'sent', status: true };
      }),
  };
  const recording = makeRecordingRecorder('commerce.portal-auth.recovery-started.v1');
  return Effect.gen(function* recoveryStartIntentIsStrict() {
    const outcome = yield* Effect.result(
      runAuditedRecovery(recording.recorder, provider, makeMemoryRecoveryStore().store, (service) =>
        service.requestPasswordReset({ email: 'customer@example.test' }),
      ),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toBeInstanceOf(CommercePortalAuthRecoveryUnavailable);
    }
    expect(requestCalls).toBe(0);
  });
});

it.effect('records the recovery request as a strict intent row before the provider and a completion row after', () => {
  const order: string[] = [];
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    requestPasswordReset: () =>
      Effect.sync(() => {
        order.push('provider');
        return { message: 'sent', status: true };
      }),
  };
  const recording = makeRecordingRecorder();
  return Effect.gen(function* recoveryStartEvidence() {
    yield* runAuditedRecovery(recording.recorder, provider, makeMemoryRecoveryStore().store, (service) =>
      service.requestPasswordReset({ email: 'customer@example.test' }),
    );
    expect(order).toStrictEqual(['provider']);
    expect(recording.events().map((event) => [event.eventType, event.outcome, event.providerSubjectId])).toStrictEqual([
      ['commerce.portal-auth.recovery-started.v1', 'requested', undefined],
      ['commerce.portal-auth.recovery-started.v1', 'success', undefined],
    ]);
  });
});

it.effect('records the reset intent before the provider call and names the ledger subject on both rows', () => {
  const consumedAudits: CommercePortalAuthAuditEvent[] = [];
  const order: string[] = [];
  const fixture = makeMemoryRecoveryStore();
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    resetPassword: () =>
      Effect.sync(() => {
        order.push('provider');
        return { status: true };
      }),
  };
  const recording = makeRecordingRecorder();
  return Effect.gen(function* resetEvidenceOrdering() {
    yield* runAuditedRecovery(
      recording.recorder,
      provider,
      resetLedgerStore(fixture, (audit) => {
        consumedAudits.push(audit);
      }),
      (service) =>
        service.resetPassword({ newPassword: Redacted.make('P'.repeat(24)), token: Redacted.make('reset-token') }),
    );
    const [intent] = recording.events();
    expect(intent?.eventType).toBe('commerce.portal-auth.recovery-reset-requested.v1');
    expect(intent?.outcome).toBe('requested');
    expect(intent?.providerSubjectId).toBe(ORIGINAL_SUBJECT);
    expect(intent?.correlationDigest).toBe(RESET_TOKEN_DIGEST);
    // The intent row is durable before Better Auth is asked to change anything.
    expect(order).toStrictEqual(['provider']);
    // The completion row never goes through the recorder: it commits inside the ledger transaction
    // that retires the spent token, so exactly one write carries both.
    expect(recording.events()).toHaveLength(1);
    expect(consumedAudits).toHaveLength(1);
    const [completion] = consumedAudits;
    expect(completion?.eventType).toBe('commerce.portal-auth.recovery-completed.v1');
    expect(completion?.outcome).toBe('success');
    // Without the subject the completed reset is the one recovery event nobody can attribute.
    expect(completion?.providerSubjectId).toBe(ORIGINAL_SUBJECT);
    expect(completion?.correlationDigest).toBe(RESET_TOKEN_DIGEST);
  });
});

it.effect('refuses email verification when the pre-mutation intent row cannot be written', () => {
  let consumeCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const store: CommercePortalAuthRecoveryStore = {
    ...fixture.store,
    consumeEmailVerificationWithAudit: () =>
      Effect.sync(() => {
        consumeCalls += 1;
        return Option.some(ORIGINAL_SUBJECT);
      }),
  };
  const recording = makeRecordingRecorder('commerce.portal-auth.email-verification-requested.v1');
  return Effect.gen(function* verifyIntentIsStrict() {
    const outcome = yield* Effect.result(
      runAuditedRecovery(recording.recorder, successfulProvider(), store, (service) =>
        service.verifyEmail({ token: VERIFICATION_TOKEN }),
      ),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toBeInstanceOf(CommercePortalAuthRecoveryUnavailable);
    }
    // The address is never marked verified when the deployment cannot record that it was.
    expect(consumeCalls).toBe(0);
  });
});

/**
 * The verification ledger store, wired to the same fixture that names it. Consuming the token and
 * writing the completion row are one write in `consumeEmailVerificationWithAudit`, so this fixture
 * hands both to the same callback the reset-ledger fixture above uses; it never touches the fixture's
 * own token bookkeeping, which is exactly how `resetLedgerStore` treats the reset ledger above.
 */
const verificationLedgerStore = (
  fixture: MemoryRecoveryStoreFixture,
  onConsume: (audit: CommercePortalAuthAuditEvent) => void,
): CommercePortalAuthRecoveryStore =>
  ({
    ...fixture.store,
    consumeEmailVerificationWithAudit: (input) =>
      Effect.sync(() => {
        onConsume(input.audit);
        return Option.some(ORIGINAL_SUBJECT);
      }),
    peekEmailVerificationLedger: () =>
      Effect.succeed(
        Option.some({ email: EMAIL, providerSubjectId: ORIGINAL_SUBJECT, tokenDigest: VERIFICATION_TOKEN_DIGEST }),
      ),
  }) satisfies CommercePortalAuthRecoveryStore;

it.effect(
  'records the verification completion row inside the same consumption write and names the ledger subject on both rows',
  () => {
    const consumedAudits: CommercePortalAuthAuditEvent[] = [];
    const fixture = makeMemoryRecoveryStore();
    const recording = makeRecordingRecorder();
    return Effect.gen(function* verifyEvidenceOrdering() {
      yield* runAuditedRecovery(
        recording.recorder,
        successfulProvider(),
        verificationLedgerStore(fixture, (audit) => {
          consumedAudits.push(audit);
        }),
        (service) => service.verifyEmail({ token: VERIFICATION_TOKEN }),
      );
      const [intent] = recording.events();
      expect(intent?.eventType).toBe('commerce.portal-auth.email-verification-requested.v1');
      expect(intent?.outcome).toBe('requested');
      expect(intent?.providerSubjectId).toBe(ORIGINAL_SUBJECT);
      expect(intent?.correlationDigest).toBe(VERIFICATION_TOKEN_DIGEST);
      // The completion row never goes through the recorder: it commits inside the ledger write that
      // consumes the token, so exactly one write carries both.
      expect(recording.events()).toHaveLength(1);
      expect(consumedAudits).toHaveLength(1);
      const [completion] = consumedAudits;
      expect(completion?.eventType).toBe('commerce.portal-auth.email-verification-consumed.v1');
      expect(completion?.outcome).toBe('success');
      expect(completion?.providerSubjectId).toBe(ORIGINAL_SUBJECT);
      expect(completion?.correlationDigest).toBe(VERIFICATION_TOKEN_DIGEST);
    });
  },
);

it.effect('refuses email verification when the completion transaction fails, leaving the address unverified', () => {
  let consumeCalls = 0;
  const fixture = makeMemoryRecoveryStore();
  const store: CommercePortalAuthRecoveryStore = {
    ...fixture.store,
    consumeEmailVerificationWithAudit: () =>
      Effect.sync(() => {
        consumeCalls += 1;
      }).pipe(
        Effect.flatMap(() =>
          Effect.fail(
            new CommercePortalAuthRecoveryUnavailable({
              operation: 'verification-token-consume-audit',
              reason: 'the completion transaction was refused',
            }),
          ),
        ),
      ),
    peekEmailVerificationLedger: () =>
      Effect.succeed(
        Option.some({ email: EMAIL, providerSubjectId: ORIGINAL_SUBJECT, tokenDigest: VERIFICATION_TOKEN_DIGEST }),
      ),
  };
  return Effect.gen(function* verifyCompletionIsStrict() {
    const outcome = yield* Effect.result(
      runWithRecovery(successfulProvider(), store, (service) => service.verifyEmail({ token: VERIFICATION_TOKEN })),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toBeInstanceOf(CommercePortalAuthRecoveryUnavailable);
    }
    // The store attempted the consumption exactly once, and its own transaction is what must
    // undo the flip when the completion row cannot be written — this service call makes no
    // separate mutation the caller could see succeed while evidence is lost. Without the fix (a
    // lenient emit after a separately-committed consume) this assertion would still pass while
    // the address was already marked verified — the atomicity is what the store-level and
    // integration tests prove.
    expect(consumeCalls).toBe(1);
  });
});

it.effect('resends only by normalized email with no subject, session or account lookup', () => {
  const inputs: Parameters<CommercePortalAuthRecoveryProvider['sendVerificationEmail']>[0][] = [];
  const fixture = makeMemoryRecoveryStore();
  const store: CommercePortalAuthRecoveryStore = {
    ...fixture.store,
    findAccountSubjectForEmail: () => Effect.die('Resend must not disclose a local account lookup'),
  };
  const provider: CommercePortalAuthRecoveryProvider = {
    ...successfulProvider(),
    sendVerificationEmail: (input) =>
      Effect.sync(() => {
        inputs.push(input);
        return { status: true };
      }),
  };
  return runWithRecovery(provider, store, (service) =>
    Effect.gen(function* anonymousResend() {
      for (const email of [EMAIL.toUpperCase(), 'unknown@example.test', 'verified@example.test']) {
        expect(
          yield* service.requestEmailVerification({ email }, new URL('https://storefront.example.test')),
        ).toStrictEqual({
          outcome: 'EMAIL_VERIFICATION_STARTED',
        });
      }
      expect(inputs).toStrictEqual([
        { body: { callbackURL: 'https://storefront.example.test/', email: EMAIL } },
        { body: { callbackURL: 'https://storefront.example.test/', email: 'unknown@example.test' } },
        { body: { callbackURL: 'https://storefront.example.test/', email: 'verified@example.test' } },
      ]);
    }),
  );
});

it.effect('enforces independent durable address and verified caller resend budgets without enumeration', () =>
  Effect.gen(function* verificationResendBudgets() {
    let deliveries = 0;
    const fixture = makeMemoryRecoveryStore();
    const recovery = yield* runWithRecovery(
      {
        ...successfulProvider(),
        sendVerificationEmail: () =>
          Effect.sync(() => {
            deliveries += 1;
            return { status: true };
          }),
      },
      fixture.store,
      Effect.succeed,
    );
    const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
    const resend = (email: string, principalId?: string) =>
      Effect.gen(function* resendRequest() {
        const token = yield* app.issueGatewayAssertion(principalId);
        return yield* Effect.promise(() =>
          app.handler(
            new Request(recoveryRoute('/send-verification-email'), {
              body: JSON.stringify({ email }),
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: ORIGIN },
              method: 'POST',
            }),
            transportContext,
          ),
        );
      });
    for (let attempt = 0; attempt < COMMERCE_PORTAL_AUTH_POLICY.rateLimit.recovery.max; attempt += 1) {
      const response = yield* resend(EMAIL);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.has('set-cookie')).toBe(false);
      expect(yield* Effect.promise(response.json.bind(response))).toStrictEqual({
        outcome: 'EMAIL_VERIFICATION_STARTED',
      });
    }
    expect((yield* resend(EMAIL.toUpperCase())).status).toBe(429);
    expect((yield* resend(EMAIL, '10000000-0000-4000-8000-000000000020')).status).toBe(429);
    // A different address still works, while the same verified caller cannot fan out indefinitely.
    const callerBudget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.verificationCaller.max;
    for (let attempt = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.recovery.max + 1; attempt < callerBudget; attempt += 1) {
      expect((yield* resend(`unknown-${attempt}@example.test`)).status).toBe(200);
    }
    expect((yield* resend('one-more-unknown@example.test')).status).toBe(429);
    expect(deliveries).toBe(callerBudget - 1);
    expect(fixture.budgetKeys().some((key) => key.includes(EMAIL))).toBe(false);
  }),
);

it.effect(
  'rejects foreign origins, missing gateway identity and injected subjects before resend budgets or delivery',
  () =>
    Effect.gen(function* verificationResendGuards() {
      let deliveries = 0;
      const fixture = makeMemoryRecoveryStore();
      const recovery = yield* runWithRecovery(
        {
          ...successfulProvider(),
          sendVerificationEmail: () =>
            Effect.sync(() => {
              deliveries += 1;
              return { status: true };
            }),
        },
        fixture.store,
        Effect.succeed,
      );
      const app = yield* makeRecoveryTransport(recovery, makeCommercePortalAuthRecoveryRateLimit(fixture.store));
      for (const [origin, body, status] of [
        ['https://attacker.example.test', { email: EMAIL }, 403],
        [ORIGIN, { email: EMAIL }, 401],
        [ORIGIN, { email: EMAIL, providerSubjectId: ORIGINAL_SUBJECT }, 400],
      ] as const) {
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request(recoveryRoute('/send-verification-email'), {
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json', origin },
              method: 'POST',
            }),
            transportContext,
          ),
        );
        expect(response.status).toBe(status);
        expect(response.headers.has('set-cookie')).toBe(false);
      }
      expect(fixture.budgetKeys()).toStrictEqual([]);
      expect(deliveries).toBe(0);
    }),
);

it.effect('fails resend closed when the durable budget cannot answer', () =>
  Effect.gen(function* unavailableResendBudget() {
    let deliveries = 0;
    const recovery = yield* runWithRecovery(
      {
        ...successfulProvider(),
        sendVerificationEmail: () =>
          Effect.sync(() => {
            deliveries += 1;
            return { status: true };
          }),
      },
      makeMemoryRecoveryStore().store,
      Effect.succeed,
    );
    const app = yield* makeRecoveryTransport(recovery, {
      consume: () => Effect.fail(new CommercePortalAuthRecoveryProviderFailure({ operation: 'recovery-rate-limit' })),
    });
    const token = yield* app.issueGatewayAssertion();
    const response = yield* Effect.promise(() =>
      app.handler(
        new Request(recoveryRoute('/send-verification-email'), {
          body: JSON.stringify({ email: EMAIL }),
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: ORIGIN },
          method: 'POST',
        }),
        transportContext,
      ),
    );
    expect(response.status).toBe(503);
    expect(deliveries).toBe(0);
  }),
);
