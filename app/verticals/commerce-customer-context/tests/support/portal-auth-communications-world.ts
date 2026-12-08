import { BindPreVerificationSubjectResultSchema } from '@app/privacy-contracts/bind-pre-verification-subject';
import { NodeCrypto } from '@effect/platform-node';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { splitSetCookieHeader, applySetCookies } from 'better-auth/cookies';
import { and, eq, inArray, isNotNull, like } from 'drizzle-orm';
import { Config, ConfigProvider, Context, Effect, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { randomInt, randomUUID } from 'node:crypto';

import { acquireOutlivingCleanup } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  CommercePortalAuthAccountCreationGatewayLive,
  CommercePortalAuthAccountCreationGatewayService,
  CommercePortalAuthAccountCreationProviderLive,
} from '../../api/portal-auth/provider/account-create.ts';
import { CommercePortalAuthInstance, CommercePortalAuthLive } from '../../api/portal-auth/provider/auth.ts';
import type { CommercePortalAuthEmailDelivery } from '../../api/portal-auth/provider/auth.ts';
import { CommercePortalAuthCommunicationsEmailLive } from '../../api/portal-auth/provider/communications-email-delivery.ts';
import { ledgerProbeOver } from '../../api/portal-auth/provider/communications-ledger-probe.ts';
import { CommercePortalAuthConfig, parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import { CommercePortalAuthEmailDeliveryService } from '../../api/portal-auth/provider/email-delivery-service.ts';
import { CommercePortalAuthOtpChallengeKeyReaderLive } from '../../api/portal-auth/provider/otp-challenge-key.ts';
import { CommercePortalAuthRawEmailDeliveryService } from '../../api/portal-auth/provider/raw-email-delivery-service.ts';
import { CommercePortalAuthEmailDeliveryLive } from '../../api/portal-auth/provider/recovery/email-delivery.ts';
import { CommercePortalAuthRecoveryProviderLive } from '../../api/portal-auth/provider/recovery/provider-service.ts';
import { CommercePortalAuthRecoveryReconciliationServiceLive } from '../../api/portal-auth/provider/recovery/reconciliation.ts';
import {
  CommercePortalAuthRecoveryService,
  CommercePortalAuthRecoveryServiceLive,
} from '../../api/portal-auth/provider/recovery/service.ts';
import { CommercePortalAuthRecoveryStoreService } from '../../api/portal-auth/provider/recovery/store-service.ts';
import type { CommercePortalAuthRecoveryStore } from '../../api/portal-auth/provider/recovery/store-service.ts';
import { CommercePortalAuthAudit, unauditedCommercePortalAuthRecorder } from '../../src/portal-auth/audit/audit.ts';
import { communicationOutcomeReaderLayer } from '../../src/portal-auth/communications/communication-outcome-feed-reader.ts';
import { CommercePortalAuthCommunicationOutcomeTransport } from '../../src/portal-auth/communications/communication-outcome-transport.ts';
import type { CommunicationOutcomeTransportService } from '../../src/portal-auth/communications/communication-outcome-transport.ts';
import { CommercePortalAuthCommunicationRequestSubmitter } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import type { CommunicationRequestSubmitterService } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import { CommercePortalAuthCommunicationStore } from '../../src/portal-auth/communications/communication-store.ts';
import { CommercePortalAuthIssuedFacts } from '../../src/portal-auth/communications/issued-facts.ts';
import type { IssuedFactsService } from '../../src/portal-auth/communications/issued-facts.ts';
import {
  CommercePortalAuthPreVerificationPrivacyBinding,
  privacyPreVerificationBindingLayer,
  unsupportedPreVerificationPrivacyBindingLayer,
} from '../../src/portal-auth/communications/pre-verification-privacy-binding.ts';
import { CommercePortalAuthPreVerificationPrivacyTransport } from '../../src/portal-auth/communications/pre-verification-privacy-transport.ts';
import type { PreVerificationPrivacyTransportService } from '../../src/portal-auth/communications/pre-verification-privacy-transport.ts';
import {
  CommercePortalAuthProtectedHandoff,
  protectedHandoffLayer,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import type {
  IssuanceLedgerProbe,
  ProtectedHandoffService,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import { protectedValueSealerLayer } from '../../src/portal-auth/communications/protected-value.ts';
import { relayCommunicationRequests } from '../../src/portal-auth/communications/request-relay.ts';
import {
  CommercePortalAuthTrustedScope,
  PORTAL_AUTH_TRUSTED_TENANT_VARIABLE,
} from '../../src/portal-auth/communications/trusted-scope.ts';
import {
  CommercePortalAuthVerificationReplay,
  verificationReplayLayer,
} from '../../src/portal-auth/communications/verification-replay.ts';
import { EmailDeliveryService } from '@app/email-delivery/server';
import type { EmailDeliveryError } from '@app/email-delivery/server';
import { commercePortalAuthEmailRouteOf } from '../../api/index.ts';
import { CommercePortalAuthAccountCreationReconciliationService } from '../../api/portal-auth/provider/account-creation-reconciliation-service.ts';
import { CommercePortalAuthAccountCreationReconciliationLive } from '../../src/portal-auth/persistence/portal-auth-account-creation-reconciliation.ts';
import {
  CommercePortalAuthEmailRoute,
  declaredEmailRouteLayer,
} from '../../src/portal-auth/communications/email-route.ts';
import { directReplayRuleLayer } from './portal-auth-communication-store.double.ts';
import type {
  PortalAuthEmailRouteDeclaration,
  PortalAuthEmailRouteService,
} from '../../src/portal-auth/communications/email-route.ts';
import { CommercePortalAuthAccountLookupLive } from '../../src/portal-auth/persistence/portal-auth-account-lookup.ts';
import { CommercePortalAuthVerificationSendStoreLive } from '../../src/portal-auth/persistence/portal-auth-verification-send-store.ts';
import { CommercePortalAuthCommunicationStoreLive } from '../../src/portal-auth/persistence/portal-auth-communication-store.ts';
import {
  CommercePortalAuthDatabase,
  CommercePortalAuthDatabaseLive,
} from '../../src/portal-auth/persistence/portal-auth-database.ts';
import { CommercePortalAuthRecoveryStoreLive } from '../../src/portal-auth/persistence/portal-auth-recovery-store.ts';
import {
  communicationIssuance,
  communicationRequestOutbox,
  session,
  user,
  verification,
} from '../../src/portal-auth/persistence/portal-auth-tables.ts';

/**
 * PUBLISHED TEST-ONLY seam (`@app/commerce-customer-context/testing/portal-auth-communications`) of the Portal Auth realm as the
 * SOURCE of its three e-mail flows (#1406). Everything here is the REAL Auth source: the Better Auth realm callbacks over the
 * deployment's own `commerce_auth` schema, the recovery ledger, the Communications-routed delivery, the protected handoff with
 * its sealed values in Auth's own PostgreSQL store (D2), the Auth-local outbox and its relay (D1), the answer bodies of the
 * assessment and protected-release Reads and the enrollment gateway. It knows no Communications code: the relay submits through whatever submitter the suite hands it.
 *
 * The pre-verification Privacy binding is composed in one of three ways:
 * - `privacyTransport`: Auth's REAL production binding (Privacy's public bind Action, read with Privacy's published result
 *   schema) over the transport the suite hands it, so the suite can put the REAL Privacy owner behind it;
 * - LABELLED DOUBLE (the default, `evidencing` true): a FICTIONAL binding in the shape of Privacy's published bind result,
 *   never Privacy evidence;
 * - `evidencing: false`: Auth's composition without a transport to Privacy (D1), so no scope is declared.
 */

export { CommercePortalAuthAccountCreationUnavailable } from '../../api/portal-auth/provider/account-creation-unavailable.ts';
export { COMMERCE_PORTAL_AUTH_POLICY } from '../../api/portal-auth/provider/config.ts';
export { COMMERCE_PORTAL_AUTH_MFA_POLICY } from '../../api/portal-auth/provider/mfa/plugin.ts';
export {
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentTenantIdSchema,
} from '../../shared/enrollment-contracts.ts';
export {
  PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE,
  PORTAL_AUTH_EMAIL_FLOWS,
  PORTAL_AUTH_RECIPIENT_ROLE,
  PORTAL_AUTH_RESOURCE_TYPE,
  PortalAuthIssuanceRefSchema,
  portalAuthCommunicationPurposeOf,
  portalAuthOwnerRenderedSlotOf,
} from '../../shared/portal-auth-communications.ts';
export type { PortalAuthEmailFlow } from '../../shared/portal-auth-communications.ts';
export type { CommunicationOutcomeTransportService } from '../../src/portal-auth/communications/communication-outcome-transport.ts';
export type {
  PortalAuthIntentSummary,
  PortalAuthSubmission,
} from '../../src/portal-auth/communications/communication-request-submitter.ts';
export { PortalAuthCommunicationUnavailable } from '../../src/portal-auth/communications/communication-unavailable.ts';
export type { PreVerificationPrivacyTransportService } from '../../src/portal-auth/communications/pre-verification-privacy-transport.ts';
// how the source worker adds Privacy's references to the request it submits, so a world submits exactly as it does
export { communicationRequestWithPreVerificationPrivacy } from '../../src/portal-auth/communications/pre-verification-privacy-binding.ts';
export { PreVerificationPrivacyBindingUnavailable } from '../../src/portal-auth/communications/privacy-binding-unavailable.ts';
export { maskedAddressOf } from '../../src/portal-auth/communications/owner-facts.ts';
export type { IssuanceLedgerProbe } from '../../src/portal-auth/communications/protected-handoff.ts';
export { portalAuthIssuanceSourceAnswer } from '../../src/api/portal-auth-issuance-source.read.ts';
export { portalAuthProtectedReleaseAnswer } from '../../src/api/portal-auth-protected-release.read.ts';
// the published wire form of a release, so a suite can carry Auth's answer to its asker exactly as HTTP would
export { PortalAuthProtectedReleaseResponseSchema } from '@app/portal-auth-contracts/portal-auth-protected-release';
export { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';
export {
  communicationRequestOutbox,
  user,
  verification,
} from '../../src/portal-auth/persistence/portal-auth-tables.ts';

/** The FICTIONAL realm secret every Auth "process" and realm of a suite shares. */
const REALM_SECRET = 's'.repeat(64);
export const PORTAL_ORIGIN = 'https://portal.example.test';
export const PASSWORD = 'P'.repeat(24);
export const REPLACEMENT_PASSWORD = 'R'.repeat(24);
const AUTH_DATABASE_URL = Config.Redacted('COMMERCE_PORTAL_AUTH_DATABASE_URL').pipe(
  Config.orElse(() => Config.Redacted('DATABASE_URL')),
);
const RELAY = { leaseMillis: 30_000, leaseOwner: 'auth-world-relay', limit: 16, maxRetryMillis: 1000, retryMillis: 0 };

const realmConfiguration = Effect.gen(function* configuration() {
  return yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(yield* AUTH_DATABASE_URL),
    COMMERCE_PORTAL_AUTH_SECRET: REALM_SECRET,
    COMMERCE_PORTAL_AUTH_URL: PORTAL_ORIGIN,
  });
});
/** The realm's own database over the given configuration: the owner's production layer. */
const realmDatabaseLayer = (configuration: typeof CommercePortalAuthConfig.Service) =>
  CommercePortalAuthDatabaseLive.pipe(Layer.provide(Layer.succeed(CommercePortalAuthConfig, configuration)));

/** The FICTIONAL binding the labelled double answers with, in the shape of Privacy's published bind result. */
const fictionalPrivacyBinding = (tenantId: string) => ({
  bindingRef: '00000000-0000-4000-8000-00000000b1d0',
  policy: { policyRef: 'fictional-policy', revision: 'fictional-r1' },
  scope: {
    controllerRef: 'fictional-controller',
    dataCategoryRefs: ['fictional:contact'],
    operation: 'FICTIONAL_SEND_AUTH_MESSAGE',
    processingScopeRef: { scopeId: 'fictional-scope', scopeType: 'privacy.processing-scope' },
    purposeRef: 'fictional-purpose',
    purposeVersionId: 'fictional-v1',
    recipientRefs: ['fictional.communications'],
    subjectRef: {
      moduleId: 'privacy.core',
      resourceId: '00000000-0000-4000-8000-00000000b1d0',
      resourceType: 'privacy.core.privacy-subject',
      tenantId,
    },
  },
  status: 'ACTIVE',
  validUntil: '2099-01-01T00:00:00.000Z',
});

/** The pre-verification Privacy binding of a source: Auth's real one over a transport, the labelled double, or none. */
const bindingLayerOf = (options: PortalAuthSourceOptions) => {
  if (options.privacyTransport !== undefined) {
    return privacyPreVerificationBindingLayer.pipe(
      Layer.provide(Layer.succeed(CommercePortalAuthPreVerificationPrivacyTransport, options.privacyTransport)),
    );
  }
  return options.evidencing === false
    ? unsupportedPreVerificationPrivacyBindingLayer
    : Layer.succeed(CommercePortalAuthPreVerificationPrivacyBinding, {
        // LABELLED DOUBLE of Privacy's bind Action: a FICTIONAL binding in Privacy's answer shape, never Privacy evidence
        bind: () =>
          Schema.decodeUnknownEffect(BindPreVerificationSubjectResultSchema)(
            fictionalPrivacyBinding(options.tenantId),
          ).pipe(Effect.orDie),
      });
};

export interface PortalAuthSourceOptions {
  /** Whether the labelled double of Privacy's bind Action evidences a binding. Default: yes. Ignored with `privacyTransport`. */
  readonly evidencing?: boolean | undefined;
  readonly ledgerProbe?: IssuanceLedgerProbe | undefined;
  /** The transport to Privacy's bind Action that Auth's REAL production binding runs over. Default: none (see `evidencing`). */
  readonly privacyTransport?: PreVerificationPrivacyTransportService | undefined;
  /** The Tenant the realm, its delivery and its relay serve. */
  readonly tenantId: string;
}

/**
 * The Auth side of a Portal Auth e-mail suite: one Auth "process" (its own pool, store and sealed handoff),
 * the Communications-routed delivery the realms install, and one relay tick over the Auth-local outbox. A realm that owns a
 * real recovery ledger installs its probe and its store here. `restart` replaces the process with a fresh one over the same
 * database (D2). The rows the Tenant left in the shared realm database are removed after it, whatever happened.
 */
export const makePortalAuthSource = Effect.fn('PortalAuthCommunicationsSource.make')(function* makeSource(
  options: PortalAuthSourceOptions,
) {
  const { tenantId } = options;
  const ledgerProbe = {
    current: options.ledgerProbe ?? ((): ReturnType<IssuanceLedgerProbe> => Effect.succeed('CURRENT')),
  } satisfies { current: IssuanceLedgerProbe };
  const openProcess = Effect.gen(function* openAuthProcess() {
    const configuration = yield* realmConfiguration;
    // the pool lives in a scope of its own, so every cleanup registered after it can still use it
    const storage = yield* acquireOutlivingCleanup(
      Layer.build(CommercePortalAuthCommunicationStoreLive.pipe(Layer.provideMerge(realmDatabaseLayer(configuration)))),
    );
    const authDatabase = Context.get(storage, CommercePortalAuthDatabase);
    const store = Context.get(storage, CommercePortalAuthCommunicationStore);
    const storeLayers = Layer.merge(
      Layer.succeed(CommercePortalAuthCommunicationStore, store),
      protectedValueSealerLayer(configuration.secret).pipe(Layer.provide(NodeCrypto.layer)),
    );
    const handoff = yield* CommercePortalAuthProtectedHandoff.pipe(
      Effect.provide(protectedHandoffLayer((held) => ledgerProbe.current(held)).pipe(Layer.provide(storeLayers))),
    );
    return { authDatabase, handoff, store };
  });
  const auth = { process: yield* openProcess };
  const firstProcess = auth.process;
  yield* Effect.addFinalizer(() =>
    firstProcess.authDatabase.executor
      .select({ issuanceRef: communicationRequestOutbox.issuanceRef })
      .from(communicationRequestOutbox)
      .where(eq(communicationRequestOutbox.tenantId, tenantId))
      .pipe(
        Effect.flatMap((rows) => {
          const refs = rows.map(({ issuanceRef }) => issuanceRef);
          return refs.length === 0
            ? Effect.void
            : firstProcess.authDatabase.executor
                .delete(communicationRequestOutbox)
                .where(inArray(communicationRequestOutbox.issuanceRef, refs))
                .pipe(
                  Effect.andThen(
                    firstProcess.authDatabase.executor
                      .delete(communicationIssuance)
                      .where(inArray(communicationIssuance.issuanceRef, refs)),
                  ),
                );
        }),
        Effect.ignore,
      ),
  );
  const restart = openProcess.pipe(
    Effect.tap((fresh) =>
      Effect.sync(() => {
        auth.process = fresh;
      }),
    ),
    Effect.asVoid,
  );
  const binding = yield* CommercePortalAuthPreVerificationPrivacyBinding.pipe(Effect.provide(bindingLayerOf(options)));

  /** The realm's real recovery store, set once its realm exists: the delivery reads Auth's stored expiry and one-time code challenge from it. */
  const recoveryStore = yield* Ref.make(Option.none<CommercePortalAuthRecoveryStore>());
  const throughRealmStore = <Value, Failure>(
    read: (store: CommercePortalAuthRecoveryStore) => Effect.Effect<Value, Failure>,
  ) =>
    Ref.get(recoveryStore).pipe(
      Effect.flatMap(
        Option.match({ onNone: () => Effect.die('no Portal Auth realm is bound to the world'), onSome: read }),
      ),
    );
  const delegatingStore = {
    locateOtpChallenge: (input) => throughRealmStore((store) => store.locateOtpChallenge(input)),
    peekEmailVerificationLedger: (input) => throughRealmStore((store) => store.peekEmailVerificationLedger(input)),
    peekPasswordResetLedger: (input) => throughRealmStore((store) => store.peekPasswordResetLedger(input)),
  } satisfies IssuedFactsService;
  const rawDelivery = yield* CommercePortalAuthRawEmailDeliveryService.pipe(
    Effect.provide(
      CommercePortalAuthCommunicationsEmailLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(CommercePortalAuthProtectedHandoff, auth.process.handoff),
            Layer.succeed(CommercePortalAuthTrustedScope, { current: Effect.succeed({ tenantId }) }),
            Layer.succeed(CommercePortalAuthIssuedFacts, delegatingStore),
            CommercePortalAuthOtpChallengeKeyReaderLive,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );

  return {
    binding,
    /** The protected handoff of the CURRENT Auth process. */
    get handoff() {
      return auth.process.handoff;
    },
    ledgerProbe,
    /** The Auth-local outbox rows of the Tenant, as Auth's runtime role reads them. */
    outboxRows: Effect.suspend(() =>
      auth.process.authDatabase.executor
        .select()
        .from(communicationRequestOutbox)
        .where(eq(communicationRequestOutbox.tenantId, tenantId)),
    ),
    rawDelivery,
    recoveryStore,
    /** ONE relay tick over the Auth-local outbox of the current Auth process, through the given transport. */
    relayThrough: (submitter: CommunicationRequestSubmitterService) =>
      Effect.suspend(() =>
        relayCommunicationRequests({ ...RELAY, tenantId }).pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(CommercePortalAuthCommunicationStore, auth.process.store),
              Layer.succeed(CommercePortalAuthCommunicationRequestSubmitter, submitter),
            ),
          ),
        ),
      ),
    restart,
  };
});

