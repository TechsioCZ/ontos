import { ONTOS_SHELL_CONTRIBUTION_ABI, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import {
  ActiveApplicationCompositionSnapshotSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import {
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '@app/core-runtime/testing/module-contract';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import type { ReadTestOwnerQuery } from '@app/core-runtime/testing/reads';
import {
  CATALOG_PAGE_PRICES_USE_HEADER,
  CatalogPagePricesResponseSchema,
} from '@app/pricing-contracts/catalog-page-prices';
import { PricingInstantSchema } from '@app/pricing-contracts/domain/currency-support';
import { ExactPriceLookupRequestSchema } from '@app/pricing-contracts/domain/exact-price-lookup';
import type { ExactPriceLookupRequest } from '@app/pricing-contracts/domain/exact-price-lookup';
import { PriceRefSchema } from '@app/pricing-contracts/resources/price';
import { DELEGATED_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { catalogPagePricesReadApiLive } from '../../api/catalog-page-prices-read-server.ts';
import { pricingApi } from '../../shared/api.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

/*
 * The mounted page read, from the signed assertion to the SQL text: the real server, Core read runtime, preparation and
 * load. Only the rows, Commerce's answer and the signing Shell are scripted.
 */
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const issuer = 'https://shell.pricing.test';
const portal = 'commerce-customer-context';
const VARIANTS = 500;
const { buildMarker } = ultramodernApiMarker;
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const idOf = (kind: string, index: number) => `${kind.repeat(8)}-3333-4333-8333-${String(index).padStart(12, '0')}`;
const indexOf = (id: string) => Number(id.slice(-12));
const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const unitRef = ref('commerce.catalog', 'commerce.catalog.product-unit', idOf('4', 0));
const priceGroupRef = ref(
  'pricing.price-group-catalog',
  'pricing.price-group-catalog.price-group',
  '55555555-5555-4555-8555-555555555555',
);
const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'storefront-key',
  authenticationNamespaceId: 'ontos.staff.better-auth.v1',
  authMethod: 'api_key',
  legalEntityId,
  principalId: '11111111-2222-4333-8444-555555555555',
  tenantId,
});
const customer = {
  authorizationSubject: { kind: 'RETAIL' },
  profile: {
    kind: 'RETAIL',
    ...ref(
      'commerce.customer-context',
      'commerce.customer-context.retail-customer-profile',
      '66666666-6666-4666-8666-666666666666',
    ),
  },
};
const page = {
  channelId: 'B2C',
  currencyCode: 'CZK',
  items: Array.from({ length: VARIANTS }, (_, index) => ({
    catalogSelection: {
      productRef: ref('commerce.catalog', 'commerce.catalog.product', idOf('2', 0)),
      variantRef: ref('commerce.catalog', 'commerce.catalog.variant', idOf('3', index)),
    },
    unitBasis: { quantity: '1', unitRef },
  })),
  marketId: 'cz',
};

const LookupsSchema = Schema.Array(ExactPriceLookupRequestSchema);
const TierQuestionSchema = Schema.Struct({ effectiveAt: PricingInstantSchema, priceRef: PriceRefSchema });
const TierQuestionsSchema = Schema.Array(TierQuestionSchema);
const AtInstantSchema = Schema.Struct({ effectiveAt: PricingInstantSchema });
/** The group prices every even variant, the no-group key every other one, and nobody every tenth. */
const priceRow = (request: ExactPriceLookupRequest) => {
  const index = indexOf(request.exactKey.catalogSelection.variantRef.resourceId);
  const ofGroup = request.exactKey.priceGroupSelector.kind === 'PRICE_GROUP';
  const evidence = {
    effectiveAt: request.effectiveAt,
    observedAt: request.effectiveAt,
    ownerRevision: 'pricing-current-state:1',
  };
  return index % 10 === 9 || (ofGroup && index % 2 === 1)
    ? { _tag: 'ABSENT', evidence, request }
    : {
        _tag: 'FOUND',
        evidence,
        priceRef: ref('commerce.pricing', 'commerce.pricing.price', idOf(ofGroup ? 'a' : 'b', index)),
        priceRevision: {
          effectiveFrom: '2026-09-01T00:00:00.000Z',
          monetaryAmount: { amount: `${100 + index}.500000000`, currencyCode: 'CZK' },
          monetaryBoundary: 'PRE_TAX',
          revision: 2,
          revisionId: idOf('c', index),
        },
        request,
      };
};
/** An owner-proven Current set without Tiers: known to be empty, unlike an unread one. */
const tierRow = ({ effectiveAt, priceRef }: typeof TierQuestionSchema.Type) => {
  const authority = {
    generation: 1,
    observedAt: effectiveAt,
    ownerRevision: 'pricing-quantity-tier-set:1',
    ownerRootRef: 'pricing-quantity-tier-set-root:1',
    predicateRef: 'pricing-quantity-tier-set-predicate:1',
    verificationRef: 'commerce.pricing.quantity-tier-set-proof:1',
  };
  return {
    authority,
    outcome: 'QUANTITY_TIER_SET_CURRENT',
    tierSet: {
      authority,
      completenessEvidence: {
        observedAt: effectiveAt,
        ownerRevision: authority.ownerRevision,
        scope: { kind: 'EXACT_PREDICATE', predicateRef: authority.predicateRef },
      },
      currentTiers: [],
      factProofs: [],
      priceRef,
    },
  };
};
const currencyRow = (effectiveAt: string) => {
  const supportId = '12121212-1212-4212-8212-121212121212';
  const supportRevisionId = '13131313-1313-4313-8313-131313131313';
  const verificationRef = 'commerce.pricing.currency-support-proof:14141414-1414-4414-8414-141414141414';
  const period = { effectiveFrom: '2026-09-01T00:00:00.000Z', effectiveTo: null };
  const facts = { generation: 1, pricingRevision: 'pricing-currency-support:1', supportedCurrencies: ['CZK'] };
  const current = { ...period, ...facts, supportRevisionId };
  const read = {
    activeRevisionCount: 1,
    current,
    evaluatedAt: effectiveAt,
    observedAt: effectiveAt,
    outcome: 'CURRENCY_SUPPORT_CURRENT',
    schedule: { current, future: [], revisions: [current] },
    scheduleRevision: 1,
    supportId,
  };
  return {
    historical: { ...read, evaluationMode: 'HISTORICAL_AS_OF' },
    proof: {
      ...facts,
      effectiveAt,
      effectivePeriod: period,
      factProofs: [{ factRef: supportId, factRevisionRef: supportRevisionId, verificationRef }],
      observedAt: effectiveAt,
      outcome: 'CURRENCY_SUPPORT_PROOF_ISSUED',
      predicateRef: `commerce.pricing.current-supported-currencies:${tenantId}:${supportId}:${supportRevisionId}:CZK`,
      scheduleRevision: 1,
      supportId,
      supportRevisionId,
      tenantId,
      verificationRef,
    },
    revalidated: { ...read, evaluationMode: 'CURRENT_WITH_REVALIDATION', revalidatedAt: effectiveAt },
  };
};
/** Commerce's live answer: the customer's profile holds the group. */
const assignment = (effectiveAt: string) => {
  const { kind, resourceId } = customer.profile;
  const predicateRef = `commerce.customer-context.customer-price-group.current-set:v1:${[tenantId, kind, resourceId, effectiveAt].map(encodeURIComponent).join(':')}`;
  const owned = { generation: 'group:1', ownerRevision: 'group:1', predicateRef };
  return {
    completenessEvidence: {
      observedAt: effectiveAt,
      ownerRevision: owned.ownerRevision,
      scope: { kind: 'EXACT_PREDICATE', predicateRef },
    },
    currentnessEvidence: {
      ...owned,
      evaluatedAt: effectiveAt,
      observedAt: effectiveAt,
      revalidatedAt: effectiveAt,
      verificationMode: 'OWNER_CURRENT_SET_REVALIDATED',
    },
    effectiveAt,
    generation: owned.generation,
    observedAt: effectiveAt,
    profile: customer.profile,
    resolution: {
      _tag: 'ASSIGNED',
      assignmentRef: ref(
        'commerce.customer-context',
        'commerce.customer-context.customer-price-group-assignment',
        '88888888-8888-4888-8888-888888888888',
      ),
      assignmentRevision: 1,
      compatibility: {
        catalogRevision: 1,
        definitionEffectivePeriod: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null },
        definitionRevisionId: '77777777-7777-4777-8777-777777777777',
        definitionRevisionNumber: 1,
        meaningFingerprint: 'a'.repeat(64),
        priceGroupRef,
        requiredContract: { contractId: 'commerce.customer-price-group-assignment.v1', version: 1 },
        trustedOperationAt: effectiveAt,
        verifiedAt: effectiveAt,
      },
      effectiveFrom: '2026-11-01T00:00:00.000Z',
      effectiveTo: null,
      priceGroupRef,
    },
    verificationReceipt: {
      ...owned,
      issuedAt: effectiveAt,
      ownerModuleId: 'commerce.customer-context',
      verificationRef: 'group:1',
    },
  };
};

const StatementSchema = Schema.Literals(['currency', 'group prices', 'no-group prices', 'tiers']);
type Statement = typeof StatementSchema.Type;
/** The statements of the page under way, and the one of them that fails. */
interface Script {
  failing: Statement | null;
  statements: Statement[];
}
const isJsonParameter = Schema.is(Schema.Struct({ value: Schema.Unknown }));
/** The JSON input of a page routine, as the driver receives it. */
const inputOf = <Input>(schema: Schema.ConstraintDecoder<Input>, { params }: ReadTestOwnerQuery) =>
  Schema.decodeUnknownSync(schema)(params.flatMap((param) => (isJsonParameter(param) ? [param.value] : []))[0]);

const makeServer = Effect.fnUntraced(function* makeServer() {
  // The mounted server judges the assertion on the real clock, so the test's own clock stands on it too.
  const now = yield* TestClock.withLive(DateTime.now);
  yield* now.pipe(DateTime.toEpochMillis, TestClock.setTime);
  yield* claimHostedModuleCredentials(['pricing']).pipe(
    Effect.flatMap((receiver) =>
      receiver.accept({ credentials: { pricing: Redacted.make('module-key') }, schemaVersion: 1 }),
    ),
    Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
  );
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: [
      makeModuleContractFixture({ appId: 'pricing', buildMarker, moduleId: 'commerce.pricing' }),
      makeModuleContractFixture({ appId: portal, buildMarker, moduleId: 'commerce.customer-context' }),
      makeModuleContractFixture({
        appId: 'commerce-storefront-api',
        buildMarker,
        moduleId: 'commerce.storefront-api',
      }),
    ],
    publishedShellRuntime: {
      document: json({
        contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
        coreCapabilities: [],
        deployment: { appId: 'shell-super-app', buildMarker: 'pricing-test-shell' },
        schemaVersion: '2',
      }),
      receiverDeployment: { appId: 'shell-super-app', buildMarker: 'pricing-test-shell' },
    },
    validityMs: 300_000,
  });
  const { revision } = snapshot.composition;
  const script: Script = { failing: null, statements: [] };
  const answer = <Row extends object>(statement: Statement, row: Row) => {
    script.statements.push(statement);
    return script.failing === statement
      ? Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error('the statement failed') }) }))
      : Effect.succeed([row]);
  };
  const executeOwnerQuery = (query: ReadTestOwnerQuery) => {
    const { sql } = query;
    if (sql.includes('catalog_page_currency_proof_v1')) {
      return answer('currency', currencyRow(inputOf(AtInstantSchema, query).effectiveAt));
    }
    if (sql.includes('lookup_exact_current_prices_v1')) {
      const lookups = inputOf(LookupsSchema, query);
      const ofGroup = lookups.every(({ exactKey }) => exactKey.priceGroupSelector.kind === 'PRICE_GROUP');
      return answer(ofGroup ? 'group prices' : 'no-group prices', { payload: lookups.map(priceRow) });
    }
    expect(sql).toContain('read_current_quantity_tier_sets_v1');
    return answer('tiers', { payload: inputOf(TierQuestionsSchema, query).map(tierRow) });
  };
  const crypto = yield* Layer.build(NodeCrypto.layer);
  const harness = yield* makeReadTestHarness({
    access: 'allowed',
    applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    compositionRevision: revision,
    executeOwnerQuery,
    expectedDeployment: ultramodernApiMarker,
    operationTime: DateTime.toDateUtc(now),
    ownerAuthorizationDecision: 'allowed',
    scope: { ...principal, correlationId: 'catalog-page-prices-http' },
  }).pipe(Effect.provideContext(crypto));
  const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
  const jwk = { ...(yield* Effect.promise(() => exportJWK(publicKey))), alg: 'EdDSA', kid: 'pricing', use: 'sig' };
  let issued = 0;
  /** What Shell signs for a call of `appId`, or for the storefront's own. */
  const sign = (appId?: string) => {
    issued += 1;
    const issuedAt = DateTime.toEpochSeconds(now);
    const caller =
      appId === undefined
        ? { ver: 2 }
        : {
            act: { appId, buildMarker, principalId: '99999999-9999-4999-8999-999999999999' },
            ver: DELEGATED_GATEWAY_ASSERTION_VERSION,
          };
    return new SignJWT({ compositionRevision: revision, principal, targetBuildMarker: buildMarker, ...caller })
      .setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid, typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience('pricing')
      .setSubject(principal.principalId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
      .setJti(`60000000-0000-4000-8000-${String(issued).padStart(12, '0')}`)
      .sign(privateKey);
  };
  /** Shell's delegation to Commerce, and Commerce's answer. */
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith('/gateway-context')) {
      return Promise.resolve(
        Response.json({
          apiBaseUrl: '/commerce-customer-context-api',
          compositionRevision: revision,
          expiresAt: DateTime.toEpochSeconds(now) + GATEWAY_ASSERTION_TTL_SECONDS,
          token: 'delegated',
        }),
      );
    }
    return request
      .json()
      .then(Schema.decodeUnknownSync(AtInstantSchema))
      .then(({ effectiveAt }) => Response.json(assignment(effectiveAt)));
  };
  const configuration = Layer.mergeAll(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        ONTOS_GATEWAY_ISSUER: issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: json({ keys: [jwk] }),
        ONTOS_SHELL_GATEWAY_BASE_URL: `${issuer}/shell-super-app-api`,
      }),
    ),
    Layer.succeed(ActiveApplicationCompositionSource, {
      load: Effect.succeed(
        yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(snapshot),
      ),
    }),
  );
  const onlyThisRead = HttpApi.make(pricingApi.identifier).add(pricingApi.groups.catalogPagePrices);
  const web = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        onlyThisRead.pipe(
          HttpApiBuilder.layer,
          Layer.provide(catalogPagePricesReadApiLive),
          Layer.provideMerge(ActionPrincipalVerifierLive.pipe(Layer.provide(configuration))),
          Layer.provideMerge(
            Layer.mergeAll(
              configuration,
              harness.layer,
              HttpServer.layerServices,
              Layer.succeed(FetchHttpClient.Fetch, fetch),
              Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
  const ask = Effect.fnUntraced(function* ask(options: {
    readonly caller?: string;
    readonly customer?: boolean;
    readonly failing?: Statement;
    readonly states?: string;
  }) {
    script.failing = options.failing ?? null;
    script.statements = [];
    const assertion = yield* Effect.promise(() => sign(options.caller));
    const request = new Request('https://pricing.example.test/reads/catalog-page-prices', {
      body: json(options.customer === false ? page : { ...page, customer }),
      headers: {
        authorization: `Bearer ${assertion}`,
        'content-type': 'application/json',
        'x-correlation-id': 'catalog-page-prices-http',
        ...(options.states === undefined ? undefined : { [CATALOG_PAGE_PRICES_USE_HEADER]: options.states }),
      },
      method: 'POST',
    });
    const response = yield* Effect.promise(() => web.handler(request));
    const text = yield* Effect.promise(() => response.text());
    return { statements: script.statements, status: response.status, text };
  });
  return { ask };
});

/** Each variant's amount and Price, or why it has none, in the order answered. */
const amountsOf = (text: string) => {
  const answer = Schema.decodeUnknownSync(Schema.fromJsonString(CatalogPagePricesResponseSchema))(text);
  if (!('prices' in answer)) {
    throw new Error('Expected a priced page');
  }
  return answer.prices.map((price) =>
    'priceRevision' in price
      ? {
          amount: price.priceRevision.monetaryAmount.amount,
          ofGroup: price.priceGroupSelector.kind === 'PRICE_GROUP',
          outcome: price._tag,
          tiers: price.quantityTiers._tag,
          variantId: price.catalogSelection.variantRef.resourceId,
        }
      : { outcome: price._tag, variantId: price.catalogSelection.variantRef.resourceId },
  );
};
const expected = (tiers: string, noGroup = true) =>
  page.items.map(({ catalogSelection: { variantRef } }, index) => {
    const variantId = variantRef.resourceId;
    if (index % 2 === 1 && !noGroup) {
      return { outcome: 'PRICING_INDETERMINATE', variantId };
    }
    return index % 10 === 9
      ? { outcome: 'NO_APPLICABLE_PRICE', variantId }
      : { amount: `${100 + index}.500000000`, ofGroup: index % 2 === 0, outcome: 'PRICE_FOUND', tiers, variantId };
  });
const PRICES: readonly Statement[] = ['currency', 'group prices', 'no-group prices'];
const KNOWN = 'QUANTITY_TIERS_CURRENT';
const UNREAD = 'QUANTITY_TIERS_UNAVAILABLE';

it.effect('the mounted read leaves the Quantity Tiers unread only when the Commerce portal says it drops them', () =>
  Effect.gen(function* statedUse() {
    const { ask } = yield* makeServer();
    const amounts = yield* ask({ caller: portal, states: 'amounts' });
    expect([amounts.status, amounts.statements]).toEqual([200, PRICES]);
    expect(amountsOf(amounts.text)).toEqual(expected(UNREAD));
    for (const stated of [{}, { states: 'everything' }]) {
      const whole = yield* ask({ caller: portal, ...stated });
      expect([whole.status, whole.statements]).toEqual([200, [...PRICES, 'tiers']]);
      expect(amountsOf(whole.text)).toEqual(expected(KNOWN));
    }
    // Nobody else can leave them out: a page without a customer is whole, and no other caller may name one.
    for (const caller of [{}, { caller: 'commerce-storefront-api' }, { caller: portal }]) {
      const guest = yield* ask({ ...caller, customer: false, states: 'amounts' });
      expect([guest.status, guest.statements]).toEqual([200, ['currency', 'no-group prices', 'tiers']]);
    }
    for (const caller of [{}, { caller: 'commerce-storefront-api' }]) {
      const refused = yield* ask({ ...caller, states: 'amounts' });
      expect([refused.status, refused.statements]).toEqual([403, []]);
    }
  }).pipe(Effect.scoped),
);

it.effect('a failed no-group lookup leaves only its own variants undecided, and the next page is whole again', () =>
  Effect.gen(function* partialFailure() {
    const { ask } = yield* makeServer();
    const before = yield* ask({ caller: portal, states: 'amounts' });
    const partial = yield* ask({ caller: portal, failing: 'no-group prices', states: 'amounts' });
    expect([partial.status, partial.statements]).toEqual([200, PRICES]);
    expect(amountsOf(partial.text)).toEqual(expected(UNREAD, false));
    const none = yield* ask({ caller: portal, failing: 'group prices', states: 'amounts' });
    expect([none.status, none.statements]).toEqual([200, ['currency', 'group prices']]);
    expect(new Set(amountsOf(none.text).map(({ outcome }) => outcome))).toEqual(new Set(['PRICING_INDETERMINATE']));
    const after = yield* ask({ caller: portal, states: 'amounts' });
    expect([after.status, after.statements]).toEqual([200, PRICES]);
    expect(amountsOf(after.text)).toEqual(amountsOf(before.text));
  }).pipe(Effect.scoped),
);
