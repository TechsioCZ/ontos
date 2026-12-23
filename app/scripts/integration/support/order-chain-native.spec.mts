import { randomUUID } from 'node:crypto';

import { DateTime, Duration, Effect, Layer, Redacted, Schedule, Schema } from 'effect';
import { sql } from 'drizzle-orm';

import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '../../../packages/core-runtime/src/db/client.ts';
import { parseDatabaseConfig } from '../../../packages/core-runtime/src/db/config.ts';
import { coreSearchStaffRegistrationFingerprint } from '../../../packages/core-runtime/src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffPage,
  CoreSearchStaffUnitRegistration,
} from '../../../packages/core-runtime/src/search/foundation/contracts.ts';
import {
  ontosSearchCorpusDeployment,
  ontosSearchCorpusUnit,
  ontosSearchLexicalScope,
} from '../../../packages/core-runtime/src/search/foundation/staff-corpus.ts';
import type { CoreSearchStructuredPageRequestInput } from '../../../packages/core-runtime/src/search/structured/contracts.ts';
import { makePostgresCoreSearchStaffCorpus } from '../../../packages/core-runtime/src/search/structured/live.ts';
import { CoreSearchStaffWritersLive } from '../../../packages/core-runtime/src/search/structured/persistence-write.ts';
import { FinalCartCandidateSchema } from '../../../packages/commerce-cart-finalization-contracts/src/apis/final-cart-candidate.ts';
import { CurrentPricingDecisionRequestSchema } from '../../../packages/pricing-contracts/src/apis/current-pricing-decision.ts';
import { ManageQuotationResultSchema } from '../../../packages/pricing-contracts/src/actions/manage-quotation.ts';
import { PrepareOrderCommitmentPayloadSchema } from '../../../verticals/commerce-order/shared/actions/prepare-order-commitment.ts';
import {
  OrderCommitmentStateSchema,
  OrderPreparationProgressSchema,
  OrderProofProgressSchema,
} from '../../../verticals/commerce-order/shared/domain/order-commitment.ts';
import { executePricingPurchaseContextVerificationWithAuthorization } from '../../../verticals/commerce-customer-context/src/api/pricing-purchase-context-verification-client.ts';
import { PricingPurchaseContextVerificationRequestSchema } from '../../../verticals/commerce-customer-context/shared/apis/pricing-purchase-context-verification.ts';
import { CreatePaymentTermResultSchema } from '../../../verticals/payment-term-catalog/shared/actions/create-payment-term.ts';
import { orderStaffIndexUnit } from '../../../verticals/commerce-order/src/search/order.staff-index.ts';
import { OrderStaffFirstBuildLive } from '../../../verticals/commerce-order/src/services/order-staff-index.service.ts';
import { commerceOrderStaffSearchDeployment } from '../../../verticals/commerce-order/src/staff-search.registrations.ts';
import { partyStaffIndexUnit } from '../../../verticals/party-registry/src/search/party.staff-index.ts';
import {
  PartyStaffFirstBuildLive,
  partyStaffFirstBuildWritersLive,
} from '../../../verticals/party-registry/src/services/party-staff-first-build.ts';
import { partyRegistryStaffSearchDeployment } from '../../../verticals/party-registry/src/staff-search.registrations.ts';
import type {
  NativeOrderChainContext,
  NativeOrderChainOptions,
} from '../../../verticals/commerce-customer-context/tests/support/preproposal-basis-native.ts';

/*
 * The Order chain of a business buyer, after its purchase is approved, through each owner's own governed Action:
 * Cart finalizes the approved Cart, Pricing quotes the final candidate, Commerce Order prepares the commitment (its
 * worker finalizes Tax and resolves the Payment Term), the buyer revalidates it (the worker proves the approval and
 * Pricing's confirmation) and commits the Order. Before the proposal exists the buyer sets up what the chain needs:
 * its Seller VAT regime and Czech standard VAT rate in Tax, a Payment Term in the Payment Term Catalog and the
 * Counterparty's entitlement to it in Customer Context. Every failure names its step and the owner's answer.
 */

export class OrderChainFailure extends Schema.TaggedError<OrderChainFailure>()('OrderChainFailure', {
  detail: Schema.String,
  stage: Schema.String,
}) {}

