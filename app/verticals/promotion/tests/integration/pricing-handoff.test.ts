import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

import { makeActiveApplicationCompositionService } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import type {
  PricingPromotionSourceBasis,
  PromotionMonetaryBasisMode,
} from '@app/pricing-contracts/domain/promotion-application-set';
import { DELEGATED_GATEWAY_ASSERTION_VERSION, EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { ConfigProvider, Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';

import { expect, it } from 'effect-rstest';

import { makePromotionApiRuntime } from '../../api/index.ts';
import { PromotionEvaluationRequestSchema } from '../../shared/apis/preview-promotions.ts';
import type { PromotionEvaluationRequest } from '../../shared/apis/preview-promotions.ts';
import { CreatePromotionDraftPayloadSchema, SetBasisPolicyPayloadSchema } from '../../shared/resources/promotion.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { executeCreatePromotionDraftWithAuthorization } from '../../src/api/create-promotion-draft-action-client.ts';
import { executeIssuePromotionProofWithAuthorization } from '../../src/api/issue-promotion-proof-action-client.ts';
import { executeProvisionVoucherWithAuthorization } from '../../src/api/provision-voucher-action-client.ts';
import { executePublishPromotionWithAuthorization } from '../../src/api/publish-promotion-action-client.ts';
import { executeSetBasisPolicyWithAuthorization } from '../../src/api/set-basis-policy-action-client.ts';
import { executeSetCartRankingWithAuthorization } from '../../src/api/set-cart-ranking-action-client.ts';
import type { VerifyPromotionProofResponse } from '@app/promotion-contracts/verify-promotion-proof';
import { executeVerifyPromotionProofWithAuthorization } from '@app/promotion-contracts/verify-promotion-proof/client';
import { PromotionEvaluationFailure, promotionSubjectBinding } from '../../src/services/evaluation.service.ts';
import { unownedBasisPartyFacts } from '../../src/services/external-facts.service.ts';
import type { PromotionBasisPartyFactPort } from '../../src/services/external-facts.service.ts';
import { promotionRegistration } from '../../vertical.registration.ts';
import { loadPromotionTestComposition } from '../support/management.fixture.ts';

/*
 * #1808 part A through the PRODUCTION HTTP assembly of Promotion: Shell-shaped Ed25519 assertions (direct and
 * delegated with `act`), durable redemption, the real Core access decision against the real SpiceDB, native
 * PostgreSQL and the actual generated clients.
 *
 * Substituted: the Shell issuing the assertions (signed here with a test key), Pricing as a process (its signed
 * module identity and basis values are sent here) and, where a test says so, the ownerless B2B basis facts.
 */

const ISSUER = 'https://shell.promotion-pricing-handoff.test';
const ORIGIN = 'http://promotion.pricing-handoff.test';
const KEY_ID = 'promotion-pricing-handoff';
const CAPABILITIES = [
  'commerce.promotion.promotion-draft.create',
  'commerce.promotion.promotion.publish',
  'commerce.promotion.cart-ranking.set',
  'commerce.promotion.basis-policy.set',
  'commerce.promotion.voucher.provision',
  'commerce.promotion.promotion-proof.issue',
  'commerce.promotion.verify-promotion-proof.read',
];
const wallClock = DateTime.nowAsDate.pipe(Effect.map(DateTime.fromDateUnsafe));

const serveComposition = Effect.fnUntraced(function* serveComposition(compositionDocument: string) {
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use(() =>
      Effect.succeed(
        HttpServerResponse.text(compositionDocument, {
          contentType: 'application/json',
          headers: { 'cache-control': 'no-store' },
        }),
      ),
    ),
  );
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The composition source must bind one loopback TCP server');
  }
  return `http://127.0.0.1:${server.address.port}/active`;
});

interface AgreementControls {
  available: boolean;
  buyerVatStatus: 'REGISTERED' | 'UNKNOWN';
  evidenceRef: string;
  mode: PromotionMonetaryBasisMode;
  /** Whether a specific agreement applies; without one the tenant basis rules decide. */
  specificAgreement: boolean;
  validForMinutes: number;
}

/** Substitutes only the facts without an owner: a specific B2B agreement for this purchase. */
const agreementSource = () => {
  const controls: AgreementControls = {
    available: true,
    buyerVatStatus: 'UNKNOWN',
    evidenceRef: 'test-agreement-set:1',
    mode: 'NET_TAX_EXCLUSIVE',
    specificAgreement: true,
    validForMinutes: 60,
  };
  const port: PromotionBasisPartyFactPort = {
    load: (purchase, at) =>
      controls.available
        ? promotionSubjectBinding(purchase).pipe(
            Effect.map((subjectRef) => ({
              agreements: controls.specificAgreement
                ? [
                    {
                      agreementId: 'test-agreement',
                      // An agreement keeps its own fixed term; only the observation window rolls.
                      effectivePeriod: { from: DateTime.makeUnsafe('2026-01-01T00:00:00Z') },
                      mode: controls.mode,
                      revision: '1',
                      subjectRef,
                    },
                  ]
                : [],
              agreementsComplete: true,
              buyerVatStatus: controls.buyerVatStatus,
              evidenceRef: controls.evidenceRef,
              observedAt: DateTime.subtract(at, { minutes: 90 }),
              sellerVatStatus: controls.specificAgreement ? ('UNKNOWN' as const) : ('REGISTERED' as const),
              validUntil: DateTime.add(at, { minutes: controls.validForMinutes }),
            })),
          )
        : Effect.fail(
            new PromotionEvaluationFailure({ code: 'UNAVAILABLE', reason: 'Agreement facts deliberately unavailable' }),
          ),
  };
  return { controls, port };
};

