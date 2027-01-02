import { whileProcessIsBusy } from '@app/core-runtime/testing/busy-process';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { ReadPrincipalBindingResultSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import {
  IssueStorefrontDiscoveryProofRequestSchema,
  IssueStorefrontDiscoveryProofResponseSchema,
} from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import {
  SignedInStorefrontDiscoveryContextRequestSchema,
  SignedInStorefrontDiscoveryContextResponseSchema,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { Layer, DateTime, Deferred, Effect, Fiber, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { makeCommerceTenantWorkloadCredentials } from '../../api/tenant-workload-credentials.ts';
import {
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  CommerceSessionReferenceSchema,
} from '../../shared/portal-auth-contracts.ts';
import {
  issueStorefrontDiscoveryProofRead,
  runIssueStorefrontDiscoveryProof,
} from '../../src/api/issue-storefront-discovery-proof.read.ts';
import {
  signedInStorefrontDiscoveryContextRead,
  runSignedInStorefrontDiscoveryContext,
  signedInStorefrontDiscoveryContextCalls,
} from '../../src/api/signed-in-storefront-discovery-context.read.ts';
import type { SignedInStorefrontDiscoveryContextServices } from '../../src/api/signed-in-storefront-discovery-context.read.ts';
import type { ProfileScopedRoutineInvoker } from '../../src/persistence/profile-persistence.ts';
import {
  StorefrontDiscoveryAuth,
  makeDiscoveryCipher,
  readDiscoverySession,
  readDiscoveryBinding,
} from '../../src/portal-auth/storefront-discovery-proof.ts';
import { counterpartyDiscoveryServices } from '../../src/services/counterparty-discovery-subject.ts';
import { retailDiscoveryServices } from '../../src/services/retail-discovery-subject.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const customer = '33333333-3333-4333-8333-333333333333';
const client = '44444444-4444-4444-8444-444444444444';
const bindingId = '55555555-5555-4555-8555-555555555555';
const retailProfileId = '66666666-6666-4666-8666-666666666666';
const authBindingId = '77777777-7777-4777-8777-777777777777';
const correlationId = '88888888-8888-4888-8888-888888888888';
const storefrontApplicationId = '99999999-9999-4999-8999-999999999999';
const marketId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const compositionRevision = 'a'.repeat(64);
const observedAt = '2030-06-01T00:00:00.000Z';
const start = DateTime.makeUnsafe(observedAt);
const millis = DateTime.toEpochMillis(start);
const requested = { channel: 'B2C', languageTag: 'cs-CZ', marketId, storefrontAppId: 'retail-web', tenantId } as const;
const issueInput = { ...requested, retailProfileId };
const person = {
  authBindingId,
  authContextRef: `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:session-id`,
  authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  correlationId,
  legalEntityId,
  principalId: customer,
  tenantId,
  trustedStorefrontId: requested.storefrontAppId,
} as const;
const managed = {
  ...person,
  authBindingId: client,
  authContextRef: 'key:retail',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  principalId: client,
} as const;
const gateway = (scope: OperationalScope, appId?: string) =>
  trustVerifiedGatewayPrincipalContext(
    scope,
    compositionRevision,
    undefined,
    appId === undefined ? undefined : { appId, buildMarker: 'test', principalId: client },
  );
const execution = (operationKey: string) => ({
  compositionRevision,
  identity: RequestExecutionSchema.make({ via: 'person' }),
  operationKey,
  owningModuleKey: 'commerce.customer-context',
});
const tuple = {
  associationRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    resourceType: 'commerce.market-catalog.storefront-association',
    tenantId,
  },
  associationRevision: 1,
  channel: 'B2C',
  marketDefinitionRevisionRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    resourceType: 'commerce.market-catalog.market-definition-revision',
    tenantId,
  },
  marketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  supportedLocales: ['cs-CZ'],
} as const;

/** An owner change a test may set later; none at the start. */
const noChange = <Change extends string>(): Change | undefined => undefined;

const fixture = Effect.fn('SignedInDiscoveryTest.setup')(function* fixture(registryPending = Effect.void) {
  yield* TestClock.setTime(millis);
  const state = {
    active: true,
    ambiguous: false,
    banned: false,
    bindingRevision: 1,
    coreActive: true,
    coreReads: 0,
    coreSubject: customer,
    duplicate: false,
    enrollment: true,
    expiresAt: millis + 60_000,
    granted: true,
    grantRevision: 1,
    marketBoundary: millis + 120_000,
    /** Market Catalog no longer lists the tuple: the Market retired, or the Storefront's association ended. */
    marketGone: noChange<'MARKET_NOT_ACTIVE' | 'MARKET_NOT_ALLOWED_FOR_STOREFRONT'>(),
    marketRevision: 1,
    /** Market answers for a predicate other than the asked one, so it certifies nothing about this storefront. */
    marketUncertified: false,
    profileActive: true,
    profileRevision: 1,
    providerSubjectId: 'owner-subject',
    registryBoundary: millis + 120_000,
    /** Storefront Registry no longer admits the application: retired, or its Channel removed. */
    registryGone: noChange<'RETIRED' | 'CHANNEL_REMOVED'>(),
    registryRevision: 1,
    session: true,
  };
  const calls: string[] = [];
  const transaction: ProfileScopedRoutineInvoker = {
    invoke: (routine, values) =>
      Effect.gen(function* invoke() {
        const profileId = retailProfileId;
        if (routine.name === 'read_retail_access_snapshot') {
          expect(values).toEqual([profileId, customer]);
        }
        const grant = {
          grantRevision: state.grantRevision,
          permissionCode: 'retail.profile.read',
          state: state.granted ? 'GRANTED' : 'REVOKED',
        };
        const rows = {
          read_customer_profile: {
            outcome: 'PROFILE_AVAILABLE',
            payload: {
              createdAt: observedAt,
              profileId,
              profileKind: 'RETAIL',
              revision: state.profileRevision,
              scopeLegalEntityId: legalEntityId,
              state: state.profileActive ? 'ACTIVE' : 'SUSPENDED',
              subject: {
                attributionKind: 'SELF',
                kind: 'RETAIL',
                partyResourceId: customer,
                partyResourceRevision: null,
              },
              updatedAt: observedAt,
            },
          },
          read_retail_access_snapshot: {
            outcome: state.ambiguous ? 'RETAIL_PRINCIPAL_RESOLUTION_AMBIGUOUS' : 'RETAIL_PRINCIPAL_BOUND',
            payload: {
              binding: {
                outcome: 'BINDING_AVAILABLE',
                payload: {
                  actionInvocationId: correlationId,
                  authorizationOperation: state.active ? 'grant' : 'revoke',
                  authorizationState: state.active ? 'ACTIVE' : 'REVOKED',
                  bindingId,
                  createdAt: observedAt,
                  enrollmentEvidenceRef: 'enrolled',
                  grantedPermissions: state.granted ? ['retail.profile.read'] : ['retail.history.read'],
                  principalId: customer,
                  profileId,
                  reason: 'enrolled',
                  revision: state.bindingRevision,
                  revokedAt: state.active ? null : observedAt,
                  state: state.active ? 'ACTIVE' : 'REVOKED',
                  updatedAt: observedAt,
                },
              },
              bindingId,
              observedAt,
              profileId,
              revision: state.bindingRevision,
            },
          },
          read_retail_portal_permission_states: {
            outcome: 'BINDING_AVAILABLE',
            payload: {
              bindingRevision: state.bindingRevision,
              bindingState: 'ACTIVE',
              latest: state.duplicate ? [grant, grant] : [grant],
            },
          },
        };
        const row = Object.entries(rows).find(([name]) => name === routine.name)?.[1];
        return yield* Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([row]).pipe(Effect.orDie);
      }),
  };
  const owner = {
    ...retailDiscoveryServices(transaction, { legalEntityId, tenantId }),
    ...counterpartyDiscoveryServices(transaction, { legalEntityId, tenantId }),
  };
  const cipher = yield* makeDiscoveryCipher(Redacted.make('offline unit cipher material only')).pipe(
    Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
  );
  const auth = StorefrontDiscoveryAuth.of({
    ...cipher,
    binding: (scope, proof) =>
      readDiscoveryBinding(
        {
          readPrincipalBinding: (payload) =>
            Effect.gen(function* readPrincipalBinding() {
              state.coreReads += 1;
              expect(payload).toEqual({
                authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
                lookup: 'subject',
                providerSubjectId: 'owner-subject',
                subjectType: 'user',
              });
              return yield* Schema.decodeUnknownEffect(ReadPrincipalBindingResultSchema)({
                authBindingId,
                authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
                bindingRevision: 1,
                bindingStatus: state.coreActive ? 'active' : 'revoked',
                originalInvocationId: null,
                outcome: 'FOUND',
                principalId: state.coreSubject,
                principalStatus: 'active',
                tenantStatus: 'active',
              }).pipe(Effect.orDie);
            }),
        },
        {
          baseUrl: 'https://unused.invalid',
          credentials: makeCommerceTenantWorkloadCredentials({
            [tenantId]: { coreIdentityApiKey: Redacted.make('unused'), gatewayApiKey: Redacted.make('unused') },
          }),
        },
        scope,
        proof,
      ),
    session: (scope, sessionRef) =>
      readDiscoverySession(
        {
          findBySessionId: (sessionId) =>
            Effect.succeed(
              state.session
                ? Option.some({
                    banExpiresAt: null,
                    banned: state.banned,
                    createdAt: new Date(millis),
                    emailVerified: true,
                    expiresAt: new Date(state.expiresAt),
                    providerSubjectId: state.providerSubjectId,
                    sessionId,
                  })
                : Option.none(),
            ),
        },
        { current: Effect.succeed({ tenantId }) },
        scope,
        sessionRef,
      ),
  });
  const issue = (scope = gateway(person)) => {
    const standIn = makeExecutionStandIn({}, { answers: {}, operationAt: start, services: () => owner });
    const { readKey } = issueStorefrontDiscoveryProofRead.descriptor;
    return runIssueStorefrontDiscoveryProof(issueInput, {
      access: {},
      call: standIn.call,
      execution: execution(readKey),
      readKey,
      scope,
      transaction: standIn.transaction,
    }).pipe(
      Effect.provideService(StorefrontDiscoveryAuth, auth),
      Effect.map(({ result }) => result),
    );
  };
  const snapshot = (effectiveAt: DateTime.Utc, revision: number) => {
    const nextApplicabilityBoundary = DateTime.makeUnsafe(state.marketBoundary);
    return {
      completenessEvidence: {
        nextApplicabilityBoundary,
        observedAt: effectiveAt,
        ownerRevision: `snapshot:${revision}`,
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: `market-eligibility:v1:${tenantId}:${state.marketUncertified ? 'other-web' : 'retail-web'}:B2C:${DateTime.formatIso(effectiveAt)}:${legalEntityId}:guest-or-unrestricted:none:none`,
        },
      },
      effectiveAt,
      evaluatedAt: effectiveAt,
      guestPredicateCoveredToObservation: true,
      nextApplicabilityBoundary,
    } as const;
  };
  const verify = (
    discoveryProof: string,
    scope = gateway(managed, 'commerce-search'),
    request?: typeof SignedInStorefrontDiscoveryContextRequestSchema.Type,
  ) => {
    const standIn = makeExecutionStandIn(signedInStorefrontDiscoveryContextCalls, {
      answers: {
        currentStorefront: (input) => {
          calls.push('currentStorefront');
          const reason = 'The Storefront application no longer admits this Channel';
          if (state.registryGone === 'RETIRED') {
            const value = {
              ...input,
              lifecycle: 'RETIRED',
              outcome: 'NOT_CURRENT',
              ownerRevision: 'store:2',
              reason,
            } as const;
            return Effect.succeed({ _tag: 'Ok', value } as const);
          }
          if (state.registryGone === 'CHANNEL_REMOVED') {
            const value = {
              ...input,
              allowedChannels: ['B2B'],
              outcome: 'CHANNEL_NOT_ALLOWED',
              ownerRevision: 'store:2',
              reason,
            } as const;
            return Effect.succeed({ _tag: 'Ok', value } as const);
          }
          return Effect.as(registryPending, {
            _tag: 'Ok',
            value: {
              ...input,
              allowedChannels: ['B2C'],
              allowedOrigins: [],
              effectiveInterval: { effectiveFrom: observedAt },
              lifecycle: 'ACTIVE',
              nextApplicabilityBoundary: DateTime.formatIso(DateTime.makeUnsafe(state.registryBoundary)),
              observedAt: input.effectiveAt,
              outcome: 'CURRENT',
              ownerRevision: `store:${state.registryRevision}`,
              storefrontApplicationId,
            },
          });
        },
        resolveMarket: (input) => {
          calls.push('resolveMarket');
          expect(input.sellingLegalEntityRestriction).toEqual(tuple.sellingLegalEntityRef);
          expect(input.explicitSelection?.marketRef).toEqual(tuple.marketRef);
          expect(input.subject).toBeUndefined();
          if (state.marketGone !== undefined) {
            const value = { outcome: state.marketGone, reason: 'The selected Market is not eligible now' };
            return Effect.succeed({ _tag: 'Ok', value } as const);
          }
          return Effect.succeed({
            _tag: 'Ok',
            value: {
              ...snapshot(input.effectiveAt, state.marketRevision),
              associationRevision: tuple.associationRevision,
              marketDefinitionRevisionRef: tuple.marketDefinitionRevisionRef,
              outcome: 'MARKET_RESOLVED',
              selectedTuple: tuple,
              selectionSource: 'EXPLICIT',
            },
          });
        },
      },
      operationAt: start,
      services: (): SignedInStorefrontDiscoveryContextServices => ({
        ...owner,
        loadPolicyCandidates: () => Effect.die('never use a default'),
        storefrontClientAdmission: Option.some(state.enrollment),
      }),
    });
    const { readKey } = signedInStorefrontDiscoveryContextRead.descriptor;
    return runSignedInStorefrontDiscoveryContext(request ?? { ...requested, discoveryProof }, {
      access: {},
      call: standIn.call,
      execution: execution(readKey),
      readKey,
      scope,
      transaction: standIn.transaction,
    }).pipe(
      Effect.provideService(StorefrontDiscoveryAuth, auth),
      Effect.map(({ result }) => result),
    );
  };
  const issued = yield* issue();
  if (issued.outcome !== 'ISSUED') {
    return yield* Effect.die('Expected exact Retail proof');
  }
  expect(state.coreReads).toBe(0);
  expect(Schema.is(IssueStorefrontDiscoveryProofResponseSchema)(issued)).toBe(true);
  return { calls, issue, issued, state, token: issued.discoveryProof, verify };
});

