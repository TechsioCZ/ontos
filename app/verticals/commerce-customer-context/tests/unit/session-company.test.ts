import { scopedRoutineInvokerFromTransaction, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeCrypto } from '@effect/platform-node';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ConfigProvider, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import {
  CommerceSessionCompany,
  commerceSessionCompanyLive,
  grantedCompany,
} from '../../api/portal-auth/session/session-company.ts';
import { staffImpersonationSessionId } from '../../shared/domain/customer-impersonation.ts';
import { EnrollmentResourceIdSchema } from '../../shared/enrollment-contracts.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const counterpartyId = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const customerPrincipalId = '44444444-4444-4444-8444-444444444444';
const otherPrincipalId = '44444444-4444-4444-8444-444444444445';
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
const principal = (authMethod: 'api_key' | 'session', authContextRef: string, principalId = customerPrincipalId) =>
  trustVerifiedGatewayPrincipalContext(
    Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId,
      authContextRef,
      authenticationNamespaceId:
        authMethod === 'session' ? 'ontos.commerce.portal.better-auth.v1' : 'ontos.staff.better-auth.v1',
      authMethod,
      legalEntityId,
      principalId,
      tenantId,
    }),
    revision,
    { assertion: Redacted.make('verified-assertion'), audience: 'commerce-customer-context' },
  );
const scopeOf = (session: string, principalId = customerPrincipalId) => ({
  authority: {
    authBindingId,
    partyId: EnrollmentResourceIdSchema.make('66666666-6666-4666-8666-666666666666'),
    principal: principal('session', sessionRef(session), principalId),
    principalId,
    profileId: '77777777-7777-4777-8777-777777777777',
  },
  legalEntityId,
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

interface World {
  /** What Party answers for the company; the company itself while absent. */
  readonly byCounterparty?: object;
  /** The account acts for the company. */
  readonly held?: boolean;
}

/** The live service over a scripted owner database and Party. */
const inWorld = Effect.fnUntraced(function* inWorld({ byCounterparty = company, held = false }: World) {
  yield* claimHostedModuleCredentials(['commerce-customer-context']).pipe(
    Effect.flatMap((receiver) =>
      receiver.accept({ credentials: { 'commerce-customer-context': Redacted.make('module-key') }, schemaVersion: 1 }),
    ),
    Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
  );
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
    asked.push(await request.json());
    return Response.json(byCounterparty);
  };
  /** Only `customerPrincipalId` acts for the company. */
  const grantRow = (params: readonly unknown[]) => ({
    outcome: 'PRINCIPAL_COUNTERPARTIES_AVAILABLE',
    payload: {
      counterparties:
        held && params.includes(customerPrincipalId)
          ? [{ counterpartyId, permissions: counterparty.permissions, profileId, state: 'ACTIVE' }]
          : [],
    },
  });
  const dialect = new PgDialect();
  const services = yield* Layer.build(
    Layer.mergeAll(
      commerceSessionCompanyLive.pipe(Layer.provide(commercePortalAuthPlatformCryptoLive)),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
        }),
      ),
      Layer.mock(CommerceEnrollmentOwnerTransactionRunner, {
        run: (_scope, body) =>
          body(
            scopedRoutineInvokerFromTransaction(
              (statement) => Effect.succeed([grantRow(dialect.sqlToQuery(statement).params)]),
              { legalEntityId, tenantId },
            ),
          ),
      }),
      Layer.succeed(FetchHttpClient.Fetch, fetch),
      NodeCrypto.layer,
      commercePortalAuthPlatformCryptoLive,
    ),
  );
  return {
    asked,
    companyOf: (session: string, principalId?: string) =>
      CommerceSessionCompany.pipe(
        Effect.flatMap((companies) => companies.of(scopeOf(session, principalId))),
        Effect.provideContext(services),
      ),
  };
});

const granted = {
  company: {
    companyId: '12345678',
    counterpartyRef: counterparty.counterpartyRef,
    name: company.name,
    partyRef: company.partyRef,
    permissions: counterparty.permissions,
    profileRef: counterparty.profileRef,
  },
  state: 'COMPANY',
};

it.live('names the company the account holds, and asks Party nothing for an account that holds none', () =>
  Effect.gen(function* grants() {
    const holder = yield* inWorld({ held: true });
    expect(yield* holder.companyOf('one')).toEqual(granted);
    expect(holder.asked).toEqual([{ counterpartyRef: counterparty.counterpartyRef }]);
    const retail = yield* inWorld({});
    expect(yield* retail.companyOf('one')).toEqual({ state: 'NONE' });
    expect(retail.asked).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live('answers a staff session with the company of its customer, and an ordinary session next to it with none', () =>
  Effect.gen(function* staffSession() {
    const { companyOf } = yield* inWorld({ held: true });
    const staff = staffImpersonationSessionId('one');
    expect(yield* companyOf(staff)).toEqual(yield* companyOf('own'));
    expect(yield* companyOf(staff)).toEqual(granted);
    expect(yield* companyOf('other', otherPrincipalId)).toEqual({ state: 'NONE' });
  }).pipe(Effect.scoped),
);

it.live('prices nobody as a company Party no longer holds', () =>
  Effect.gen(function* goneCompany() {
    const gone = yield* inWorld({ byCounterparty: { _tag: 'NO_STOREFRONT_COMPANY' }, held: true });
    expect(yield* gone.companyOf('one')).toEqual({ state: 'UNUSABLE' });
  }).pipe(Effect.scoped),
);
