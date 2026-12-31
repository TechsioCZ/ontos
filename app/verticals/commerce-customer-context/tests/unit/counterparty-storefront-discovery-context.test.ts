import { ScopedRoutineInvocationError, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { ReadPrincipalBindingResultSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { IssueStorefrontDiscoveryProofRequestSchema } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import type { IssueStorefrontDiscoveryProofRequest } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import { SignedInStorefrontDiscoveryContextResponseSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { SignedInStorefrontDiscoveryContextRequest } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { Layer, DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { makeCommerceTenantWorkloadCredentials } from '../../api/tenant-workload-credentials.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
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
  readDiscoveryBinding,
  readDiscoverySession,
} from '../../src/portal-auth/storefront-discovery-proof.ts';
import { counterpartyDiscoveryServices } from '../../src/services/counterparty-discovery-subject.ts';
import { assessB2bDiscoveryBasis } from '../../src/services/guest-projection-basis.ts';
import { retailDiscoveryServices } from '../../src/services/retail-discovery-subject.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const customer = '33333333-3333-4333-8333-333333333333';
const client = '44444444-4444-4444-8444-444444444444';
const authBindingId = '77777777-7777-4777-8777-777777777777';
const correlationId = '88888888-8888-4888-8888-888888888888';
const storefrontApplicationId = '99999999-9999-4999-8999-999999999999';
const marketId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const companyA = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const companyB = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
const profileOf = {
  [companyA]: 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3',
  [companyB]: 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4',
} as const;
type Company = keyof typeof profileOf;
const storefrontAppId = 'trade-web';
const compositionRevision = 'b'.repeat(64);
const observedAt = '2030-06-01T00:00:00.000Z';
const start = DateTime.makeUnsafe(observedAt);
const millis = DateTime.toEpochMillis(start);
const requested = { channel: 'B2B', languageTag: 'cs-CZ', marketId, storefrontAppId, tenantId } as const;
const forCompany = (counterpartyId: Company) => ({ ...requested, counterpartyId }) as const;
const person = {
  authBindingId,
  authContextRef: `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:session-id`,
  authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  correlationId,
  legalEntityId,
  principalId: customer,
  tenantId,
  trustedStorefrontId: storefrontAppId,
} as const;
const managed = {
  ...person,
  authBindingId: client,
  authContextRef: 'key:trade',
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
  channel: 'B2B',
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

interface Grant {
  readonly company: Company;
  readonly id: string;
  readonly permission: string;
  readonly revision: number;
  readonly state: 'ACTIVE' | 'REVOKED';
  readonly storefront: string | null;
}
const grantA: Grant = {
  company: companyA,
  id: 'c5c5c5c5-c5c5-4c5c-8c5c-c5c5c5c5c5c5',
  permission: 'counterparty.profile.read',
  revision: 1,
  state: 'ACTIVE',
  storefront: null,
};
const grantB: Grant = { ...grantA, company: companyB, id: 'e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7' };
const companies: readonly Company[] = [companyA, companyB];
interface FixtureState {
  associationRevision: number;
  enrollment: boolean;
  grants: readonly Grant[];
  marketCoverage: boolean;
  profileCounterparty: Partial<Record<Company, string>>;
  profileRevision: number;
  profileState: 'ACTIVE' | 'SUSPENDED';
  reconciling: boolean;
  subjectsUnavailable: boolean;
}

const fixture = Effect.fn('CounterpartyDiscoveryTest.setup')(function* fixture() {
  yield* TestClock.setTime(millis);
  const state: FixtureState = {
    associationRevision: 1,
    enrollment: true,
    grants: [grantA],
    marketCoverage: true,
    profileCounterparty: {},
    profileRevision: 1,
    profileState: 'ACTIVE',
    reconciling: false,
    subjectsUnavailable: false,
  };
  // The owner's subject list follows its ACTIVE grant rows, as the routine computes it.
  const subjectsOf = ([principalId, storefront]: readonly unknown[]) => {
    const visible = state.grants.filter(
      (grant) =>
        principalId === customer &&
        grant.state === 'ACTIVE' &&
        (grant.storefront === null || grant.storefront === storefront),
    );
    return [...new Set(visible.map(({ company }) => company))].map((company) => ({
      counterpartyId: company,
      permissions: visible.filter((grant) => grant.company === company).map(({ permission }) => permission),
      profileId: profileOf[company],
      state: state.profileState,
    }));
  };
  const rowsOf = (name: string, values: readonly unknown[]): readonly unknown[] => {
    if (name === 'list_access_grants') {
      return state.grants
        .filter(({ company }) => company === values[0])
        .map((grant) => ({
          counterparty_resource_id: grant.company,
          grant_id: grant.id,
          granted_at: observedAt,
          granted_by: client,
          permission_code: grant.permission,
          principal_id: values[1],
          reason: null,
          revision: grant.revision,
          revoked_at: grant.state === 'ACTIVE' ? null : observedAt,
          revoked_by: grant.state === 'ACTIVE' ? null : client,
          state: grant.state,
          storefront_resource_id: grant.storefront,
        }));
    }
    if (name === 'list_counterparty_portal_principal_subjects') {
      return [
        state.reconciling
          ? { outcome: 'PRINCIPAL_COUNTERPARTIES_RECONCILIATION_REQUIRED', payload: null }
          : {
              outcome: 'PRINCIPAL_COUNTERPARTIES_AVAILABLE',
              payload: { counterparties: subjectsOf(values) },
            },
      ];
    }
    if (name === 'read_customer_profile') {
      return companies
        .filter((company) => profileOf[company] === values[0])
        .map((company) => ({
          outcome: 'PROFILE_AVAILABLE',
          payload: {
            createdAt: observedAt,
            profileId: profileOf[company],
            profileKind: 'COUNTERPARTY',
            revision: state.profileRevision,
            scopeLegalEntityId: legalEntityId,
            state: state.profileState,
            subject: {
              counterpartyResourceId: state.profileCounterparty[company] ?? company,
              counterpartyResourceRevision: null,
              customerRoleResourceId: null,
              customerRoleResourceRevision: null,
              kind: 'COUNTERPARTY',
            },
            updatedAt: observedAt,
          },
        }));
    }
    return [];
  };
  const transaction: ProfileScopedRoutineInvoker = {
    invoke: (routine, values) =>
      routine.name === 'list_counterparty_portal_principal_subjects' && state.subjectsUnavailable
        ? Effect.fail(
            new ScopedRoutineInvocationError({
              code: 'scoped_routine_invocation_failed',
              constraint: Option.none(),
              ownerModuleKey: 'commerce.customer-context',
              postgresCode: Option.none(),
              reason: 'The owner projection is unreadable',
              routineKey: 'counterparty-access.list-principal-subjects',
            }),
          )
        : Effect.suspend(() =>
            Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rowsOf(routine.name, values)).pipe(
              Effect.orDie,
            ),
          ),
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
    binding: (bound, proof) =>
      readDiscoveryBinding(
        {
          readPrincipalBinding: () =>
            Effect.succeed(
              Schema.decodeUnknownSync(ReadPrincipalBindingResultSchema)({
                authBindingId,
                authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
                bindingRevision: 1,
                bindingStatus: 'active',
                originalInvocationId: null,
                outcome: 'FOUND',
                principalId: customer,
                principalStatus: 'active',
                tenantStatus: 'active',
              }),
            ),
        },
        {
          baseUrl: 'https://unused.invalid',
          credentials: makeCommerceTenantWorkloadCredentials({
            [tenantId]: { coreIdentityApiKey: Redacted.make('unused'), gatewayApiKey: Redacted.make('unused') },
          }),
        },
        bound,
        proof,
      ),
    session: (bound, sessionRef) =>
      readDiscoverySession(
        {
          findBySessionId: (sessionId) =>
            Effect.succeed(
              Option.some({
                banExpiresAt: null,
                banned: false,
                createdAt: new Date(millis),
                emailVerified: true,
                expiresAt: new Date(millis + 60_000),
                providerSubjectId: 'owner-subject',
                sessionId,
              }),
            ),
        },
        { current: Effect.succeed({ tenantId }) },
        bound,
        sessionRef,
      ),
  });
  const issue = (input: IssueStorefrontDiscoveryProofRequest, bound: OperationalScope = gateway(person)) => {
    const standIn = makeExecutionStandIn({}, { answers: {}, operationAt: start, services: () => owner });
    const { readKey } = issueStorefrontDiscoveryProofRead.descriptor;
    return runIssueStorefrontDiscoveryProof(input, {
      access: {},
      call: standIn.call,
      execution: execution(readKey),
      readKey,
      scope: bound,
      transaction: standIn.transaction,
    }).pipe(
      Effect.provideService(StorefrontDiscoveryAuth, auth),
      Effect.map(({ result }) => result),
    );
  };
  const issueToken = Effect.fn('CounterpartyDiscoveryTest.issueToken')(function* issueToken(company: Company) {
    const issued = yield* issue(forCompany(company));
    if (issued.outcome !== 'ISSUED') {
      return yield* Effect.die(`Expected a proof for ${company}`);
    }
    return issued.discoveryProof;
  });
  const snapshot = (effectiveAt: DateTime.Utc) => {
    const nextApplicabilityBoundary = DateTime.makeUnsafe(millis + 120_000);
    const predicate = [
      'market-eligibility:v1',
      tenantId,
      storefrontAppId,
      'B2B',
      DateTime.formatIso(effectiveAt),
      legalEntityId,
      'guest-or-unrestricted:none:none',
    ].join(':');
    return {
      completenessEvidence: {
        nextApplicabilityBoundary,
        observedAt: effectiveAt,
        ownerRevision: 'snapshot:1',
        scope: { kind: 'EXACT_PREDICATE', predicateRef: predicate },
      },
      effectiveAt,
      evaluatedAt: effectiveAt,
      guestPredicateCoveredToObservation: state.marketCoverage,
      nextApplicabilityBoundary,
    } as const;
  };
  const verify = (discoveryProof: string, request?: SignedInStorefrontDiscoveryContextRequest) => {
    const standIn = makeExecutionStandIn(signedInStorefrontDiscoveryContextCalls, {
      answers: {
        currentStorefront: (input) =>
          Effect.succeed({
            _tag: 'Ok',
            value: {
              ...input,
              allowedChannels: ['B2C', 'B2B'],
              allowedOrigins: [],
              effectiveInterval: { effectiveFrom: observedAt },
              lifecycle: 'ACTIVE',
              nextApplicabilityBoundary: DateTime.formatIso(DateTime.makeUnsafe(millis + 120_000)),
              observedAt: input.effectiveAt,
              outcome: 'CURRENT',
              ownerRevision: 'store:1',
              storefrontApplicationId,
            },
          }),
        resolveMarket: (input) =>
          Effect.succeed({
            _tag: 'Ok',
            value: {
              ...snapshot(input.effectiveAt),
              associationRevision: state.associationRevision,
              marketDefinitionRevisionRef: tuple.marketDefinitionRevisionRef,
              outcome: 'MARKET_RESOLVED',
              selectedTuple: { ...tuple, associationRevision: state.associationRevision },
              selectionSource: 'EXPLICIT',
            },
          }),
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
      scope: gateway(managed, 'commerce-search'),
      transaction: standIn.transaction,
    }).pipe(
      Effect.provideService(StorefrontDiscoveryAuth, auth),
      Effect.map(({ result }) => result),
    );
  };
  return { issue, issueToken, state, verify };
});

const denied = { outcome: 'DENIED' } as const;
const unavailable = { outcome: 'UNAVAILABLE', retryable: true } as const;

it.effect('admits the person for exactly the company they hold the profile permission for', () =>
  Effect.gen(function* admitted() {
    const { issueToken, verify } = yield* fixture();
    const result = yield* verify(yield* issueToken(companyA));
    if (result.outcome !== 'ADMITTED') {
      return yield* Effect.die('Expected a Counterparty admission');
    }
    const wire = yield* Schema.encodeEffect(SignedInStorefrontDiscoveryContextResponseSchema)(result);
    expect(wire).toMatchObject({
      context: {
        ...requested,
        principalId: customer,
        sellingLegalEntityId: legalEntityId,
        storefrontApplicationId,
        subject: { counterpartyId: companyA, kind: 'COUNTERPARTY', profileId: profileOf[companyA] },
      },
      outcome: 'ADMITTED',
    });
    expect(wire).not.toHaveProperty('context.retailProfileId');
    expect(wire).not.toHaveProperty('context.discoveryProof');
    // The admission carries the B2B slice basis it was observed on: the basis a company's coverage is sealed on.
    expect(wire.outcome === 'ADMITTED' ? wire.context : undefined).toMatchObject({
      materialBasis: {
        basisKey: expect.stringMatching(/^v1:[0-9a-f]{64}$/u),
        storefrontApplicationId,
        tuple: { channel: 'B2B', sellingLegalEntityId: legalEntityId, storefrontAppId: requested.storefrontAppId },
      },
    });
    return yield* Effect.void;
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'admits a company buyer on exactly the B2B basis its index is built on, and moves it with the association',
  () =>
    Effect.gen(function* sameBasisAsTheBuild() {
      const { issueToken, state, verify } = yield* fixture();
      const admittedOn = Effect.fn('CounterpartyDiscoveryTest.admittedBasis')(function* admittedBasis() {
        const result = yield* verify(yield* issueToken(companyA));
        return result.outcome === 'ADMITTED' && 'materialBasis' in result.context
          ? result.context.materialBasis
          : yield* Effect.die('Expected a company admission');
      });
      const boundary = DateTime.makeUnsafe(millis + 120_000);
      // The facts the build reader maps from the same owners: Market's exact B2B tuple with its boundary, and the
      // Registry application with its registered end (none here), both at the owner instant of the admission.
      const built = yield* assessB2bDiscoveryBasis({
        evaluatedAt: start,
        market: {
          associationId: tuple.associationRef.resourceId,
          associationRevision: 1,
          channel: 'B2B',
          effectiveAt: start,
          kind: 'ELIGIBLE',
          marketDefinitionRevisionId: tuple.marketDefinitionRevisionRef.resourceId,
          marketId,
          sellingLegalEntityId: legalEntityId,
          storefrontAppId,
          supportedLocales: ['cs-CZ'],
          tenantId,
          unchangedUntil: boundary,
        },
        registry: {
          channel: 'B2B',
          effectiveAt: start,
          kind: 'CURRENT',
          ownerRevision: 'store:1',
          storefrontAppId,
          storefrontApplicationId,
          tenantId,
        },
        tuple: {
          channel: 'B2B',
          languageTag: 'cs-CZ',
          marketId,
          sellingLegalEntityId: legalEntityId,
          storefrontAppId,
          tenantId,
        },
      });
      const first = yield* admittedOn();
      expect(built).toEqual({ basis: first, outcome: 'ELIGIBLE_PROJECTION_BASIS' });
      // A revised association is another material basis: the key moves, so an older seal no longer verifies.
      state.associationRevision = 2;
      const revised = yield* admittedOn();
      expect(revised.revisions.marketAssociationRevision).toBe(2);
      expect(revised.basisKey).not.toBe(first.basisKey);
    }).pipe(withStandInDatabaseClock),
);

it.effect('refuses a foreign company, a grant for another storefront, another permission and another Tenant', () =>
  Effect.gen(function* foreign() {
    const { issue, state } = yield* fixture();
    expect(yield* issue(forCompany(companyB))).toEqual(denied);
    state.grants = [{ ...grantA, storefront: 'other-web' }];
    expect(yield* issue(forCompany(companyA))).toEqual(denied);
    state.grants = [{ ...grantA, permission: 'counterparty.purchase.prepare' }];
    expect(yield* issue(forCompany(companyA))).toEqual(denied);
    state.grants = [grantA];
    expect(yield* issue({ ...forCompany(companyA), tenantId: legalEntityId })).toEqual(denied);
    expect(yield* issue(forCompany(companyA), gateway({ ...person, trustedStorefrontId: 'other-web' }))).toEqual(
      denied,
    );
    // The Channel decides the subject: no Counterparty on B2C, no Retail profile on B2B, no supplied principal.
    const decode = Schema.decodeUnknownOption(IssueStorefrontDiscoveryProofRequestSchema);
    for (const attempt of [
      { ...forCompany(companyA), channel: 'B2C' },
      { ...requested, retailProfileId: profileOf[companyA] },
      { ...forCompany(companyA), principalId: customer },
    ]) {
      expect(Option.isNone(decode(attempt))).toBe(true);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses on the next call after revocation, and an old proof after a regrant', () =>
  Effect.gen(function* revoked() {
    const { issueToken, state, verify } = yield* fixture();
    const token = yield* issueToken(companyA);
    state.grants = [{ ...grantA, revision: 2, state: 'REVOKED' }];
    expect(yield* verify(token)).toEqual(denied);
    state.grants = [{ ...grantA, revision: 3 }];
    expect(yield* verify(token)).toEqual(denied);
    state.grants = [
      { ...grantA, revision: 2, state: 'REVOKED' },
      { ...grantA, id: 'd6d6d6d6-d6d6-4d6d-8d6d-d6d6d6d6d6d6' },
    ];
    expect(yield* verify(token)).toEqual(denied);
    expect((yield* verify(yield* issueToken(companyA))).outcome).toBe('ADMITTED');
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses when the company binding cannot be verified, and is unavailable when it cannot be read', () =>
  Effect.gen(function* unverifiable() {
    const { issue, issueToken, state, verify } = yield* fixture();
    const token = yield* issueToken(companyA);
    const original = { ...state };
    for (const change of [
      { profileCounterparty: { [companyA]: companyB } },
      { reconciling: true },
      { profileState: 'SUSPENDED' as const },
    ]) {
      Object.assign(state, original, change);
      expect(yield* verify(token)).toEqual(denied);
      expect(yield* issue(forCompany(companyA))).toEqual(denied);
    }
    Object.assign(state, original, { profileRevision: 2 });
    expect(yield* verify(token)).toEqual(denied);
    Object.assign(state, original, { subjectsUnavailable: true });
    expect(yield* verify(token)).toEqual(unavailable);
    expect(yield* issue(forCompany(companyA))).toEqual(unavailable);
    // Market certifies the subject-free B2B predicate; without that certificate nothing is admitted.
    Object.assign(state, original, { marketCoverage: false });
    expect(yield* verify(token)).toEqual(unavailable);
  }).pipe(withStandInDatabaseClock),
);

it.effect('switching company admits only the company the new proof names, and never across Channels', () =>
  Effect.gen(function* switched() {
    const { issue, issueToken, state, verify } = yield* fixture();
    const tokenA = yield* issueToken(companyA);
    expect(yield* issue(forCompany(companyB))).toEqual(denied);
    state.grants = [grantA, grantB];
    const tokenB = yield* issueToken(companyB);
    const a = yield* verify(tokenA);
    const b = yield* verify(tokenB);
    if (a.outcome !== 'ADMITTED' || b.outcome !== 'ADMITTED') {
      return yield* Effect.die('Expected both companies admitted');
    }
    expect(a.context.subject).toMatchObject({ counterpartyId: companyA, kind: 'COUNTERPARTY' });
    expect(b.context.subject).toMatchObject({ counterpartyId: companyB, kind: 'COUNTERPARTY' });
    expect(a.context.evidenceRef).not.toEqual(b.context.evidenceRef);
    // Losing B ends B's proof without falling back to A, and leaves A untouched.
    state.grants = [grantA, { ...grantB, revision: 2, state: 'REVOKED' }];
    expect(yield* verify(tokenB)).toEqual(denied);
    expect((yield* verify(tokenA)).outcome).toBe('ADMITTED');
    // A B2B proof opens only on B2B.
    expect(yield* verify(tokenA, { ...requested, channel: 'B2C', discoveryProof: tokenA })).toEqual(denied);
    return yield* Effect.void;
  }).pipe(withStandInDatabaseClock),
);
