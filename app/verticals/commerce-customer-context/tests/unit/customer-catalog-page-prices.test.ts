import {
  ActionRuntime,
  PrincipalEligibility,
  scopedRoutineInvokerFromTransaction,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { AccessPortalProjection } from '@app/core-runtime/access/portal';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  CATALOG_PAGE_PRICES_USE_HEADER,
  CatalogPagePricesPageSchema,
} from '@app/pricing-contracts/catalog-page-prices';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/access-port.ts';
import { CommercePortalAuthVerifiedAddressService } from '../../src/portal-auth/persistence/portal-auth-verified-address.ts';
import { EnrollmentResourceIdSchema } from '../../shared/enrollment-contracts.ts';
import { readCustomerOwnCatalogPagePrices } from '../../api/portal-auth/session/customer-catalog-page-prices.ts';
import { CommerceSessionCompany } from '../../api/portal-auth/session/session-company.ts';
import type { SessionCompany } from '../../api/portal-auth/session/session-company.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sessionRef = 'better-auth-session:ontos.commerce.portal.better-auth.v1:session-1';
const revision = 'c'.repeat(64);
const verified = (authMethod: 'api_key' | 'session', authContextRef: string, authenticationNamespaceId: string) =>
  trustVerifiedGatewayPrincipalContext(
    Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: '33333333-3333-4333-8333-333333333333',
      authContextRef,
      authenticationNamespaceId,
      authMethod,
      legalEntityId,
      principalId: '44444444-4444-4444-8444-444444444444',
      tenantId,
    }),
    revision,
    { assertion: Redacted.make('verified-assertion'), audience: 'commerce-customer-context' },
  );
const principal = verified('session', sessionRef, 'ontos.commerce.portal.better-auth.v1');
const scope = {
  authority: {
    authBindingId: '33333333-3333-4333-8333-333333333333',
    partyId: EnrollmentResourceIdSchema.make('party-1'),
    principal,
    principalId: principal.principalId,
    profileId: '66666666-6666-4666-8666-666666666666',
  },
  legalEntityId,
  providerSubjectId: 'portal-user-1',
  sessionRef,
  tenantId,
  workloadPrincipal: verified('api_key', 'storefront-key', 'ontos.staff.better-auth.v1'),
};
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const item = {
  catalogSelection: {
    productRef: catalogRef('commerce.catalog.product', '22222222-2222-4222-8222-222222222222'),
    variantRef: catalogRef('commerce.catalog.variant', '33333333-3333-4333-8333-333333333331'),
  },
  unitBasis: {
    quantity: '1',
    unitRef: catalogRef('commerce.catalog.product-unit', '44444444-4444-4444-8444-444444444441'),
  },
};
const page = Schema.decodeUnknownSync(CatalogPagePricesPageSchema)({
  channelId: 'B2C',
  currencyCode: 'CZK',
  items: [item],
  marketId: 'cz',
});
const priced = {
  _tag: 'CATALOG_PAGE_PRICED',
  effectiveAt: '2026-11-21T09:00:00.000Z',
  prices: [{ _tag: 'NO_APPLICABLE_PRICE', ...item, retryable: false }],
};

/** A transaction that answers the one routine of the read with these rows, decoded as Core decodes them. */
const transactionOver = (rows: readonly object[]) =>
  scopedRoutineInvokerFromTransaction(() => Effect.succeed(rows), { legalEntityId, tenantId });

/** The portal's read over a scripted Shell, Pricing and discount; `priced` is done once Pricing was asked. */
const makeRead = Effect.fnUntraced(function* makeRead() {
  yield* claimHostedModuleCredentials(['commerce-customer-context']).pipe(
    Effect.flatMap((receiver) =>
      receiver.accept({
        credentials: { 'commerce-customer-context': Redacted.make('module-key') },
        schemaVersion: 1,
      }),
    ),
    Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
  );
  const asked: Request[] = [];
  const answered = Promise.withResolvers<boolean>();
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith('/gateway-context')) {
      return Promise.resolve(
        Response.json({
          apiBaseUrl: '/pricing-api',
          compositionRevision: revision,
          expiresAt: 4_102_444_800,
          token: 'delegated',
        }),
      );
    }
    asked.push(request);
    answered.resolve(true);
    return Promise.resolve(Response.json(priced));
  };
  const read = (
    discount: Effect.Effect<readonly object[]>,
    use: Option.Option<'amounts'> = Option.none(),
    company?: SessionCompany,
  ) =>
    Layer.build(
      Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
          }),
        ),
        Layer.mock(CommerceEnrollmentOwnerTransactionRunner, {
          run: (_scope, body) => discount.pipe(Effect.flatMap((rows) => body(transactionOver(rows)))),
        }),
        Layer.mock(CommerceSessionCompany, { of: () => Effect.succeed(company ?? { state: 'NONE' }) }),
        // What the real answer may need; the scripted one needs none of it.
        Layer.mock(AccessPortalProjection, {}),
        Layer.mock(ActionRuntime, {}),
        Layer.mock(CommercePortalAuthVerifiedAddressService, {}),
        Layer.mock(CounterpartyInvitationProofSealer, {}),
        Layer.mock(PrincipalEligibility, {}),
        commercePortalAuthPlatformCryptoLive,
        Layer.succeed(FetchHttpClient.Fetch, fetch),
        NodeCrypto.layer,
      ),
    ).pipe(
      Effect.flatMap((services) =>
        readCustomerOwnCatalogPagePrices(scope, page, use).pipe(Effect.provideContext(services)),
      ),
      Effect.scoped,
    );
  return { answered: answered.promise, asked, read };
});
const discountOf = (bps: number) => Effect.succeed([{ dealer_discount_bps: bps }]);

