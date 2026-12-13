import { createHmac, randomUUID } from 'node:crypto';
import {
  enrollmentApplicationCompositionLayer,
  enrollmentApplicationCompositionRevision,
  enrollmentApplicationCompositionSnapshot,
  enrollmentApplicationCompositionVerificationLayer,
  makeEnrollmentApplicationCompositionSnapshot,
} from '../support/enrollment-application-composition.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

import {
  ContextAccessLive,
  CoreDatabasePool,
  CorePersistenceLive,
  DATABASE_POOLS,
  DatabaseConfigLive,
} from '@app/core-runtime';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ResendEmailDeliveryConfig, ResendEmailDeliveryLive } from '@app/email-delivery/resend';
import { FetchHttpClient } from 'effect/http';
import { eq, like, sql } from 'drizzle-orm';
import { Config, Context, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { layer as nodeServicesLayer } from '@effect/platform-node/NodeServices';
import { expect, it } from 'effect-rstest';

import {
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
} from '../../../../packages/core-runtime/src/auth/gateway-assertion-redemption.ts';
import { makeCoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../../../packages/core-runtime/src/db/config.ts';
import {
  accessWorkloadBindings,
  actionInvocations,
  auditEvents,
  dataAccessEvents,
  evidenceReferences,
  legalEntities,
  principalAuthBindings,
  principals,
  tenantModuleStates,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  commerceCustomerContextActionRuntimeAwaitingOwnerPreparation,
  commercePortalAuthRealmLive,
  configuredGatewayAssertionRedemptionLive,
  makeCommerceCustomerContextApiRuntime,
  productionActionRuntimeLive,
  productionReadRuntimeLive,
} from '../../api/index.ts';
import {
  CommercePortalAuthEnrollmentAttemptProjectionSchema,
  CommercePortalAuthEnrollmentStartInputSchema,
} from '../../api/portal-auth/enrollment/contracts.ts';
import type { CommercePortalAuthEnrollmentStartInput } from '../../api/portal-auth/enrollment/contracts.ts';
import {
  commercePortalAuthEnrollmentAccountCreationOutcome,
  commercePortalAuthEnrollmentAccountOwner,
  commercePortalAuthEnrollmentAccountVerificationOutcome,
  commercePortalAuthEnrollmentOwesTransitionOutcome,
} from '../../api/portal-auth/enrollment/http.ts';
import {
  commercePortalAuthEnrollmentAccountCreationClaim,
  commercePortalAuthEnrollmentAccountVerificationClaim,
  commercePortalAuthEnrollmentIntent,
} from '../../api/portal-auth/enrollment/intent.ts';
import type { CommercePortalAuthEnrollmentTransitionClaim } from '../../api/portal-auth/enrollment/intent.ts';
import { commercePortalAuthEnrollmentSessionSubject } from '../../api/portal-auth/enrollment/session-subject.ts';
import { CommercePortalAuthAccountLookupService } from '../../api/portal-auth/provider/account-lookup-service.ts';
import { CommercePortalAuthInstance, makeCommercePortalAuth } from '../../api/portal-auth/provider/auth.ts';
import { CommercePortalAuthService } from '../../api/portal-auth/session/auth-service.ts';
import { CommercePortalAuthSessionLifecycle } from '../../api/portal-auth/session/lifecycle-service.ts';
import { PORTAL_ACCOUNT_VERIFICATION_TRANSITION_KEY } from '../../src/enrollment/journeys/existing-account.ts';
import { CommercePortalAuthAccountCreationRejected } from '../../api/portal-auth/provider/account-creation-rejected.ts';
import { CommercePortalAuthAccountCreationService } from '../../api/portal-auth/provider/account-create.ts';
import { CommercePortalAuthAccountCreationUnavailable } from '../../api/portal-auth/provider/account-creation-unavailable.ts';
import { CommercePortalAuthConfig } from '../../api/portal-auth/provider/config-service.ts';
import { COMMERCE_PORTAL_AUTH_POLICY, parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import { CommerceCoreIdentityClientConfig } from '../../api/portal-auth/provider/core-identity-client-config.ts';
import { everyTenantTestCredentials } from '../support/tenant-workload-credentials.ts';
import { CommerceCoreIdentityClientLive } from '../../api/portal-auth/provider/core-identity-client.ts';
import {
  claimedOrIndeterminate,
  commerceEnrollmentAttemptPersistenceForTransaction,
} from '../../src/enrollment/attempts/attempt-persistence.ts';
import {
  CommerceEnrollmentAttemptConflict,
  CommerceEnrollmentAttemptIndeterminate,
  CommerceEnrollmentAttemptNotFound,
} from '../../src/enrollment/attempts/errors.ts';
import { CommercePortalAuthAccountLookupLive } from '../../src/portal-auth/persistence/portal-auth-account-lookup.ts';
import {
  CommerceEnrollmentContinuation,
  CommerceEnrollmentContinuationLive,
} from '../../src/enrollment/continuation/enrollment-continuation.ts';
import { CommerceEnrollmentOwnerEffectRegistryLive } from '../../src/enrollment/orchestration/owner-effect-registry.ts';
import { CommerceEnrollmentOwnerTransactionRunnerLive } from '../../src/enrollment/orchestration/owner-transaction-runner.ts';
import { commerceEnrollmentOwnerTransitionPreparationLive } from '../../src/enrollment/orchestration/owner-transition-composition.ts';
import { CommerceEnrollmentPreparationSubjectResolverLive } from '../../src/enrollment/orchestration/preparation-subject.ts';
import {
  CommerceEnrollmentOwnerTransitionPreparation,
  PORTAL_ACCOUNT_CREATION_TRANSITION_KEY,
  PORTAL_AUTH_OWNER_MODULE_KEY,
  RECORD_PORTAL_ENROLLMENT_OUTCOME_ACTION_KEY,
} from '../../src/enrollment/orchestration/prepared-owner-authority.ts';
import type { CommerceEnrollmentPreparedOwnerBinding } from '../../src/enrollment/orchestration/prepared-owner-authority.ts';
import {
  ClaimEnrollmentTransitionInputSchema,
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentModuleKeySchema,
  EnrollmentPrincipalIdSchema,
  EnrollmentTenantIdSchema,
  EnrollmentTransitionKeySchema,
} from '../../shared/enrollment-contracts.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import {
  BIND_RETAIL_PORTAL_PROFILE_TRANSITION_KEY,
  COMMERCE_CUSTOMER_CONTEXT_OWNER_MODULE_KEY,
  ENSURE_RETAIL_CUSTOMER_PROFILE_TRANSITION_KEY,
  PARTY_CANDIDATE_SUBMISSION_TRANSITION_KEY,
  PARTY_REGISTRY_OWNER_MODULE_KEY,
} from '../../src/enrollment/journeys/retail-self-enrollment-contracts.ts';
import {
  CommercePortalAuthDatabaseLive,
  makeCommercePortalAuthDatabase,
} from '../../src/portal-auth/persistence/portal-auth-database.ts';
import { CommercePortalAuthAccountCreationReconciliationLive } from '../../src/portal-auth/persistence/portal-auth-account-creation-reconciliation.ts';
import { rateLimit, user, verification } from '../../src/portal-auth/persistence/portal-auth-tables.ts';
import {
  expireEnrollmentAcceptanceLeases,
  makeEnrollmentAcceptanceFixture,
  readEnrollmentAcceptanceAttempt,
  readEnrollmentAcceptanceOperations,
  startEnrollmentAcceptanceAttempt,
} from '../support/enrollment-acceptance-fixture.ts';
import type { EnrollmentAcceptanceFixture } from '../support/enrollment-acceptance-fixture.ts';
import {
  issueAcceptanceGatewayAssertion,
  makeAcceptanceGatewayIssuer,
} from '../support/enrollment-acceptance-identity-gateway-assertion.ts';
import type { AcceptanceGatewayIssuer } from '../support/enrollment-acceptance-identity-gateway-assertion.ts';
import {
  issueCounterpartyAccessInvitation,
  makeCounterpartyInvitationRealm,
} from '../support/counterparty-invitation-acceptance.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../support/counterparty-invitation-proof-capture.ts';
import { acquireOutlivingCleanup } from '../../../../packages/core-runtime/tests/support/database.ts';
import { fixturePreflightDatabaseLive } from '../support/database-identities.ts';

const TEST_STOREFRONT_ORIGIN = 'https://storefront.example.test';

/**
 * The enrollment start path through the deployed composition, on real PostgreSQL.
 *
 * Until this wave the composition root mounted a fail-closed account-creation leaf, so the two
 * halves of the start path — the durable Attempt that authorizes one exact provider invocation, and
 * the Better Auth sign-up that invocation permits — had never been composed together in a
 * deployment. These scenarios assemble the installed realm exactly as `api/index.ts` does and pin
 * both halves: the capability is the real two-party one, and the route that dispatches through it
 * is reachable only under ordinary governance.
 */

const ORIGIN = 'http://localhost:3020';
const SECRET = 'd'.repeat(64);

const providerDatabaseUrl = Config.Redacted('COMMERCE_PORTAL_AUTH_DATABASE_URL').pipe(
  Config.orElse(() => Config.Redacted('DATABASE_URL')),
);

/** Resend is answered locally: creation now awaits delivery, so the transport must accept. */
const acceptingResendFetch: typeof fetch = (input, init) => {
  const request = new Request(input, init);
  expect(request.url).toBe('https://api.resend.com/emails');
  return Promise.resolve(Response.json({ id: 'accepted' }));
};

const unavailableResendFetch: typeof fetch = () =>
  Promise.resolve(new Response('temporarily unavailable', { status: 503 }));

const emailDeliveryConfigurationFor = (deliveryFetch: typeof fetch) =>
  Layer.mergeAll(
    Layer.succeed(ResendEmailDeliveryConfig, {
      apiKey: Redacted.make('re_commerce_enrollment_journeys_http'),
      endpoint: 'https://api.resend.com/emails',
      from: 'no-reply@commerce.example.test',
    }),
    Layer.succeed(FetchHttpClient.Fetch, deliveryFetch),
  );

/** The realm a host that opted in gets, assembled from the same layer the composition root uses. */
const configuredRealmLive = Effect.fnUntraced(function* configuredRealmLive(
  deliveryFetch: typeof fetch = acceptingResendFetch,
) {
  const databaseUrl = yield* providerDatabaseUrl;
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(databaseUrl),
    COMMERCE_PORTAL_AUTH_SECRET: SECRET,
    COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: ORIGIN,
    COMMERCE_PORTAL_AUTH_URL: ORIGIN,
  });
  return commercePortalAuthRealmLive.pipe(
    Layer.provide(
      ResendEmailDeliveryLive.pipe(
        Layer.provide(FetchHttpClient.layer),
        // FetchHttpClient selects Fetch at send time, not when its layer is built.
        // Keep this scenario's transport in the realm callback's captured Context.
        Layer.provideMerge(emailDeliveryConfigurationFor(deliveryFetch)),
      ),
    ),
    Layer.provideMerge(Layer.succeed(CommercePortalAuthConfig, configuration)),
  );
});

const configuredRuntime = Effect.acquireRelease(
  Effect.gen(function* buildConfiguredRuntime() {
    const realmLive = yield* configuredRealmLive();
    const snapshot = yield* enrollmentApplicationCompositionSnapshot;
    return makeCommerceCustomerContextApiRuntime(
      productionReadRuntimeLive,
      productionActionRuntimeLive,
      configuredGatewayAssertionRedemptionLive,
      realmLive,
      enrollmentApplicationCompositionVerificationLayer(snapshot),
      DatabaseConfigLive,
      ContextAccessLive,
    ).createHandler();
  }),
  (runtime) => Effect.promise(async () => await runtime.dispose()),
);

/** Removes the provider account a start really created, so the directory is left as it was found. */
const removePortalAccountsOnClose = Effect.fnUntraced(function* removePortalAccountsOnClose(email: string) {
  const databaseUrl = yield* providerDatabaseUrl;
  const database = yield* acquireOutlivingCleanup(
    makeCommercePortalAuthDatabase({ connectionString: databaseUrl }),
  ).pipe(Effect.orDie);
  yield* Effect.addFinalizer(() =>
    database.executor
      .transaction((transaction) =>
        Effect.gen(function* deleteCreatedAccount() {
          yield* transaction.delete(user).where(eq(user.email, email));
          yield* transaction.delete(verification).where(eq(verification.identifier, email));
        }),
      )
      .pipe(Effect.orDie),
  );
});

/** The provider account directory, read directly so a created row cannot hide behind the port. */
const portalAccountsFor = Effect.fnUntraced(function* portalAccountsFor(email: string) {
  const databaseUrl = yield* providerDatabaseUrl;
  const database = yield* acquireOutlivingCleanup(
    makeCommercePortalAuthDatabase({ connectionString: databaseUrl }),
  ).pipe(Effect.orDie);
  return yield* database.executor.select({ id: user.id }).from(user).where(eq(user.email, email)).pipe(Effect.orDie);
});

/**
 * The enrollment owner preparation authority, assembled from the very layers `api/index.ts`
 * composes for a deployment that opted into both halves of the realm. The Core identity transport
 * is configured but deliberately unreachable: these scenarios pin *which* port answers a Retail
 * transition, and every answer below is decided before any Core call is made.
 */
const preparationAuthorityLive = Effect.fnUntraced(function* preparationAuthorityLive() {
  const databaseUrl = yield* providerDatabaseUrl;
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(databaseUrl),
    COMMERCE_PORTAL_AUTH_SECRET: SECRET,
    COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: ORIGIN,
    COMMERCE_PORTAL_AUTH_URL: ORIGIN,
  });
  const transactionRunnerLive = CommerceEnrollmentOwnerTransactionRunnerLive.pipe(
    Layer.provide(
      fixturePreflightDatabaseLive.pipe(
        Layer.provideMerge(
          CorePersistenceLive.pipe(Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest))),
        ),
        Layer.provide(DatabaseConfigLive),
      ),
    ),
  );
  const coreIdentityLive = CommerceCoreIdentityClientLive.pipe(
    Layer.provide(
      Layer.succeed(CommerceCoreIdentityClientConfig, {
        baseUrl: 'https://core-identity.invalid',
        credentials: everyTenantTestCredentials('enrollment-journeys-http-core-identity'),
      }),
    ),
  );
  const databaseLive = CommercePortalAuthDatabaseLive.pipe(
    Layer.provide(Layer.succeed(CommercePortalAuthConfig, configuration)),
  );
  const accountLookupLive = CommercePortalAuthAccountLookupLive.pipe(Layer.provide(databaseLive));
  const accountCreationReconciliationLive = CommercePortalAuthAccountCreationReconciliationLive.pipe(
    // OD-4: a read-only observation of the account row, as `api/index.ts` composes it
    Layer.provide(databaseLive),
  );
  const subjectResolverLive = CommerceEnrollmentPreparationSubjectResolverLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        transactionRunnerLive,
        coreIdentityLive,
        Layer.succeed(CommerceCoreIdentityClientConfig, {
          baseUrl: 'https://core-identity.invalid',
          credentials: everyTenantTestCredentials('enrollment-journeys-http-core-identity'),
        }),
      ),
    ),
  );
  return commerceEnrollmentOwnerTransitionPreparationLive.pipe(
    Layer.provide(
      Layer.mergeAll(transactionRunnerLive, accountLookupLive, accountCreationReconciliationLive, subjectResolverLive),
    ),
  );
});

/** A binding for a transition of an Attempt that was never created in this Tenant. */
const bindingFor = (ownerModuleKey: string, transitionKey: string): CommerceEnrollmentPreparedOwnerBinding => ({
  actionInvocationId: Schema.decodeSync(EnrollmentActionInvocationIdSchema)(randomUUID()),
  actionKey: RECORD_PORTAL_ENROLLMENT_OUTCOME_ACTION_KEY,
  actorPrincipalId: Schema.decodeSync(EnrollmentPrincipalIdSchema)(randomUUID()),
  expectedRevision: 1,
  ownerInvocationId: Schema.decodeSync(EnrollmentActionInvocationIdSchema)(randomUUID()),
  ownerModuleKey: Schema.decodeSync(EnrollmentModuleKeySchema)(ownerModuleKey),
  portalEnrollmentAttemptId: Schema.decodeSync(EnrollmentAttemptIdSchema)(randomUUID()),
  tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(randomUUID()),
  transitionKey: Schema.decodeSync(EnrollmentTransitionKeySchema)(transitionKey),
});

const isRejected = Schema.is(CommercePortalAuthAccountCreationRejected);
const isUnavailable = Schema.is(CommercePortalAuthAccountCreationUnavailable);

it.live('installs the two-party account-creation capability, not a fail-closed leaf', () =>
  Effect.scoped(
    Effect.gen(function* installedAccountCreation() {
      const realmLive = yield* configuredRealmLive();
      const scope = yield* Effect.scope;
      const realm = yield* Layer.buildWithScope(realmLive, scope);
      const accountCreation = Context.get(realm, CommercePortalAuthAccountCreationService);
      const email = `enrollment-http-${randomUUID()}@example.test`;

      // An Attempt that was never created cannot have claimed this invocation, so the owner half
      // refuses before the provider half is reached.
      const failure = yield* Effect.flip(
        accountCreation.createAccount({
          email,
          enrollmentAttemptId: randomUUID(),
          name: 'Enrollment HTTP acceptance',
          ownerInvocationId: randomUUID(),
          password: Redacted.make('P'.repeat(24)),
          tenantId: randomUUID(),
          verificationOrigin: TEST_STOREFRONT_ORIGIN,
        }),
      );

      // The fail-closed leaf answers `unavailable` because nothing is installed; the installed
      // capability answers `rejected` because the durable Attempt refused this exact invocation.
      // Reverting the composition to the leaf flips this assertion.
      expect(isUnavailable(failure)).toBe(false);
      expect(isRejected(failure)).toBe(true);

      // The provider effect is reachable only through an authorized claim: no account exists.
      expect(yield* portalAccountsFor(email)).toStrictEqual([]);
    }),
  ),
);

