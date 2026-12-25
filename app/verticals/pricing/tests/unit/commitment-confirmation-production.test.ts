import { NodeCrypto } from '@effect/platform-node';
import {
  OperationContextUnavailable,
  TrustedPrincipalContextSchema,
  defineOntosModuleManifest,
  defineVerticalRuntimeRegistration,
  defineRead,
  defineTenantModuleEntrypoint,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { ConfigProvider, DateTime, Effect, Layer, Match, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import {
  pricingCommitmentOwnerProof,
  PricingOwnerProofUnavailable,
} from '../../src/integrations/commitment-confirmation-owner-proof.ts';
import {
  commitmentConfirmationProductionForScope,
  pricingCommitmentAlgorithmFactoriesLive,
  verifyRetainedQuotationValidity,
} from '../../src/integrations/commitment-confirmation-production.ts';
import { PricingFinalizationAuthorityUnavailable } from '../../src/integrations/order-finalization-owner-gateways.ts';
import {
  makePricingQuotationRevalidationService,
  PricingQuotationRevalidationFactory,
} from '../../src/services/quotation-revalidation.service.ts';
import { PricingQuotationBackedConfirmationIssuanceFactory } from '../../src/services/quotation-backed-confirmation-issuance.service.ts';
import {
  issue788IssuedAt,
  issue788ExpiresAt,
  makeIssue788Binding,
  makeIssue788CommercialTotal,
  makeIssue788Quotation,
} from './support/issue-788-confirmation.fixture.ts';
import { makeOwnerTransport, ownerBearer, ownerTransportConfiguration } from './support/owner-transport.fixture.ts';

// The actual owner proof reads its signing material from configuration; the actual owner gateways
// refuse any caller that is not the verified Order module before they reach a transport.
const ownerProofConfiguration = ConfigProvider.fromUnknown({
  ONTOS_PRICING_CONFIRMATION_KEY_LINEAGE_REF: 'pricing-production-unit-lineage',
  ONTOS_PRICING_CONFIRMATION_KEY_REF: 'pricing-production-unit-key',
  ONTOS_PRICING_CONFIRMATION_KEY_VERSION: '1',
  ONTOS_PRICING_CONFIRMATION_SIGNING_SECRET: 'pricing-production-unit-signing-secret-0123456789',
});
const absentOwnerProofConfiguration = ConfigProvider.fromUnknown({});

const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '11111111-1111-4111-8111-111111111111',
    authContextRef: 'unit:pricing-production-factory',
    authMethod: 'session',
    principalId: '22222222-2222-4222-8222-222222222222',
    tenantId: '33333333-3333-4333-8333-333333333333',
  }),
  correlationId: 'pricing-production-factory',
};
const revision = 'e'.repeat(64);
const legalEntityId = '44444444-4444-4444-8444-444444444444';
const sourceAssertion = 'verified-order-source-assertion';
// The Order module acting for its buyer, as Core verified it from a redeemed Shell assertion.
const orderScope: OperationalScope = trustVerifiedGatewayPrincipalContext(
  {
    ...Schema.decodeSync(TrustedPrincipalContextSchema)({
      authBindingId: '11111111-1111-4111-8111-111111111111',
      authContextRef: 'unit:pricing-production-factory',
      authMethod: 'session',
      legalEntityId,
      principalId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
    }),
    correlationId: 'pricing-production-factory-order',
  },
  revision,
  { assertion: Redacted.make(sourceAssertion), audience: 'commerce-pricing' },
  {
    appId: 'commerce-order',
    buildMarker: 'pricing-production-factory-order',
    principalId: '22222222-2222-4222-8222-222222222222',
  },
);
// Order answers the binding read with a governed refusal, so issuance stops after the owner call.
const preparedBindingPath = '/reads/prepared-order-pricing-binding';
const orderTransport = makeOwnerTransport(revision, [
  {
    path: preparedBindingPath,
    respond: () =>
      Response.json(
        {
          _tag: 'PreparedOrderPricingBindingNotFoundProblem',
          detail: 'No prepared Order retains this binding',
          status: 404,
          title: 'Not found',
          type: 'about:blank',
        },
        { headers: { 'content-type': 'application/problem+json' }, status: 404 },
      ),
  },
]);
const operationTime = DateTime.toDate(DateTime.makeUnsafe('2026-10-24T12:00:00.000Z'));

const FactoryExpectationSchema = Schema.Literals(['absent-revision', 'absent-proof', 'gateway-refusal']);
type FactoryExpectation = typeof FactoryExpectationSchema.Type;