/**
 * What a realm needs from the suite's Auth side: the ledger probe and store slots it fills, and the delivery it installs behind
 * the ledger registration (the source's `rawDelivery`, or a suite's tap over it that plays the account owner's inbox).
 */
interface PortalAuthRealmHost {
  readonly delivery: CommercePortalAuthEmailDelivery;
  /** The route enrollment accounts are pinned to; the Communications route of this suite's delivery when absent. */
  readonly emailRoute?: PortalAuthEmailRouteService | undefined;
  readonly ledgerProbe: { current: IssuanceLedgerProbe };
  readonly recoveryStore: Ref.Ref<Option.Option<CommercePortalAuthRecoveryStore>>;
}

export const headersOf = (ip: string, cookie?: string) => {
  const headers = new Headers({ 'content-type': 'application/json', origin: PORTAL_ORIGIN, 'x-forwarded-for': ip });
  if (cookie !== undefined) {
    headers.set('cookie', cookie);
  }
  return headers;
};

/**
 * One address per realm (Better Auth keeps its sign-up budget per client address in the shared database), drawn from a
 * process-random start so suites running in parallel workers never share a budget row.
 */
let realmNumber = randomInt(1, 120);
const nextIp = () => {
  realmNumber += 1;
  return `198.51.100.${realmNumber % 250}`;
};