it.live('installs an owner preparation port for every declared Retail self-enrollment transition', () =>
  Effect.scoped(
    Effect.gen(function* installedRetailPreparation() {
      const scope = yield* Effect.scope;
      const authority = Context.get(
        yield* Layer.buildWithScope(yield* preparationAuthorityLive(), scope),
        CommerceEnrollmentOwnerTransitionPreparation,
      );

      // Every Retail transition is prepared against the durable Attempt the binding names. That
      // Attempt does not exist, so the owner-authoritative read refuses it definitively. The
      // fail-closed leaf this composition used to mount answers `unavailable` for all four, so
      // reverting the wiring in `api/index.ts` flips every assertion below.
      const outcomes = yield* Effect.forEach(
        [
          bindingFor(PORTAL_AUTH_OWNER_MODULE_KEY, PORTAL_ACCOUNT_CREATION_TRANSITION_KEY),
          bindingFor(PARTY_REGISTRY_OWNER_MODULE_KEY, PARTY_CANDIDATE_SUBMISSION_TRANSITION_KEY),
          bindingFor(COMMERCE_CUSTOMER_CONTEXT_OWNER_MODULE_KEY, ENSURE_RETAIL_CUSTOMER_PROFILE_TRANSITION_KEY),
          bindingFor(COMMERCE_CUSTOMER_CONTEXT_OWNER_MODULE_KEY, BIND_RETAIL_PORTAL_PROFILE_TRANSITION_KEY),
        ],
        (binding) => authority.prepare(binding),
        { concurrency: 1 },
      );

      expect(outcomes.map((outcome) => outcome.outcome)).toStrictEqual(['denied', 'denied', 'denied', 'denied']);
    }),
  ),
);

it.live('still fails closed for an owner transition no installed port declares', () =>
  Effect.scoped(
    Effect.gen(function* undeclaredTransitionFailsClosed() {
      const scope = yield* Effect.scope;
      const authority = Context.get(
        yield* Layer.buildWithScope(yield* preparationAuthorityLive(), scope),
        CommerceEnrollmentOwnerTransitionPreparation,
      );

      // Installing the Retail ports must not turn the router into a wildcard: a module or
      // transition nothing owns is still unavailable, never silently prepared.
      const outcome = yield* authority.prepare(bindingFor('some.other.module', 'some.other.transition'));

      expect(outcome.outcome).toBe('unavailable');
    }),
  ),
);

/**
 * The enrollment continuation, assembled from the very layers `api/index.ts` composes for a
 * deployment that opted into both halves of the realm. The Core identity transport is configured
 * but deliberately unreachable here; the assertion below is decided before any Core call is made.
 */
const continuationLive = Effect.fnUntraced(function* continuationLive() {
  const databaseUrl = yield* providerDatabaseUrl;
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(databaseUrl),
    COMMERCE_PORTAL_AUTH_SECRET: SECRET,
    COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: ORIGIN,
    COMMERCE_PORTAL_AUTH_URL: ORIGIN,
  });
  const coreIdentityConfigurationLive = Layer.succeed(CommerceCoreIdentityClientConfig, {
    baseUrl: 'https://core-identity.invalid',
    credentials: everyTenantTestCredentials('enrollment-journeys-http-core-identity'),
  });
  const transactionRunnerLive = CommerceEnrollmentOwnerTransactionRunnerLive.pipe(
    Layer.provide(
      fixturePreflightDatabaseLive.pipe(
        Layer.provideMerge(
          CorePersistenceLive.pipe(Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest))),
        ),
        Layer.provide(DatabaseConfigLive),
      ),
    ),
  );
  const coreIdentityLive = CommerceCoreIdentityClientLive.pipe(Layer.provide(coreIdentityConfigurationLive));
  const databaseLive = CommercePortalAuthDatabaseLive.pipe(
    Layer.provide(Layer.succeed(CommercePortalAuthConfig, configuration)),
  );
  const accountLookupLive = CommercePortalAuthAccountLookupLive.pipe(Layer.provide(databaseLive));
  const accountCreationReconciliationLive = CommercePortalAuthAccountCreationReconciliationLive.pipe(
    // OD-4: a read-only observation of the account row, as `api/index.ts` composes it
    Layer.provide(databaseLive),
  );
  const registryLive = CommerceEnrollmentOwnerEffectRegistryLive.pipe(
    Layer.provide(nodeCryptoLayer),
    Layer.provide(
      Layer.mergeAll(
        accountLookupLive,
        accountCreationReconciliationLive,
        coreIdentityLive,
        coreIdentityConfigurationLive,
      ),
    ),
  );
  const subjectResolverLive = CommerceEnrollmentPreparationSubjectResolverLive.pipe(
    Layer.provide(Layer.mergeAll(transactionRunnerLive, coreIdentityLive, coreIdentityConfigurationLive)),
  );
  return CommerceEnrollmentContinuationLive(ultramodernApiMarker).pipe(
    Layer.provide(
      Layer.mergeAll(transactionRunnerLive, registryLive, subjectResolverLive, enrollmentApplicationCompositionLayer),
    ),
  );
});

it.live('installs the enrollment continuation, not the fail-closed leaf', () =>
  Effect.scoped(
    Effect.gen(function* installedContinuation() {
      const scope = yield* Effect.scope;
      const continuation = Context.get(
        yield* Layer.buildWithScope(yield* continuationLive(), scope),
        CommerceEnrollmentContinuation,
      );

      // The Attempt does not exist, so the installed continuation refuses it from the durable read.
      // The fail-closed leaf refuses every Attempt with `attempt_invalid` before reading anything,
      // so reverting the wiring in `api/index.ts` flips this assertion.
      const failure = yield* Effect.flip(
        continuation.advance({
          portalEnrollmentAttemptId: Schema.decodeSync(EnrollmentAttemptIdSchema)(randomUUID()),
          tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(randomUUID()),
        }),
      );

      expect(Schema.is(CommerceEnrollmentAttemptNotFound)(failure)).toBe(true);
    }),
  ),
);

/** One start request from a trusted origin, carrying a gateway assertion only when given one. */
const startEnrollmentRequest = (body: Record<string, string>, assertion?: string): Request => {
  const headers = new Headers({
    'content-type': 'application/json',
    origin: ORIGIN,
    'x-correlation-id': `enrollment-http-${randomUUID()}`,
  });
  if (assertion !== undefined) {
    headers.set('authorization', `Bearer ${assertion}`);
  }
  return new Request(`${ORIGIN}/api/portal-auth/enrollment/start`, {
    body: JSON.stringify(body),
    headers,
    method: 'POST',
  });
};

it.live(
  'carries the Counterparty invitation journey to authentication, creating nothing for an unauthenticated caller',
  () =>
    Effect.scoped(
      Effect.gen(function* invitationJourneyAuthenticated() {
        const runtime = yield* configuredRuntime;
        const email = `enrollment-http-${randomUUID()}@example.test`;

        const response = yield* Effect.promise(
          async () =>
            await runtime.handler(
              startEnrollmentRequest({
                displayName: 'Enrollment HTTP acceptance',
                email,
                invitationId: randomUUID(),
                journey: 'COUNTERPARTY_INVITATION',
                password: 'P'.repeat(24),
                sellingLegalEntityId: randomUUID(),
              }),
            ),
        );

        // The journey is no longer refused for what it is: the claim transition it declares is
        // performed by the recipient's own claim route, so the start reaches the same gateway
        // authentication every other journey reaches — before any Attempt or account exists.
        expect(response.status).toBe(401);
        expect(response.headers.get('content-type')).toContain('application/problem+json');
        expect(yield* Effect.promise(async () => await response.clone().json())).toMatchObject({
          code: 'authentication_required',
          status: 401,
        });
        expect(yield* portalAccountsFor(email)).toStrictEqual([]);
      }),
    ),
);

it.live('refuses a Retail self-enrollment that names an invitation at the transport boundary', () =>
  Effect.scoped(
    Effect.gen(function* retailNamingAnInvitationRefused() {
      const runtime = yield* configuredRuntime;
      const email = `enrollment-http-${randomUUID()}@example.test`;

      const response = yield* Effect.promise(
        async () =>
          await runtime.handler(
            startEnrollmentRequest({
              displayName: 'Enrollment HTTP acceptance',
              email,
              invitationId: randomUUID(),
              journey: 'RETAIL_SELF_ENROLLMENT',
              password: 'P'.repeat(24),
              sellingLegalEntityId: randomUUID(),
            }),
          ),
      );

      // The journey and its invitation are not independent, and the payload schema says so: the
      // combination is refused at decode. A start payload that accepts an optional invitation for
      // every journey reaches the governed Action instead and answers 401 here.
      expect(response.status).toBe(400);
      expect(yield* portalAccountsFor(email)).toStrictEqual([]);
    }),
  ),
);

it.live('refuses an Existing-account start that names an invitation at the transport boundary', () =>
  Effect.scoped(
    Effect.gen(function* existingAccountNamingAnInvitationRefused() {
      const runtime = yield* configuredRuntime;
      const email = `enrollment-http-${randomUUID()}@example.test`;

      const response = yield* Effect.promise(
        async () =>
          await runtime.handler(
            startEnrollmentRequest({
              email,
              invitationId: randomUUID(),
              journey: 'EXISTING_ACCOUNT',
              sellingLegalEntityId: randomUUID(),
            }),
          ),
      );

      // Accepting the key composes the Counterparty target for this Attempt, and its invitation
      // claim has no registered owner effect: the Attempt would journal an account-ownership proof
      // and reserve a Core binding before halting at NO_OWNER_EFFECT for good. Refused at decode,
      // nothing is started at all — a schema that takes an optional invitation here answers 401
      // from the governed Action instead, and this assertion fails.
      expect(response.status).toBe(400);
      expect(yield* portalAccountsFor(email)).toStrictEqual([]);
    }),
  ),
);

it.live('refuses an Existing-account start that carries a password at the transport boundary', () =>
  Effect.scoped(
    Effect.gen(function* existingAccountNamingAPasswordRefused() {
      const runtime = yield* configuredRuntime;
      const email = `enrollment-http-${randomUUID()}@example.test`;

      const response = yield* Effect.promise(
        async () =>
          await runtime.handler(
            startEnrollmentRequest({
              email,
              journey: 'EXISTING_ACCOUNT',
              password: 'P'.repeat(24),
              sellingLegalEntityId: randomUUID(),
            }),
          ),
      );

      // Existing-account never creates a provider account — ownership is proven by the portal
      // session, not by a credential — so `password` is not a field of this variant at all. A
      // schema that still accepted it here would let a caller send a reusable credential the
      // provider is never asked to check, and this decode-time rejection is what makes that
      // impossible: no Attempt is started and the provider account-creation capability is never
      // reached.
      expect(response.status).toBe(400);
      expect(yield* portalAccountsFor(email)).toStrictEqual([]);
    }),
  ),
);

/**
 * The durable half of a start, on real PostgreSQL: the Attempt, the claim the route mints for
 * `provider.account.create`, the gate that authorizes exactly one provider call, and the outcome
 * the route owes that claim once the account exists.
 *
 * Only the Better Auth sign-up itself is stood in for — it is the one step that cannot be replayed,
 * and its answer is taken verbatim from the durable authorization the route's own capability reads.
 */
const START_DISPLAY_NAME = 'Enrollment HTTP acceptance';
const START_WORKER_ID = 'commerce.portal-auth.enrollment-start';
const isAttemptConflict = Schema.is(CommerceEnrollmentAttemptConflict);

const startInputFor = (
  email: string,
): Extract<CommercePortalAuthEnrollmentStartInput, { readonly journey: 'RETAIL_SELF_ENROLLMENT' }> => {
  const decoded = Schema.decodeUnknownSync(CommercePortalAuthEnrollmentStartInputSchema)({
    displayName: START_DISPLAY_NAME,
    email,
    journey: 'RETAIL_SELF_ENROLLMENT',
    password: Redacted.make('P'.repeat(24)),
    sellingLegalEntityId: randomUUID(),
  });
  if (decoded.journey !== 'RETAIL_SELF_ENROLLMENT') {
    throw new Error('startInputFor must decode a Retail self-enrollment input');
  }
  return decoded;
};

/** The Attempt the governed `start-portal-enrollment` Action commits, under the route's own intent. */
const startAcceptanceEnrollment = Effect.fnUntraced(function* startAcceptanceEnrollment(
  fixture: EnrollmentAcceptanceFixture,
  startInput: CommercePortalAuthEnrollmentStartInput,
  actorPrincipalId: typeof EnrollmentPrincipalIdSchema.Type,
) {
  const intent = yield* commercePortalAuthEnrollmentIntent(startInput);
  return yield* startEnrollmentAcceptanceAttempt(fixture, {
    ...intent,
    actionInvocationId: Schema.decodeSync(EnrollmentActionInvocationIdSchema)(randomUUID()),
    actorPrincipalId,
    compositionRevision: fixture.compositionRevision,
    tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(fixture.scope.tenantId),
  });
});

/** The durable gate the private account-creation capability passes before it calls the provider. */
const authorizeAcceptanceAccountCreation = (
  fixture: EnrollmentAcceptanceFixture,
  portalEnrollmentAttemptId: string,
  ownerInvocationId: string,
) =>
  fixture.run(fixture.scope, (transaction) =>
    commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).authorizeAccountCreation({
      ownerInvocationId,
      portalEnrollmentAttemptId,
      tenantId: fixture.scope.tenantId,
    }),
  );

const recordRetailAccount = Effect.fnUntraced(function* recordRetailAccount(
  fixture: EnrollmentAcceptanceFixture,
  startInput: ReturnType<typeof startInputFor>,
  actorPrincipalId: typeof EnrollmentPrincipalIdSchema.Type,
  providerSubjectId: string,
) {
  const { tenantId } = fixture.scope;
  const attempt = yield* startAcceptanceEnrollment(fixture, startInput, actorPrincipalId);
  const claim = yield* commercePortalAuthEnrollmentAccountCreationClaim(startInput, attempt.portalEnrollmentAttemptId);

  const claimed = yield* fixture.ownerStore
    .claimTransition(
      Schema.decodeUnknownSync(ClaimEnrollmentTransitionInputSchema)({
        actorPrincipalId,
        expectedRevision: attempt.revision,
        leaseDurationMs: 30_000,
        ownerInvocationId: claim.ownerInvocationId,
        ownerModuleKey: claim.ownerModuleKey,
        portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
        requestDigest: claim.requestDigest,
        required: true,
        tenantId,
        transitionKey: claim.transitionKey,
        workerId: START_WORKER_ID,
      }),
    )
    .pipe(
      Effect.flatMap(
        claimedOrIndeterminate({
          ownerInvocationId: claim.ownerInvocationId,
          portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
        }),
      ),
    );
  expect(claimed.outcome).toBe('CLAIMED');
  expect(commercePortalAuthEnrollmentOwesTransitionOutcome(claimed.operation, claim)).toBe(true);

  // The provider call is authorized by the durable Attempt itself; the evidence and revision it
  // answers with are exactly what the private capability hands back to the route.
  const authorized = yield* authorizeAcceptanceAccountCreation(
    fixture,
    attempt.portalEnrollmentAttemptId,
    claim.ownerInvocationId,
  );

  const recorded = yield* commercePortalAuthEnrollmentAccountCreationOutcome(
    claim,
    claimed.attempt,
    claimed.operation,
    {
      enrollmentAttemptId: attempt.portalEnrollmentAttemptId,
      evidenceRef: authorized.evidenceRef,
      outcome: 'CREATED',
      providerSubjectId,
      revision: authorized.revision,
    },
  ).pipe(Effect.flatMap((outcome) => fixture.ownerStore.recordOutcome(outcome)));

  return { attempt, authorized, claim, recorded };
});

it.live('records the created portal account on the transition the start route claimed', () =>
  Effect.scoped(
    Effect.gen(function* recordsTheCreatedPortalAccount() {
      const tenantId = randomUUID();
      const actorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)(randomUUID());
      const fixture = yield* makeEnrollmentAcceptanceFixture(
        { tenantId },
        yield* enrollmentApplicationCompositionRevision,
      );
      const startInput = startInputFor(`enrollment-http-${randomUUID()}@example.test`);
      const providerSubjectId = `portal-user-${randomUUID()}`;
      const { attempt, authorized, claim, recorded } = yield* recordRetailAccount(
        fixture,
        startInput,
        actorPrincipalId,
        providerSubjectId,
      );

      // Discarding the provider result leaves this row IN_PROGRESS with no subject for good: the
      // Attempt can never derive completion and its reconciliation has nothing to correlate by.
      expect(yield* readEnrollmentAcceptanceOperations(fixture, attempt.portalEnrollmentAttemptId)).toStrictEqual([
        {
          outcome_code: 'provider_account_created',
          reconciliation_ref: null,
          result_reference: authorized.evidenceRef,
          status: 'SUCCEEDED',
          transition_key: PORTAL_ACCOUNT_CREATION_TRANSITION_KEY,
        },
      ]);
      expect(recorded.attempt.accountSubject).toStrictEqual({
        authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
        providerSubjectId,
        subjectType: 'user',
      });

      // What the continuation reads next is the durable Attempt, and the subject is on it.
      const observed = yield* fixture.ownerStore.read({
        portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
        tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
      });
      expect(observed.accountSubject).toStrictEqual(recorded.attempt.accountSubject);
      expect(observed.state).toBe('VERIFICATION_REQUIRED');
      expect(observed.lease).toBeUndefined();
      expect(recorded.operation.lease).toBeUndefined();

      // A retry presenting the same Idempotency-Key replays that `CLAIMED` answer verbatim. The
      // journal is what refuses it a second account: the transition is recorded, so the route
      // dispatches nothing, and the durable gate would refuse the provider call in any case.
      const replayed = yield* fixture.ownerStore.readOwnerOperation({
        ownerModuleKey: claim.ownerModuleKey,
        portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
        tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
        transitionKey: claim.transitionKey,
      });
      expect(commercePortalAuthEnrollmentOwesTransitionOutcome(replayed, claim)).toBe(false);
      expect(
        isAttemptConflict(
          yield* Effect.flip(
            authorizeAcceptanceAccountCreation(fixture, attempt.portalEnrollmentAttemptId, claim.ownerInvocationId),
          ),
        ),
      ).toBe(true);
    }),
  ),
);