const failure = (stage: string, detail: string) => new OrderChainFailure({ detail: detail.slice(0, 4000), stage });

const CZK = 'CZK';
/** When the selling company's VAT, its rate and its Payment Term take effect: before anything of the run. */
const LAUNCH = '2026-01-01T00:00:00.000Z';
const ORDER_APP = 'commerce-order';
/** A fresh key of one step of the chain: an idempotency key or a correlation the run never repeats. */
const chainKey = (step: string) => `order-chain-${step}-${randomUUID()}`;

/** The buyer's access to one owner: a fresh signed request each time, at the owner's own public API base. */
interface OwnerAccess {
  readonly compositionRevision: string;
  readonly ownerBaseUrl: (appId: string) => string;
  readonly signBuyer: (audience: string, legalEntity: boolean) => Effect.Effect<Redacted.Redacted, unknown>;
}

/**
 * One request of the buyer to an owner's public route, as the generated governed client sends it. An Action carries its
 * idempotency key; anything but a 200 answer is the step's failure with the owner's Problem body.
 */
const ownerCall = Effect.fn('OrderChain.ownerCall')(function* ownerCall<Result>(
  access: OwnerAccess,
  input: {
    readonly appId: string;
    readonly body: Schema.Json;
    readonly idempotencyKey?: string;
    readonly legalEntity?: boolean;
    readonly path: string;
    readonly result: Schema.Codec<Result, unknown>;
    readonly stage: string;
  },
) {
  const authorization = yield* access
    .signBuyer(input.appId, input.legalEntity ?? true)
    .pipe(Effect.mapError((cause) => failure(`${input.stage}:sign`, String(cause))));
  const transport = {
    authorization: Redacted.value(authorization),
    'content-type': 'application/json',
    'x-correlation-id': `order-chain:${input.stage}`,
    'x-ontos-composition-revision': access.compositionRevision,
  };
  // A read carries no idempotency key; an Action always carries its own.
  const headers =
    input.idempotencyKey === undefined ? transport : { ...transport, 'idempotency-key': input.idempotencyKey };
  const answer = yield* Effect.tryPromise({
    catch: (cause) => failure(`${input.stage}:transport`, String(cause)),
    try: async () => {
      const response = await fetch(`${access.ownerBaseUrl(input.appId)}${input.path}`, {
        body: JSON.stringify(input.body),
        headers,
        method: 'POST',
      });
      return { status: response.status, text: await response.text() };
    },
  });
  if (answer.status !== 200) {
    return yield* failure(input.stage, `HTTP ${String(answer.status)} ${answer.text}`);
  }
  const json = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(answer.text).pipe(
    Effect.mapError((cause) => failure(`${input.stage}:json`, `${String(cause)} ${answer.text}`)),
  );
  const value = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(input.result))(json).pipe(
    Effect.mapError((cause) => failure(`${input.stage}:decode`, `${String(cause)} ${answer.text}`)),
  );
  return { json, value };
});

const czechStandardRate = 21n;
const centsOf = (amount: string) => {
  const [whole = '0', fraction = ''] = amount.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
};
const amountOf = (cents: bigint) => {
  const fraction = cents % 100n;
  const decimals = fraction === 0n ? '' : `.${fraction.toString().padStart(2, '0').replace(/0$/u, '')}`;
  return `${(cents / 100n).toString()}${decimals}`;
};

const czk = (cents: bigint) => ({ amount: amountOf(cents), currency: CZK });

/**
 * The buyer's commercial terms before its proposal: the selling company is a Czech VAT payer with the standard rate for
 * standard goods, the Counterparty purchases on a 30-day Payment Term it is entitled to and prefers, and the accepted
 * totals carry that VAT on every Cart line.
 */