it.live('tells Pricing beside an unchanged question what the page is used for, and only when that was stated', () =>
  Effect.gen(function* statedUse() {
    const { asked, read } = yield* makeRead();
    const whole = yield* read(discountOf(1250));
    const amounts = yield* read(discountOf(1250), Option.some('amounts'));
    expect(amounts).toEqual(whole);
    expect(whole).toMatchObject({ dealerDiscountBps: 1250, prices: priced.prices });
    expect(asked.map(({ headers }) => headers.get(CATALOG_PAGE_PRICES_USE_HEADER))).toEqual([null, 'amounts']);
    const bodies = yield* Effect.promise(() => Promise.all(asked.map((request) => request.text())));
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).not.toContain('amounts');
  }),
);

it.live('releases no price without the discount: it waits for a late one and refuses a missing one', () =>
  Effect.gen(function* discountFirst() {
    const { answered, asked, read } = yield* makeRead();
    const late = yield* Deferred.make<readonly { readonly dealer_discount_bps: number }[]>();
    const waiting = yield* read(Deferred.await(late), Option.some('amounts')).pipe(Effect.forkScoped);
    yield* Effect.promise(() => answered);
    yield* Effect.sleep('20 millis');
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(late, [{ dealer_discount_bps: 1250 }]);
    expect(yield* Fiber.join(waiting)).toMatchObject({ dealerDiscountBps: 1250, prices: priced.prices });

    for (const rows of [[], [{ dealer_discount_bps: 1250 }, { dealer_discount_bps: 0 }]]) {
      expect(yield* read(Effect.succeed(rows), Option.some('amounts')).pipe(Effect.flip)).toMatchObject({
        code: 'read_handler_unavailable',
      });
    }
    expect(yield* read(discountOf(1250), Option.some('amounts'))).toMatchObject({ dealerDiscountBps: 1250 });
    // Every attempt asked Pricing once.
    expect(asked).toHaveLength(4);
  }).pipe(Effect.scoped),
);

const party = (kind: 'counterparty' | 'party', resourceId: string) => ({
  moduleId: 'party.registry' as const,
  resourceId,
  resourceType: `party.registry.${kind}` as const,
  tenantId,
});
const counterpartyRef = { ...party('counterparty', '55555555-5555-4555-8555-555555555555') } as const;
const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: '77777777-7777-4777-8777-777777777777',
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
  tenantId,
} as const;

it.live(
  'prices the ordinary shop page for the company of the session, and as retail while that company is unusable',
  () =>
    Effect.gen(function* companyPrices() {
      const { asked, read } = yield* makeRead();
      const company: SessionCompany = {
        company: {
          counterpartyRef: { ...counterpartyRef, resourceType: 'party.registry.counterparty' },
          name: 'Testovací firma s.r.o.',
          partyRef: { ...party('party', '88888888-8888-4888-8888-888888888888'), resourceType: 'party.registry.party' },
          permissions: ['counterparty.profile.read'],
          profileRef,
        },
        state: 'COMPANY',
      };
      expect(yield* read(discountOf(4500), Option.none(), company)).toMatchObject({ dealerDiscountBps: 4500 });
      expect(
        yield* Effect.promise(() => asked[0]?.json() ?? Promise.reject(new Error('Pricing was not asked'))),
      ).toMatchObject({
        channelId: 'B2C',
        customer: {
          authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
          profile: { ...profileRef, kind: 'COUNTERPARTY' },
        },
        marketId: 'cz',
      });
      expect(yield* read(discountOf(0), Option.none(), { state: 'UNUSABLE' })).toMatchObject({ prices: priced.prices });
      expect(
        yield* Effect.promise(() => asked[1]?.json() ?? Promise.reject(new Error('Pricing was not asked'))),
      ).toMatchObject({
        customer: {
          authorizationSubject: { kind: 'RETAIL' },
          profile: { kind: 'RETAIL', resourceId: scope.authority.profileId },
        },
      });
    }),
);