it.live('replays the owner claim of a start retried under the same Idempotency-Key', () =>
  Effect.scoped(
    Effect.gen(function* retriedStartReplaysItsClaim() {
      const tenantId = randomUUID();
      const actorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)(randomUUID());
      const fixture = yield* makeEnrollmentAcceptanceFixture(
        { tenantId },
        yield* enrollmentApplicationCompositionRevision,
      );
      const startInput = startInputFor(`enrollment-http-${randomUUID()}@example.test`);
      const attempt = yield* startAcceptanceEnrollment(fixture, startInput, actorPrincipalId);

      /** Exactly what a start mints for its first owner transition, once per request. */
      const mintClaim = () =>
        commercePortalAuthEnrollmentAccountCreationClaim(startInput, attempt.portalEnrollmentAttemptId);
      const claimFor = (claim: CommercePortalAuthEnrollmentTransitionClaim) =>
        fixture.ownerStore.claimTransition(
          Schema.decodeUnknownSync(ClaimEnrollmentTransitionInputSchema)({
            actorPrincipalId,
            expectedRevision: attempt.revision,
            leaseDurationMs: 30_000,
            ownerInvocationId: claim.ownerInvocationId,
            ownerModuleKey: claim.ownerModuleKey,
            portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
            requestDigest: claim.requestDigest,
            required: true,
            tenantId,
            transitionKey: claim.transitionKey,
            workerId: START_WORKER_ID,
          }),
        );

      const first = yield* mintClaim();
      const claimed = yield* claimFor(first);
      expect(claimed.outcome).toBe('CLAIMED');

      // The retry re-derives the identical claim, so the journal recognises its own transition and
      // replays it. Minting a fresh owner invocation identity per request breaks both halves: this
      // claim is refused as a conflict on a transition already claimed under another identity, and
      // the Action payload carrying that identity hashes differently, so the runtime refuses the
      // same Idempotency-Key as a different request rather than replaying the first answer.
      const retry = yield* mintClaim();
      const replayed = yield* claimFor(retry);

      expect(replayed.outcome).toBe('ALREADY_CLAIMED');
      if (replayed.outcome !== 'INDETERMINATE') {
        expect(replayed.operation.ownerInvocationId).toBe(first.ownerInvocationId);
      }
      expect(retry).toStrictEqual(first);
      // One owner operation, not two: the retry claimed nothing new and dispatched nothing.
      expect(yield* readEnrollmentAcceptanceOperations(fixture, attempt.portalEnrollmentAttemptId)).toHaveLength(1);
    }),
  ),
);

/**
 * The enrollment read is not a governed Action: it authenticates the caller's Bearer assertion and
 * then reads one durable Attempt, so the Tenant and the Principal it scopes by are the ones the
 * assertion names and nothing else. Everything below is the deployed composition but that issuer.
 */
const READ_AUDIENCE = 'commerce-customer-context';
const READ_ISSUER = 'http://gateway.enrollment-journeys-http.test';
const READ_KEY_ID = 'enrollment-journeys-http';

/** A redemption store that accepts each `jti` exactly once, as a deployed redemption store does. */
const singleUseRedemptionLive = Layer.sync(GatewayAssertionRedemptionService, () => {
  const consumed = new Set<string>();
  return {
    consume: ({ jti }) =>
      consumed.has(jti)
        ? Effect.fail(new GatewayAssertionReplayError({ reason: 'The Bearer assertion was already redeemed' }))
        : Effect.sync(() => {
            consumed.add(jti);
          }),
  };
});

const authenticatedRuntime = (
  gateway: AcceptanceGatewayIssuer,
  redemption: Layer.Layer<GatewayAssertionRedemptionService> = singleUseRedemptionLive,
  /**
   * The deployed Action runtime by default, which selects its enrollment owner preparation
   * authority from the ambient `COMMERCE_PORTAL_AUTH_*`/`COMMERCE_CORE_IDENTITY_*` environment —
   * absent here, so it is the fail-closed one. A scenario that drives a governed owner transition
   * supplies the configured authority instead.
   */
  actionRuntime: Parameters<typeof makeCommerceCustomerContextApiRuntime>[1] = productionActionRuntimeLive,
) =>
  Effect.acquireRelease(
    Effect.gen(function* buildAuthenticatedRuntime() {
      const realmLive = yield* configuredRealmLive();
      return makeCommerceCustomerContextApiRuntime(
        productionReadRuntimeLive,
        actionRuntime,
        redemption,
        realmLive,
        // The verification material is a composition input of the deployed verifier, so no ambient
        // environment is touched.
        gateway.verificationLive,
        DatabaseConfigLive,
        ContextAccessLive,
      ).createHandler();
    }),
    (runtime) => Effect.promise(async () => await runtime.dispose()),
  );

it.live('serves the enrollment start route from the installed realm under ordinary governance', () =>
  Effect.scoped(
    Effect.gen(function* governedEnrollmentStart() {
      const runtime = yield* configuredRuntime;
      const email = `enrollment-http-${randomUUID()}@example.test`;

      // A first-party caller from a trusted origin that presents no gateway assertion. The route
      // reaches the governed `start-portal-enrollment` Action and is refused there.
      const response = yield* Effect.promise(
        async () =>
          await runtime.handler(
            new Request(`${ORIGIN}/api/portal-auth/enrollment/start`, {
              body: JSON.stringify({
                displayName: 'Enrollment HTTP acceptance',
                email,
                journey: 'RETAIL_SELF_ENROLLMENT',
                password: 'P'.repeat(24),
                sellingLegalEntityId: randomUUID(),
              }),
              headers: {
                'content-type': 'application/json',
                origin: ORIGIN,
                'x-correlation-id': `enrollment-http-${randomUUID()}`,
              },
              method: 'POST',
            }),
          ),
      );

      expect(response.status).toBe(401);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      expect(yield* Effect.promise(async () => await response.clone().json())).toMatchObject({
        status: 401,
      });

      // The refusal happened before any provider effect: an unauthenticated caller creates no
      // account. Removing the governance gate would leave a row here.
      expect(yield* portalAccountsFor(email)).toStrictEqual([]);
    }),
  ),
);

/**
 * The Existing-account journey, which binds an account someone already holds to a Tenant it has
 * never belonged to. Its start is the one place that decision is made, so these scenarios drive a
 * real Commerce portal account and a real browser session for it against the deployed realm: the
 * cookie is minted by Better Auth over the same provider database and the same deployment secret
 * the mounted realm reads, so the route resolves it exactly as a customer's browser would.
 */
const PORTAL_OWNER_PASSWORD = 'P'.repeat(24);

/** The provider account directory the ownership probe reads, over the deployment's own database. */
const portalAccountDirectoryLive = Effect.fnUntraced(function* portalAccountDirectoryLive() {
  const databaseUrl = yield* providerDatabaseUrl;
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(databaseUrl),
    COMMERCE_PORTAL_AUTH_SECRET: SECRET,
    COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: ORIGIN,
    COMMERCE_PORTAL_AUTH_URL: ORIGIN,
  });
  return CommercePortalAuthAccountLookupLive.pipe(
    Layer.provide(
      CommercePortalAuthDatabaseLive.pipe(Layer.provide(Layer.succeed(CommercePortalAuthConfig, configuration))),
    ),
  );
});

interface SignedInPortalAccount {
  /** The `Cookie` header a browser would send after signing in. */
  readonly cookie: string;
  readonly email: string;
  readonly providerSubjectId: string;
}

/** A verified Commerce portal account and one live session for it, removed again on scope close. */
const makeSignedInPortalAccount = Effect.fnUntraced(function* makeSignedInPortalAccount(existingEmail?: string) {
  const databaseUrl = yield* providerDatabaseUrl;
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(databaseUrl),
    COMMERCE_PORTAL_AUTH_SECRET: SECRET,
    COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: ORIGIN,
    COMMERCE_PORTAL_AUTH_URL: ORIGIN,
  });
  const database = yield* acquireOutlivingCleanup(makeCommercePortalAuthDatabase(configuration)).pipe(Effect.orDie);
  const verificationTokens: string[] = [];
  // The realm this fixture signs up through is configured exactly as the mounted one; only the
  // transactional email transport is replaced, so the verification token is observable here.
  const auth = yield* makeCommercePortalAuth({
    configuration,
    databaseAdapter: database.adapter,
    emailDelivery: {
      sendOTP: () => Promise.resolve(),
      sendResetPassword: () => Promise.resolve(),
      sendVerificationEmail: ({ token }) => {
        verificationTokens.push(token);
        return Promise.resolve();
      },
    },
  }).pipe(Effect.orDie);
  const email = existingEmail ?? `enrollment-owner-${randomUUID()}@example.test`;
  yield* Effect.addFinalizer(() =>
    database.executor
      .transaction((transaction) =>
        Effect.gen(function* deletePortalAccount() {
          yield* transaction.delete(user).where(eq(user.email, email));
          yield* transaction.delete(verification).where(eq(verification.identifier, email));
        }),
      )
      .pipe(Effect.orDie),
  );
  const headers = new Headers({ origin: ORIGIN });
  if (existingEmail === undefined) {
    yield* Effect.promise(
      async () =>
        await auth.api.signUpEmail({
          body: { email, name: 'Enrollment owner', password: PORTAL_OWNER_PASSWORD },
          headers,
          returnHeaders: true,
        }),
    );
  }
  yield* Effect.promise(
    async () => await auth.api.sendVerificationEmail({ body: { email }, headers, returnHeaders: true }),
  );
  const token = verificationTokens.at(-1);
  if (token === undefined) {
    return yield* Effect.die('The portal owner fixture received no email verification token');
  }
  // The owner's session evidence is refused for an unverified account, so the fixture completes the
  // verification the deployment's own policy requires before signing in.
  yield* Effect.promise(async () => await auth.api.verifyEmail({ headers, query: { token }, returnHeaders: true }));
  const signedIn = yield* Effect.promise(
    async () =>
      await auth.api.signInEmail({
        body: { email, password: PORTAL_OWNER_PASSWORD },
        headers,
        returnHeaders: true,
      }),
  );
  const cookie = signedIn.headers
    .getSetCookie()
    .map((header) => header.split(';')[0] ?? '')
    .filter((pair) => pair.length > 0)
    .join('; ');
  const [account] = yield* portalAccountsFor(email);
  if (account === undefined || cookie.length === 0) {
    return yield* Effect.die('The portal owner fixture produced no signed-in account');
  }
  return { cookie, email, providerSubjectId: account.id } satisfies SignedInPortalAccount;
});

it.live(
  'requires the Retail account session, initiating principal and seller to read an Attempt',
  () =>
    Effect.scoped(
      Effect.gen(function* foreignPrincipalReadsNothing() {
        const tenantId = randomUUID();
        const creatorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)(randomUUID());
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const owner = yield* makeSignedInPortalAccount();
        const startInput = startInputFor(owner.email);
        const {
          recorded: { attempt },
        } = yield* recordRetailAccount(fixture, startInput, creatorPrincipalId, owner.providerSubjectId);
        const seller = startInput.sellingLegalEntityId;

        /** One caller of this Tenant, in the scope of one seller, reading one Attempt id. */
        const readAs = Effect.fnUntraced(function* readAs(
          principalId: string,
          attemptId: string,
          legalEntityId: string = seller,
        ) {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: randomUUID(),
            authContextRef: `portal-session:${principalId}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            legalEntityId,
            principalId,
            tenantId,
          });
          return yield* Effect.promise(
            async () =>
              await runtime.handler(
                new Request(`${ORIGIN}/api/portal-auth/enrollment/${attemptId}`, {
                  headers: {
                    authorization: `Bearer ${assertion}`,
                    cookie: owner.cookie,
                    origin: ORIGIN,
                    'x-correlation-id': `enrollment-http-${randomUUID()}`,
                  },
                  method: 'GET',
                }),
              ),
          );
        });

        // A second customer of the very same Tenant, holding the Attempt id, and the same customer
        // asking for an Attempt that does not exist. The two answers must be indistinguishable.
        const foreign = yield* readAs(randomUUID(), attempt.portalEnrollmentAttemptId);
        const absent = yield* readAs(randomUUID(), randomUUID());
        // The very Principal that started it, relayed for another seller: one Storefront client serving two sellers
        // never reads one seller's enrollment through the other.
        const otherSeller = yield* readAs(creatorPrincipalId, attempt.portalEnrollmentAttemptId, randomUUID());
        expect(foreign.status).toBe(404);
        expect(absent.status).toBe(404);
        expect(otherSeller.status).toBe(404);
        expect(foreign.headers.get('content-type')).toContain('application/problem+json');
        const absentBody: unknown = yield* Effect.promise(async () => await absent.clone().json());
        expect(yield* Effect.promise(async () => await foreign.clone().json())).toStrictEqual(absentBody);
        expect(yield* Effect.promise(async () => await otherSeller.clone().json())).toStrictEqual(absentBody);

        // The foreign read resumed nothing either: the Attempt is untouched at the revision it was
        // started with. Scoping the read alone would leave that resume open to any caller.
        expect(yield* readEnrollmentAcceptanceAttempt(fixture, attempt.portalEnrollmentAttemptId)).toStrictEqual({
          revision: attempt.revision,
          state: 'VERIFICATION_REQUIRED',
        });

        // The customer who started it still reads it in its seller's scope, so the 404s above are about the caller
        // and not about an unreadable Attempt.
        const owned = yield* readAs(creatorPrincipalId, attempt.portalEnrollmentAttemptId);
        expect(owned.status).toBe(200);
        expect(yield* Effect.promise(async () => await owned.clone().json())).toMatchObject({
          journey: 'RETAIL_SELF_ENROLLMENT',
          portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
          revision: attempt.revision,
          state: 'VERIFICATION_REQUIRED',
        });
      }),
    ),
  180_000,
);

/** Every Attempt of one Tenant, read with the owner role so RLS cannot mask a persisted row. */
const enrollmentAttemptCount = (fixture: EnrollmentAcceptanceFixture): Effect.Effect<number> =>
  fixture.admin
    .transaction((transaction) =>
      transaction.execute<{ readonly attempts: string }>(
        sql`
          select count(*)::text as attempts
            from commerce_customer_context.portal_enrollment_attempts
           where tenant_id = ${fixture.scope.tenantId}::uuid
        `,
        'objects',
      ),
    )
    .pipe(
      Effect.map((rows) => Number(rows[0]?.attempts ?? '0')),
      Effect.orDie,
    );

const existingAccountStartInputFor = (email: string) =>
  Schema.decodeUnknownSync(CommercePortalAuthEnrollmentStartInputSchema)({
    email,
    journey: 'EXISTING_ACCOUNT',
    sellingLegalEntityId: randomUUID(),
  });

/** One Existing-account start request, optionally carrying a browser session and an assertion. */
const startExistingAccountRequest = (
  email: string,
  options: { readonly assertion?: string; readonly cookie?: string },
): Request => {
  const headers = new Headers({
    'content-type': 'application/json',
    origin: ORIGIN,
    'x-correlation-id': `enrollment-http-${randomUUID()}`,
  });
  if (options.assertion !== undefined) {
    headers.set('authorization', `Bearer ${options.assertion}`);
  }
  if (options.cookie !== undefined) {
    headers.set('cookie', options.cookie);
  }
  return new Request(`${ORIGIN}/api/portal-auth/enrollment/start`, {
    body: JSON.stringify({
      email,
      journey: 'EXISTING_ACCOUNT',
      sellingLegalEntityId: randomUUID(),
    }),
    headers,
    method: 'POST',
  });
};

it.live(
  'answers a same-Tenant caller that did not start an Attempt exactly as an absent one',
  () =>
    Effect.scoped(
      Effect.gen(function* foreignPrincipalReadsNothing() {
        const tenantId = randomUUID();
        const creatorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)(randomUUID());
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const owner = yield* makeSignedInPortalAccount();
        const startInput = existingAccountStartInputFor(owner.email);
        const started = yield* startAcceptanceEnrollment(fixture, startInput, creatorPrincipalId);
        const claim = yield* commercePortalAuthEnrollmentAccountVerificationClaim(
          startInput,
          started.portalEnrollmentAttemptId,
        );
        const claimed = yield* fixture.ownerStore
          .claimTransition(
            Schema.decodeUnknownSync(ClaimEnrollmentTransitionInputSchema)({
              actorPrincipalId: creatorPrincipalId,
              expectedRevision: started.revision,
              leaseDurationMs: 30_000,
              ownerInvocationId: claim.ownerInvocationId,
              ownerModuleKey: claim.ownerModuleKey,
              portalEnrollmentAttemptId: started.portalEnrollmentAttemptId,
              requestDigest: claim.requestDigest,
              required: true,
              tenantId,
              transitionKey: claim.transitionKey,
              workerId: START_WORKER_ID,
            }),
          )
          .pipe(
            Effect.flatMap(
              claimedOrIndeterminate({
                ownerInvocationId: claim.ownerInvocationId,
                portalEnrollmentAttemptId: started.portalEnrollmentAttemptId,
              }),
            ),
          );
        const realm = yield* Layer.build(yield* configuredRealmLive());
        const subject = yield* commercePortalAuthEnrollmentSessionSubject(
          Context.get(realm, CommercePortalAuthService),
          Context.get(realm, CommercePortalAuthSessionLifecycle),
          new Headers({ cookie: owner.cookie }),
        );
        if (Option.isNone(subject)) {
          return yield* Effect.die('The owned read requires the genuine verified account session');
        }
        const { attempt } = yield* commercePortalAuthEnrollmentAccountVerificationOutcome(
          claim,
          claimed.attempt,
          claimed.operation,
          subject.value,
        ).pipe(Effect.flatMap((outcome) => fixture.ownerStore.recordOutcome(outcome)));

        /** One portal session of this Tenant reading one Attempt id. */
        const readAs = Effect.fnUntraced(function* readAs(principalId: string, attemptId: string) {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: randomUUID(),
            authContextRef: `portal-session:${principalId}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            legalEntityId: attempt.targetLegalEntityId,
            principalId,
            tenantId,
          });
          return yield* Effect.promise(
            async () =>
              await runtime.handler(
                new Request(`${ORIGIN}/api/portal-auth/enrollment/${attemptId}`, {
                  headers: {
                    authorization: `Bearer ${assertion}`,
                    cookie: owner.cookie,
                    origin: ORIGIN,
                    'x-correlation-id': `enrollment-http-${randomUUID()}`,
                  },
                  method: 'GET',
                }),
              ),
          );
        });

        // A second customer of the very same Tenant, holding the Attempt id, and the same customer
        // asking for an Attempt that does not exist. The two answers must be indistinguishable.
        const foreign = yield* readAs(randomUUID(), attempt.portalEnrollmentAttemptId);
        const absent = yield* readAs(randomUUID(), randomUUID());
        expect(foreign.status).toBe(404);
        expect(absent.status).toBe(404);
        expect(foreign.headers.get('content-type')).toContain('application/problem+json');
        expect(yield* Effect.promise(async () => await foreign.clone().json())).toStrictEqual(
          yield* Effect.promise(async () => await absent.clone().json()),
        );

        // The foreign read resumed nothing either: the Attempt is untouched at the revision it was
        // started with. Scoping the read alone would leave that resume open to any caller.
        expect(yield* readEnrollmentAcceptanceAttempt(fixture, attempt.portalEnrollmentAttemptId)).toStrictEqual({
          revision: attempt.revision,
          state: 'IN_PROGRESS',
        });

        // The customer who started it still reads it, so the 404 above is about the caller and not
        // about an unreadable Attempt.
        const owned = yield* readAs(creatorPrincipalId, attempt.portalEnrollmentAttemptId);
        expect(owned.status).toBe(200);
        expect(yield* Effect.promise(async () => await owned.clone().json())).toMatchObject({
          journey: 'EXISTING_ACCOUNT',
          portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
          revision: attempt.revision,
          state: 'IN_PROGRESS',
        });
        return yield* Effect.void;
      }),
    ),
  180_000,
);