interface CredentialOptions {
  readonly caller?: 'pricing' | 'promotion';
  readonly legalEntityId?: string;
  readonly tenant?: Setup['fixture'];
  readonly tenantScope?: boolean;
}

const setup = Effect.fnUntraced(function* setup() {
  const composition = yield* loadPromotionTestComposition();
  const { revision } = composition.snapshot.composition;
  const document = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    composition.snapshot,
  );
  /** One Tenant with two Selling Legal Entities, an active module and a manager holding the capabilities. */
  const newTenant = Effect.fnUntraced(function* newTenant() {
    const created = yield* makeLiveOperationFixture({
      access: 'allowed',
      additionalLegalEntity: 'same-tenant',
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(composition.snapshot)),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: revision,
      expectedDeployment: composition.contract.deployment,
      moduleKeys: [promotionRegistration.moduleId],
      ownerRegistration: promotionRegistration,
      runtimeConnectionString: Redacted.make(composition.connections.runtime.connectionString),
    });
    yield* Effect.addFinalizer(() => created.close().pipe(Effect.orDie));
    const secondary = yield* Effect.fromOption(Option.fromUndefinedOr(created.secondaryLegalEntity));
    yield* grantTestTenantRoleAccess({
      ...(yield* environmentTestAccessTarget),
      holders: [{ capabilityKeys: CAPABILITIES, principalId: created.manager.principalId }],
      legalEntityIds: [created.legalEntityId, secondary.legalEntityId],
      tenantId: created.tenantId,
    });
    return {
      legalEntityId: created.legalEntityId,
      manager: created.manager,
      secondaryLegalEntityId: secondary.legalEntityId,
      tenantId: created.tenantId,
    };
  });
  const fixture = yield* newTenant();

  const keys = generateKeyPairSync('ed25519');
  const spiceDb = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
  const configuration = ConfigProvider.fromUnknown({
    DATABASE_URL: composition.connections.runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: yield* serveComposition(document),
    ONTOS_GATEWAY_ISSUER: ISSUER,
    ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
      keys: [{ ...keys.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid: KEY_ID, use: 'sig' }],
    }),
    SPICEDB_CA_CERT: yield* Effect.fromOption(Option.fromUndefinedOr(spiceDb.caCertificate)),
    SPICEDB_ENDPOINT: spiceDb.endpoint,
    SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
  });
  const mount = (basisFacts: PromotionBasisPartyFactPort) =>
    Effect.acquireRelease(
      Effect.sync(() => makePromotionApiRuntime(configuration, basisFacts).createHandler()),
      (runtime) => Effect.promise(() => runtime.dispose()).pipe(Effect.orDie),
    ).pipe(
      Effect.map((runtime) => {
        const nativeFetch: typeof fetch = async (input, init) => await runtime.handler(new Request(input, init));
        return nativeFetch;
      }),
    );

  // Each scenario finishes well inside one assertion lifetime.
  const now = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000);
  // The Shell binds one stable module principal per calling module; idempotency is scoped to it.
  const modulePrincipalId = randomUUID();
  /** A fresh Shell-shaped assertion; `caller` makes it the delegated form of that composed module. */
  const credential = (options: CredentialOptions = {}) => {
    const tenant = options.tenant ?? fixture;
    const { manager } = tenant;
    const legalEntityId = options.legalEntityId ?? tenant.legalEntityId;
    const principal = {
      authBindingId: manager.authBindingId,
      authContextRef: manager.authContextRef,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: manager.authMethod,
      principalId: manager.principalId,
      tenantId: tenant.tenantId,
    };
    const external = {
      aud: 'promotion',
      compositionRevision: revision,
      exp: now + 300,
      iat: now,
      iss: ISSUER,
      jti: randomUUID(),
      principal: options.tenantScope === true ? principal : { ...principal, legalEntityId },
      sub: manager.principalId,
      targetBuildMarker: ultramodernApiMarker.buildMarker,
      ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
    };
    const module = options.caller === 'pricing' ? composition.pricing : composition.contract;
    const claims =
      options.caller === undefined
        ? external
        : {
            ...external,
            act: {
              appId: module.deployment.appId,
              buildMarker: module.deployment.buildMarker,
              principalId: modulePrincipalId,
            },
            ver: DELEGATED_GATEWAY_ASSERTION_VERSION,
          };
    const content = `${Buffer.from(JSON.stringify({ alg: 'EdDSA', kid: KEY_ID, typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
    return `Bearer ${content}.${sign(null, Buffer.from(content), keys.privateKey).toString('base64url')}`;
  };
  const proofCount = composition.admin
    .execute(
      sql`select count(*)::int as n from promotion.issued_proofs where tenant_id = ${fixture.tenantId}::uuid`,
      'objects',
    )
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ n: Schema.Int })))),
      Effect.map((rows) => rows[0]?.n),
      Effect.orDie,
    );
  const options = () => ({ baseUrl: ORIGIN, compositionRevision: revision, idempotencyKey: randomUUID() });
  return { credential, fixture, mount, newTenant, options, proofCount, revision };
});

type Setup = Effect.Success<ReturnType<typeof setup>>;

const purchaseFor = Effect.fnUntraced(function* purchaseFor(
  world: Setup,
  channelId: 'B2B' | 'B2C',
  voucherChoices: PromotionEvaluationRequest['voucherChoices'],
  occurrenceIds: readonly string[],
) {
  const { tenantId } = world.fixture;
  const ref = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId,
  });
  const guest = { guestEvidenceRef: 'handoff-guest-evidence', guestSessionRef: 'handoff-guest-session', kind: 'GUEST' };
  return yield* Schema.decodeUnknownEffect(PromotionEvaluationRequestSchema)({
    purchase: {
      commercialScope: { channelId, marketId: 'cz', sellingLegalEntityId: world.fixture.legalEntityId },
      currencyCode: 'CZK',
      occurrences: occurrenceIds.map((occurrenceId) => ({
        occurrenceId,
        quantity: { amount: '1', unitRef: ref('commerce.catalog.product-unit', randomUUID()) },
        selection: {
          productRef: ref('commerce.catalog.product', occurrenceId),
          variantRef: ref('commerce.catalog.variant', occurrenceId),
        },
      })),
      purchaseRef: `handoff-purchase:${tenantId}`,
      purchasingContext: {
        accessDecision: { decisionRef: 'handoff-access', decisionRevision: '1' },
        actor: guest,
        commercialSettingsDecision: { decisionRef: 'handoff-settings', decisionRevision: '1' },
        contextRef: 'handoff-context',
        contextRevision: '1',
        currencyResolution: { currencyCode: 'CZK', resolutionRef: 'handoff-currency', resolutionRevision: '1' },
        subject: guest,
      },
      tenantId,
    },
    voucherChoices,
  });
});

const basisFor = Effect.fnUntraced(function* basisFor(
  request: PromotionEvaluationRequest,
  amounts: readonly string[],
  revision = '1',
) {
  const now = yield* wallClock;
  const basis: PricingPromotionSourceBasis = {
    amountBasis: 'NET_TAX_EXCLUSIVE',
    currencyCode: 'CZK',
    lines: request.purchase.occurrences.map(({ occurrenceId }, index) => ({
      amount: amounts[index] ?? '0',
      occurrenceId,
    })),
    observedAt: DateTime.subtract(now, { minutes: 1 }),
    pricingCompositionRef: 'pricing-composition:handoff',
    pricingCompositionRevision: revision,
    purchaseRef: request.purchase.purchaseRef,
    validUntil: DateTime.add(now, { minutes: 30 }),
  };
  return basis;
});

const fixed = (amount: string) => ({ amount, currencyCode: 'CZK', kind: 'FIXED_MONETARY_AMOUNT' });

/** Publishes offers through the real Actions: three product vouchers and two ranked cart offers. */
const publishOffers = Effect.fnUntraced(function* publishOffers(world: Setup, fetcher: typeof fetch) {
  const call = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher));
  const from = DateTime.formatIso(DateTime.subtract(yield* wallClock, { minutes: 5 }));
  const eligibility = {
    commercialScopes: [{ channelId: 'B2B', marketId: 'cz', sellingLegalEntityId: world.fixture.legalEntityId }],
  };
  const offer = Effect.fnUntraced(function* offer(benefit: Readonly<Record<string, string>>, kind: 'cart' | 'voucher') {
    const promotionId = randomUUID();
    const payload = yield* Schema.decodeUnknownEffect(CreatePromotionDraftPayloadSchema)({
      meaning: {
        activation: kind === 'voucher' ? 'VOUCHER' : 'AUTOMATIC',
        benefit,
        displayName: `Handoff ${kind}`,
        effectivePeriod: { from },
        eligibility,
        family: kind === 'voucher' ? 'PRODUCT_VOUCHER' : 'AUTOMATIC_CART',
        target: kind === 'voucher' ? 'PURCHASE_DEMAND_OCCURRENCE' : 'MERCHANDISE_CART',
      },
      promotionId,
      reason: 'Handoff acceptance offer',
    });
    yield* call(
      executeCreatePromotionDraftWithAuthorization(payload, world.credential(), randomUUID(), world.options()),
    );
    return promotionId;
  });
  const percent = { kind: 'PERCENTAGE', percentage: '10' };
  const [onA, onB, onC] = [
    yield* offer(percent, 'voucher'),
    yield* offer(fixed('100'), 'voucher'),
    yield* offer(percent, 'voucher'),
  ];
  const [winner, runnerUp] = [yield* offer(fixed('400'), 'cart'), yield* offer(fixed('50'), 'cart')];
  const rank = (order: readonly string[], expectedVersion: number) =>
    call(
      executeSetCartRankingWithAuthorization(
        { expectedVersion, orderedPromotionIds: [...order], reason: 'Handoff priority' },
        world.credential({ tenantScope: true }),
        randomUUID(),
        world.options(),
      ),
    );
  yield* rank([winner, runnerUp], 0);
  yield* Effect.forEach(
    [onA, onB, onC, winner, runnerUp],
    (promotionId) =>
      call(
        executePublishPromotionWithAuthorization(
          { expectedVersion: 1, promotionId, reason: 'Handoff publication' },
          world.credential(),
          randomUUID(),
          world.options(),
        ),
      ),
    { concurrency: 1 },
  );
  const vouchers = yield* Effect.forEach(
    [onA, onB, onC],
    Effect.fnUntraced(function* provision(promotionId: string) {
      const voucherId = randomUUID();
      yield* call(
        executeProvisionVoucherWithAuthorization(
          { code: `HANDOFF-${voucherId}`, promotionId, reason: 'Handoff voucher', voucherId },
          world.credential(),
          randomUUID(),
          world.options(),
        ),
      );
      return voucherId;
    }),
    { concurrency: 1 },
  );
  return { rank, runnerUp, vouchers, winner };
});

const problemOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Struct({
          code: Schema.optionalKey(Schema.String),
          reasonCode: Schema.optionalKey(Schema.String),
          status: Schema.Int,
        }),
      ),
    ),
  );

/** The read also answers "no offer" to a request without a handle; a replay must answer the set. */
const currentSet = <E, R>(answer: Effect.Effect<VerifyPromotionProofResponse, E, R>) =>
  answer.pipe(
    Effect.flatMap((value) =>
      value.claim === 'CURRENT' ? Effect.succeed(value) : Effect.die('Expected a Current application set'),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), { excludeTestServices: true })(
  'Promotion proof issue and verify for Pricing, through the production assembly',
  (suite) => {
    suite.effect(
      'answers typed unavailable for an installed Promotion without a fact owner and stores no proof',
      () =>
        Effect.scoped(
          Effect.gen(function* ownerless() {
            const world = yield* setup();
            const fetcher = yield* world.mount(unownedBasisPartyFacts);
            const call = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher));
            const issue = Effect.fnUntraced(function* issue(channelId: 'B2B' | 'B2C') {
              const request = yield* purchaseFor(world, channelId, { product: [] }, [randomUUID()]);
              return yield* problemOf(
                call(
                  executeIssuePromotionProofWithAuthorization(
                    {
                      pricingBasis: yield* basisFor(request, ['100']),
                      reason: 'Ownerless facts',
                      request,
                      stage: 'MERCHANDISE',
                    },
                    world.credential({ caller: 'pricing' }),
                    randomUUID(),
                    world.options(),
                  ),
                ),
              );
            });
            // B2C resolves to GROSS, which nobody publishes; B2B has no agreement or buyer VAT owner.
            expect(yield* issue('B2C')).toMatchObject({ code: 'UNAVAILABLE', status: 503 });
            expect(yield* issue('B2B')).toMatchObject({ code: 'UNAVAILABLE', status: 503 });
            expect(yield* world.proofCount).toBe(0);
          }),
        ),
      90_000,
    );

    suite.effect(
      'answers a price question without a handle and stores nothing',
      () =>
        Effect.scoped(
          Effect.gen(function* priceQuestion() {
            const world = yield* setup();
            const ownerless = yield* world.mount(unownedBasisPartyFacts);
            const owned = yield* world.mount(agreementSource().port);
            const ask = Effect.fnUntraced(function* ask(
              fetcher: typeof fetch,
              request: PromotionEvaluationRequest,
              pricingBasis?: PricingPromotionSourceBasis,
            ) {
              return yield* executeVerifyPromotionProofWithAuthorization(
                pricingBasis === undefined ? { request } : { pricingBasis, request },
                world.credential({ caller: 'pricing' }),
                randomUUID(),
                world.options(),
              ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher));
            });
            const retail = yield* purchaseFor(world, 'B2C', { product: [] }, [randomUUID()]);
            const business = yield* purchaseFor(world, 'B2B', { product: [] }, [randomUUID()]);
            const absent = { claim: 'NO_APPLICABLE_OFFER', ownerModuleId: 'commerce.promotion' };
            // No offer exists: neither channel needs a basis fact nobody owns.
            expect(yield* ask(ownerless, retail)).toMatchObject(absent);
            expect(yield* ask(ownerless, business)).toMatchObject(absent);
            yield* publishOffers(world, ownerless);
            // The offers are scoped to B2B, so the retail purchase is still reached by none.
            expect(yield* ask(ownerless, retail)).toMatchObject(absent);
            // A reachable offer needs the basis; without its owner there is no answer, never absence.
            expect(yield* problemOf(ask(ownerless, business))).toMatchObject({
              reasonCode: 'BASIS_MISSING',
              status: 503,
            });

            const basis = yield* basisFor(business, ['1000']);
            const first = yield* currentSet(ask(owned, business, basis));
            const again = yield* currentSet(ask(owned, business, basis));
            expect(first.applicationSet.applications.map(({ appliedBenefit }) => appliedBenefit)).toEqual(['400']);
            expect(again.proofId).toBe(first.proofId);
            expect(again.applicationSet).toEqual(first.applicationSet);
            expect(yield* world.proofCount).toBe(0);
          }),
        ),
      120_000,
    );

    suite.effect(
      'answers a known Voucher rejection as a 422 with its code and a changed or re-ordered choice as another answer',
      () =>
        Effect.scoped(
          Effect.gen(function* voucherChoicesThroughTheOwner() {
            const world = yield* setup();
            const owned = yield* world.mount(agreementSource().port);
            const offers = yield* publishOffers(world, owned);
            const occurrenceIds = [randomUUID(), randomUUID()].toSorted();
            const [a, b] = occurrenceIds;
            const [voucherA, voucherB] = offers.vouchers;
            const ask = Effect.fnUntraced(function* ask(
              request: PromotionEvaluationRequest,
              amounts: readonly string[],
            ) {
              return yield* executeVerifyPromotionProofWithAuthorization(
                { pricingBasis: yield* basisFor(request, amounts), request },
                world.credential({ caller: 'pricing' }),
                randomUUID(),
                world.options(),
              ).pipe(Effect.provideService(FetchHttpClient.Fetch, owned));
            });
            const choiceOf = (first: string | undefined, second: string | undefined) => ({
              product: [
                { occurrenceId: a ?? '', voucherId: first ?? '' },
                { occurrenceId: b ?? '', voucherId: second ?? '' },
              ],
            });
            const amounts = ['500', '2000'];
            const percentOnA = yield* currentSet(
              ask(yield* purchaseFor(world, 'B2B', choiceOf(voucherA, voucherB), occurrenceIds), amounts),
            );
            // Voucher A is a percentage, Voucher B a fixed amount: swapping them changes what each line receives.
            const swapped = yield* currentSet(
              ask(yield* purchaseFor(world, 'B2B', choiceOf(voucherB, voucherA), occurrenceIds), amounts),
            );
            const benefits = (answer: typeof percentOnA) =>
              answer.applicationSet.applications
                .filter(({ layer }) => layer === 'PRODUCT')
                .map(({ appliedBenefit, occurrenceId }) => `${occurrenceId}:${appliedBenefit}`);
            expect(benefits(percentOnA)).not.toEqual(benefits(swapped));
            // A Voucher this Tenant does not know: the code Pricing classifies on is on the problem the owner answers.
            const unknown = yield* problemOf(
              ask(yield* purchaseFor(world, 'B2B', choiceOf(randomUUID(), voucherB), occurrenceIds), amounts),
            );
            expect(unknown).toMatchObject({ reasonCode: 'UNKNOWN_CODE', status: 422 });
          }),
        ),
      120_000,
    );

    suite.effect(
      'issues one attributable application set from Pricing’s basis, replays it and refuses changed material',
      () =>
        Effect.scoped(
          Effect.gen(function* handoff() {
            const world = yield* setup();
            const facts = agreementSource();
            const fetcher = yield* world.mount(facts.port);
            const call = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher));
            const offers = yield* publishOffers(world, fetcher);
            const occurrenceIds = [randomUUID(), randomUUID(), randomUUID()].toSorted();
            const [a, b, c] = occurrenceIds;
            const [voucherA, voucherB, voucherC] = offers.vouchers;
            const request = yield* purchaseFor(
              world,
              'B2B',
              {
                product: [
                  { occurrenceId: a ?? '', voucherId: voucherA ?? '' },
                  { occurrenceId: b ?? '', voucherId: voucherB ?? '' },
                  { occurrenceId: c ?? '', voucherId: voucherC ?? '' },
                ],
              },
              occurrenceIds,
            );
            const amounts = ['1.05', '1000', '-100'];
            const basis = yield* basisFor(request, amounts);
            const issue = (
              pricingBasis: PricingPromotionSourceBasis | undefined,
              caller?: 'pricing' | 'promotion',
              options = world.options(),
            ) => {
              const payload = { reason: 'Handoff issue', request, stage: 'MERCHANDISE' as const };
              return call(
                executeIssuePromotionProofWithAuthorization(
                  pricingBasis === undefined ? payload : { ...payload, pricingBasis },
                  world.credential(caller === undefined ? {} : { caller }),
                  randomUUID(),
                  options,
                ),
              );
            };
            // Only the Pricing module may state Pricing's values, and only Pricing may call for a delegate.
            expect(yield* problemOf(issue(basis))).toMatchObject({ code: 'INVALID_CONTEXT', status: 422 });
            expect(yield* problemOf(issue(basis, 'promotion'))).toMatchObject({ status: 403 });
            expect(yield* problemOf(issue(undefined, 'pricing'))).toMatchObject({ code: 'UNAVAILABLE', status: 503 });
            expect(yield* world.proofCount).toBe(0);

            const transport = world.options();
            const handle = yield* issue(basis, 'pricing', transport);
            // A retry under the same key answers the original handle and issues nothing new.
            expect(yield* issue(basis, 'pricing', transport)).toEqual(handle);
            expect(yield* world.proofCount).toBe(1);
            if (!('proofId' in handle)) {
              return yield* Effect.die('Issue must answer a handle');
            }

            const verify = (input: {
              readonly basis?: PricingPromotionSourceBasis;
              readonly caller?: 'pricing' | 'promotion';
              readonly credential?: string;
              readonly proofId?: string;
              readonly request?: PromotionEvaluationRequest;
              readonly tenantId?: string;
            }) => {
              const payload = {
                handle: {
                  proofId: input.proofId ?? handle.proofId,
                  tenantId: input.tenantId ?? world.fixture.tenantId,
                },
                request: input.request ?? request,
              };
              return currentSet(
                call(
                  executeVerifyPromotionProofWithAuthorization(
                    input.basis === undefined ? payload : { ...payload, pricingBasis: input.basis },
                    input.credential ?? world.credential(input.caller === undefined ? {} : { caller: input.caller }),
                    randomUUID(),
                    world.options(),
                  ),
                ),
              );
            };
            const unchangedLater = yield* basisFor(request, amounts);
            const verified = yield* verify({ basis: unchangedLater, caller: 'pricing' });
            const set = verified.applicationSet;
            expect(verified.proofId).toBe(handle.proofId);
            expect(set.basisMode).toBe('NET_TAX_EXCLUSIVE');
            // Why NET, and why this cart offer won.
            expect(set.basisSource).toEqual({ kind: 'SPECIFIC_AGREEMENT', reference: 'test-agreement', revision: '1' });
            expect(set.cartRanking).toEqual({
              orderedPromotionIds: [offers.winner, offers.runnerUp],
              policyRevision: 1,
            });
            expect(set.completeness).toBe('COMPLETE_MERCHANDISE_MONETARY');
            expect(set.shipping).toBe('UNRESOLVED');
            expect(set.applications.map(({ layer }) => layer)).toEqual(['PRODUCT', 'PRODUCT', 'CART']);
            const [productA, productB, cart] = set.applications;
            expect(productA).toMatchObject({ appliedBenefit: '0.105', occurrenceId: a });
            expect(productA?.voucherRef?.resourceId).toBe(voucherA);
            expect(productB).toMatchObject({ appliedBenefit: '100', occurrenceId: b });
            expect(cart?.promotionRef.resourceId).toBe(offers.winner);
            expect(cart?.appliedBenefit).toBe('400');
            // The negative line keeps its value and receives nothing; its own voucher is a proven non-benefit.
            expect(cart?.allocations.map(({ occurrenceId }) => occurrenceId).toSorted()).toEqual([a, b]);
            expect(set.lines.find(({ occurrenceId }) => occurrenceId === c)).toMatchObject({
              exactRemainingAmount: '-100',
              inputAmount: '-100',
            });
            expect(set.notApplicable).toEqual([
              expect.objectContaining({ layer: 'PRODUCT', occurrenceId: c, reason: 'NO_POSITIVE_ELIGIBLE_BASIS' }),
            ]);

            const again = yield* verify({ basis: unchangedLater, caller: 'pricing' });
            expect(again.proofId).toBe(handle.proofId);
            expect(again.applicationSet).toEqual(set);
            expect(yield* world.proofCount).toBe(1);

            const stale = { reasonCode: 'STALE', status: 409 };
            expect(
              yield* problemOf(verify({ basis: yield* basisFor(request, ['1.05', '999', '-100']), caller: 'pricing' })),
            ).toMatchObject(stale);
            expect(
              yield* problemOf(verify({ basis: yield* basisFor(request, amounts, '2'), caller: 'pricing' })),
            ).toMatchObject(stale);
            // A replay that states no basis stays an unavailability; the issue question's BASIS_MISSING is asserted below.
            expect(yield* problemOf(verify({ caller: 'pricing' }))).toMatchObject({
              reasonCode: 'UNAVAILABLE',
              status: 503,
            });
            expect(yield* problemOf(verify({ basis }))).toMatchObject({ reasonCode: 'INVALID_CONTEXT', status: 422 });
            expect(yield* problemOf(verify({ basis, caller: 'promotion' }))).toMatchObject({ status: 403 });
            const missingOccurrence = { ...basis, lines: basis.lines.slice(0, 2) };
            expect(yield* problemOf(verify({ basis: missingOccurrence, caller: 'pricing' }))).toMatchObject({
              reasonCode: 'UNVERIFIABLE',
              status: 503,
            });
            const otherContext = {
              ...request,
              purchase: {
                ...request.purchase,
                purchasingContext: { ...request.purchase.purchasingContext, contextRevision: '2' },
              },
            };
            expect(yield* problemOf(verify({ basis, caller: 'pricing', request: otherContext }))).toMatchObject({
              reasonCode: 'MISMATCH',
              status: 422,
            });
            // The Voucher choices are part of the purchase the proof answers for: a changed slot is another candidate.
            const swappedChoice = {
              ...request,
              voucherChoices: {
                product: [
                  { occurrenceId: a ?? '', voucherId: voucherB ?? '' },
                  { occurrenceId: b ?? '', voucherId: voucherA ?? '' },
                  { occurrenceId: c ?? '', voucherId: voucherC ?? '' },
                ],
              },
            };
            expect(yield* problemOf(verify({ basis, caller: 'pricing', request: swappedChoice }))).toMatchObject({
              reasonCode: 'MISMATCH',
              status: 422,
            });
            const droppedChoice = {
              ...request,
              voucherChoices: { product: request.voucherChoices.product.slice(0, 2) },
            };
            expect(yield* problemOf(verify({ basis, caller: 'pricing', request: droppedChoice }))).toMatchObject({
              reasonCode: 'MISMATCH',
              status: 422,
            });
            expect(yield* problemOf(verify({ basis, caller: 'pricing', proofId: randomUUID() }))).toMatchObject({
              reasonCode: 'FORGED',
              status: 422,
            });
            facts.controls.evidenceRef = 'test-agreement-set:2';
            expect(yield* problemOf(verify({ basis, caller: 'pricing' }))).toMatchObject(stale);
            facts.controls.evidenceRef = 'test-agreement-set:1';
            facts.controls.available = false;
            expect(yield* problemOf(verify({ basis, caller: 'pricing' }))).toMatchObject({
              reasonCode: 'UNAVAILABLE',
              status: 503,
            });
            facts.controls.available = true;

            // The same evidence reference does not vouch for changed or expired party facts.
            facts.controls.mode = 'GROSS_TAX_INCLUSIVE';
            expect(yield* problemOf(verify({ basis, caller: 'pricing' }))).toMatchObject(stale);
            facts.controls.mode = 'NET_TAX_EXCLUSIVE';
            facts.controls.buyerVatStatus = 'REGISTERED';
            expect(yield* problemOf(verify({ basis, caller: 'pricing' }))).toMatchObject(stale);
            facts.controls.buyerVatStatus = 'UNKNOWN';
            facts.controls.validForMinutes = 5;
            expect(yield* problemOf(verify({ basis, caller: 'pricing' }))).toMatchObject(stale);
            facts.controls.validForMinutes = -1;
            expect(yield* problemOf(verify({ basis, caller: 'pricing' }))).toMatchObject({
              reasonCode: 'UNVERIFIABLE',
              status: 503,
            });
            facts.controls.validForMinutes = 60;
            expect((yield* verify({ basis: unchangedLater, caller: 'pricing' })).proofId).toBe(handle.proofId);

            // A person holding the capability cannot re-verify: they may not state Pricing's basis.
            expect(yield* problemOf(verify({}))).toMatchObject({ reasonCode: 'UNAVAILABLE', status: 503 });

            const mismatch = { reasonCode: 'MISMATCH', status: 422 };
            const otherLegalEntity = world.credential({
              caller: 'pricing',
              legalEntityId: world.fixture.secondaryLegalEntityId,
            });
            expect(yield* problemOf(verify({ basis, credential: otherLegalEntity }))).toMatchObject(mismatch);
            // Another Tenant's caller, even naming its own Selling Legal Entity in the foreign purchase.
            const foreign = yield* world.newTenant();
            const foreignScope = {
              ...request,
              purchase: {
                ...request.purchase,
                commercialScope: { ...request.purchase.commercialScope, sellingLegalEntityId: foreign.legalEntityId },
              },
            };
            const foreignCredential = () => world.credential({ caller: 'pricing', tenant: foreign });
            expect(
              yield* problemOf(verify({ basis, credential: foreignCredential(), request: foreignScope })),
            ).toMatchObject(mismatch);
            // A self-consistent foreign request learns nothing: the victim's proof answers like no proof at all.
            const foreignRequest = yield* purchaseFor(
              { ...world, fixture: foreign },
              'B2B',
              { product: [] },
              occurrenceIds,
            );
            const foreignBasis = yield* basisFor(foreignRequest, amounts);
            const asForeignTenant = (proofId: string) =>
              problemOf(
                verify({
                  basis: foreignBasis,
                  credential: foreignCredential(),
                  proofId,
                  request: foreignRequest,
                  tenantId: foreign.tenantId,
                }),
              );
            const unknownProof = yield* asForeignTenant(randomUUID());
            expect(unknownProof).toMatchObject({ reasonCode: 'FORGED', status: 422 });
            expect(yield* asForeignTenant(handle.proofId)).toEqual(unknownProof);

            // A GROSS agreement has no basis publisher, and Shipping has no Delivery owner.
            facts.controls.mode = 'GROSS_TAX_INCLUSIVE';
            expect(yield* problemOf(issue(basis, 'pricing'))).toMatchObject({ code: 'UNAVAILABLE', status: 503 });
            facts.controls.mode = 'NET_TAX_EXCLUSIVE';
            const shipping = call(
              executeIssuePromotionProofWithAuthorization(
                {
                  merchandiseProofId: handle.proofId,
                  pricingBasis: basis,
                  reason: 'Handoff shipping',
                  request,
                  selectedOffer: {
                    moduleId: 'delivery.offer',
                    resourceId: 'handoff-offer',
                    resourceType: 'delivery.offer',
                    tenantId: world.fixture.tenantId,
                  },
                  stage: 'SHIPPING',
                },
                world.credential({ caller: 'pricing' }),
                randomUUID(),
                world.options(),
              ),
            );
            expect(yield* problemOf(shipping)).toMatchObject({ code: 'UNAVAILABLE', status: 503 });
            expect(yield* world.proofCount).toBe(1);

            // The merchant changes cart priority after issue: the old proof is not Current any more.
            yield* offers.rank([offers.runnerUp, offers.winner], 1);
            expect(yield* problemOf(verify({ basis, caller: 'pricing' }))).toMatchObject(stale);
            return yield* Effect.void;
          }),
        ),
      120_000,
    );

    suite.effect(
      'publishes proven absence as an empty Current set and invalidates it once an offer is published',
      () =>
        Effect.scoped(
          Effect.gen(function* provenAbsence() {
            const world = yield* setup();
            const facts = agreementSource();
            facts.controls.specificAgreement = false;
            facts.controls.buyerVatStatus = 'REGISTERED';
            const fetcher = yield* world.mount(facts.port);
            const call = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher));
            const rules = yield* Schema.decodeUnknownEffect(SetBasisPolicyPayloadSchema)({
              expectedVersion: 0,
              reason: 'Handoff tenant basis rule',
              rules: [
                {
                  buyerVatStatus: 'REGISTERED',
                  effectivePeriod: { from: DateTime.formatIso(DateTime.subtract(yield* wallClock, { minutes: 5 })) },
                  mode: 'NET_TAX_EXCLUSIVE',
                  revision: 'r1',
                  ruleId: 'handoff-rule',
                  sellerVatStatus: 'REGISTERED',
                },
              ],
            });
            yield* call(
              executeSetBasisPolicyWithAuthorization(
                rules,
                world.credential({ tenantScope: true }),
                randomUUID(),
                world.options(),
              ),
            );
            const request = yield* purchaseFor(world, 'B2B', { product: [] }, [randomUUID()]);
            const pricingBasis = yield* basisFor(request, ['100']);
            const handle = yield* call(
              executeIssuePromotionProofWithAuthorization(
                { pricingBasis, reason: 'Proven absence', request, stage: 'MERCHANDISE' },
                world.credential({ caller: 'pricing' }),
                randomUUID(),
                world.options(),
              ),
            );
            if (!('proofId' in handle)) {
              return yield* Effect.die('Issue must answer a handle');
            }
            // Every call carries a fresh one-use assertion.
            const verify = () =>
              currentSet(
                call(
                  executeVerifyPromotionProofWithAuthorization(
                    { handle, pricingBasis, request },
                    world.credential({ caller: 'pricing' }),
                    randomUUID(),
                    world.options(),
                  ),
                ),
              );
            const verified = yield* verify();
            expect(verified.applicationSet).toMatchObject({
              applications: [],
              basisSource: { kind: 'TENANT_RULE', reference: 'handoff-rule', revision: 'r1' },
              cartRanking: { orderedPromotionIds: [], policyRevision: 0 },
              outcome: 'PROVEN_NONE',
            });
            yield* publishOffers(world, fetcher);
            expect(yield* problemOf(verify())).toMatchObject({ reasonCode: 'STALE', status: 409 });
            return yield* Effect.void;
          }),
        ),
      120_000,
    );
  },
);