export const prepareOrderTerms: NativeOrderChainOptions['prepareTerms'] = (context: NativeOrderChainContext) =>
  Effect.gen(function* prepareBuyerOrderTerms() {
    const access: OwnerAccess = context;
    const key = (step: string) => `${context.intent}:order-chain:${step}`;
    yield* ownerCall(access, {
      appId: 'tax',
      body: {
        effectiveFrom: LAUNCH,
        expectedCurrentRevision: 0,
        reason: 'The selling company is a Czech VAT payer',
        regime: 'VAT_PAYER',
      },
      idempotencyKey: chainKey('vat-regime'),
      path: '/tax/actions/declare-seller-vat-regime',
      result: Schema.Unknown,
      stage: 'tax-seller-vat-regime',
    });
    yield* ownerCall(access, {
      appId: 'tax',
      body: {
        initialRevision: {
          compositionKind: 'EXCLUSIVE',
          effectiveFrom: LAUNCH,
          jurisdiction: 'CZ_DOMESTIC',
          ratePercent: czechStandardRate.toString(),
          taxClassificationCode: 'cz-standard-goods',
          treatmentCategory: 'TAXABLE',
        },
        meaningKind: 'VAT_RATE',
        provenanceRef: key('tax-rule'),
        reason: 'Czech standard VAT rate for standard goods',
        stableCode: 'cz.standard',
      },
      idempotencyKey: chainKey('tax-rule'),
      path: '/tax/actions/create-tax-rule',
      result: Schema.Unknown,
      stage: 'tax-rule',
    });
    const term = yield* ownerCall(access, {
      appId: 'payment-term-catalog',
      body: {
        activeFrom: LAUNCH,
        code: 'NET_30',
        description: 'Splatnost 30 dnů od vystavení faktury',
        name: 'Splatnost 30 dnů',
        reason: 'The Order chain purchases on 30-day terms',
        semantics: {
          calculationRuleVersion: 2,
          calendarRule: 'CALENDAR_DAYS',
          days: 30,
          dueDateAnchor: 'INVOICE_ISSUE_DATE',
          kind: 'NET_DAYS',
        },
      },
      idempotencyKey: chainKey('payment-term'),
      path: '/payment-term-catalog/actions/create-payment-term',
      result: CreatePaymentTermResultSchema,
      stage: 'payment-term',
    });
    yield* context.allowSellerPaymentTerm(term.value.paymentTermRef);
    yield* context.grantPaymentTermsAuthority();
    const effectiveFrom = DateTime.formatIso(yield* DateTime.now);
    const { paymentTermRef, semanticRevisionId } = term.value;
    yield* ownerCall(access, {
      appId: 'commerce-customer-context',
      body: {
        changes: [
          {
            _tag: 'GRANT_ENTITLEMENT',
            effectiveFrom,
            entitlementRef: {
              moduleId: 'commerce.customer-context',
              resourceId: randomUUID(),
              resourceType: 'commerce.customer-context.customer-payment-term-entitlement',
              tenantId: context.tenantId,
            },
            paymentTermRef,
            semanticRevisionId,
          },
          { _tag: 'SET_PREFERENCE', effectiveFrom, paymentTermRef },
        ],
        counterpartyRef: context.counterpartyRef,
        expectedRevision: 1,
        profileRef: context.profileRef,
        reason: 'The Counterparty purchases on 30-day terms',
      },
      idempotencyKey: chainKey('customer-payment-terms'),
      path: '/commerce-customer-context/actions/change-customer-payment-terms',
      result: Schema.Unknown,
      stage: 'customer-payment-terms',
    });
    const subtotal = context.linePrices.reduce((sum, price) => sum + centsOf(price), 0n);
    // Each line carries the standard rate; 21 % of whole CZK is always an exact number of hellers.
    const tax = context.linePrices.reduce((sum, price) => sum + (centsOf(price) * czechStandardRate) / 100n, 0n);
    return {
      paymentTerm: {
        code: 'NET_30',
        definitionRef: { ...paymentTermRef },
        definitionRevision: term.value.definitionRevisionId,
      },
      totals: {
        discount: czk(0n),
        fees: [],
        shipping: czk(0n),
        subtotal: czk(subtotal),
        tax: czk(tax),
        total: czk(subtotal + tax),
      },
    };
  });

/** The world the chain continues in after approval (`makeRegisteredPreproposalNativeFixture`'s `orderChain`). */
export interface OrderChainWorld extends OwnerAccess {
  readonly adminConnectionString: string;
  readonly buyerPrincipalId: string;
  readonly counterpartyRef: { readonly resourceId: string };
  readonly cycle: () => Effect.Effect<unknown, unknown>;
  readonly legalEntityId: string;
  readonly partyWorkerConnectionString: Redacted.Redacted;
  readonly runtimeConnectionString: string;
  readonly storefrontId: string;
  readonly tenantId: string;
}