it.live(
  'records the authenticated owner account subject on the transition an Existing-account start claims',
  () =>
    Effect.scoped(
      Effect.gen(function* recordsTheAuthenticatedOwnerSubject() {
        const tenantId = randomUUID();
        const actorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)(randomUUID());
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const owner = yield* makeSignedInPortalAccount();
        const scope = yield* Effect.scope;
        const realm = yield* Layer.buildWithScope(yield* configuredRealmLive(), scope);

        // The gate's own read, over the deployed realm: Better Auth resolves the request's cookie to
        // a session identity and the owner's lifecycle decides it is live evidence for that subject.
        const current = yield* commercePortalAuthEnrollmentSessionSubject(
          Context.get(realm, CommercePortalAuthService),
          Context.get(realm, CommercePortalAuthSessionLifecycle),
          new Headers({ cookie: owner.cookie }),
        );
        if (Option.isNone(current)) {
          throw new Error('The deployed realm must resolve a live browser session to its subject');
        }
        const accountSubject = current.value;
        expect(accountSubject.providerSubjectId).toBe(owner.providerSubjectId);
        expect(accountSubject.authenticationNamespaceId).toBe(COMMERCE_AUTHENTICATION_NAMESPACE_ID);

        // The directory decides whether that exact subject holds the address being enrolled. It is
        // the narrow probe the owner reconciler reads: a yes/no, never a user record.
        const accountLookup = Context.get(
          yield* Layer.buildWithScope(yield* portalAccountDirectoryLive(), scope),
          CommercePortalAuthAccountLookupService,
        );
        expect(
          yield* accountLookup.existsByProviderSubject({
            email: owner.email,
            providerSubjectId: accountSubject.providerSubjectId,
          }),
        ).toBe(true);
        expect(
          yield* accountLookup.existsByProviderSubject({
            email: `enrollment-http-${randomUUID()}@example.test`,
            providerSubjectId: accountSubject.providerSubjectId,
          }),
        ).toBe(false);

        const startInput = existingAccountStartInputFor(owner.email);
        const attempt = yield* startAcceptanceEnrollment(fixture, startInput, actorPrincipalId);
        const claim = yield* commercePortalAuthEnrollmentAccountVerificationClaim(
          startInput,
          attempt.portalEnrollmentAttemptId,
        );
        const claimed = yield* fixture.ownerStore
          .claimTransition(
            Schema.decodeUnknownSync(ClaimEnrollmentTransitionInputSchema)({
              actorPrincipalId,
              expectedRevision: attempt.revision,
              leaseDurationMs: 30_000,
              ownerInvocationId: claim.ownerInvocationId,
              ownerModuleKey: claim.ownerModuleKey,
              portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
              requestDigest: claim.requestDigest,
              required: true,
              tenantId,
              transitionKey: claim.transitionKey,
              workerId: START_WORKER_ID,
            }),
          )
          .pipe(
            Effect.flatMap(
              claimedOrIndeterminate({
                ownerInvocationId: claim.ownerInvocationId,
                portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
              }),
            ),
          );
        expect(claimed.outcome).toBe('CLAIMED');
        expect(commercePortalAuthEnrollmentOwesTransitionOutcome(claimed.operation, claim)).toBe(true);

        const recorded = yield* commercePortalAuthEnrollmentAccountVerificationOutcome(
          claim,
          claimed.attempt,
          claimed.operation,
          accountSubject,
        ).pipe(Effect.flatMap((outcome) => fixture.ownerStore.recordOutcome(outcome)));

        // The ownership proof is journalled under the transition the journey declares, and the
        // subject it proved is on the Attempt. Discarding either leaves the journey gated on a step
        // nothing can ever record, with no subject for the Core reservation to bind.
        expect(yield* readEnrollmentAcceptanceOperations(fixture, attempt.portalEnrollmentAttemptId)).toStrictEqual([
          {
            outcome_code: 'provider_account_verified',
            reconciliation_ref: null,
            result_reference: attempt.portalEnrollmentAttemptId,
            status: 'SUCCEEDED',
            transition_key: PORTAL_ACCOUNT_VERIFICATION_TRANSITION_KEY,
          },
        ]);
        expect(recorded.attempt.accountSubject).toStrictEqual({
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          providerSubjectId: owner.providerSubjectId,
          subjectType: 'user',
        });
        expect(recorded.attempt.state).toBe('IN_PROGRESS');

        // The continuation now gets past the subject it used to have none of: its first pass reaches
        // the Core identity transport (deliberately unreachable here) instead of refusing the
        // Attempt for want of a recorded provider subject, which is what left it IN_PROGRESS forever.
        const continuation = Context.get(
          yield* Layer.buildWithScope(yield* continuationLive(), scope),
          CommerceEnrollmentContinuation,
        );
        const halted = yield* Effect.flip(
          continuation.advance({
            portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
            tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
          }),
        );
        expect(halted.reason).not.toContain('provider account subject');
        expect(halted.reason).toContain('Core Principal Auth Binding');
      }),
    ),
  180_000,
);

it.live(
  'refuses an Existing-account start whose session owns a different account, before any Attempt',
  () =>
    Effect.scoped(
      Effect.gen(function* refusesAForeignAccountOwner() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const owner = yield* makeSignedInPortalAccount();
        const stranger = yield* makeSignedInPortalAccount();
        const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: randomUUID(),
          authContextRef: `portal-session:${owner.providerSubjectId}`,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          legalEntityId: randomUUID(),
          principalId: randomUUID(),
          tenantId,
        });

        // The route's own gate, over the deployed realm and the real provider directory: a live,
        // verified portal session presented for an address that belongs to somebody else.
        const scope = yield* Effect.scope;
        const gateServices = Context.merge(
          yield* Layer.buildWithScope(yield* configuredRealmLive(), scope),
          yield* Layer.buildWithScope(yield* portalAccountDirectoryLive(), scope),
        );
        const ownerHeaders = new Headers({ cookie: owner.cookie });
        const probePrincipalId = randomUUID();
        const refusal = yield* Effect.flip(
          commercePortalAuthEnrollmentAccountOwner(ownerHeaders, probePrincipalId, stranger.email).pipe(
            Effect.provideContext(gateServices),
          ),
        );
        expect(refusal).toMatchObject({ code: 'invalid_request', status: 400 });

        // The stranger's address does have an account, and the session presented is a real one, so
        // every fact the old check consulted still holds. Only the pairing is wrong, and that is
        // what refuses: a caller that knows an address cannot enroll its owner into its own Tenant.
        const accountLookup = Context.get(gateServices, CommercePortalAuthAccountLookupService);
        expect(yield* accountLookup.existsByEmail({ email: stranger.email })).toBe(true);
        expect(
          yield* commercePortalAuthEnrollmentAccountOwner(ownerHeaders, probePrincipalId, owner.email).pipe(
            Effect.provideContext(gateServices),
          ),
        ).toStrictEqual({
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          providerSubjectId: owner.providerSubjectId,
          subjectType: 'user',
        });

        // End to end, the same mismatched start persists no Attempt. This harness names no portal
        // realm in the deployment environment it reads, so the directory the mounted route probes
        // is the fail-closed leaf and the refusal it reaches the caller with is the retryable 503 —
        // upstream of the governed Action either way, which is what leaves the Tenant empty.
        const response = yield* Effect.promise(
          async () =>
            await runtime.handler(startExistingAccountRequest(stranger.email, { assertion, cookie: owner.cookie })),
        );
        expect(response.status).toBe(503);
        expect(response.headers.get('content-type')).toContain('application/problem+json');
        expect(yield* enrollmentAttemptCount(fixture)).toBe(0);
      }),
    ),
  180_000,
);

/**
 * The durable `rate_limit` rows this start route owns for one address' budget. The key is the
 * deployment's own: the unresolvable client of a synthetic request, the address under the realm
 * secret, and the route.
 */
const enrollmentStartBudgetKeys = Effect.fnUntraced(function* enrollmentStartBudgetKeys(email: string) {
  const databaseUrl = yield* providerDatabaseUrl;
  const database = yield* acquireOutlivingCleanup(
    makeCommercePortalAuthDatabase({ connectionString: databaseUrl }),
  ).pipe(Effect.orDie);
  const scope = createHmac('sha256', SECRET).update(email).digest('base64url');
  const budgetKeys = like(rateLimit.key, `%|/enrollment/start|${scope}`);
  yield* Effect.addFinalizer(() => database.executor.delete(rateLimit).where(budgetKeys).pipe(Effect.orDie));
  return yield* database.executor.select({ key: rateLimit.key }).from(rateLimit).where(budgetKeys).pipe(Effect.orDie);
});

/**
 * The enrollment budget is keyed by the address being enrolled, so whoever can spend it can lock
 * any address out of account creation for the window. A trusted `Origin` is the only thing the
 * transport establishes before it — and an Origin header is not an authenticated caller. The
 * gateway principal is therefore verified first, and an unverifiable caller is refused with the
 * group's own 401 having charged nothing.
 */
it.live(
  'charges no enrollment budget to a start whose gateway principal cannot be verified',
  () =>
    Effect.scoped(
      Effect.gen(function* unverifiableStartChargesNoBudget() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const email = `enrollment-http-${randomUUID()}@example.test`;
        const startBody = {
          displayName: START_DISPLAY_NAME,
          email,
          journey: 'RETAIL_SELF_ENROLLMENT',
          password: PORTAL_OWNER_PASSWORD,
          sellingLegalEntityId: randomUUID(),
        };

        // The address' entire account-creation budget is three starts. All three are spent here by
        // a caller carrying nothing but the trusted Origin the transport checks first.
        const refusals = yield* Effect.forEach(
          [0, 1, 2],
          () => Effect.promise(async () => await runtime.handler(startEnrollmentRequest(startBody))),
          { concurrency: 1 },
        );
        expect(refusals.map((response) => response.status)).toStrictEqual([401, 401, 401]);
        expect(yield* enrollmentAttemptCount(fixture)).toBe(0);

        // Nothing was charged: the budget for this address has no durable row at all. Spending it
        // before the caller is verified leaves one here and fails this assertion.
        expect(yield* enrollmentStartBudgetKeys(email)).toStrictEqual([]);

        // The address' owner, arriving with a verifiable gateway assertion, is therefore not rate
        // limited: the start reaches the budget, spends the first of three, and carries on into the
        // governed Action. Charging the refusals above answers 429 here instead.
        const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: randomUUID(),
          authContextRef: `portal-session:${randomUUID()}`,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          legalEntityId: randomUUID(),
          principalId: randomUUID(),
          tenantId,
        });
        const authenticated = yield* Effect.promise(
          async () => await runtime.handler(startEnrollmentRequest(startBody, assertion)),
        );
        expect(authenticated.status).not.toBe(429);
        expect(yield* enrollmentStartBudgetKeys(email)).toHaveLength(1);
      }),
    ),
  180_000,
);

/**
 * Whose budget one start spends. The gate above the budget verifies the caller's gateway assertion
 * without redeeming it — it has to, because the composed operation redeems it once further down —
 * so an assertion is replayable at that point and the budget must be keyed by the Principal it
 * names. Keyed by anything a caller shares with every other caller, one assertion holder can spend
 * any address' entire account-creation budget and keep spending it.
 */
it.live(
  'charges one Principal exhausting an address to that Principal alone',
  () =>
    Effect.scoped(
      Effect.gen(function* enrollmentBudgetIsPerPrincipal() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const email = `enrollment-http-${randomUUID()}@example.test`;
        const startBody = {
          displayName: START_DISPLAY_NAME,
          email,
          journey: 'RETAIL_SELF_ENROLLMENT',
          password: PORTAL_OWNER_PASSWORD,
          sellingLegalEntityId: randomUUID(),
        };

        /** One start of this address by one Principal, each carrying its own single-use assertion. */
        const startAs = Effect.fnUntraced(function* startAs(principalId: string) {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: randomUUID(),
            authContextRef: `portal-session:${randomUUID()}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            legalEntityId: randomUUID(),
            principalId,
            tenantId,
          });
          return yield* Effect.promise(async () => await runtime.handler(startEnrollmentRequest(startBody, assertion)));
        });

        // The address' entire account-creation budget is three starts, spent here by one Principal.
        const enroller = randomUUID();
        const spent = yield* Effect.forEach([0, 1, 2], () => startAs(enroller), { concurrency: 1 });
        expect(spent.map((response) => response.status)).not.toContain(429);

        // The per-address rule still holds for the Principal that spent it: a fourth start of the
        // same address by the same caller is refused before anything governed runs.
        expect((yield* startAs(enroller)).status).toBe(429);

        // A different Principal enrolling that very same address is not refused by the first one's
        // spending. Keyed by the transport's unattributable client this is 429, and then anyone
        // holding any valid assertion can keep any address out of enrollment for the window.
        expect((yield* startAs(randomUUID())).status).not.toBe(429);

        // Two durable rows for this address, one per Principal, which is what makes the refusal
        // above one caller's own limit rather than the address'. A client-keyed budget writes one.
        expect(yield* enrollmentStartBudgetKeys(email)).toHaveLength(2);
      }),
    ),
  180_000,
);

it.live(
  'charges the address budget to a Counterparty invitation start exactly as a Retail one, answering 429 on the fourth',
  () =>
    Effect.scoped(
      Effect.gen(function* counterpartyInvitationBudgetIsPerAddress() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        // No Action grants at all: the budget below is spent before any governed Action runs, so
        // this Principal never needs authorization to exhaust it.
        const realm = yield* makeCounterpartyInvitationRealm(fixture);
        const capture = makeCapturingCounterpartyInvitationProofSealer();
        const issued = yield* issueCounterpartyAccessInvitation(
          realm,
          capture,
          `enrollment-http-invitation-budget-${randomUUID()}`,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const email = `enrollment-http-${randomUUID()}@example.test`;
        const enroller = randomUUID();
        const startBody = {
          displayName: START_DISPLAY_NAME,
          email,
          invitationId: issued.invitationId,
          journey: 'COUNTERPARTY_INVITATION',
          password: PORTAL_OWNER_PASSWORD,
          sellingLegalEntityId: realm.legalEntityId,
        };

        /** One start of this address by the one Principal, each carrying its own single-use assertion. */
        const startAs = Effect.fnUntraced(function* startAs() {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: randomUUID(),
            authContextRef: `portal-session:${randomUUID()}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            principalId: enroller,
            tenantId,
          });
          return yield* Effect.promise(async () => await runtime.handler(startEnrollmentRequest(startBody, assertion)));
        });

        // The address' entire account-creation budget is three starts, whether Retail or Counterparty.
        const spent = yield* Effect.forEach([0, 1, 2], () => startAs(), { concurrency: 1 });
        expect(spent.map((response) => response.status)).not.toContain(429);

        // A predicate that forgot Counterparty invitation would let this fourth start through
        // uncharged, and a caller holding one claimable invitation could create unbounded provider
        // accounts by varying only the address.
        expect((yield* startAs()).status).toBe(429);
        expect(yield* enrollmentStartBudgetKeys(email)).toHaveLength(1);
      }),
    ),
  180_000,
);

