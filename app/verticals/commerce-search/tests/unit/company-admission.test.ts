import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { CounterpartyStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { ReadPermissionDenied, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustStorefrontSearchReadPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CallForbiddenSchema, CallUnavailableSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ExecutionStandInAnswers } from '@app/core-runtime/testing/sdk';
import { STOREFRONT_SEARCH_READ_TTL_SECONDS } from '@app/shared-contracts';
import { DateTime, Effect, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { QueryUnavailable } from '../../src/query/outcome.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { admitStorefrontCompany } from '../../src/services/company-admission.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const epoch = 1_800_000_000_000;
const at = (offset: number) => DateTime.makeUnsafe(epoch + offset);
const id = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const otherTenantId = id(2);
const sellingLegalEntityId = id(3);
const storefrontAppId = 'wholesale';
const storefrontApplicationId = id(4);
const companyA = id(40);
const companyB = id(41);
const marketId = id(6);
const otherMarketId = id(7);
const languageTag = 'cs-CZ';
const discoveryProof = `ccc:discovery:v1:${'a'.repeat(16)}.${'b'.repeat(32)}`;

const client = {
  authBindingId: id(8),
  authContextRef: 'unit:wholesale',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: id(9),
  legalEntityId: sellingLegalEntityId,
  principalId: id(10),
  tenantId,
  trustedStorefrontId: storefrontAppId,
  trustedStorefrontResourceId: storefrontApplicationId,
} as const satisfies OperationalScope;
const relayed = (subject: OperationalScope, appId = 'commerce-storefront-api') =>
  trustVerifiedGatewayPrincipalContext(subject, 'a'.repeat(64), undefined, {
    appId,
    buildMarker: 'company-admission-test',
    principalId: id(11),
  });
const trusted = relayed(client);

/** Customer Context's ADMITTED answer for a buyer of `counterpartyId`, with any field of its context changed. */
const admission = (overrides: Partial<typeof CounterpartyStorefrontDiscoveryContextSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(signedInStorefrontDiscoveryContextOperation.response)({
    context: {
      channel: 'B2B',
      evaluatedAt: DateTime.formatIso(at(-30)),
      evidenceRef: `v1:${'c'.repeat(64)}`,
      languageTag,
      marketId,
      materialBasis: {
        basisKey: `v1:${'d'.repeat(64)}`,
        interval: {},
        revisions: {
          marketAssociationId: 'association-1',
          marketAssociationRevision: 1,
          marketDefinitionRevisionId: 'definition-1',
          registryOwnerRevision: 'registry-1',
        },
        storefrontApplicationId,
        tuple: { channel: 'B2B', languageTag, marketId, sellingLegalEntityId, storefrontAppId, tenantId },
      },
      nextApplicabilityBoundary: DateTime.formatIso(at(500)),
      principalId: id(20),
      sellingLegalEntityId,
      storefrontAppId,
      storefrontApplicationId,
      subject: { counterpartyId: companyA, kind: 'COUNTERPARTY', profileId: id(21) },
      tenantId,
      ...overrides,
    },
    outcome: 'ADMITTED',
  });

/** A Retail shopper's admission: Customer Context admitted someone, but not a buyer acting for a company. */
const retailAdmission = Schema.decodeUnknownSync(signedInStorefrontDiscoveryContextOperation.response)({
  context: {
    channel: 'B2C',
    evaluatedAt: DateTime.formatIso(at(-30)),
    evidenceRef: `v1:${'c'.repeat(64)}`,
    languageTag,
    marketId,
    nextApplicabilityBoundary: DateTime.formatIso(at(500)),
    principalId: id(20),
    retailProfileId: id(22),
    sellingLegalEntityId,
    storefrontAppId,
    storefrontApplicationId,
    subject: { bindingId: id(23), kind: 'RETAIL', profileId: id(22) },
    tenantId,
    visibility: 'PUBLIC',
  },
  outcome: 'ADMITTED',
});

const calls = discoveryQueryCalls('commerce.search.api.storefront-search');
type SignedInAnswer = NonNullable<ExecutionStandInAnswers<typeof calls>['signedIn']>;
const ok =
  (value: typeof retailAdmission): SignedInAnswer =>
  () =>
    Effect.succeed({ _tag: 'Ok', value } as const);

const forbidden: SignedInAnswer = () =>
  Effect.succeed(CallForbiddenSchema.make({ reason: 'The caller is not permitted' }));

const attempt = Effect.fnUntraced(function* attempt(
  options: {
    readonly answer?: SignedInAnswer;
    readonly counterpartyId?: string;
    readonly languageTag?: string;
    readonly scope?: OperationalScope;
  } = {},
) {
  yield* TestClock.setTime(epoch);
  const { call, steps } = makeExecutionStandIn(calls, {
    answers: { signedIn: options.answer ?? ok(admission()) },
    operationAt: at(0),
    services: () => ({}),
  });
  const outcome = yield* Effect.result(
    admitStorefrontCompany(
      options.languageTag ?? languageTag,
      { counterpartyId: options.counterpartyId ?? companyA, discoveryProof, marketId },
      { call, scope: options.scope ?? trusted },
    ),
  );
  return { outcome, steps };
});

const expectDenied = (outcome: Result.Result<unknown, unknown>) =>
  expect(Result.isFailure(outcome) && Schema.is(ReadPermissionDenied)(outcome.failure)).toBe(true);
const expectUnavailable = (outcome: Result.Result<unknown, unknown>) =>
  expect(Result.isFailure(outcome) && Schema.is(QueryUnavailable)(outcome.failure)).toBe(true);

it.effect('admits the buyer for the named company with the relayed storefront, tenant and canonical language', () =>
  Effect.gen(function* admits() {
    const { outcome, steps } = yield* attempt({ languageTag: 'cs-cz' });
    expect(Result.isSuccess(outcome) && outcome.success.counterpartyId).toBe(companyA);
    expect(steps).toEqual([
      {
        input: { channel: 'B2B', discoveryProof, languageTag, marketId, storefrontAppId, tenantId },
        kind: 'call',
        name: 'signedIn',
      },
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses before asking Customer Context without the edge relay, binding, own person or a fresh relay', () =>
  Effect.gen(function* refusedLocally() {
    const { authBindingId: _binding, ...unbound } = client;
    const guestAssertion = trustStorefrontSearchReadPrincipalContext(
      trusted,
      {
        expiresAtEpochSeconds: epoch / 1000 + STOREFRONT_SEARCH_READ_TTL_SECONDS,
        jti: id(30),
      },
      { admit: () => Effect.void, admitted: Effect.succeed(true) },
    );
    for (const scope of [
      client,
      relayed(client, 'commerce-search'),
      relayed(unbound),
      relayed({ ...client, impersonatedByPrincipalId: id(31) }),
      guestAssertion,
    ]) {
      const { outcome, steps } = yield* attempt({ scope });
      expectDenied(outcome);
      expect(steps).toEqual([]);
    }
  }),
);

it.effect('refuses a denial, a forbidden call, a Retail subject or another company; an outage is unavailable', () =>
  Effect.gen(function* refusedByOwner() {
    const denial = yield* Schema.decodeUnknownEffect(signedInStorefrontDiscoveryContextOperation.response)({
      outcome: 'DENIED',
    });
    for (const answer of [
      ok(denial),
      forbidden,
      ok(retailAdmission),
      ok(admission({ subject: { counterpartyId: companyB, kind: 'COUNTERPARTY', profileId: id(21) } })),
    ]) {
      expectDenied((yield* attempt({ answer })).outcome);
    }
    expectUnavailable(
      (yield* attempt({
        answer: () => Effect.succeed(CallUnavailableSchema.make({ reason: 'down', retryable: true })),
      })).outcome,
    );
  }),
);

it.effect('is unavailable for an admission of another tenant, seller, storefront, Market, language or time', () =>
  Effect.gen(function* mismatched() {
    const otherStorefront = { storefrontAppId: 'wholesale-two' };
    for (const overrides of [
      { tenantId: otherTenantId },
      { sellingLegalEntityId: id(12) },
      otherStorefront,
      { storefrontApplicationId: id(13) },
      { marketId: otherMarketId },
      { languageTag: 'en' },
      // Not yet current, and already past its applicability boundary.
      { evaluatedAt: DateTime.formatIso(at(10)) },
      { nextApplicabilityBoundary: DateTime.formatIso(at(0)) },
    ]) {
      expectUnavailable((yield* attempt({ answer: ok(admission(overrides)) })).outcome);
    }
    // The same buyer relayed for a second storefront of the Tenant is not admitted on the first one's answer.
    const secondStorefront = relayed({
      ...client,
      trustedStorefrontId: 'wholesale-two',
      trustedStorefrontResourceId: id(14),
    });
    expectUnavailable((yield* attempt({ scope: secondStorefront })).outcome);
    // A foreign Tenant's relay is never served the first Tenant's admission.
    expectUnavailable((yield* attempt({ scope: relayed({ ...client, tenantId: otherTenantId }) })).outcome);
  }).pipe(withStandInDatabaseClock),
);

it.effect('never admits a company id in any spelling but the canonical lowercase one Search keys indexes by', () =>
  Effect.gen(function* nonCanonical() {
    const upper = companyA.toUpperCase();
    const spelled = admission({ subject: { counterpartyId: upper, kind: 'COUNTERPARTY', profileId: id(21) } });
    expectUnavailable((yield* attempt({ answer: ok(spelled), counterpartyId: upper })).outcome);
  }).pipe(withStandInDatabaseClock),
);