/** What the approved purchase hands the chain: its Cart, its approved request and its approved proposal. */
export interface ApprovedPurchase {
  readonly cartRef: Schema.Json;
  readonly cartRevision: number;
  readonly requestRef: Schema.Json;
}

/** The exact decimal `amount` as the rational Tax reads a published Pricing line in. */
const rationalOf = (amount: string) => {
  const [whole = '0', fraction = ''] = amount.split('.');
  return {
    denominator: (10n ** BigInt(fraction.length)).toString(),
    numerator: BigInt(`${whole}${fraction}`).toString(),
  };
};

/** The Order's state with the proof progress of the buyer's revalidation (`order-commitment-state`). */
const ProofStateSchema = Schema.Struct({
  ...OrderCommitmentStateSchema.fields,
  recoveredRevalidation: OrderProofProgressSchema,
});
/** The parts of a state the buyer hands back to the owner exactly as the owner wrote them. */
const PreparedWireSchema = Schema.Struct({ binding: Schema.Json });
const ProvenWireSchema = Schema.Struct({
  bundle: Schema.Struct({ finalization: Schema.Struct({ purchaseValue: Schema.Json }) }),
  recoveredRevalidation: Schema.Struct({ revalidationRef: Schema.Json }),
});
const CandidateWireSchema = Schema.Struct({
  candidateRef: Schema.Json,
  orderCommitmentTime: Schema.String,
  pricing: Schema.Json,
});
const wire = <Wire,>(stage: string, schema: Schema.Codec<Wire, unknown>, json: Schema.Json) =>
  Schema.decodeUnknownEffect(schema)(json).pipe(Effect.mapError((cause) => failure(`${stage}:wire`, String(cause))));

const describe = (value: Schema.Json) => JSON.stringify(value);

/** Polls `read` after each delivery cycle until `done`, for at most three minutes. */
const awaitOwner = <Value,>(
  world: OrderChainWorld,
  stage: string,
  read: Effect.Effect<{ readonly json: Schema.Json; readonly value: Value }, OrderChainFailure>,
  done: (answer: { readonly value: Value }) => boolean,
  failed: (answer: { readonly value: Value }) => boolean,
  summarize: (value: Value) => string,
) =>
  Effect.gen(function* awaitOwnerOutcome() {
    yield* world.cycle().pipe(Effect.mapError((cause) => failure(`${stage}:cycle`, String(cause))));
    const answer = yield* read;
    if (failed(answer)) {
      return yield* failure(`${stage}:failed`, summarize(answer.value));
    }
    return done(answer) ? answer : yield* failure(`${stage}:pending`, summarize(answer.value));
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced(Duration.seconds(1)),
      times: 180,
      while: (cause) => cause.stage === `${stage}:pending` || cause.stage.endsWith(':cycle'),
    }),
  );

/**
 * The chain from the approved purchase to the committed Order: every step is the buyer's own Action at its owner,
 * and every asynchronous step is the deployed Commerce Order worker's.
 */