it.live(
  'answers an Existing-account start that carries no portal session with 401 and no Attempt',
  () =>
    Effect.scoped(
      Effect.gen(function* refusesAnUnauthenticatedExistingAccountStart() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const owner = yield* makeSignedInPortalAccount();
        const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: randomUUID(),
          authContextRef: `portal-session:${owner.providerSubjectId}`,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          legalEntityId: randomUUID(),
          principalId: randomUUID(),
          tenantId,
        });

        // The caller's gateway assertion is valid and names this Tenant, so the governed Action would
        // be reached. It never is: this journey needs the account owner's own portal session, and the
        // request carries no cookie at all.
        const response = yield* Effect.promise(
          async () => await runtime.handler(startExistingAccountRequest(owner.email, { assertion })),
        );

        // The caller itself is authenticated; what is missing is the account's own live session, which a relaying edge
        // answers as a session to renew rather than as its own credential failing.
        expect(response.status).toBe(401);
        expect(response.headers.get('content-type')).toContain('application/problem+json');
        expect(yield* Effect.promise(async () => await response.clone().json())).toMatchObject({
          code: 'session_required',
          status: 401,
        });
        expect(yield* enrollmentAttemptCount(fixture)).toBe(0);
      }),
    ),
  180_000,
);

/** Every durable row of one (Principal, session subject) pair's existing-account probe budget. */
const enrollmentExistingAccountBudgetKeys = Effect.fnUntraced(function* enrollmentExistingAccountBudgetKeys(
  principalId: string,
  sessionProviderSubjectId: string,
) {
  const databaseUrl = yield* providerDatabaseUrl;
  const database = yield* acquireOutlivingCleanup(
    makeCommercePortalAuthDatabase({ connectionString: databaseUrl }),
  ).pipe(Effect.orDie);
  const principalScope = createHmac('sha256', SECRET).update(principalId).digest('base64url');
  const subjectScope = createHmac('sha256', SECRET).update(sessionProviderSubjectId).digest('base64url');
  const key = eq(rateLimit.key, `${principalScope}|/enrollment/start|existing-account|${subjectScope}`);
  yield* Effect.addFinalizer(() => database.executor.delete(rateLimit).where(key).pipe(Effect.orDie));
  return yield* database.executor.select({ key: rateLimit.key }).from(rateLimit).where(key).pipe(Effect.orDie);
});

/**
 * The owner-ownership probe a failed Existing-account start runs — a portal session read plus a
 * provider directory lookup — is exactly what a caller holding a live session could otherwise run
 * against arbitrary addresses it does not own at whatever rate the probe itself sustains. This
 * budget bounds that, keyed by the (Principal, session subject) pair the probe only knows once a
 * live session is confirmed, so a session-less caller can never trip or exhaust it.
 */
it.live(
  'stops an Existing-account session at the enrollment-start budget before the (N+1)th probe, not after it',
  () =>
    Effect.scoped(
      Effect.gen(function* existingAccountBudgetGatesTheOwnershipProbe() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const principalId = randomUUID();
        const owner = yield* makeSignedInPortalAccount();

        /**
         * One Existing-account start by this shared Storefront Principal, carrying the same live
         * session. This harness names no portal realm in the mounted route's own deployment
         * environment, so its directory lookup is the fail-closed leaf and the probe, once the
         * budget admits it, always answers 503 rather than 401 — the same retryable refusal the
         * "refuses a foreign account owner" test above documents for this harness.
         */
        const probeAs = Effect.fnUntraced(function* probeAs() {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: randomUUID(),
            authContextRef: `portal-session:${owner.providerSubjectId}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            legalEntityId: randomUUID(),
            principalId,
            tenantId,
          });
          return yield* Effect.promise(
            async () =>
              await runtime.handler(
                startExistingAccountRequest(`enrollment-http-${randomUUID()}@example.test`, {
                  assertion,
                  cookie: owner.cookie,
                }),
              ),
          );
        });

        const existingAccountBudget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.accountCreation.max;

        // N admitted probes: the budget clears each one and the session read succeeds, so every
        // probe reaches (and is refused by) the mounted route's fail-closed directory leaf.
        const probed = yield* Effect.forEach(
          Array.from({ length: existingAccountBudget }, (_unused, index) => index),
          () => probeAs(),
          { concurrency: 1 },
        );
        expect(probed.map((response) => response.status)).toStrictEqual(
          Array.from({ length: existingAccountBudget }, () => 503),
        );
        expect(yield* enrollmentExistingAccountBudgetKeys(principalId, owner.providerSubjectId)).toHaveLength(1);

        // The (N+1)th start is the budget's own refusal, `429`, never the probe's `503` — the only
        // way that status can appear here is if the budget refused before the probe ran, because the
        // probe itself is incapable of answering anything but 503 for this session in this harness.
        const refused = yield* probeAs();
        expect(refused.status).toBe(429);
        expect(refused.headers.get('content-type')).toContain('application/problem+json');
        expect(yield* Effect.promise(async () => await refused.clone().json())).toMatchObject({
          code: 'rate_limited',
          retryAfterSeconds: COMMERCE_PORTAL_AUTH_POLICY.rateLimit.accountCreation.windowSeconds,
          status: 429,
        });

        // No Attempt exists for any of this: the ownership probe never persists one, and neither
        // does a budget refusal.
        expect(yield* enrollmentAttemptCount(fixture)).toBe(0);
      }),
    ),
  180_000,
);

/**
 * The fix for the P1 finding: the enrollment-start budgets are scoped to a customer-specific
 * signal, not to the shared Storefront Principal alone, so one shopper cannot exhaust either budget
 * for every other shopper behind the same Principal.
 */
it.live(
  'leaves a second address the whole account-creation budget the first one exhausted, for the very same Principal',
  () =>
    Effect.scoped(
      Effect.gen(function* addressBudgetIsPerPrincipalAndAddress() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const enroller = randomUUID();

        /** One start of the given address by the same shared Storefront Principal. */
        const startAs = Effect.fnUntraced(function* startAs(email: string) {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: randomUUID(),
            authContextRef: `portal-session:${randomUUID()}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            legalEntityId: randomUUID(),
            principalId: enroller,
            tenantId,
          });
          const startBody = {
            displayName: START_DISPLAY_NAME,
            email,
            journey: 'RETAIL_SELF_ENROLLMENT',
            password: PORTAL_OWNER_PASSWORD,
            sellingLegalEntityId: randomUUID(),
          };
          return yield* Effect.promise(async () => await runtime.handler(startEnrollmentRequest(startBody, assertion)));
        });

        // Address A's entire account-creation budget is spent by the shared Storefront Principal.
        const addressA = `enrollment-http-${randomUUID()}@example.test`;
        const spent = yield* Effect.forEach([0, 1, 2], () => startAs(addressA), { concurrency: 1 });
        expect(spent.map((response) => response.status)).not.toContain(429);
        expect((yield* startAs(addressA)).status).toBe(429);

        // A different customer behind the very same shared Storefront Principal, enrolling a
        // different address, is not refused by address A's exhaustion.
        const addressB = `enrollment-http-${randomUUID()}@example.test`;
        expect((yield* startAs(addressB)).status).not.toBe(429);
      }),
    ),
  180_000,
);