/**
 * One real Postgres realm of the suite's Auth: the deployment's own realm (`CommercePortalAuthLive` over the `commerce_auth`
 * schema) with its REAL recovery ledger and the Communications-routed delivery installed behind the ledger registration,
 * exactly where the transactional delivery sits today.
 */
export const makePostgresRealm = Effect.fn('PortalAuthCommunicationsRealm.postgres')(function* makeRealm(
  host: PortalAuthRealmHost,
  caseName: string,
) {
  const configuration = yield* realmConfiguration;
  // the pool lives in a scope of its own, so every cleanup registered after it can still use it
  const storage = yield* acquireOutlivingCleanup(
    Layer.build(
      CommercePortalAuthRecoveryStoreLive.pipe(
        Layer.provideMerge(realmDatabaseLayer(configuration)),
        Layer.provide(commercePortalAuthPlatformCryptoLive),
      ),
    ),
  );
  const database = Context.get(storage, CommercePortalAuthDatabase);
  const store = Context.get(storage, CommercePortalAuthRecoveryStoreService);
  // Auth's own Current lifecycle of a held issuance is read from this very ledger
  host.ledgerProbe.current = ledgerProbeOver(store);
  yield* Ref.set(host.recoveryStore, Option.some(store));
  // the deployment's realm over that database, delivering through the host's delivery behind the ledger registration, with
  // its own unaudited recovery service: the real Auth path that spends a verification or reset token
  const realm = yield* Layer.build(
    CommercePortalAuthRecoveryServiceLive.pipe(
      Layer.provide(
        Layer.merge(CommercePortalAuthRecoveryProviderLive, CommercePortalAuthRecoveryReconciliationServiceLive),
      ),
      Layer.provideMerge(CommercePortalAuthLive.pipe(Layer.provideMerge(CommercePortalAuthEmailDeliveryLive))),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CommercePortalAuthConfig, configuration),
          Layer.succeed(CommercePortalAuthDatabase, database),
          Layer.succeed(CommercePortalAuthRecoveryStoreService, store),
          Layer.succeed(CommercePortalAuthRawEmailDeliveryService, host.delivery),
          Layer.succeed(CommercePortalAuthAudit, unauditedCommercePortalAuthRecorder),
          Layer.succeed(
            CommercePortalAuthEmailRoute,
            host.emailRoute ?? { current: Effect.succeed('COMMUNICATIONS' as const) },
          ),
        ),
      ),
    ),
  );
  const auth = Context.get(realm, CommercePortalAuthInstance);
  const emailDelivery = Context.get(realm, CommercePortalAuthEmailDeliveryService);
  const recovery = Context.get(realm, CommercePortalAuthRecoveryService);
  const email = `auth-comm-${caseName}-${randomUUID()}@example.test`;
  const ip = nextIp();
  yield* Effect.addFinalizer(() =>
    Effect.all(
      [
        database.executor.delete(user).where(eq(user.email, email)),
        database.executor.delete(verification).where(like(verification.identifier, `%${email}%`)),
      ],
      { concurrency: 1 },
    ).pipe(Effect.orDie),
  );
  const accountOf = (address: string) =>
    database.executor.select({ id: user.id }).from(user).where(eq(user.email, address)).limit(1);
  return {
    accountOf,
    auth,
    configuration,
    database,
    email,
    emailDelivery,
    ip,
    recovery,
    store,
  };
});
export type PostgresRealm = Effect.Success<ReturnType<typeof makePostgresRealm>>;