export const commitApprovedOrder = Effect.fn('OrderChain.commit')(function* commitApprovedOrder(
  world: OrderChainWorld,
  approved: ApprovedPurchase,
  /** Customer Context's own answer about the final candidate's Pricing context, named when Pricing refuses it. */
  probeContext: (pricing: Schema.Json) => Effect.Effect<string>,
) {
  const finalized = yield* ownerCall(world, {
    appId: 'commerce-cart',
    body: { cartRef: approved.cartRef, expectedRevision: approved.cartRevision, requestRef: approved.requestRef },
    idempotencyKey: chainKey('finalize-cart'),
    path: '/commerce-cart/actions/finalize-cart-candidate',
    result: FinalCartCandidateSchema,
    stage: 'cart-finalize',
  });
  const candidate = finalized.value;
  const candidateJson = yield* wire('cart-finalize', CandidateWireSchema, finalized.json);
  // Pricing quotes exactly the final candidate it loads from Cart; the approved proposal's Quotation priced its basis.
  const quoted = yield* ownerCall(world, {
    appId: 'pricing',
    body: {
      candidateHash: candidate.candidateHash,
      candidateRef: candidate.candidateRef.resourceId,
      currentDecision: candidateJson.pricing,
      reason: 'The buyer quotes its final Cart candidate before the Order commitment',
    },
    idempotencyKey: chainKey('quotation'),
    path: '/pricing/actions/manage-quotation',
    result: ManageQuotationResultSchema,
    stage: 'final-quotation',
  }).pipe(
    Effect.catchTag('OrderChainFailure', (refused) =>
      probeContext(candidateJson.pricing).pipe(
        Effect.flatMap((answer) =>
          Effect.fail(failure(refused.stage, `${refused.detail} | Customer Context answers: ${answer}`)),
        ),
      ),
    ),
  );
  const { quotation } = quoted.value;
  const pricingResultRef = { pricingResultId: quotation.quotationRef, revision: 1 };
  const purchase = {
    currency: CZK,
    pricingResultRef,
    purchaseCandidateRef: candidate.candidateRef.resourceId,
    purchaseDemandOccurrences: quotation.binding.lines.map((line) => ({
      catalogSelection: {
        productRef: line.selection.productRef.resourceId,
        variantRef: line.selection.variantRef.resourceId,
      },
      occurrenceId: line.occurrenceId,
      quantity: { amount: line.quantity.amount, unitRef: line.quantity.unitRef.resourceId },
    })),
    purchasingSubject: { _tag: 'COUNTERPARTY', counterpartyRef: world.counterpartyRef.resourceId },
    sellingLegalEntityRef: world.legalEntityId,
    tenantId: world.tenantId,
    traceabilityContext: {
      actingPrincipalRef: world.buyerPrincipalId,
      channel: 'B2B',
      locale: 'en',
      storefrontRef: candidate.storefrontId,
    },
  };
  // The buyer's Tax candidate: its frozen purchase at the Cart's Order Commitment Time, every line standard goods
  // delivered and sold in Czechia, priced by the final Quotation's published lines.
  const taxCandidate = {
    catalog: quotation.binding.lines.map((line) => ({
      classificationInput: {
        catalogSelection: {
          productRef: line.selection.productRef.resourceId,
          variantRef: line.selection.variantRef.resourceId,
        },
        evidencePurpose: 'TAX',
        materialCatalogEvidence: [
          {
            _tag: 'CURRENT',
            catalogFactRef: `${line.occurrenceId}:tax-category`,
            catalogFactRevisionRef: 'r1',
            factKind: 'TAX_CATEGORY',
            factValue: 'cz-standard-goods',
            ownerEvidenceRef: `catalog-evidence:${line.occurrenceId}`,
          },
        ],
        materialEvidenceCompleteness: { _tag: 'OWNER_VERIFIED_COMPLETE', ownerEvidenceRef: 'catalog-complete' },
      },
      occurrenceId: line.occurrenceId,
    })),
    decompositionNeed: 'PER_TAXABLE_SUPPLY_UNIT',
    eligibility: {
      _tag: 'CURRENT',
      authorityContractRef: 'order-chain:purchase-tax-scope-authority',
      contract: 'TAX_LAUNCH_ELIGIBILITY_V1',
      evidencePurpose: 'TAX',
      materialEvidenceCompleteness: { _tag: 'OWNER_QUALIFIED_COMPLETE', ownerEvidenceRef: 'scope-complete' },
      ownerEvidenceRef: 'order-chain:purchase-tax-scope',
      ownerEvidenceRevisionRef: 'r1',
      purchase,
      requiredTaxRegimes: ['ORDINARY_DOMESTIC'],
      requiredTaxTreatments: ['TAXABLE'],
      sourceOwner: 'commerce.order',
      taxRelevantTime: candidateJson.orderCommitmentTime,
    },
    places: {
      deliveryDestination: { _tag: 'OWNER_RESOLVED', countryCode: 'CZ', ownerEvidenceRef: 'delivery-evidence' },
      invoiceRecipient: { _tag: 'NOT_MATERIAL' },
      sellingLegalEntity: { _tag: 'OWNER_RESOLVED', countryCode: 'CZ', ownerEvidenceRef: 'seller-place-evidence' },
    },
    pricing: {
      pricingResultRef,
      publishedLines: quotation.quotedResult.publishedLines.map((line) => ({
        breakdown: [],
        lineCommercialValue: {
          amount: rationalOf(line.publishedLineValue.amount),
          amountBasis: 'NET',
          currency: line.publishedLineValue.currencyCode,
        },
        occurrenceId: line.occurrenceId,
        pricingLineRef: `pricing-line-${line.occurrenceId}`,
      })),
    },
    purchase,
  };
  const preparation = {
    candidateHash: candidate.candidateHash,
    candidateRef: candidateJson.candidateRef,
    commitmentCorrelationId: chainKey('commitment'),
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: world.counterpartyRef.resourceId,
      resourceType: 'party.registry.counterparty',
      tenantId: world.tenantId,
    },
    quotationRef: quotation.quotationRef,
    requestRef: approved.requestRef,
    storefrontId: candidate.storefrontId,
    taxCandidate,
  };
  // The input is checked against Commerce Order's own contract before it is sent, so a wrong field names itself.
  yield* Schema.decodeUnknownEffect(PrepareOrderCommitmentPayloadSchema)(preparation).pipe(
    Effect.mapError((cause) => failure('prepare:input', String(cause))),
  );
  yield* ownerCall(world, {
    appId: ORDER_APP,
    body: preparation,
    idempotencyKey: chainKey('prepare'),
    path: '/commerce-order/actions/prepare-order-commitment',
    result: OrderPreparationProgressSchema,
    stage: 'prepare',
  });
  const readState = <Value,>(stage: string, body: Schema.Json, result: Schema.Codec<Value, unknown>) =>
    ownerCall(world, { appId: ORDER_APP, body, path: '/reads/order-commitment-state', result, stage });
  const prepared = yield* awaitOwner(
    world,
    'prepared',
    readState('prepared-state', { preparation }, OrderPreparationProgressSchema),
    ({ value }) => value.status === 'PREPARED' && value.binding !== null,
    ({ value }) => value.status === 'FAILED',
    ({ status }) => status,
  );
  const { binding } = yield* wire('prepared', PreparedWireSchema, prepared.json);
  const revalidationKey = chainKey('revalidate');
  yield* ownerCall(world, {
    appId: ORDER_APP,
    body: { binding, idempotencyKey: revalidationKey },
    idempotencyKey: revalidationKey,
    path: '/commerce-order/actions/revalidate-order-commitment',
    result: Schema.Unknown,
    stage: 'revalidate',
  });
  const proven = yield* awaitOwner(
    world,
    'proven',
    readState('proven-state', { binding, revalidationIntent: { idempotencyKey: revalidationKey } }, ProofStateSchema),
    ({ value }) =>
      value.recoveredRevalidation.status === 'READY' && value.recoveredRevalidation.revalidationRef !== null,
    ({ value }) => ['EXPIRED', 'FAILED', 'CANCELLED'].includes(value.recoveredRevalidation.status),
    ({ recoveredRevalidation: { status, validUntil } }) =>
      describe({ status, validUntil: validUntil === null ? null : DateTime.formatIso(validUntil) }),
  );
  const proof = yield* wire('proven', ProvenWireSchema, proven.json);
  const committed = yield* ownerCall(world, {
    appId: ORDER_APP,
    body: {
      binding,
      expectedRevision: proven.value.attempt.revision,
      purchaseValue: proof.bundle.finalization.purchaseValue,
      revalidationRef: proof.recoveredRevalidation.revalidationRef,
    },
    idempotencyKey: chainKey('commit'),
    path: '/commerce-order/actions/commit-order',
    result: OrderCommitmentStateSchema,
    stage: 'commit',
  });
  return { committed: committed.value, preparation, quotation };
});