it.live(
  'stops one Existing-account session at its own probe budget while a second session behind the same Principal is still admitted',
  () =>
    Effect.scoped(
      Effect.gen(function* existingAccountBudgetIsPerPrincipalAndSession() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const gateway = yield* makeAcceptanceGatewayIssuer(READ_ISSUER, READ_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const principalId = randomUUID();
        const first = yield* makeSignedInPortalAccount();
        const second = yield* makeSignedInPortalAccount();

        /** One Existing-account start by the given session, behind the shared Storefront Principal. */
        const probeAs = Effect.fnUntraced(function* probeAs(session: SignedInPortalAccount) {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: randomUUID(),
            authContextRef: `portal-session:${session.providerSubjectId}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            legalEntityId: randomUUID(),
            principalId,
            tenantId,
          });
          return yield* Effect.promise(
            async () =>
              await runtime.handler(
                startExistingAccountRequest(`enrollment-http-${randomUUID()}@example.test`, {
                  assertion,
                  cookie: session.cookie,
                }),
              ),
          );
        });

        const existingAccountBudget = COMMERCE_PORTAL_AUTH_POLICY.rateLimit.accountCreation.max;

        // The first customer's session exhausts its own probe budget behind the shared Principal.
        // This harness's mounted route names no portal realm in its own deployment environment, so
        // each admitted probe reaches the fail-closed directory leaf and answers 503, not 401.
        const spent = yield* Effect.forEach(
          Array.from({ length: existingAccountBudget }, (_unused, index) => index),
          () => probeAs(first),
          { concurrency: 1 },
        );
        expect(spent.map((response) => response.status)).toStrictEqual(
          Array.from({ length: existingAccountBudget }, () => 503),
        );
        expect((yield* probeAs(first)).status).toBe(429);

        // A second customer's session, behind the very same shared Storefront Principal, is still
        // admitted: this is the P1 fix — a route-wide, Principal-only budget would answer 429 here.
        expect((yield* probeAs(second)).status).not.toBe(429);
      }),
    ),
  180_000,
);

/**
 * The start route runs more than one governed Action for a single caller request, and the caller
 * presents one Bearer assertion for all of them. A deployed redemption store accepts an assertion's
 * `(issuer, audience, jti)` exactly once, so what the composed operation does with that assertion is
 * the whole question: spending it per Action refuses the second Action as a replay of its own
 * caller, and the Attempt is left carrying no owner transition and no account.
 */

const GOVERNED_START_ISSUER = 'http://gateway.enrollment-start-redemption.test';
const GOVERNED_START_KEY_ID = 'enrollment-start-redemption';

interface GovernedStartSubject {
  readonly authBindingId: string;
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly tenantId: string;
}

/**
 * The Core rows an ordinary governed start reads: the Tenant, the enrolling Principal, the Selling
 * Legal Entity the journey names, the Commerce module state and the Principal's auth binding.
 * The Tenant, Legal Entity and Principals are retained on close, because the v2 access intent a
 * scenario grants pins them and Core never removes access intent.
 */
const seedGovernedStartSubject = Effect.fnUntraced(function* seedGovernedStartSubject(tenantId: string) {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const subject: GovernedStartSubject = {
    authBindingId: randomUUID(),
    legalEntityId: randomUUID(),
    principalId: randomUUID(),
    tenantId,
  };
  const cleanup = Effect.gen(function* removeSeededRows() {
    for (const table of [
      auditEvents,
      dataAccessEvents,
      evidenceReferences,
      actionInvocations,
      principalAuthBindings,
      tenantModuleStates,
    ]) {
      yield* admin.executor.delete(table).where(eq(table.tenantId, subject.tenantId));
    }
  });
  yield* Effect.acquireRelease(cleanup, () => cleanup.pipe(Effect.orDie));
  yield* admin.executor.insert(tenants).values({
    defaultLocale: 'en',
    name: 'Enrollment start redemption tenant',
    slug: `enrollment-start-redemption-${subject.tenantId}`,
    status: 'active',
    tenantId: subject.tenantId,
  });
  yield* admin.executor.insert(principals).values({
    displayName: 'Enrollment start redemption customer',
    kind: 'human',
    principalId: subject.principalId,
    status: 'active',
    tenantId: subject.tenantId,
  });
  yield* admin.executor.insert(legalEntities).values({
    legalEntityId: subject.legalEntityId,
    legalName: 'Enrollment start redemption selling entity',
    registrationCountry: 'CZ',
    registrationNumber: `enrollment-start-redemption-${subject.legalEntityId}`,
    status: 'active',
    tenantId: subject.tenantId,
  });
  yield* admin.executor.insert(tenantModuleStates).values({
    moduleKey: 'commerce.customer-context',
    state: 'active',
    tenantId: subject.tenantId,
  });
  yield* admin.executor.insert(principalAuthBindings).values({
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    principalAuthBindingId: subject.authBindingId,
    principalId: subject.principalId,
    provider: 'commerce-enrollment-acceptance-provider',
    providerSubjectId: `enrollment-start-redemption-${subject.principalId}`,
    status: 'active',
    subjectType: 'user',
    tenantId: subject.tenantId,
  });
  return subject;
});

/** The platform services the v2 access seed reads the catalog and mints its ids with. */
const tenantAccessServices = Layer.mergeAll(nodeServicesLayer, nodeCryptoLayer);

/**
 * The governed Actions an enrollment start, its transition claim and its outcome record declare, by
 * their `accessDeclaration` keys. A portal session that holds no legacy business Permission reaches
 * them through a v2 tenant role of exactly these capabilities, in every scope of its Tenant and its
 * company: `start` is `optional` scope so the role in the company scope admits it, and the claim and
 * the record are admitted by the same role. The storefront workload carrier on `start` belongs to the
 * shared Storefront client's own visitor start, not to a human portal session, so it is not what
 * these scenarios exercise.
 */
const GOVERNED_START_CAPABILITY_KEYS = [
  'commerce.customer-context.portal-enrollment.start',
  'commerce.customer-context.portal-enrollment-transition.claim',
  'commerce.customer-context.portal-enrollment-outcome.record',
];

/** Tenant membership and a role of exactly the governed start's capabilities, for each subject. */
const seedGovernedStartAuthorization = (subject: GovernedStartSubject, ...others: readonly GovernedStartSubject[]) => {
  const holderOf = ({ principalId }: GovernedStartSubject) => ({
    capabilityKeys: GOVERNED_START_CAPABILITY_KEYS,
    principalId,
  });
  return environmentTestAccessTarget.pipe(
    Effect.flatMap((target) =>
      grantTestTenantRoleAccess({
        ...target,
        holders: [holderOf(subject), ...others.map(holderOf)],
        legalEntityIds: [subject.legalEntityId],
        tenantId: subject.tenantId,
      }),
    ),
  );
};

/**
 * A second Principal sharing the first's Tenant and Legal Entity, for a scenario where two
 * Principals must start the very same intent. Reuses the Tenant/Legal Entity/module rows
 * `seedGovernedStartSubject` already wrote, rather than re-inserting them under a colliding key.
 */
const seedSecondGovernedStartPrincipal = Effect.fnUntraced(function* seedSecondGovernedStartPrincipal(
  tenantId: string,
  legalEntityId: string,
) {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const subject: GovernedStartSubject = {
    authBindingId: randomUUID(),
    legalEntityId,
    principalId: randomUUID(),
    tenantId,
  };
  // The auth binding is removed with the Tenant fixture's own cleanup; the Principal is retained with it.
  yield* admin.executor.insert(principals).values({
    displayName: 'Enrollment start redemption second customer',
    kind: 'human',
    principalId: subject.principalId,
    status: 'active',
    tenantId: subject.tenantId,
  });
  yield* admin.executor.insert(principalAuthBindings).values({
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    principalAuthBindingId: subject.authBindingId,
    principalId: subject.principalId,
    provider: 'commerce-enrollment-acceptance-provider',
    providerSubjectId: `enrollment-start-redemption-${subject.principalId}`,
    status: 'active',
    subjectType: 'user',
    tenantId: subject.tenantId,
  });
  return subject;
});

/** Presents one `jti` to a single-use ledger, recording it whether or not it is accepted. */
const presentToLedger = (presented: string[], redeemed: Set<string>, jti: string): boolean => {
  presented.push(jti);
  if (redeemed.has(jti)) {
    return false;
  }
  redeemed.add(jti);
  return true;
};

/** A deployed single-use store that also records every `jti` presented to it, in order. */
const recordingRedemptionLive = (presented: string[]) =>
  Layer.sync(GatewayAssertionRedemptionService, () => {
    const redeemed = new Set<string>();
    return {
      consume: ({ jti }) =>
        Effect.sync(() => presentToLedger(presented, redeemed, jti)).pipe(
          Effect.flatMap((accepted) =>
            accepted
              ? Effect.void
              : Effect.fail(new GatewayAssertionReplayError({ reason: 'The Bearer assertion was already redeemed' })),
          ),
        ),
    };
  });

/** One governed start request, carrying the Idempotency-Key the start Action requires. */
const governedStartRequest = (
  body: Record<string, string>,
  assertion: string,
  options: { readonly correlated?: boolean; readonly idempotencyKey?: string } = {},
): Request => {
  const headers = new Headers({
    authorization: `Bearer ${assertion}`,
    'content-type': 'application/json',
    'idempotency-key': options.idempotencyKey ?? randomUUID(),
    origin: ORIGIN,
  });
  if (options.correlated !== false) {
    headers.set('x-correlation-id', `enrollment-http-${randomUUID()}`);
  }
  return new Request(`${ORIGIN}/api/portal-auth/enrollment/start`, {
    body: JSON.stringify(body),
    headers,
    method: 'POST',
  });
};

it.live(
  'spends one caller assertion once for the whole composed start and refuses its replay',
  () =>
    Effect.scoped(
      Effect.gen(function* startRedeemsTheCallerAssertionOnce() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const subject = yield* seedGovernedStartSubject(tenantId);
        yield* seedGovernedStartAuthorization(subject);
        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        const presented: string[] = [];
        const runtime = yield* authenticatedRuntime(gateway, recordingRedemptionLive(presented));
        const email = `enrollment-http-${randomUUID()}@example.test`;
        const assertionFor = () =>
          issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: subject.authBindingId,
            authContextRef: `portal-session:${subject.principalId}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            // The two governed Actions the start runs both forbid a Legal Entity in the caller's
            // operational scope, so the enrolling portal session carries none.
            principalId: subject.principalId,
            tenantId,
          });
        const startBody = {
          displayName: START_DISPLAY_NAME,
          email,
          journey: 'RETAIL_SELF_ENROLLMENT',
          password: PORTAL_OWNER_PASSWORD,
          sellingLegalEntityId: subject.legalEntityId,
        };

        const assertion = yield* assertionFor();
        const response = yield* Effect.promise(
          async () => await runtime.handler(governedStartRequest(startBody, assertion)),
        );

        // The whole composed start authenticated once. Authenticating per governed Action presents
        // this same `jti` a second time, and the deployed store refuses that as a replay of the
        // caller's own credential — so the start answers 401 and the Attempt is left without the
        // owner transition it exists to claim.
        expect(presented).toHaveLength(1);
        expect(response.status).not.toBe(401);

        // The single-use store is what makes the assertion single-use, so the very same assertion
        // presented by a second request is refused — that is the property one redemption preserves.
        const replayed = yield* Effect.promise(
          async () =>
            await runtime.handler(
              governedStartRequest({ ...startBody, email: `enrollment-http-${randomUUID()}@example.test` }, assertion),
            ),
        );
        expect(replayed.status).toBe(401);
        expect(presented).toHaveLength(2);

        // Where the assertion is spent is decidable from the outside, because the governed Action
        // transport refuses an uncorrelated request before it authenticates anybody. A start
        // carrying no correlation identity therefore reaches the same 400 either way — but only a
        // start that authenticates its caller itself, once, for the whole operation, has spent the
        // assertion by then. Authenticating inside each Action spends nothing here.
        const uncorrelated = yield* assertionFor();
        const refused = yield* Effect.promise(
          async () =>
            await runtime.handler(
              governedStartRequest(
                { ...startBody, email: `enrollment-http-${randomUUID()}@example.test` },
                uncorrelated,
                { correlated: false },
              ),
            ),
        );
        expect(refused.status).toBe(400);
        expect(presented).toHaveLength(3);
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/** The start route's own success contract, decoded so the answer is checked rather than probed. */
const StartedEnrollmentResponseSchema = Schema.Struct({
  attempt: CommercePortalAuthEnrollmentAttemptProjectionSchema,
  outcome: Schema.Literals(['CREATED', 'EXISTING']),
  replayed: Schema.optionalKey(Schema.Literal(true)),
});

/** The Storefront API edge, approved in the composition by its release alone, as a calling module is. */
const STOREFRONT_EDGE = 'commerce-storefront-api';
const STOREFRONT_EDGE_BUILD = 'enrollment-journeys-http-edge';

/**
 * The Storefront client of one Tenant as Shell relays it for the Storefront API edge: a service Principal with the
 * staff binding of its managed key and the `commerce.storefront-client` workload binding its owners admit.
 */
const seedRelayedStorefrontClient = Effect.fnUntraced(function* seedRelayedStorefrontClient(tenantId: string) {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const client = { authBindingId: randomUUID(), principalId: randomUUID() };
  const cleanup = admin.executor.delete(accessWorkloadBindings).where(eq(accessWorkloadBindings.tenantId, tenantId));
  yield* Effect.acquireRelease(cleanup, () => cleanup.pipe(Effect.orDie));
  yield* admin.executor.insert(principals).values({
    displayName: 'Enrollment storefront client',
    kind: 'service',
    principalId: client.principalId,
    status: 'active',
    tenantId,
  });
  yield* admin.executor.insert(principalAuthBindings).values({
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    principalAuthBindingId: client.authBindingId,
    principalId: client.principalId,
    provider: 'better_auth',
    providerSubjectId: `enrollment-storefront-key-${client.principalId}`,
    status: 'active',
    subjectType: 'api_key',
    tenantId,
  });
  yield* admin.executor.insert(accessWorkloadBindings).values({
    bindingId: randomUUID(),
    incarnation: randomUUID(),
    principalId: client.principalId,
    status: 'active',
    tenantId,
    workloadKey: 'commerce.storefront-client',
  });
  return client;
});

/**
 * The start the Storefront API edge relays, under the assertion Shell issues the edge for it rather than a portal
 * session's own: the Storefront client is the subject and the edge the calling module. Both enrollment Actions forbid
 * a Legal Entity in the caller's scope, so the edge asks for its Tenant and names the storefront's seller in the
 * payload; the same client relayed with the access token's Legal Entity is refused before anything starts.
 */
it.live(
  'starts the Retail enrollment the Storefront API edge relays for its Tenant, and refuses it relayed for a company',
  () =>
    Effect.scoped(
      Effect.gen(function* edgeRelayedStart() {
        const composition = yield* makeEnrollmentApplicationCompositionSnapshot(
          ultramodernApiMarker.buildMarker,
          [],
          {},
          { [STOREFRONT_EDGE]: STOREFRONT_EDGE_BUILD },
        );
        const release = {
          compositionRevision: composition.composition.revision,
          targetBuildMarker: ultramodernApiMarker.buildMarker,
        };
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId }, release.compositionRevision);
        const subject = yield* seedGovernedStartSubject(tenantId);
        yield* seedGovernedStartAuthorization(subject);
        const client = yield* seedRelayedStorefrontClient(tenantId);
        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID, composition);
        const runtime = yield* authenticatedRuntime(
          gateway,
          singleUseRedemptionLive,
          commerceCustomerContextActionRuntimeAwaitingOwnerPreparation.pipe(
            Layer.provide(yield* preparationAuthorityLive()),
          ),
        );
        const email = `enrollment-http-${randomUUID()}@example.test`;
        yield* removePortalAccountsOnClose(email);
        const body = {
          displayName: START_DISPLAY_NAME,
          email,
          journey: 'RETAIL_SELF_ENROLLMENT',
          password: PORTAL_OWNER_PASSWORD,
          sellingLegalEntityId: subject.legalEntityId,
        };
        /** The storefront access token's principal as Shell relays it, for its Tenant alone or for its company. */
        const relayed = (company: { readonly legalEntityId?: string }) =>
          issueAcceptanceGatewayAssertion(
            fixture.admin,
            gateway,
            READ_AUDIENCE,
            {
              authBindingId: client.authBindingId,
              authContextRef: `storefront-key:${client.principalId}`,
              authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
              authMethod: 'api_key',
              ...company,
              principalId: client.principalId,
              tenantId,
            },
            { appId: STOREFRONT_EDGE, buildMarker: STOREFRONT_EDGE_BUILD, principalId: randomUUID() },
            release,
          );

        const companyAssertion = yield* relayed({ legalEntityId: subject.legalEntityId });
        const forCompany = yield* Effect.promise(
          async () => await runtime.handler(governedStartRequest(body, companyAssertion)),
        );
        expect(forCompany.status).toBe(403);
        expect(yield* enrollmentAttemptCount(fixture)).toBe(0);

        const tenantAssertion = yield* relayed({});
        const response = yield* Effect.promise(
          async () => await runtime.handler(governedStartRequest(body, tenantAssertion)),
        );
        const answer: unknown = yield* Effect.promise(async () => await response.clone().json());
        expect(response.status, JSON.stringify(answer)).toBe(200);
        const started = Schema.decodeUnknownSync(StartedEnrollmentResponseSchema)(answer);
        expect(started.outcome).toBe('CREATED');
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);
        expect(yield* portalAccountsFor(email)).toHaveLength(1);
        // The seller the token named reached the Attempt through the payload, not through the caller's scope.
        const attempt = yield* fixture.ownerStore.read({
          portalEnrollmentAttemptId: started.attempt.portalEnrollmentAttemptId,
          tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
        });
        expect([attempt.createdByPrincipalId, attempt.targetLegalEntityId]).toStrictEqual([
          client.principalId,
          subject.legalEntityId,
        ]);
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/**
 * The composed start, committed end to end on the deployed runtime.
 *
 * Every governed Action this route runs answers with an Enrollment Attempt snapshot, and the Action
 * runtime re-encodes that result and hashes it as canonical data before it flushes the invocation's
 * success evidence. An encoded timestamp that is still a `DateTime.Utc` class instance is not
 * canonical data, so the hash throws, the Action transaction rolls back, and an authorized caller
 * is answered 403 with no Attempt, no provider account and no owner journal at all. Asserting the
 * refusal codes alone never noticed, because a refusal is exactly what this route also gives a
 * caller it is right to refuse — so this pins the happy path instead.
 */
it.live(
  'commits every governed Action of one start and answers the committed Attempt',
  () =>
    Effect.scoped(
      Effect.gen(function* governedStartCommitsEveryAction() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const subject = yield* seedGovernedStartSubject(tenantId);
        yield* seedGovernedStartAuthorization(subject);
        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        // The deployed composition with both halves of the realm installed: the configured owner
        // preparation authority — the thing that lets a governed Action proceed on a claimed owner
        // payload — beside the configured portal provider the claim's effect is dispatched into.
        const runtime = yield* authenticatedRuntime(
          gateway,
          singleUseRedemptionLive,
          commerceCustomerContextActionRuntimeAwaitingOwnerPreparation.pipe(
            Layer.provide(yield* preparationAuthorityLive()),
          ),
        );
        const email = `enrollment-http-${randomUUID()}@example.test`;
        yield* removePortalAccountsOnClose(email);
        const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: subject.authBindingId,
          authContextRef: `portal-session:${subject.principalId}`,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          legalEntityId: subject.legalEntityId,
          principalId: subject.principalId,
          tenantId,
        });

        const response = yield* Effect.promise(
          async () =>
            await runtime.handler(
              governedStartRequest(
                {
                  displayName: START_DISPLAY_NAME,
                  email,
                  journey: 'RETAIL_SELF_ENROLLMENT',
                  password: PORTAL_OWNER_PASSWORD,
                  sellingLegalEntityId: subject.legalEntityId,
                },
                assertion,
              ),
            ),
        );

        // The Attempt projection, from the governed `start-portal-enrollment` Action's own result.
        const phases = yield* fixture.admin.transaction((transaction) =>
          transaction.execute<{ readonly action_key: string; readonly status: string }>(
            sql`select action_key, status from core.action_invocations
                 where tenant_id = ${tenantId}::uuid order by started_at`,
            'objects',
          ),
        );
        expect(
          response.status,
          JSON.stringify({
            accounts: (yield* portalAccountsFor(email)).length,
            attempts: yield* enrollmentAttemptCount(fixture),
            body: yield* Effect.promise(async () => await response.clone().text()),
            phases,
          }),
        ).toBe(200);
        const started = Schema.decodeUnknownSync(StartedEnrollmentResponseSchema)(
          yield* Effect.promise(async () => await response.clone().json()),
        );
        const startedAttempt = started.attempt;
        expect(started.outcome).toBe('CREATED');
        expect(startedAttempt.journey).toBe('RETAIL_SELF_ENROLLMENT');
        expect(startedAttempt.state).toBe('VERIFICATION_REQUIRED');
        expect(startedAttempt.targetLegalEntityId).toBe(subject.legalEntityId);

        // The Attempt itself committed. A rolled-back result hash leaves this row absent entirely.
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);
        expect(yield* readEnrollmentAcceptanceAttempt(fixture, startedAttempt.portalEnrollmentAttemptId)).toStrictEqual(
          { revision: startedAttempt.revision, state: 'VERIFICATION_REQUIRED' },
        );

        // The `claim-portal-enrollment-transition` Action committed too — its result carries the
        // same Attempt snapshot — and the provider account the claim authorized was created and
        // journalled under the transition this route owns.
        expect(
          yield* readEnrollmentAcceptanceOperations(fixture, startedAttempt.portalEnrollmentAttemptId),
        ).toMatchObject([
          {
            outcome_code: 'provider_account_created',
            status: 'SUCCEEDED',
            transition_key: PORTAL_ACCOUNT_CREATION_TRANSITION_KEY,
          },
        ]);
        const [account] = yield* portalAccountsFor(email);
        if (account === undefined) {
          throw new Error('The committed start must have created the portal account its claim authorized');
        }
        const durable = yield* fixture.ownerStore.read({
          portalEnrollmentAttemptId: startedAttempt.portalEnrollmentAttemptId,
          tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
        });
        expect(durable.accountSubject).toStrictEqual({
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          providerSubjectId: account.id,
          subjectType: 'user',
        });

        // And the caller reads its own committed Attempt back through the mounted read route.
        const owner = yield* makeSignedInPortalAccount(email);
        expect(owner.providerSubjectId).toBe(account.id);
        const readAssertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: subject.authBindingId,
          authContextRef: `portal-session:${subject.principalId}`,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          legalEntityId: subject.legalEntityId,
          principalId: subject.principalId,
          tenantId,
        });
        const read = yield* Effect.promise(
          async () =>
            await runtime.handler(
              new Request(`${ORIGIN}/api/portal-auth/enrollment/${startedAttempt.portalEnrollmentAttemptId}`, {
                headers: {
                  authorization: `Bearer ${readAssertion}`,
                  cookie: owner.cookie,
                  origin: ORIGIN,
                  'x-correlation-id': `enrollment-http-${randomUUID()}`,
                },
                method: 'GET',
              }),
            ),
        );
        expect(read.status).toBe(200);
        expect(yield* Effect.promise(async () => await read.clone().json())).toMatchObject({
          journey: 'RETAIL_SELF_ENROLLMENT',
          portalEnrollmentAttemptId: startedAttempt.portalEnrollmentAttemptId,
        });

        // The address' durable budget row, removed again on scope close.
        expect(yield* enrollmentStartBudgetKeys(email)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/**
 * A caller that lost the answer of a committed start sends it again unchanged, under the same Idempotency-Key. Core
 * answers the start Action its saved reply and reports the claim Action committed, so the repeat answers the same
 * Attempt as `EXISTING`, marked `replayed`, and creates no second Attempt, provider account or owner operation.
 */
it.live(
  'answers a start repeated under the same Idempotency-Key with its Attempt, replayed, and starts nothing again',
  () =>
    Effect.scoped(
      Effect.gen(function* repeatedStartReplays() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const subject = yield* seedGovernedStartSubject(tenantId);
        yield* seedGovernedStartAuthorization(subject);
        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        const runtime = yield* authenticatedRuntime(
          gateway,
          singleUseRedemptionLive,
          commerceCustomerContextActionRuntimeAwaitingOwnerPreparation.pipe(
            Layer.provide(yield* preparationAuthorityLive()),
          ),
        );
        const email = `enrollment-http-${randomUUID()}@example.test`;
        yield* removePortalAccountsOnClose(email);
        const body = {
          displayName: START_DISPLAY_NAME,
          email,
          journey: 'RETAIL_SELF_ENROLLMENT',
          password: PORTAL_OWNER_PASSWORD,
          sellingLegalEntityId: subject.legalEntityId,
        };
        const idempotencyKey = `enrollment-http-${randomUUID()}`;
        /** One send of the same start; each carries its own single-use assertion, as each relayed request does. */
        const send = Effect.fnUntraced(function* send() {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: subject.authBindingId,
            authContextRef: `portal-session:${subject.principalId}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            principalId: subject.principalId,
            tenantId,
          });
          const response = yield* Effect.promise(
            async () => await runtime.handler(governedStartRequest(body, assertion, { idempotencyKey })),
          );
          const answer: unknown = yield* Effect.promise(async () => await response.clone().json());
          expect(response.status, JSON.stringify(answer)).toBe(200);
          return Schema.decodeUnknownSync(StartedEnrollmentResponseSchema)(answer);
        });

        const first = yield* send();
        const repeated = yield* send();

        expect(first.outcome).toBe('CREATED');
        expect(first.replayed).toBeUndefined();
        expect(repeated).toMatchObject({
          attempt: { portalEnrollmentAttemptId: first.attempt.portalEnrollmentAttemptId },
          outcome: 'EXISTING',
          replayed: true,
        });
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);
        expect(yield* portalAccountsFor(email)).toHaveLength(1);
        expect(
          yield* readEnrollmentAcceptanceOperations(fixture, first.attempt.portalEnrollmentAttemptId),
        ).toHaveLength(1);
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/**
 * A caller that reuses an Idempotency-Key for a different start — another address here — is told the key is taken,
 * exactly as Core decides it: the request-hash conflict, which the Storefront API edge answers `422`
 * `ACTION_IDEMPOTENCY_CONFLICT`, and never the closed-vocabulary refusal that would tell it to stop trying.
 */
it.live(
  'answers a start that reuses an Idempotency-Key for another address with the request-hash conflict, starting nothing',
  () =>
    Effect.scoped(
      Effect.gen(function* reusedKeyConflicts() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const subject = yield* seedGovernedStartSubject(tenantId);
        yield* seedGovernedStartAuthorization(subject);
        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        const runtime = yield* authenticatedRuntime(
          gateway,
          singleUseRedemptionLive,
          commerceCustomerContextActionRuntimeAwaitingOwnerPreparation.pipe(
            Layer.provide(yield* preparationAuthorityLive()),
          ),
        );
        const first = `enrollment-http-${randomUUID()}@example.test`;
        const second = `enrollment-http-${randomUUID()}@example.test`;
        yield* removePortalAccountsOnClose(first);
        yield* removePortalAccountsOnClose(second);
        const idempotencyKey = `enrollment-http-${randomUUID()}`;
        const send = Effect.fnUntraced(function* send(email: string) {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: subject.authBindingId,
            authContextRef: `portal-session:${subject.principalId}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            principalId: subject.principalId,
            tenantId,
          });
          const body = {
            displayName: START_DISPLAY_NAME,
            email,
            journey: 'RETAIL_SELF_ENROLLMENT',
            password: PORTAL_OWNER_PASSWORD,
            sellingLegalEntityId: subject.legalEntityId,
          };
          return yield* Effect.promise(
            async () => await runtime.handler(governedStartRequest(body, assertion, { idempotencyKey })),
          );
        });

        expect((yield* send(first)).status).toBe(200);
        const reused = yield* send(second);
        expect(reused.status).toBe(422);
        expect(yield* Effect.promise(async () => await reused.clone().json())).toMatchObject({
          code: 'idempotency_key_reused',
          status: 422,
        });
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);
        expect(yield* portalAccountsFor(second)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/**
 * A second Principal starting the exact same intent — same Tenant, journey and normalized email —
 * converges on the first Principal's Attempt rather than making its own; the intent digest carries
 * no Principal. Without checking that the caller created the Attempt it converged on, that second
 * Principal could claim the first Principal's transition and create a provider account under its
 * own password. This must answer the same non-enumerating 404 a foreign Attempt gets, before any
 * transition is claimed or any provider account is dispatched under the second Principal.
 */
it.live(
  'refuses a second Principal that converges on the first Principal’s Attempt with the same 404 a foreign Attempt gets',
  () =>
    Effect.scoped(
      Effect.gen(function* convergenceRefusesAForeignPrincipal() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const first = yield* seedGovernedStartSubject(tenantId);
        const second = yield* seedSecondGovernedStartPrincipal(tenantId, first.legalEntityId);
        yield* seedGovernedStartAuthorization(first, second);
        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        const runtime = yield* authenticatedRuntime(
          gateway,
          singleUseRedemptionLive,
          commerceCustomerContextActionRuntimeAwaitingOwnerPreparation.pipe(
            Layer.provide(yield* preparationAuthorityLive()),
          ),
        );
        const email = `enrollment-http-${randomUUID()}@example.test`;
        yield* removePortalAccountsOnClose(email);
        // Same Tenant, journey, address and Legal Entity for both starts: the intent digest carries
        // none of the caller's own identity, so this is exactly what makes the second converge.
        const startBody = {
          displayName: START_DISPLAY_NAME,
          email,
          journey: 'RETAIL_SELF_ENROLLMENT',
          password: PORTAL_OWNER_PASSWORD,
          sellingLegalEntityId: first.legalEntityId,
        };
        const firstAssertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: first.authBindingId,
          authContextRef: `portal-session:${first.principalId}`,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          legalEntityId: first.legalEntityId,
          principalId: first.principalId,
          tenantId,
        });
        const firstResponse = yield* Effect.promise(
          async () => await runtime.handler(governedStartRequest(startBody, firstAssertion)),
        );
        expect(firstResponse.status).toBe(200);
        const firstStarted = Schema.decodeUnknownSync(StartedEnrollmentResponseSchema)(
          yield* Effect.promise(async () => await firstResponse.clone().json()),
        );
        expect(firstStarted.outcome).toBe('CREATED');
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);
        expect(yield* portalAccountsFor(email)).toHaveLength(1);

        const secondAssertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: second.authBindingId,
          authContextRef: `portal-session:${second.principalId}`,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          legalEntityId: second.legalEntityId,
          principalId: second.principalId,
          tenantId,
        });
        const secondResponse = yield* Effect.promise(
          async () => await runtime.handler(governedStartRequest(startBody, secondAssertion)),
        );

        expect(secondResponse.status).toBe(404);
        expect(yield* Effect.promise(async () => await secondResponse.clone().json())).toMatchObject({
          code: 'attempt_not_found',
          status: 404,
        });

        // Still exactly the first Principal's own Attempt and its own single account: the second
        // Principal never claimed a transition or dispatched a provider account under it.
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);
        expect(yield* portalAccountsFor(email)).toHaveLength(1);
        expect(
          yield* readEnrollmentAcceptanceOperations(fixture, firstStarted.attempt.portalEnrollmentAttemptId),
        ).toHaveLength(1);
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/**
 * A start whose email the provider definitively refuses — `USER_ALREADY_EXISTS` here — must never
 * strand the claim it already committed. Without journalling the rejection, the transition stays
 * `IN_PROGRESS` until its lease fences to indeterminate, and no correlation ever appears to resolve
 * it, because the rejected `signUpEmail` created no account. A committed claim is no proof that the
 * sign-up succeeded, so a caller that repeats the start under its key is answered that refusal again.
 */
it.live(
  'answers 403 for a provider-rejected start, records the claimed transition as a typed failure and keeps it on a repeat',
  () =>
    Effect.scoped(
      Effect.gen(function* answersRejectedStartWithTerminalFailure() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const subject = yield* seedGovernedStartSubject(tenantId);
        yield* seedGovernedStartAuthorization(subject);
        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        const runtime = yield* authenticatedRuntime(
          gateway,
          singleUseRedemptionLive,
          commerceCustomerContextActionRuntimeAwaitingOwnerPreparation.pipe(
            Layer.provide(yield* preparationAuthorityLive()),
          ),
        );
        // An account the provider already holds under this address: the fixture that creates it also
        // owns its own cleanup, so nothing here has to remove the collision it deliberately causes.
        const existing = yield* makeSignedInPortalAccount();
        const idempotencyKey = `enrollment-http-${randomUUID()}`;
        /** One send of the same start under the same key, each with its own single-use assertion. */
        const send = Effect.fnUntraced(function* send() {
          const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
            authBindingId: subject.authBindingId,
            authContextRef: `portal-session:${subject.principalId}`,
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'session',
            principalId: subject.principalId,
            tenantId,
          });
          return yield* Effect.promise(
            async () =>
              await runtime.handler(
                governedStartRequest(
                  {
                    displayName: START_DISPLAY_NAME,
                    email: existing.email,
                    journey: 'RETAIL_SELF_ENROLLMENT',
                    password: PORTAL_OWNER_PASSWORD,
                    sellingLegalEntityId: subject.legalEntityId,
                  },
                  assertion,
                  { idempotencyKey },
                ),
              ),
          );
        });

        const response = yield* send();
        expect(response.status).toBe(403);

        // The started Attempt is the caller's only one for this Tenant: reached the same way the
        // read route reaches it, not by trusting the refused response's own body.
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);
        const attemptRow = yield* fixture.admin
          .transaction((transaction) =>
            transaction.execute<{ readonly portal_enrollment_attempt_id: string }>(
              sql`
                select portal_enrollment_attempt_id
                  from commerce_customer_context.portal_enrollment_attempts
                 where tenant_id = ${tenantId}::uuid
                 limit 1
              `,
              'objects',
            ),
          )
          .pipe(Effect.orDie);
        const rawPortalEnrollmentAttemptId = attemptRow[0]?.portal_enrollment_attempt_id;
        if (rawPortalEnrollmentAttemptId === undefined) {
          throw new Error('The rejected start must still have committed its Attempt');
        }
        const portalEnrollmentAttemptId = Schema.decodeSync(EnrollmentAttemptIdSchema)(rawPortalEnrollmentAttemptId);

        // The claim the refused start already held is not left `IN_PROGRESS` forever: the rejection
        // is journalled as a terminal, reclaimable failure with a typed code, never the provider's text.
        const operation = yield* fixture.ownerStore.readOwnerOperation({
          ownerModuleKey: Schema.decodeSync(EnrollmentModuleKeySchema)(PORTAL_AUTH_OWNER_MODULE_KEY),
          portalEnrollmentAttemptId,
          tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
          transitionKey: Schema.decodeSync(EnrollmentTransitionKeySchema)(PORTAL_ACCOUNT_CREATION_TRANSITION_KEY),
        });
        expect(operation.status).toBe('FAILED');
        expect(operation.failureCode).toBe('provider_account_rejected');

        // The repeat finds the claim committed and reads the outcome the first send recorded: the refusal stands,
        // and the provider is not asked again — the recorded failure is exactly the one the first send wrote.
        const repeated = yield* send();
        expect(repeated.status).toBe(403);
        expect(yield* Effect.promise(async () => await repeated.clone().json())).toMatchObject({
          code: 'enrollment_rejected',
          status: 403,
        });
        expect(
          yield* fixture.ownerStore.readOwnerOperation({
            ownerModuleKey: Schema.decodeSync(EnrollmentModuleKeySchema)(PORTAL_AUTH_OWNER_MODULE_KEY),
            portalEnrollmentAttemptId,
            tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
            transitionKey: Schema.decodeSync(EnrollmentTransitionKeySchema)(PORTAL_ACCOUNT_CREATION_TRANSITION_KEY),
          }),
        ).toStrictEqual(operation);
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);

        // No provider account was created under this Attempt's own invocation, so the Attempt itself
        // never derives a subject and stays exactly where the rejection left it.
        const attempt = yield* fixture.ownerStore.read({
          portalEnrollmentAttemptId,
          tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
        });
        expect(attempt.accountSubject).toBeUndefined();
        expect(attempt.state).toBe('IN_PROGRESS');
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/**
 * The third Action whose result carries an Attempt snapshot, over its own governed route.
 *
 * `record-portal-enrollment-outcome` is what an owner module calls to settle a transition whose
 * answer was lost: the owner authority reconciles it authoritatively and the Action commits that
 * resolution. Its result is an Attempt snapshot and an owner operation snapshot, so it is hashed
 * exactly as the start and claim results are — and was refused exactly as they were.
 */