/** An account of the realm, created through the provider's own sign-up (no enrollment), and its subject id. */
export const signUp = Effect.fn('PortalAuthCommunicationsRealm.signUp')(function* signUpAccount(
  realm: PostgresRealm,
  address: string = realm.email,
) {
  yield* Effect.promise(
    async () =>
      await realm.auth.api.signUpEmail({
        body: { email: address, name: 'Auth communications fixture', password: PASSWORD },
        headers: headersOf(realm.ip),
      }),
  );
  const [row] = yield* realm.accountOf(address);
  return yield* Option.match(Option.fromNullishOr(row), {
    onNone: () => Effect.die('the realm did not persist the account'),
    onSome: ({ id }) => Effect.succeed(id),
  });
});

export interface EnrollmentGatewayOptions {
  /** The protected handoff the verification replay rule reads. */
  readonly handoff: ProtectedHandoffService;
  /**
   * How ONE question reaches the Communications outcome Read (the feed of the request the occurrence names, or null when
   * Communications holds none). Auth's REAL reader puts the question, decodes the answer and reads it.
   */
  readonly outcomeFeedOf: CommunicationOutcomeTransportService['ask'];
  readonly withReplay: boolean;
}

/** The send claim on the realm's own account rows. */
export const verificationSendStoreOf = (realm: PostgresRealm) =>
  CommercePortalAuthVerificationSendStoreLive.pipe(
    Layer.provide(Layer.succeed(CommercePortalAuthDatabase, realm.database)),
  );