/** The verification Pricing asks Customer Context for, as the Pricing module, about a decision's Pricing context. */
export const probePricingContext = Effect.fn('OrderChain.probePricingContext')(function* probePricingContext(
  authorize: Effect.Effect<
    {
      readonly authorization: Redacted.Redacted;
      readonly options: { readonly baseUrl: URL; readonly compositionRevision: string };
    },
    unknown
  >,
  buyerPrincipalId: string,
  pricing: Schema.Json,
) {
  const { decision, subject } = yield* Schema.decodeUnknownEffect(CurrentPricingDecisionRequestSchema)(pricing);
  const payload = yield* Schema.decodeUnknownEffect(PricingPurchaseContextVerificationRequestSchema)({
    actor: { kind: 'AUTHENTICATED_CUSTOMER', principalId: buyerPrincipalId },
    operationTime: DateTime.formatIso(yield* DateTime.now),
    purchasingContext: {
      ...decision.commercialScope,
      contextRef: decision.purchasingContext.contextRef,
      contextRevision: decision.purchasingContext.contextRevision,
    },
    subject,
    tenantId: decision.tenantId,
  });
  const credential = yield* authorize;
  const answer = yield* executePricingPurchaseContextVerificationWithAuthorization(
    payload,
    Redacted.value(credential.authorization),
    'order-chain:probe-pricing-context',
    credential.options,
  );
  return describe(yield* Schema.encodeUnknownEffect(Schema.Json)(answer));
});