it.live(
  'commits the governed record Action that settles an indeterminate owner transition',
  () =>
    Effect.scoped(
      Effect.gen(function* governedRecordCommits() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const subject = yield* seedGovernedStartSubject(tenantId);
        yield* seedGovernedStartAuthorization(subject);
        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        const runtime = yield* authenticatedRuntime(
          gateway,
          singleUseRedemptionLive,
          commerceCustomerContextActionRuntimeAwaitingOwnerPreparation.pipe(
            Layer.provide(yield* preparationAuthorityLive()),
          ),
        );
        const actorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)(subject.principalId);
        const email = `enrollment-http-${randomUUID()}@example.test`;
        yield* removePortalAccountsOnClose(email);
        const startInput = startInputFor(email);
        const attempt = yield* startAcceptanceEnrollment(fixture, startInput, actorPrincipalId);
        const claim = yield* commercePortalAuthEnrollmentAccountCreationClaim(
          startInput,
          attempt.portalEnrollmentAttemptId,
        );
        const claimed = yield* fixture.ownerStore
          .claimTransition(
            Schema.decodeUnknownSync(ClaimEnrollmentTransitionInputSchema)({
              actorPrincipalId,
              expectedRevision: attempt.revision,
              leaseDurationMs: 30_000,
              ownerInvocationId: claim.ownerInvocationId,
              ownerModuleKey: claim.ownerModuleKey,
              portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
              requestDigest: claim.requestDigest,
              required: true,
              tenantId,
              transitionKey: claim.transitionKey,
              workerId: START_WORKER_ID,
            }),
          )
          .pipe(
            Effect.flatMap(
              claimedOrIndeterminate({
                ownerInvocationId: claim.ownerInvocationId,
                portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
              }),
            ),
          );
        expect(claimed.outcome).toBe('CLAIMED');

        // The provider really committed the account this claim authorized, so the directory holds
        // the correlation the owner's authoritative lookup reconciles by.
        const scope = yield* Effect.scope;
        const accountCreation = Context.get(
          yield* Layer.buildWithScope(yield* configuredRealmLive(unavailableResendFetch), scope),
          CommercePortalAuthAccountCreationService,
        );
        expect(
          Schema.is(CommercePortalAuthAccountCreationUnavailable)(
            yield* Effect.flip(
              accountCreation.createAccount({
                email,
                enrollmentAttemptId: attempt.portalEnrollmentAttemptId,
                name: START_DISPLAY_NAME,
                ownerInvocationId: claim.ownerInvocationId,
                password: startInput.password,
                tenantId,
                verificationOrigin: TEST_STOREFRONT_ORIGIN,
              }),
            ),
          ),
        ).toBe(true);

        // The answer was lost before the journal recorded it: the lease lapses and the next claim
        // on this Attempt fences the abandoned transition into durable reconciliation.
        yield* expireEnrollmentAcceptanceLeases(fixture, attempt.portalEnrollmentAttemptId);
        const fenced = yield* fixture.ownerStore.claimTransition(
          Schema.decodeUnknownSync(ClaimEnrollmentTransitionInputSchema)({
            actorPrincipalId,
            expectedRevision: claimed.attempt.revision,
            leaseDurationMs: 30_000,
            ownerInvocationId: randomUUID(),
            ownerModuleKey: PORTAL_AUTH_OWNER_MODULE_KEY,
            portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
            requestDigest: 'e'.repeat(64),
            required: true,
            tenantId,
            transitionKey: PORTAL_ACCOUNT_VERIFICATION_TRANSITION_KEY,
            workerId: 'commerce.portal-auth.enrollment-fence',
          }),
        );
        expect(fenced.outcome).toBe('INDETERMINATE');
        expect(fenced.attempt.state).toBe('RECONCILIATION_REQUIRED');

        const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: subject.authBindingId,
          authContextRef: `portal-session:${subject.principalId}`,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          principalId: subject.principalId,
          tenantId,
        });
        // The first answer was unknown, so reconciliation sends nothing: it settles once the user, through Auth's own
        // verification, proves the address (#1616). The proof itself is the next test's subject.
        const verifiedDatabase = yield* acquireOutlivingCleanup(
          makeCommercePortalAuthDatabase({ connectionString: yield* providerDatabaseUrl }),
        ).pipe(Effect.orDie);
        yield* verifiedDatabase.executor
          .update(user)
          .set({ emailVerified: true })
          .where(eq(user.email, email))
          .pipe(Effect.orDie);
        const response = yield* Effect.promise(
          async () =>
            await runtime.handler(
              new Request(`${ORIGIN}/commerce-customer-context/actions/record-portal-enrollment-outcome`, {
                body: JSON.stringify({
                  expectedRevision: fenced.attempt.revision,
                  ownerInvocationId: claim.ownerInvocationId,
                  ownerModuleKey: claim.ownerModuleKey,
                  portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
                  transitionKey: claim.transitionKey,
                }),
                headers: {
                  authorization: `Bearer ${assertion}`,
                  'content-type': 'application/json',
                  'idempotency-key': randomUUID(),
                  origin: ORIGIN,
                  'x-correlation-id': `enrollment-http-${randomUUID()}`,
                },
                method: 'POST',
              }),
            ),
        );

        expect(response.status).toBe(200);
        const [account] = yield* portalAccountsFor(email);
        if (account === undefined) {
          throw new Error('The reconciled transition must name the provider account that was created');
        }
        expect(yield* Effect.promise(async () => await response.clone().json())).toMatchObject({
          attempt: {
            accountSubject: {
              authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
              providerSubjectId: account.id,
              subjectType: 'user',
            },
            portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
          },
          operation: {
            outcomeCode: 'provider_account_reconciled',
            ownerInvocationId: claim.ownerInvocationId,
            status: 'SUCCEEDED',
            transitionKey: PORTAL_ACCOUNT_CREATION_TRANSITION_KEY,
          },
          outcome: 'RECORDED',
        });

        // The durable journal agrees, so the 200 is a committed reconciliation rather than a shape.
        expect(yield* readEnrollmentAcceptanceOperations(fixture, attempt.portalEnrollmentAttemptId)).toStrictEqual([
          {
            outcome_code: 'provider_account_reconciled',
            reconciliation_ref: attempt.portalEnrollmentAttemptId,
            result_reference: attempt.portalEnrollmentAttemptId,
            status: 'SUCCEEDED',
            transition_key: PORTAL_ACCOUNT_CREATION_TRANSITION_KEY,
          },
        ]);
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/**
 * #1616: after an unknown answer the continuation sends nothing. The account stays unresolved until a requested message
 * verifies the address; the Attempt then reconciles with no further send.
 */