/** The enrollment account-creation gateway over the realm with the given verification replay rule. */
export const makeGatewayOverReplay = Effect.fn('PortalAuthCommunicationsRealm.gatewayOverReplay')(
  function* makeGatewayOver(realm: PostgresRealm, replay: Layer.Layer<CommercePortalAuthVerificationReplay>) {
    const lookupLive = CommercePortalAuthAccountLookupLive.pipe(
      Layer.provide(Layer.succeed(CommercePortalAuthDatabase, realm.database)),
    );
    const gatewayLive = CommercePortalAuthAccountCreationGatewayLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          CommercePortalAuthAccountCreationProviderLive.pipe(
            Layer.provide(Layer.succeed(CommercePortalAuthInstance, realm.auth)),
          ),
          lookupLive,
          replay,
        ),
      ),
    );
    return yield* CommercePortalAuthAccountCreationGatewayService.pipe(Effect.provide(gatewayLive));
  },
);

/** The enrollment continuation's reconciliation of one operation, as `api/index.ts` composes it over the realm and its replay rule. */
export const makeEnrollmentContinuation = Effect.fn('PortalAuthCommunicationsRealm.continuation')(
  function* continuationOf(realm: PostgresRealm, replay: Layer.Layer<CommercePortalAuthVerificationReplay>) {
    const built = yield* Layer.build(
      CommercePortalAuthAccountCreationReconciliationLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(CommercePortalAuthDatabase, realm.database),
            CommercePortalAuthAccountCreationProviderLive.pipe(
              Layer.provide(Layer.succeed(CommercePortalAuthInstance, realm.auth)),
            ),
            CommercePortalAuthAccountLookupLive.pipe(
              Layer.provide(Layer.succeed(CommercePortalAuthDatabase, realm.database)),
            ),
            replay,
          ),
        ),
      ),
    );
    return Context.get(built, CommercePortalAuthAccountCreationReconciliationService).settleCreatedAccount;
  },
);