const expectRefusal = (
  expectation: FactoryExpectation,
  failure: OperationContextUnavailable,
  installedScope: OperationalScope,
) => {
  expect(Schema.is(OperationContextUnavailable)(failure)).toBe(true);
  if (expectation === 'absent-revision') {
    // No signing material is configured, so reaching the proof would have failed with its reason.
    expect(failure.reason).toBeTruthy();
    return;
  }
  expect(failure.reason).toBeTruthy();
  if (expectation === 'absent-proof') {
    // The proof precedes the gateways: without signing material no owner gateway is reached.
    expect(failure).toHaveProperty('cause', expect.any(PricingOwnerProofUnavailable));
  } else {
    // A plain session scope carries no verified Order actor, so the actual owner gateways refuse it
    // before acquiring any owner credential.
    expect(failure).toHaveProperty('cause', expect.any(PricingFinalizationAuthorityUnavailable));
    expect(failure).toHaveProperty('cause.cause', 'The caller is not the Order module acting for its buyer');
  }
  expect(installedScope.tenantId).toBe(scope.tenantId);
  expect(installedScope.principalId).toBe(scope.principalId);
};

/** The production factory with the composition's Crypto, bound the way its production layer binds it. */
const productionForScope = (
  transaction: Parameters<typeof commitmentConfirmationProductionForScope>[0],
  installedScope: OperationalScope,
  compositionRevision: string | undefined,
) =>
  SecureRandom.SecureRandom.pipe(
    Effect.flatMap((crypto) =>
      commitmentConfirmationProductionForScope(transaction, installedScope, compositionRevision, crypto),
    ),
  );

const refusal =
  (expectation: FactoryExpectation, compositionRevision?: string) =>
  (transaction: Parameters<typeof commitmentConfirmationProductionForScope>[0], installedScope: OperationalScope) =>
    productionForScope(transaction, installedScope, compositionRevision).pipe(
      Effect.flip,
      Effect.orDie,
      Effect.map((failure) => expectRefusal(expectation, failure, installedScope)),
    );

/** What the factory installed inside the read's transaction: its services and the scope Core installed. */
interface InstalledProduction {
  readonly installedScope: OperationalScope;
  readonly services: Effect.Success<ReturnType<typeof commitmentConfirmationProductionForScope>>;
}

const production =
  (compositionRevision: string, installed: InstalledProduction[]) =>
  (transaction: Parameters<typeof commitmentConfirmationProductionForScope>[0], installedScope: OperationalScope) =>
    productionForScope(transaction, installedScope, compositionRevision).pipe(
      Effect.orDie,
      Effect.map((services) => installed.push({ installedScope, services })),
    );

const checkFactory = (
  install: (
    transaction: Parameters<typeof commitmentConfirmationProductionForScope>[0],
    installedScope: OperationalScope,
  ) => Effect.Effect<void, never, Effect.Services<ReturnType<typeof productionForScope>>>,
  principal: OperationalScope = scope,
  /** The active composition a verified gateway principal was admitted under. */
  admittedRevision?: string,
) =>
  Effect.gen(function* checkProductionFactory() {
    let factoryCalls = 0;
    const registration = defineRead(
      {
        accessKind: 'detail',
        entrypoint: defineTenantModuleEntrypoint({
          access: 'read',
          authorization: { kind: 'authenticated_principal' },
          entrypointKey: 'test.pricing-production-factory.probe',
          moduleKey: 'test.pricing-production-factory',
          role: 'api',
        }),
        evidencePolicy: {
          captureMode: 'metadata_only',
          policyKey: 'test.pricing-production-factory.probe.evidence',
        },
        inputSchema: Schema.Struct({}),
        legalEntityScope: principal.legalEntityId === undefined ? 'forbidden' : 'required',
        owningModuleKey: 'test.pricing-production-factory',
        permissionTarget: 'tenant',
        policies: [],
        readKey: 'test.pricing-production-factory.probe',
        resultSchema: Schema.Boolean,
        schemaVersion: '1',
      },
      () => Effect.succeed({ evidence: { resultCount: 1 }, result: true }),
      (transaction, installedScope) =>
        install(transaction, installedScope).pipe(
          Effect.map(() => {
            factoryCalls += 1;
            return {};
          }),
        ),
      () => ({ kind: 'tenant', permission: 'read_party_identity' }),
    );
    // This factory-only probe is its own test owner, not a production Pricing entrypoint.
    const ownerBase = makeModuleContractFixture({
      appId: 'pricing-production-factory-test',
      moduleId: 'test.pricing-production-factory',
    }).manifest;
    const ownerRegistration = defineVerticalRuntimeRegistration({
      actions: [],
      manifest: defineOntosModuleManifest({
        ...ownerBase,
        publicSurface: { ...ownerBase.publicSurface, actions: [], api: {}, components: {} },
      }),
      outboxWorkers: [],
      reads: [registration],
    });
    const harnessOptions = {
      access: 'allowed',
      executeOwnerQuery: () => Effect.die('Pricing persistence must not run'),
      operationTime,
      ownerAuthorizationDecision: 'allowed',
      ownerRegistration,
      scope: principal,
    } as const;
    const harness = yield* makeReadTestHarness(
      admittedRevision === undefined ? harnessOptions : { ...harnessOptions, compositionRevision: admittedRevision },
    );
    expect(
      yield* harness.runtime.runRead({
        input: {},
        principal,
        registration,
        transport: { correlationId: principal.correlationId },
      }),
    ).toBe(true);
    expect(factoryCalls).toBe(1);
    expect(harness.snapshot().ownerQueries).toEqual([]);
  });