/** Serving state of one staff unit of the Tenant: whether its first build has flipped it to serve. */
const ServingSchema = Schema.Array(Schema.Struct({ serving: Schema.Boolean }));

/**
 * Run the deployed first builds under their own database identities. Epoch zero is provisioned but not serving;
 * Party also finishes its Counterparty aliases after the first flip. Stop both sweeps before the Order commit.
 */
export const serveStaffUnits = Effect.fn('OrderChain.serveStaffUnits')(function* serveStaffUnits(
  world: OrderChainWorld,
) {
  const partyWorker = yield* makeCoreDatabase(
    { connectionString: Redacted.value(world.partyWorkerConnectionString) },
    DATABASE_POOLS.worker,
  );
  const runtime = yield* makeCoreDatabase({ connectionString: world.runtimeConnectionString }, DATABASE_POOLS.worker);
  const sweeps = Layer.mergeAll(
    PartyStaffFirstBuildLive.pipe(
      Layer.provide(partyStaffFirstBuildWritersLive),
      Layer.provide(Layer.succeed(CoreDatabase, partyWorker)),
    ),
    OrderStaffFirstBuildLive.pipe(
      Layer.provide(
        CoreSearchStaffWritersLive({
          registrations: commerceOrderStaffSearchDeployment,
          writerModuleKey: orderStaffIndexUnit.writerModuleKey,
        }),
      ),
      Layer.provide(Layer.succeed(CoreDatabase, runtime)),
    ),
  );
  yield* Layer.build(sweeps);
  const admin = yield* makeCoreDatabase(
    yield* parseDatabaseConfig({ DATABASE_URL: world.adminConnectionString }),
    DATABASE_POOLS.operator,
  );
  const serving = admin.executor
    .execute(
      sql`select (u.serving_epoch > 0 and
                  (u.source_module_key <> ${partyStaffIndexUnit.moduleId} or u.aliases_complete)) as serving
            from core.search_structured_units u
           where u.tenant_id = ${world.tenantId}::uuid
             and (u.source_module_key, u.source_resource_type) in
                 ((${orderStaffIndexUnit.moduleId}, ${orderStaffIndexUnit.resourceType}),
                  (${partyStaffIndexUnit.moduleId}, ${partyStaffIndexUnit.resourceType}))`,
      'objects',
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ServingSchema)));
  yield* serving.pipe(
    Effect.flatMap((units) =>
      units.length === 2 && units.every((unit) => unit.serving)
        ? Effect.void
        : Effect.fail(failure('staff-units-serving:pending', describe(units))),
    ),
    Effect.retry({ schedule: Schedule.spaced(Duration.seconds(1)), times: 120 }),
  );
}, Effect.scoped);

/** The discovery page request of one search word, as OntOS Search asks it. */
const pageRequest = (tenantId: string, fingerprint: string, text: string): CoreSearchStructuredPageRequestInput => ({
  binding: 'ontos-search.discovery',
  codes: { compatibility: 'strict', prefix: true, probes: [text] },
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query: text,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: ontosSearchLexicalScope(tenantId),
      slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
    },
  },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint: fingerprint,
  unit: ontosSearchCorpusUnit(tenantId),
});