/** The enrollment account-creation gateway over the realm, with the verification replay rule installed (or not). */
export const makeEnrollmentGateway = Effect.fn('PortalAuthCommunicationsRealm.gateway')(function* makeGateway(
  realm: PostgresRealm,
  options: EnrollmentGatewayOptions,
) {
  const outcomes = communicationOutcomeReaderLayer.pipe(
    Layer.provide(Layer.succeed(CommercePortalAuthCommunicationOutcomeTransport, { ask: options.outcomeFeedOf })),
  );
  const replay = verificationReplayLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CommercePortalAuthProtectedHandoff, options.handoff),
        declaredEmailRouteLayer('COMMUNICATIONS'),
        outcomes,
        commercePortalAuthPlatformCryptoLive,
        verificationSendStoreOf(realm),
      ),
    ),
  );
  return yield* makeGatewayOverReplay(realm, options.withReplay ? replay : directReplayRuleLayer);
});

/**
 * The one-time code flow of a realm: the REAL Portal Auth provider (the real two-factor plugin over the real Postgres schema).
 * The challenge Better Auth stores for each code is the very row Auth's Current-state read looks at.
 */
export const otpChallengeOf = (realm: PostgresRealm) => {
  const { auth, email, ip } = realm;
  const cookieOf = (responseHeaders: Headers) => {
    const headers = headersOf(ip);
    applySetCookies(headers, splitSetCookieHeader(responseHeaders.get('set-cookie') ?? ''));
    return headers;
  };
  const signIn = Effect.promise(
    async () =>
      await auth.api.signInEmail({
        body: { email, password: PASSWORD },
        headers: headersOf(ip),
        returnHeaders: true,
      }),
  );
  /** Sign up, verify the address, enable the one-time-code factor, sign out and sign in again: the pending second step the code is sent for. */
  const pendingChallenge = Effect.gen(function* challenge() {
    yield* Effect.promise(
      async () =>
        await auth.api.signUpEmail({
          body: { email, name: 'Auth communications OTP fixture', password: PASSWORD },
          headers: headersOf(ip),
        }),
    );
    // the realm requires a verified address before a sign-in; the verification flow is another suite's subject
    yield* realm.database.executor.update(user).set({ emailVerified: true }).where(eq(user.email, email));
    const [account] = yield* realm.accountOf(email);
    const first = yield* signIn;
    const enabled = yield* Effect.promise(
      async () =>
        await auth.api.enableTwoFactor({
          body: { password: PASSWORD },
          headers: cookieOf(first.headers),
          returnHeaders: true,
        }),
    );
    yield* Effect.promise(async () => await auth.api.signOut({ headers: cookieOf(enabled.headers) }));
    const second = yield* signIn;
    return { headers: cookieOf(second.headers), subjectId: account?.id ?? '' };
  });
  const authenticatedSessionCount = realm.database.executor
    .select({ id: session.id })
    .from(session)
    .innerJoin(user, eq(session.userId, user.id))
    .where(and(eq(user.email, email), isNotNull(session.authenticatedAt)))
    .pipe(Effect.map((rows) => rows.length));
  return { authenticatedSessionCount, pendingChallenge };
};