const withOwnerProofConfiguration = (configuration: ConfigProvider.ConfigProvider) =>
  Layer.mergeAll(NodeCrypto.layer, pricingCommitmentAlgorithmFactoriesLive, ConfigProvider.layer(configuration));

it.layer(withOwnerProofConfiguration(absentOwnerProofConfiguration))(
  'Pricing production factory without owner signing material',
  (suite) => {
    suite.effect('refuses absent revision before proof, gateways, or persistence', () =>
      checkFactory(refusal('absent-revision')),
    );
    suite.effect('refuses at the owner proof before any owner gateway', () =>
      checkFactory(refusal('absent-proof', revision)),
    );
  },
);

it.layer(
  Layer.mergeAll(
    NodeCrypto.layer,
    pricingCommitmentAlgorithmFactoriesLive,
    // Pricing's own key, handed over the way the host does; nothing reads a module key from configuration.
    Layer.effectDiscard(holdTestModuleCredentials({ pricing: 'pricing-unit-module-key' })),
    ConfigProvider.layer(ConfigProvider.orElse(ownerProofConfiguration, ownerTransportConfiguration)),
    Layer.succeed(FetchHttpClient.Fetch, (input, init) => Promise.resolve(orderTransport.answer(input, init))),
  ),
)('Pricing production factory composition context', (suite) => {
  suite.effect('refuses an installed scope without the verified Order actor at the actual owner gateways', () =>
    checkFactory(refusal('gateway-refusal', revision)),
  );
  suite.effect('forwards the installed verified scope and present revision to the actual owner gateway', () =>
    Effect.gen(function* issueThroughOwnerGateway() {
      const installed: InstalledProduction[] = [];
      yield* checkFactory(production(revision, installed), orderScope, revision);
      // Core refuses remote work inside the read's transaction, so the owner call runs after it, as the
      // Action's prepare step runs it, with the services and scope the factory installed.
      expect(installed).toHaveLength(1);
      const { installedScope, services } = yield* Effect.fromNullishOr(installed[0]).pipe(Effect.orDie);
      const commercialTotal = yield* makeIssue788CommercialTotal().pipe(Effect.orDie);
      const binding = makeIssue788Binding(commercialTotal);
      const quotation = makeIssue788Quotation(commercialTotal);
      const outcome = yield* services.issueQuotation({
        binding,
        materialEvidence: quotation.materialEvidence,
        quotation,
        requestedBinding: binding.purchase,
      });
      const unverifiableReason = Match.value(outcome).pipe(
        Match.tag('SOURCE_UNVERIFIABLE', ({ reason }) => reason),
        Match.orElse(({ _tag }) => _tag),
      );
      expect(unverifiableReason).toBe('PERMANENT_ORDER_BINDING_UNVERIFIABLE');
      // The Shell delegation acts for the installed verified subject under the factory's revision.
      const delegations = orderTransport.requestsTo('/auth/delegated/gateway-context');
      expect(delegations.map((sent) => sent.headers.get('x-correlation-id'))).toEqual([installedScope.correlationId]);
      expect(orderTransport.delegations).toMatchObject([
        {
          audience: 'commerce-order',
          compositionRevision: revision,
          legalEntityScope: 'subject',
          subject: { _tag: 'Assertion', sourceAssertion },
        },
      ]);
      // The issued credential was accepted for the present revision and used for the Order read.
      const [ownerRead] = orderTransport.requestsTo(preparedBindingPath);
      expect(ownerRead?.headers.get('authorization')).toBe(ownerBearer);
      expect(ownerRead?.headers.get('x-ontos-composition-revision')).toBe(revision);
      expect(installedScope.legalEntityId).toBe(legalEntityId);
    }),
  );
});