/** The staff members whose pages the proof reads, by what they are authorized for (`staffSearch`). */
const StaffMemberSchema = Schema.Literals(['nothing', 'ordersAndParties', 'ordersOnly', 'otherCompany', 'partiesOnly']);
export type StaffMember = typeof StaffMemberSchema.Type;

const registration = (registrations: readonly CoreSearchStaffUnitRegistration[], resourceType: string) =>
  registrations.find(({ unit }) => unit.resourceType === resourceType);

/** What one staff member's page shows: the hits by resource and the count. */
export interface StaffPageShown {
  readonly hits: readonly string[];
  readonly total: number | undefined;
}
const shown = (page: CoreSearchStaffPage): StaffPageShown => ({
  hits: page.hits.map(({ document }) => document.ref.resourceId),
  total: page.total,
});

/**
 * OntOS Search's staff page as each staff member is authorized: `ordersAndParties` holds `commerce.order.order.summary.read`
 * in the selling company and `party.registry.party-search-identity.read`, `ordersOnly` and `partiesOnly` just one,
 * `nothing` neither, and `otherCompany` the Order read in another company of the Tenant.
 */
export const staffSearch = Effect.fn('OrderChain.staffSearch')(function* staffSearch(world: OrderChainWorld) {
  const runtime = yield* makeCoreDatabase(
    yield* parseDatabaseConfig({ DATABASE_URL: world.runtimeConnectionString }),
    DATABASE_POOLS.ownerRequest,
  );
  const deployment = yield* ontosSearchCorpusDeployment(world.tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, deployment);
  const orderRegistration = registration(commerceOrderStaffSearchDeployment, orderStaffIndexUnit.resourceType);
  const partyRegistration = registration(partyRegistryStaffSearchDeployment, partyStaffIndexUnit.resourceType);
  if (orderRegistration === undefined || partyRegistration === undefined) {
    return yield* failure('staff-registrations', 'Commerce Order or Party Registry registers no staff unit');
  }
  const unit = (
    registered: CoreSearchStaffUnitRegistration,
    legalEntityIds: readonly string[],
    tenantWide: boolean,
  ): CoreSearchStaffAuthorizedUnit => ({
    hiddenTitle: false,
    hiddenWeightClasses: [],
    legalEntityIds,
    predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' as const }] }] }] },
    registrationFingerprint: coreSearchStaffRegistrationFingerprint(registered, deployment.binding.fingerprint),
    tenantWide,
    unit: registered.unit,
  });
  const otherCompanyId = randomUUID();
  const authorizations = {
    nothing: { authorization: { units: [] }, company: world.legalEntityId },
    ordersAndParties: {
      authorization: {
        units: [
          unit(orderRegistration, [world.legalEntityId], false),
          unit(partyRegistration, [world.legalEntityId], true),
        ],
      },
      company: world.legalEntityId,
    },
    ordersOnly: {
      authorization: { units: [unit(orderRegistration, [world.legalEntityId], false)] },
      company: world.legalEntityId,
    },
    otherCompany: {
      authorization: { units: [unit(orderRegistration, [otherCompanyId], false)] },
      company: otherCompanyId,
    },
    partiesOnly: {
      authorization: { units: [unit(partyRegistration, [world.legalEntityId], true)] },
      company: world.legalEntityId,
    },
  } satisfies Record<StaffMember, { readonly authorization: CoreSearchStaffAuthorization; readonly company: string }>;
  const tenantScope = {
    authContextRef: 'job:order-chain-native:staff-search',
    authMethod: 'system' as const,
    correlationId: 'order-chain-native:staff-search',
    principalId: world.buyerPrincipalId,
    tenantId: world.tenantId,
  };
  return (member: StaffMember, text: string) => {
    const { authorization, company } = authorizations[member];
    return corpus
      .queryPage(pageRequest(world.tenantId, deployment.binding.fingerprint, text), authorization, {
        ...tenantScope,
        legalEntityId: company,
      })
      .pipe(Effect.map(shown));
  };
});