/** The tables the routed realms of one Tenant left in the shared realm database, removed after the test. */
const removeOutboxOf = (realm: PostgresRealm, tenantId: string) =>
  realm.database.executor
    .select({ issuanceRef: communicationRequestOutbox.issuanceRef })
    .from(communicationRequestOutbox)
    .where(eq(communicationRequestOutbox.tenantId, tenantId))
    .pipe(
      Effect.flatMap((rows) => {
        const refs = rows.map(({ issuanceRef }) => issuanceRef);
        return refs.length === 0
          ? Effect.void
          : realm.database.executor
              .delete(communicationRequestOutbox)
              .where(inArray(communicationRequestOutbox.issuanceRef, refs))
              .pipe(
                Effect.andThen(
                  realm.database.executor
                    .delete(communicationIssuance)
                    .where(inArray(communicationIssuance.issuanceRef, refs)),
                ),
              );
      }),
      Effect.ignore,
    );

/**
 * One deployment of the realm on the PRODUCTION composition of a route declaration (`commercePortalAuthEmailRouteOf`): the
 * delivery, the verification replay rule, the protected handoff, the outcome reader and the route itself are the very layers
 * `api/index.ts` selects, built over the realm's own database. Building another one over the same Tenant is a restart with
 * another configuration. The only doubles are the e-mail transport (LABELLED: it counts what a direct deployment would hand
 * its provider) and the deployment values. What is NOT here: Communications itself (nothing is relayed), the worker host,
 * the HTTP gateway and a provider.
 */