it.layer(withOwnerProofConfiguration(ownerProofConfiguration))('Retained quotation timing', (suite) => {
  suite.effect('signs the Order confirmation across a clock tick and rejects the exclusive quotation end', () =>
    Effect.gen(function* confirmAcrossTick() {
      const terms = yield* makeIssue788CommercialTotal();
      const quotation = makeIssue788Quotation(terms);
      const verifiedAt = '2026-09-28T12:01:00.000Z';
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(verifiedAt)));
      const proof = yield* pricingCommitmentOwnerProof;
      const revalidation = (yield* PricingQuotationRevalidationFactory).make({
        authenticity: {
          verify: Effect.fnUntraced(function* authenticate({ quotation: retained }) {
            const evidence = yield* proof
              .quotationEvidence(retained, DateTime.formatIso(yield* DateTime.now))
              .pipe(Effect.orDie);
            yield* TestClock.adjust(1);
            return { evidence, kind: 'QUOTATION_AUTHENTIC' as const };
          }),
        },
        binding: {
          assess: () => Effect.succeed({ kind: 'EXACT_MATCH' as const, quotationRef: quotation.quotationRef }),
        },
        validity: { verify: verifyRetainedQuotationValidity },
      });
      const issuance = (yield* PricingQuotationBackedConfirmationIssuanceFactory).make({
        bindingAuthority: { verifyUnchangedBinding: () => Effect.void },
        proofIssuer: { issueProof: (unsigned) => proof.issueProof(unsigned).pipe(Effect.orDie) },
        revalidation,
      });
      const input = {
        binding: makeIssue788Binding(terms),
        materialEvidence: quotation.materialEvidence,
        quotation,
        requestedBinding: quotation.binding,
      };
      const issued = yield* Match.value(yield* issuance.issue(input)).pipe(
        Match.tag('ISSUED', ({ confirmation }) => Effect.succeed(confirmation)),
        Match.orElse((unexpected) => Effect.die(unexpected)),
      );
      expect(issued.issuedAt).toBe(verifiedAt);
      expect(yield* proof.verifyProof(issued)).toBe(true);
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(quotation.validity.validUntil)));
      const expiry = Match.value(yield* issuance.issue(input)).pipe(
        Match.tag('SOURCE_INVALID', ({ reason }) => reason),
        Match.orElse(({ _tag }) => _tag),
      );
      expect(expiry).toBe('QUOTATION_EXPIRED');
    }),
  );
});

it.layer(withOwnerProofConfiguration(ownerProofConfiguration))('Retained quotation timing', (suite) => {
  suite.effect('signs the Order confirmation even when generating quotation evidence spans a clock tick', () =>
    Effect.gen(function* confirmAcrossTick() {
      yield* DateTime.makeUnsafe(issue788IssuedAt).pipe(DateTime.toEpochMillis, TestClock.setTime);
      const terms = yield* makeIssue788CommercialTotal();
      const quotation = makeIssue788Quotation(terms);
      const proof = yield* pricingCommitmentOwnerProof;
      const service = makePricingQuotationRevalidationService({
        authenticity: {
          verify: Effect.fnUntraced(function* authenticate({ quotation: retained }) {
            const evidence = yield* proof
              .quotationEvidence(retained, DateTime.formatIso(yield* DateTime.now))
              .pipe(Effect.orDie);
            yield* TestClock.adjust(1);
            return { evidence, kind: 'QUOTATION_AUTHENTIC' as const };
          }),
        },
        binding: {
          assess: () => Effect.succeed({ kind: 'EXACT_MATCH' as const, quotationRef: quotation.quotationRef }),
        },
        validity: { verify: verifyRetainedQuotationValidity },
      });
      const answer = yield* service.revalidate({
        kind: 'REVALIDATE_PRICING_QUOTATION',
        quotation,
        requestedBinding: quotation.binding,
      });
      const result = yield* answer.kind === 'EXACT_REUSE' ? Effect.succeed(answer) : Effect.die(answer.kind);
      expect(result.evaluatedAt).toBe(issue788IssuedAt);
      const unsigned = {
        binding: makeIssue788Binding(terms),
        expiresAt: issue788ExpiresAt,
        issuedAt: result.evaluatedAt,
        source: {
          kind: 'QUOTATION_BACKED' as const,
          materialEvidence: quotation.materialEvidence,
          quotationRevalidation: result,
        },
        terms,
      };
      const signed = yield* proof.issueProof(unsigned);
      expect(yield* proof.verifyProof({ ...unsigned, ...signed, kind: 'PRICING_COMMITMENT_CONFIRMATION' })).toBe(true);
      yield* DateTime.makeUnsafe(quotation.validity.validUntil).pipe(DateTime.toEpochMillis, TestClock.setTime);
      const expired = yield* service.revalidate({
        kind: 'REVALIDATE_PRICING_QUOTATION',
        quotation,
        requestedBinding: quotation.binding,
      });
      expect(expired.kind).toBe('EXPIRED');
    }),
  );
});
