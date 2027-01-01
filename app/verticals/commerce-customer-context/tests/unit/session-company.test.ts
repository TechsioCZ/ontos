import { ActionRuntime, scopedRoutineInvokerFromTransaction, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { AccessPortalProjection } from '@app/core-runtime/access/portal';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { PrincipalEligibility } from '../../../../packages/core-runtime/src/index.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import {
  CommerceSessionCompany,
  commerceSessionCompanyLive,
  grantedCompany,
} from '../../api/portal-auth/session/session-company.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/access-port.ts';
import { EnrollmentResourceIdSchema } from '../../shared/enrollment-contracts.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';
import { CommercePortalAuthVerifiedAddressService } from '../../src/portal-auth/persistence/portal-auth-verified-address.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const counterpartyId = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const customerPrincipalId = '44444444-4444-4444-8444-444444444444';
const authBindingId = '55555555-5555-4555-8555-555555555555';
const revision = 'c'.repeat(64);
const ref = (moduleId: string, name: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${name}`,
  tenantId,
});

const counterparty = {
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  },
  permissions: ['counterparty.profile.read'],
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId,
  },
  state: 'ACTIVE',
} as const;
const available = { _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE', counterparties: [counterparty] } as const;

it('takes exactly one ACTIVE company with the price permission, and no other for an unclear one', () => {
  expect(grantedCompany(available)).toEqual({ counterparty, state: 'COMPANY' });
  expect(grantedCompany({ ...available, counterparties: [] })).toEqual({ state: 'NONE' });
  expect(
    grantedCompany({
      ...available,
      counterparties: [{ ...counterparty, permissions: ['counterparty.history.read_own'] }],
    }),
  ).toEqual({ state: 'NONE' });
  for (const unusable of [
    { ...available, counterparties: [counterparty, counterparty] },
    { ...available, counterparties: [{ ...counterparty, state: 'SUSPENDED' as const }] },
    { _tag: 'COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED' as const },
  ]) {
    expect(grantedCompany(unusable)).toEqual({ state: 'UNUSABLE' });
  }
});

const sessionRef = (name: string) => `better-auth-session:ontos.commerce.portal.better-auth.v1:${name}`;
const principal = (authMethod: 'api_key' | 'session', authContextRef: string) =>
  trustVerifiedGatewayPrincipalContext(
    Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId,
      authContextRef,
      authenticationNamespaceId:
        authMethod === 'session' ? 'ontos.commerce.portal.better-auth.v1' : 'ontos.staff.better-auth.v1',
      authMethod,
      legalEntityId,
      principalId: customerPrincipalId,
      tenantId,
    }),
    revision,
    { assertion: Redacted.make('verified-assertion'), audience: 'commerce-customer-context' },
  );
const scopeOf = (session: string) => ({
  authority: {
    authBindingId,
    partyId: EnrollmentResourceIdSchema.make('66666666-6666-4666-8666-666666666666'),
    principal: principal('session', sessionRef(session)),
    principalId: customerPrincipalId,
    profileId: '77777777-7777-4777-8777-777777777777',
  },
  legalEntityId,
  providerSubjectId: 'portal-user-1',
  sessionRef: sessionRef(session),
  tenantId,
  workloadPrincipal: principal('api_key', 'storefront-key'),
});

const company = {
  _tag: 'STOREFRONT_COMPANY',
  companyId: '12345678',
  counterpartyRef: counterparty.counterpartyRef,
  name: 'Testovací firma s.r.o.',
  partyRef: ref('party.registry', 'party', '88888888-8888-4888-8888-888888888888'),
};
const unmatched = (reason: 'NONE' | 'SEVERAL') => ({ _tag: 'NO_STOREFRONT_COMPANY', reason });

const asksByEmail = Schema.is(Schema.Struct({ verifiedEmail: Schema.NonEmptyString }));

interface World {
  readonly byCounterparty?: object;
  /** What Party answers to the verified e-mail. */
  readonly byEmail: object;
  readonly claim?: 'COMPANY_HELD' | 'GRANTED' | 'REVOKED_BEFORE' | 'UNAVAILABLE';
  readonly verifiedEmail?: Option.Option<Redacted.Redacted>;
}

/** The live service over a scripted owner database, Party and claim Action; the grants change only by that Action. */
const inWorld = Effect.fnUntraced(function* inWorld(world: World) {
  yield* claimHostedModuleCredentials(['commerce-customer-context']).pipe(
    Effect.flatMap((receiver) =>
      receiver.accept({ credentials: { 'commerce-customer-context': Redacted.make('module-key') }, schemaVersion: 1 }),
    ),
    Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
  );
  let granted = false;
  const claims: unknown[] = [];
  const asked: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith('/gateway-context')) {
      return Response.json({
        apiBaseUrl: '/party-registry-api',
        compositionRevision: revision,
        expiresAt: 4_102_444_800,
        token: 'delegated',
      });
    }
    const question: unknown = await request.json();
    asked.push(question);
    return Response.json(asksByEmail(question) ? world.byEmail : (world.byCounterparty ?? company));
  };
  const services = yield* Layer.build(
    Layer.mergeAll(
      commerceSessionCompanyLive,
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
        }),
      ),
      Layer.mock(CommerceEnrollmentOwnerTransactionRunner, {
        run: (_scope, body) =>
          body(
            scopedRoutineInvokerFromTransaction(
              () =>
                Effect.succeed([
                  {
                    outcome: 'PRINCIPAL_COUNTERPARTIES_AVAILABLE',
                    payload: {
                      counterparties: granted
                        ? [{ counterpartyId, permissions: counterparty.permissions, profileId, state: 'ACTIVE' }]
                        : [],
                    },
                  },
                ]),
              { legalEntityId, tenantId },
            ),
          ),
      }),
      Layer.mock(CommercePortalAuthVerifiedAddressService, {
        ofSession: () => Effect.succeed(world.verifiedEmail ?? Option.some(Redacted.make('Nakup@Firma.test'))),
      }),
      Layer.mock(ActionRuntime, {
        runAction: (input) => {
          claims.push(input.payload);
          const outcome = world.claim ?? 'GRANTED';
          if (outcome === 'UNAVAILABLE') {
            return Effect.die('the claim Action was lost');
          }
          granted = outcome === 'GRANTED';
          return Schema.decodeUnknownEffect(input.registration.descriptor.resultSchema)({ outcome }).pipe(Effect.orDie);
        },
      }),
      // The claim Action's own services; the scripted runtime never reaches them.
      Layer.mock(AccessPortalProjection, {}),
      Layer.mock(CounterpartyInvitationProofSealer, {}),
      Layer.mock(PrincipalEligibility, {}),
      Layer.succeed(FetchHttpClient.Fetch, fetch),
      NodeCrypto.layer,
      commercePortalAuthPlatformCryptoLive,
    ),
  );
  const companyOf = (session: string) =>
    CommerceSessionCompany.pipe(
      Effect.flatMap((companies) => companies.of(scopeOf(session))),
      Effect.provideContext(services),
    );
  return { asked, claims, companyOf };
});

it.live('gives the account of the one company with its verified e-mail that company, asking once', () =>
  Effect.gen(function* claimed() {
    const { asked, claims, companyOf } = yield* inWorld({ byEmail: company });
    const [first, joined] = yield* Effect.all([companyOf('one'), companyOf('one')], { concurrency: 2 });
    expect(first).toEqual({
      company: {
        companyId: '12345678',
        counterpartyRef: counterparty.counterpartyRef,
        name: company.name,
        partyRef: company.partyRef,
        permissions: counterparty.permissions,
        profileRef: counterparty.profileRef,
      },
      state: 'COMPANY',
    });
    expect(joined).toEqual(first);
    expect(claims).toMatchObject([
      {
        counterpartyRef: counterparty.counterpartyRef,
        session: { customerPrincipalId, providerSubjectId: 'portal-user-1' },
      },
    ]);
    // The e-mail goes to Party alone, never into the Action.
    expect(asked).toEqual([{ verifiedEmail: 'Nakup@Firma.test' }, { counterpartyRef: counterparty.counterpartyRef }]);
    expect(JSON.stringify(claims).toLowerCase()).not.toContain('firma.test');
  }).pipe(Effect.scoped),
);

it.live('keeps a customer retail without one matching company, a verified e-mail or an untouched grant', () =>
  Effect.gen(function* unclaimed() {
    for (const [world, claims] of [
      [{ byEmail: unmatched('NONE') }, 0],
      [{ byEmail: unmatched('SEVERAL') }, 0],
      [{ byEmail: company, verifiedEmail: Option.none() }, 0],
      [{ byEmail: company, claim: 'REVOKED_BEFORE' }, 1],
    ] as const satisfies readonly (readonly [World, number])[]) {
      const tried = yield* inWorld(world);
      expect(yield* tried.companyOf('one')).toEqual({ state: 'NONE' });
      expect(yield* tried.companyOf('one')).toEqual({ state: 'NONE' });
      expect(tried.claims).toHaveLength(claims);
      // The next sign-in asks again.
      yield* tried.companyOf('two');
      expect(tried.claims).toHaveLength(claims * 2);
    }
  }).pipe(Effect.scoped),
);

it.live('never fails the session over a failed claim, and prices nobody as a company Party no longer holds', () =>
  Effect.gen(function* failures() {
    const broken = yield* inWorld({ byEmail: company, claim: 'UNAVAILABLE' });
    expect(yield* broken.companyOf('one')).toEqual({ state: 'NONE' });
    const gone = yield* inWorld({ byCounterparty: unmatched('NONE'), byEmail: company });
    expect(yield* gone.companyOf('one')).toEqual({ state: 'UNUSABLE' });
  }).pipe(Effect.scoped),
);