export const makeRoutedRealm = Effect.fn('PortalAuthCommunicationsRealm.routed')(function* makeRouted(options: {
  readonly caseName: string;
  readonly declaration: PortalAuthEmailRouteDeclaration;
  readonly tenantId: string;
  /** What the LABELLED transport double answers after counting a hand-over; it accepts when absent. */
  readonly transport?: (() => Option.Option<EmailDeliveryError>) | undefined;
}) {
  const configuration = yield* realmConfiguration;
  const storage = yield* acquireOutlivingCleanup(
    Layer.build(
      CommercePortalAuthRecoveryStoreLive.pipe(
        Layer.provideMerge(realmDatabaseLayer(configuration)),
        Layer.provide(commercePortalAuthPlatformCryptoLive),
      ),
    ),
  );
  const sent = yield* Ref.make(0);
  const route = yield* Layer.build(
    commercePortalAuthEmailRouteOf(options.declaration).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            CommercePortalAuthRecoveryStoreService,
            Context.get(storage, CommercePortalAuthRecoveryStoreService),
          ),
          Layer.succeed(CommercePortalAuthConfig, configuration),
          Layer.succeed(EmailDeliveryService, {
            send: () =>
              Ref.update(sent, (count) => count + 1).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    Option.match(options.transport?.() ?? Option.none(), {
                      onNone: () => Effect.succeed({ accepted: true as const, id: 'fictional-id' }),
                      onSome: (failure) => Effect.fail(failure),
                    }),
                  ),
                ),
              ),
          }),
          commercePortalAuthPlatformCryptoLive,
          NodeCrypto.layer,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              COMMERCE_PORTAL_AUTH_DATABASE_URL: Redacted.value(yield* AUTH_DATABASE_URL),
              COMMERCE_PORTAL_AUTH_SECRET: REALM_SECRET,
              COMMERCE_PORTAL_AUTH_URL: PORTAL_ORIGIN,
              [PORTAL_AUTH_TRUSTED_TENANT_VARIABLE]: options.tenantId,
            }),
          ),
        ),
      ),
    ),
  );
  const realm = yield* makePostgresRealm(
    {
      delivery: Context.get(route, CommercePortalAuthRawEmailDeliveryService),
      emailRoute: Context.get(route, CommercePortalAuthEmailRoute),
      ledgerProbe: { current: () => Effect.succeed('CURRENT') },
      recoveryStore: yield* Ref.make(Option.none<CommercePortalAuthRecoveryStore>()),
    },
    options.caseName,
  );
  const gateway = yield* makeGatewayOverReplay(
    realm,
    Layer.succeed(CommercePortalAuthVerificationReplay, Context.get(route, CommercePortalAuthVerificationReplay)),
  );
  yield* Effect.addFinalizer(() => removeOutboxOf(realm, options.tenantId));
  const continuation = yield* makeEnrollmentContinuation(
    realm,
    Layer.succeed(CommercePortalAuthVerificationReplay, Context.get(route, CommercePortalAuthVerificationReplay)),
  );
  return {
    /** The enrollment continuation's reconciliation of one operation. */
    continuation,
    /** What Auth committed for one account: its pin, its issuances and the requests of its outbox. */
    committedFor: (providerSubjectId: string) =>
      Effect.all(
        {
          issuances: realm.database.executor
            .select()
            .from(communicationIssuance)
            .where(eq(communicationIssuance.providerSubjectId, providerSubjectId)),
          pin: realm.database.executor
            .select({ emailRoute: user.emailRoute })
            .from(user)
            .where(eq(user.id, providerSubjectId))
            .pipe(Effect.map((rows) => rows[0]?.emailRoute ?? null)),
          requests: realm.database.executor
            .select()
            .from(communicationRequestOutbox)
            .where(eq(communicationRequestOutbox.tenantId, options.tenantId)),
        },
        { concurrency: 1 },
      ),
    gateway,
    realm,
    /** E-mails the direct sender of this deployment handed to its transport. */
    sent: Ref.get(sent),
  };
});

/** The realm on the declared `COMMUNICATIONS` route. */
export const makeProductionRouteRealm = Effect.fn('PortalAuthCommunicationsRealm.productionRoute')(
  function* makeRouteRealm(tenantId: string, caseName: string) {
    const { gateway, realm } = yield* makeRoutedRealm({ caseName, declaration: 'COMMUNICATIONS', tenantId });
    return {
      gateway,
      outbox: Effect.suspend(() =>
        realm.database.executor
          .select()
          .from(communicationRequestOutbox)
          .where(eq(communicationRequestOutbox.tenantId, tenantId)),
      ),
      realm,
    };
  },
);