it.effect('issues only for the original channel portal person and never accepts supplied authority', () =>
  Effect.gen(function* issueAuthority() {
    const { issue, state, token } = yield* fixture();
    for (const scope of [
      person,
      gateway(managed),
      gateway(person, 'commerce-search'),
      gateway({ ...person, authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID }),
      gateway({ ...person, trustedStorefrontId: 'other' }),
    ]) {
      expect(yield* issue(scope)).toEqual({ outcome: 'DENIED' });
    }
    state.granted = false;
    expect(yield* issue()).toEqual({ outcome: 'DENIED' });
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(IssueStorefrontDiscoveryProofRequestSchema)({
          ...issueInput,
          principalId: customer,
        }),
      ),
    ).toBe(true);
    expect(Schema.is(SignedInStorefrontDiscoveryContextRequestSchema.fields.discoveryProof)(token)).toBe(true);
    const decode = Schema.decodeUnknownOption(SignedInStorefrontDiscoveryContextRequestSchema);
    for (const attempt of [
      { ...issueInput, discoveryProof: token },
      { ...requested, discoveryProof: 'pricing-reference' },
    ]) {
      expect(Option.isNone(decode(attempt))).toBe(true);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'rechecks the same opaque proof under Search and Assortment; stable PUBLIC evidence names only the actual Retail person',
  () =>
    Effect.gen(function* stable() {
      const { issued, state, token, verify } = yield* fixture();
      expect(DateTime.toEpochMillis(issued.expiresAt)).toBe(millis + 30_000);
      state.registryBoundary = millis + 25_000;
      state.marketBoundary = millis + 20_000;
      const first = yield* verify(token);
      yield* TestClock.adjust('1 second');
      const second = yield* verify(token, gateway(managed, 'assortment'));
      if (first.outcome !== 'ADMITTED' || second.outcome !== 'ADMITTED') {
        return yield* Effect.die('Expected Retail admission');
      }
      const wire = yield* Schema.encodeEffect(SignedInStorefrontDiscoveryContextResponseSchema)(second);
      expect(wire).toMatchObject({
        context: {
          ...requested,
          principalId: customer,
          retailProfileId,
          sellingLegalEntityId: legalEntityId,
          storefrontApplicationId,
          subject: { bindingId, kind: 'RETAIL', profileId: retailProfileId },
          visibility: 'PUBLIC',
        },
      });
      expect(wire).not.toHaveProperty('context.discoveryProof');
      expect(second.context.evidenceRef).toEqual(first.context.evidenceRef);
      expect(DateTime.toEpochMillis(second.context.nextApplicabilityBoundary)).toBe(state.marketBoundary);
      expect(state.coreReads).toBe(2);
      state.registryRevision += 1;
      const changed = yield* verify(token);
      if (changed.outcome !== 'ADMITTED') {
        return yield* Effect.die('Expected updated Registry evidence');
      }
      expect(changed.context.evidenceRef).not.toEqual(first.context.evidenceRef);
      state.expiresAt = millis + 3000;
      const bounded = yield* verify(token);
      if (bounded.outcome !== 'ADMITTED') {
        return yield* Effect.die('Expected bounded admission');
      }
      expect(DateTime.toEpochMillis(bounded.context.nextApplicabilityBoundary)).toBe(state.expiresAt);
      return yield* Effect.void;
    }).pipe(withStandInDatabaseClock),
);

it.effect(
  'rejects tampering and replay across scope, correlation, non-client credentials, or the end of the proof',
  () =>
    Effect.gen(function* replay() {
      const { state, token, verify } = yield* fixture();
      expect(yield* verify(`${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`)).toEqual({
        outcome: 'DENIED',
      });
      for (const scope of [
        gateway(person),
        gateway(managed),
        gateway(managed, 'other'),
        gateway({ ...managed, correlationId: tenantId }, 'assortment'),
        gateway({ ...managed, legalEntityId: tenantId }, 'commerce-search'),
      ]) {
        expect(yield* verify(token, scope)).toEqual({ outcome: 'DENIED' });
      }
      for (const changed of [
        { channel: 'B2B' as const },
        { marketId: tenantId },
        { languageTag: 'en' },
        { storefrontAppId: 'other' },
        { tenantId: customer },
      ]) {
        expect(yield* verify(token, undefined, { ...requested, ...changed, discoveryProof: token })).toEqual({
          outcome: 'DENIED',
        });
      }
      state.enrollment = false;
      expect(yield* verify(token)).toEqual({ outcome: 'DENIED' });
      state.enrollment = true;
      yield* TestClock.adjust('30 seconds');
      expect(yield* verify(token)).toEqual({ outcome: 'DENIED' });
      expect(state.coreReads).toBe(0);
    }).pipe(withStandInDatabaseClock),
);

it.effect('asks each owner once and together, and still catches a grant revoked before the last one answers', () =>
  Effect.gen(function* revokeDuringOwnerCalls() {
    const started = yield* Deferred.make<boolean>();
    const { calls, state, token, verify } = yield* fixture(
      Deferred.succeed(started, true).pipe(Effect.andThen(Effect.sleep('1 second'))),
    );
    const pending = yield* verify(token).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust(500);
    // Market and Core have answered while Registry has not.
    expect(calls).toEqual(['currentStorefront', 'resolveMarket']);
    expect(state.coreReads).toBe(1);
    state.granted = false;
    yield* TestClock.adjust(500);
    expect(yield* Fiber.join(pending)).toEqual({ outcome: 'DENIED' });
    expect(calls).toEqual(['currentStorefront', 'resolveMarket']);
    expect(state.coreReads).toBe(1);
  }).pipe(withStandInDatabaseClock),
);

/*
 * One storefront request admits its shopper several times: before the disclosure, around its policy decision and once
 * more after the page was read. A change after one admission's owner answered is the next admission's to refuse.
 */
it.effect('refuses at the next admission of the same request whatever changed after an owner answered this one', () =>
  Effect.gen(function* revokedBetweenAdmissions() {
    const { state, token, verify } = yield* fixture();
    const original = { ...state };
    for (const change of [
      { session: false },
      { coreActive: false },
      { granted: false },
      { enrollment: false },
      { marketGone: 'MARKET_NOT_ACTIVE' },
      { registryGone: 'RETIRED' },
      { registryGone: 'CHANNEL_REMOVED' },
    ] as const) {
      Object.assign(state, original);
      expect(yield* verify(token)).toMatchObject({ outcome: 'ADMITTED' });
      Object.assign(state, change);
      expect(yield* verify(token, gateway(managed, 'assortment'))).toEqual({ outcome: 'DENIED' });
    }
    // An application or Market that was only revised still admits, but never as the evidence the request began with.
    Object.assign(state, original);
    const first = yield* verify(token);
    for (const change of [{ registryRevision: 2 }, { marketRevision: 2 }]) {
      Object.assign(state, original, change);
      const revised = yield* verify(token, gateway(managed, 'assortment'));
      if (first.outcome !== 'ADMITTED' || revised.outcome !== 'ADMITTED') {
        return yield* Effect.die('Expected both admissions');
      }
      expect(revised.context.evidenceRef).not.toEqual(first.context.evidenceRef);
    }
    return yield* Effect.void;
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses an application or session that ends while the owners answer, and never outlives either', () =>
  Effect.gen(function* endsDuringOwnerCalls() {
    for (const change of [
      { registryBoundary: millis + 1000 },
      { marketBoundary: millis + 1000 },
      { expiresAt: millis + 1000 },
    ]) {
      const started = yield* Deferred.make<boolean>();
      const { state, token, verify } = yield* fixture(
        Deferred.succeed(started, true).pipe(Effect.andThen(Effect.sleep('1 second'))),
      );
      Object.assign(state, change);
      const pending = yield* verify(token).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(pending)).toEqual({ outcome: 'DENIED' });
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('answers the Registry refusal first, then Market, then the person, whichever owner refuses', () =>
  Effect.gen(function* refusalOrder() {
    const { state, token, verify } = yield* fixture();
    Object.assign(state, { marketUncertified: true, session: false });
    expect(yield* verify(token)).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
    state.registryGone = 'RETIRED';
    expect(yield* verify(token)).toEqual({ outcome: 'DENIED' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('loses admission on session, Core, binding, grant, profile or either commercial owner changing', () =>
  Effect.gen(function* recheck() {
    const { state, token, verify } = yield* fixture();
    const original = { ...state };
    for (const change of [
      { session: false },
      { banned: true },
      { providerSubjectId: 'replacement' },
      { coreActive: false },
      { coreSubject: client },
      { active: false },
      { ambiguous: true },
      { duplicate: true },
      { bindingRevision: 2 },
      { granted: false },
      { grantRevision: 3 },
      { profileActive: false },
      { profileRevision: 2 },
    ]) {
      Object.assign(state, original, change);
      expect(yield* verify(token)).toEqual({ outcome: 'DENIED' });
    }
    Object.assign(state, original, { marketUncertified: true });
    expect(yield* verify(token)).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
  }).pipe(withStandInDatabaseClock),
);

it.effect('denies the next signed-in admission once the Market or the Storefront application stops admitting it', () =>
  Effect.gen(function* ownerChanges() {
    const { state, token, verify } = yield* fixture();
    expect(yield* verify(token)).toMatchObject({ outcome: 'ADMITTED' });
    const original = { ...state };
    for (const change of [
      { marketGone: 'MARKET_NOT_ACTIVE' },
      { marketGone: 'MARKET_NOT_ALLOWED_FOR_STOREFRONT' },
      { registryGone: 'RETIRED' },
      { registryGone: 'CHANNEL_REMOVED' },
    ] as const) {
      Object.assign(state, original, change);
      expect(yield* verify(token)).toEqual({ outcome: 'DENIED' });
    }
  }).pipe(withStandInDatabaseClock),
);

it.live(
  'seals a discovery proof when the process is busy for longer than five seconds meanwhile',
  () =>
    Effect.scoped(
      Effect.gen(function* busyProcess() {
        const cipher = yield* makeDiscoveryCipher(Redacted.make('offline unit cipher material only')).pipe(
          Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
        );
        const sealed = yield* cipher
          .seal(
            { ...requested, compositionRevision, correlationId, sellingLegalEntityId: legalEntityId },
            {
              authBindingId,
              bindingId,
              bindingRevision: 1,
              expiresAt: millis + 1000,
              grantRevision: 1,
              issuedAt: millis,
              kind: 'RETAIL',
              principalId: customer,
              profileRevision: '1',
              providerSubjectId: 'owner-subject',
              retailProfileId,
              sessionRef: yield* Schema.decodeEffect(CommerceSessionReferenceSchema)(
                `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:owner-session`,
              ),
            },
          )
          .pipe(whileProcessIsBusy({ count: 1, kinds: ['encrypt'], millis: 5500 }));
        expect(Option.isSome(sealed)).toBe(true);
      }),
    ),
  { timeout: 30_000 },
);