it.live(
  'never repeats an unknown verification send through continuation, and reconciles once the user verified',
  () =>
    Effect.scoped(
      Effect.gen(function* reconciliationNeverResends() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        const actorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)(randomUUID());
        const email = `enrollment-http-${randomUUID()}@example.test`;
        yield* removePortalAccountsOnClose(email);
        let deliveryAvailable = false;
        let deliveryAttempts = 0;
        const delivered: { readonly text: string; readonly to: readonly string[] }[] = [];
        const resendPayloadSchema = Schema.Struct({
          text: Schema.String,
          to: Schema.Array(Schema.String),
        });
        const deliveryFetch: typeof fetch = async (input, init) => {
          deliveryAttempts += 1;
          const request = new Request(input, init);
          const payload = Schema.decodeUnknownSync(resendPayloadSchema)(await request.json());
          if (!deliveryAvailable) {
            return new Response('temporarily unavailable', { status: 503 });
          }
          delivered.push(payload);
          return Response.json({ id: `accepted-${delivered.length}` });
        };
        const startInput = startInputFor(email);
        const attempt = yield* startAcceptanceEnrollment(fixture, startInput, actorPrincipalId);
        const claim = yield* commercePortalAuthEnrollmentAccountCreationClaim(
          startInput,
          attempt.portalEnrollmentAttemptId,
        );
        const claimed = yield* fixture.ownerStore
          .claimTransition(
            Schema.decodeUnknownSync(ClaimEnrollmentTransitionInputSchema)({
              actorPrincipalId,
              expectedRevision: attempt.revision,
              leaseDurationMs: 30_000,
              ownerInvocationId: claim.ownerInvocationId,
              ownerModuleKey: claim.ownerModuleKey,
              portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
              requestDigest: claim.requestDigest,
              required: true,
              tenantId,
              transitionKey: claim.transitionKey,
              workerId: START_WORKER_ID,
            }),
          )
          .pipe(
            Effect.flatMap(
              claimedOrIndeterminate({
                ownerInvocationId: claim.ownerInvocationId,
                portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
              }),
            ),
          );
        expect(claimed.outcome).toBe('CLAIMED');

        const scope = yield* Effect.scope;
        const realmServices = yield* Layer.buildWithScope(yield* configuredRealmLive(deliveryFetch), scope);
        const accountCreation = Context.get(realmServices, CommercePortalAuthAccountCreationService);
        const auth = Context.get(realmServices, CommercePortalAuthInstance);
        const firstCreationFailure = yield* Effect.flip(
          accountCreation.createAccount({
            email,
            enrollmentAttemptId: attempt.portalEnrollmentAttemptId,
            name: START_DISPLAY_NAME,
            ownerInvocationId: claim.ownerInvocationId,
            password: startInput.password,
            tenantId,
            verificationOrigin: TEST_STOREFRONT_ORIGIN,
          }),
        );
        expect(Schema.is(CommercePortalAuthAccountCreationUnavailable)(firstCreationFailure)).toBe(true);
        expect(deliveryAttempts).toBe(1);
        expect(delivered).toStrictEqual([]);
        expect(yield* portalAccountsFor(email)).toHaveLength(1);

        // The continuation worker takes the same expired-lease reconciliation path as production.
        yield* expireEnrollmentAcceptanceLeases(fixture, attempt.portalEnrollmentAttemptId);
        const continuation = Context.get(
          yield* Layer.buildWithScope(yield* continuationLive(), scope),
          CommerceEnrollmentContinuation,
        );
        // the transport recovers at once; no pass uses it for this operation
        deliveryAvailable = true;
        const advance = continuation.advance({
          portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
          tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(tenantId),
        });
        const unavailableFailure = yield* Effect.flip(advance);
        expect(Schema.is(CommerceEnrollmentAttemptIndeterminate)(unavailableFailure)).toBe(true);
        yield* Effect.flip(advance);
        const unavailableOperations = yield* readEnrollmentAcceptanceOperations(
          fixture,
          attempt.portalEnrollmentAttemptId,
        );
        expect(unavailableOperations).toHaveLength(1);
        expect(unavailableOperations[0]?.status).toBe('INDETERMINATE');
        expect(deliveryAttempts).toBe(1);
        expect(delivered).toStrictEqual([]);

        // the message a user requests, issued here on the realm in process; the public route that asks for it is proven in
        // `portal-auth-verification-resend-http.test.ts`
        yield* Effect.promise(
          async () =>
            await auth.api.sendVerificationEmail({ body: { email }, headers: new Headers({ origin: ORIGIN }) }),
        );
        expect(deliveryAttempts).toBe(2);
        const verificationLink = Schema.decodeUnknownSync(Schema.String)(
          /https?:\/\/[^\s]+/u.exec(delivered[0]?.text ?? '')?.[0],
        );
        const token = Schema.decodeUnknownSync(Schema.String)(new URL(verificationLink).searchParams.get('token'));
        const headers = new Headers({ origin: ORIGIN });
        yield* Effect.promise(
          async () => await auth.api.verifyEmail({ headers, query: { token }, returnHeaders: true }),
        );
        yield* Effect.result(advance);
        expect(deliveryAttempts).toBe(2);

        const accounts = yield* portalAccountsFor(email);
        expect(accounts).toHaveLength(1);
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.to).toStrictEqual([email]);
        const accountCreationOperation = (yield* readEnrollmentAcceptanceOperations(
          fixture,
          attempt.portalEnrollmentAttemptId,
        )).find((operation) => operation.transition_key === PORTAL_ACCOUNT_CREATION_TRANSITION_KEY);
        expect(accountCreationOperation).toStrictEqual({
          outcome_code: 'provider_account_reconciled',
          reconciliation_ref: attempt.portalEnrollmentAttemptId,
          result_reference: attempt.portalEnrollmentAttemptId,
          status: 'SUCCEEDED',
          transition_key: PORTAL_ACCOUNT_CREATION_TRANSITION_KEY,
        });

        const databaseUrl = yield* providerDatabaseUrl;
        const database = yield* acquireOutlivingCleanup(
          makeCommercePortalAuthDatabase({ connectionString: databaseUrl }),
        ).pipe(Effect.orDie);
        const [verified] = yield* database.executor
          .select({ emailVerified: user.emailVerified })
          .from(user)
          .where(eq(user.email, email))
          .pipe(Effect.orDie);
        expect(verified?.emailVerified).toBe(true);
      }),
    ),
  180_000,
);

/** The Shell's staff namespace, where a Storefront client's API key is bound to its `service` principal. */
const STOREFRONT_KEY_NAMESPACE_ID = STAFF_AUTHENTICATION_NAMESPACE_ID;
const STOREFRONT_WORKLOAD_KEY = 'commerce.storefront-client';

/** One Storefront client: a `service` principal of the Tenant with an active API-key binding in the staff namespace. */
const seedStorefrontClient = Effect.fnUntraced(function* seedStorefrontClient(tenantId: string, label: string) {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const client = { authBindingId: randomUUID(), principalId: randomUUID(), tenantId };
  yield* admin.executor.insert(principals).values({
    displayName: `Enrollment storefront client ${label}`,
    kind: 'service',
    principalId: client.principalId,
    status: 'active',
    tenantId,
  });
  yield* admin.executor.insert(principalAuthBindings).values({
    authenticationNamespaceId: STOREFRONT_KEY_NAMESPACE_ID,
    principalAuthBindingId: client.authBindingId,
    principalId: client.principalId,
    provider: 'better-auth',
    providerSubjectId: `enrollment-storefront-${label}-${client.principalId}`,
    status: 'active',
    subjectType: 'api_key',
    tenantId,
  });
  return client;
});

/** Core's own registry rows: an active `commerce.storefront-client` binding, registered for the given companies (D6). */
const bindStorefrontWorkload = (
  fixture: EnrollmentAcceptanceFixture,
  client: { readonly principalId: string; readonly tenantId: string },
  registeredCompanies: readonly string[],
) =>
  Effect.gen(function* bindWorkload() {
    yield* fixture.admin.execute(
      sql`insert into core.access_workload_bindings
            (binding_id, tenant_id, principal_id, workload_key, status, incarnation, created_at)
          values (gen_random_uuid(), ${client.tenantId}::uuid, ${client.principalId}::uuid, ${STOREFRONT_WORKLOAD_KEY},
                  'active', gen_random_uuid(), now())`,
      'objects',
    );
    for (const legalEntityId of registeredCompanies) {
      yield* fixture.admin.execute(
        sql`insert into core.access_workload_company_bindings
              (company_binding_id, tenant_id, workload_binding_id, legal_entity_id, status, incarnation, created_at)
            select gen_random_uuid(), tenant_id, binding_id, ${legalEntityId}::uuid, 'active', gen_random_uuid(), now()
              from core.access_workload_bindings
             where tenant_id = ${client.tenantId}::uuid and principal_id = ${client.principalId}::uuid
               and workload_key = ${STOREFRONT_WORKLOAD_KEY} and status = 'active'`,
        'objects',
      );
    }
  }).pipe(Effect.orDie);

/** A Retail self-enrollment start naming the company the Attempt is for, with a fresh address each time. */
/** A Storefront visitor's Retail self-enrollment start for one company, with a fresh address each time. */
const storefrontRetailStart = (company: string, email: string) => ({
  displayName: START_DISPLAY_NAME,
  email,
  journey: 'RETAIL_SELF_ENROLLMENT',
  password: PORTAL_OWNER_PASSWORD,
  sellingLegalEntityId: company,
});

/**
 * A Counterparty-invitation start for one company's claimable invitation. It carries no retail registration, so the
 * start may run in the tenant context with the company named only in the payload — the one path the start's
 * preparation guards (D6). The route refuses an unclaimable invitation before any Action runs, so it must be real.
 */
const storefrontInvitationStart = (company: string, invitationId: string) => ({
  displayName: START_DISPLAY_NAME,
  email: `enrollment-storefront-${randomUUID()}@example.test`,
  invitationId,
  journey: 'COUNTERPARTY_INVITATION',
  password: PORTAL_OWNER_PASSWORD,
  sellingLegalEntityId: company,
});

/**
 * The Storefront client's own visitor start, over the very route a Storefront calls.
 *
 * A Retail start carries the visitor's registration, which the start Action accepts only in a company context whose
 * company is the target, so the client presents its company in its scope and the gate's own workload rule decides it:
 * a key bound with no registration, or registered for another company, is refused there. The tenant-context rule the
 * start's preparation guards has its own scenario below, because it needs a claimable invitation.
 *
 * The route answers every refusal with the same `enrollment_rejected` problem on purpose: a public start never says
 * why it refused. The reason a refused workload gets (`deny.workload_unbound`, or `action_permission_check_failed`
 * when the registry cannot be read) is therefore pinned where it is decided, by the start's preparation in
 * `tests/unit/enrollment-actions.test.ts`; here every refusal is proven by what a caller can observe — the 403 and
 * that no Enrollment Attempt exists — and the admission by the committed start and its transition claim.
 */
it.live(
  'admits a registered Storefront client only in its registered company, through the start and its transition claim',
  () =>
    Effect.scoped(
      Effect.gen(function* storefrontClientStartsOnlyInItsCompany() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        // Company A is the subject's own; company B is a second company of the very same Tenant.
        const subject = yield* seedGovernedStartSubject(tenantId);
        const companyA = subject.legalEntityId;
        const companyB = randomUUID();
        const connections = yield* loadDatabaseConnectionPair();
        const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
        yield* admin.executor.insert(legalEntities).values({
          legalEntityId: companyB,
          legalName: 'Enrollment storefront second company',
          registrationCountry: 'CZ',
          registrationNumber: `enrollment-storefront-${companyB}`,
          status: 'active',
          tenantId,
        });
        // Both companies are the Tenant's own in the v2 intent, so no refusal below is the ownership fence's (O88).
        yield* environmentTestAccessTarget.pipe(
          Effect.flatMap((target) =>
            grantTestTenantRoleAccess({
              ...target,
              holders: [{ capabilityKeys: GOVERNED_START_CAPABILITY_KEYS, principalId: subject.principalId }],
              legalEntityIds: [companyA, companyB],
              tenantId,
            }),
          ),
        );
        const registered = yield* seedStorefrontClient(tenantId, 'registered');
        yield* bindStorefrontWorkload(fixture, registered, [companyA]);
        const unregistered = yield* seedStorefrontClient(tenantId, 'unregistered');
        yield* bindStorefrontWorkload(fixture, unregistered, []);

        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        // The deployed composition the committing start runs on: the configured owner preparation authority beside
        // the configured portal provider the claim's effect is dispatched into.
        const runtime = yield* authenticatedRuntime(
          gateway,
          singleUseRedemptionLive,
          commerceCustomerContextActionRuntimeAwaitingOwnerPreparation.pipe(
            Layer.provide(yield* preparationAuthorityLive()),
          ),
        );
        /** The client's API-key assertion: in the company context of `company`, or in the tenant context. */
        const start = (client: typeof registered, body: Record<string, string>, company?: string) =>
          Effect.gen(function* startAs() {
            const tenantContext = {
              authBindingId: client.authBindingId,
              authContextRef: `better-auth-api-key:${client.principalId}`,
              authenticationNamespaceId: STOREFRONT_KEY_NAMESPACE_ID,
              authMethod: 'api_key',
              principalId: client.principalId,
              tenantId,
            } as const;
            const assertion = yield* issueAcceptanceGatewayAssertion(
              fixture.admin,
              gateway,
              READ_AUDIENCE,
              company === undefined ? tenantContext : { ...tenantContext, legalEntityId: company },
            );
            return yield* Effect.promise(async () => await runtime.handler(governedStartRequest(body, assertion)));
          });
        const refusedWithoutAttempt = (response: Response) =>
          Effect.gen(function* refused() {
            expect(response.status).toBe(403);
            expect(yield* Effect.promise(async () => await response.clone().json())).toMatchObject({
              code: 'enrollment_rejected',
            });
            expect(yield* enrollmentAttemptCount(fixture)).toBe(0);
          });
        const retailIn = (company: string) =>
          storefrontRetailStart(company, `enrollment-storefront-${randomUUID()}@example.test`);

        // A key bound with no company registered is refused in the Tenant's own company: a workload is never
        // Tenant-wide by omission (D6, `deny.workload_unbound` at the gate).
        yield* refusedWithoutAttempt(yield* start(unregistered, retailIn(companyA), companyA));

        // The client registered for company A is refused in company B of the same Tenant (D6, at the gate).
        yield* refusedWithoutAttempt(yield* start(registered, retailIn(companyB), companyB));

        // An unreadable registry is never an admission: the start answers a refusal and writes nothing
        // (`action_permission_check_failed`). Only the read privilege on the registry is taken away, and it is given
        // back exactly when this scope closes.
        yield* Effect.acquireRelease(
          fixture.admin
            .execute(sql`revoke select on core.access_workload_bindings from ontos_runtime`, 'objects')
            .pipe(Effect.orDie),
          () =>
            fixture.admin
              .execute(sql`grant select on core.access_workload_bindings to ontos_runtime`, 'objects')
              .pipe(Effect.orDie),
        ).pipe(
          Effect.flatMap(() =>
            Effect.gen(function* unreadableRegistry() {
              const response = yield* start(registered, retailIn(companyA), companyA);
              expect(response.status).toBeGreaterThanOrEqual(400);
              expect(yield* enrollmentAttemptCount(fixture)).toBe(0);
            }),
          ),
          Effect.scoped,
        );

        // The client registered for A, in A, gets through: the start Action and the transition claim it runs both
        // admit the Storefront workload, and the Attempt is committed.
        const email = `enrollment-storefront-${randomUUID()}@example.test`;
        yield* removePortalAccountsOnClose(email);
        const admitted = yield* start(registered, storefrontRetailStart(companyA, email), companyA);
        expect(admitted.status, yield* Effect.promise(async () => await admitted.clone().text())).toBe(200);
        const started = yield* Schema.decodeUnknownEffect(StartedEnrollmentResponseSchema)(
          yield* Effect.promise(async () => await admitted.clone().json()),
        ).pipe(Effect.orDie);
        expect(started.outcome).toBe('CREATED');
        expect(yield* enrollmentAttemptCount(fixture)).toBe(1);
      }),
    ).pipe(Effect.provide(tenantAccessServices)),
  180_000,
);

/**
 * The tenant-context rule the start's preparation guards (D6): a Counterparty-invitation start names its company only in
 * the payload, so the gate admits the bound key in the tenant context and the preparation alone refuses a company the
 * client is not registered for. The invitation is real and claimable for that company, so the route's own invitation
 * check passes and nothing but the workload rule can refuse the start.
 */
it.live(
  'refuses a Storefront client an invitation start for a company it is not registered for, in the tenant context',
  () =>
    Effect.scoped(
      Effect.gen(function* storefrontInvitationOutsideItsCompany() {
        const tenantId = randomUUID();
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId },
          yield* enrollmentApplicationCompositionRevision,
        );
        // Company B is the realm's own: the company the claimable invitation belongs to.
        const realm = yield* makeCounterpartyInvitationRealm(fixture);
        const capture = makeCapturingCounterpartyInvitationProofSealer();
        const issued = yield* issueCounterpartyAccessInvitation(
          realm,
          capture,
          `enrollment-storefront-invitation-${randomUUID()}`,
        );
        // Company A, a second company of the same Tenant, is the only one the client is registered for.
        const companyA = randomUUID();
        const connections = yield* loadDatabaseConnectionPair();
        const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
        yield* admin.executor.insert(legalEntities).values({
          legalEntityId: companyA,
          legalName: 'Enrollment storefront registered company',
          registrationCountry: 'CZ',
          registrationNumber: `enrollment-storefront-${companyA}`,
          status: 'active',
          tenantId,
        });
        const client = yield* seedStorefrontClient(tenantId, 'registered-elsewhere');
        yield* bindStorefrontWorkload(fixture, client, [companyA]);

        const gateway = yield* makeAcceptanceGatewayIssuer(GOVERNED_START_ISSUER, GOVERNED_START_KEY_ID);
        const runtime = yield* authenticatedRuntime(gateway);
        const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, READ_AUDIENCE, {
          authBindingId: client.authBindingId,
          authContextRef: `better-auth-api-key:${client.principalId}`,
          authenticationNamespaceId: STOREFRONT_KEY_NAMESPACE_ID,
          authMethod: 'api_key',
          // The tenant context: the company is named only in the payload.
          principalId: client.principalId,
          tenantId,
        });
        const response = yield* Effect.promise(
          async () =>
            await runtime.handler(
              governedStartRequest(storefrontInvitationStart(realm.legalEntityId, issued.invitationId), assertion),
            ),
        );
        expect(response.status, yield* Effect.promise(async () => await response.clone().text())).toBe(403);
        expect(yield* Effect.promise(async () => await response.clone().json())).toMatchObject({
          code: 'enrollment_rejected',
        });
        expect(yield* enrollmentAttemptCount(fixture)).toBe(0);
      }),
    ),
  180_000,
);
