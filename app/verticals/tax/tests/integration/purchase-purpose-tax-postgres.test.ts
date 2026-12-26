import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import type {
  CatalogTaxCategoryRequest,
  CatalogTaxCategoryResponse,
} from '@app/catalog-selection-contracts/catalog-tax-category';
import { PurchasePurposePricingVerificationResponseSchema } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PurchasePurposeTaxInputSchema } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { DeclareSellerVatRegimePayloadSchema } from '../../shared/actions/declare-seller-vat-regime.ts';
import { askOwners } from '../../src/api/purchase-purpose-tax-services.ts';
import type { SellerPlaceResponse } from '../../src/integrations/seller-place-owner.ts';
import type { PricingCandidateView } from '../../src/services/purchase-purpose-tax.service.ts';
import { taxPurchasePurposeMerchandise } from '../../src/services/purchase-purpose-tax.service.ts';
import { sellerVatRegimeDeclarationsForScope } from '../../src/services/seller-vat-regime-declaration.service.ts';
import { DeclareBuyerVatStatusPayloadSchema } from '../../shared/actions/declare-buyer-vat-status.ts';
import { buyerVatStatusDeclarationsForScope } from '../../src/services/buyer-vat-status-declaration.service.ts';
import { taxEvaluationForScope } from '../../src/services/tax-evaluation.service.ts';
import { seedStandardVat } from '../support/public-gross-price.fixture.ts';
import { purchaseBindingInput } from '../unit/tax-domain-fixtures.ts';

/*
 * The prospective merchandise Tax of a purchase candidate (#1958, #892, E29) on real PostgreSQL: TAX's own evaluation
 * reads the seller's declared VAT regime and the governed Tax Rule that TAX's own persistence wrote, under the runtime
 * role. Only the foreign owners are scripted, and only at the published-client boundary the declared calls of the Read
 * go through: Catalog's tax-category Read, Core's registration-country Read and Pricing's verification of the terms.
 * Each stands in for its owner and is not proof of that owner; Core's own Read is proven in its own PostgreSQL test.
 */

const nextUuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());
const CATEGORY = 'cz-standard-goods';
const candidateDigest = 'a'.repeat(64);
const termsRef = `pricing:terms:${'b'.repeat(64)}`;
const guestSessionRef = 'ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const principalOfProfile = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const retailProfileId = 'retail-1';
const counterpartyResourceId = 'counterparty-1';

const KindSchema = Schema.Literals(['COUNTERPARTY', 'GUEST', 'RETAIL']);
type Kind = typeof KindSchema.Type;

interface Seller {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

const declareNonPayer = Effect.fn('PurchasePurposeTaxPostgres.declareNonPayer')(function* declareNonPayer(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  const declaration = yield* Schema.decodeEffect(DeclareSellerVatRegimePayloadSchema)({
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expectedCurrentRevision: 0,
    regime: 'NON_PAYER',
  });
  yield* sellerVatRegimeDeclarationsForScope(transaction, scope).declare({
    ...declaration,
    actionInvocationId: yield* nextUuid,
    actorPrincipalId: scope.principalId,
    legalEntityId: scope.legalEntityId ?? '',
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
    tenantId: scope.tenantId,
  });
});

/** What the published Catalog client states for the asked selection, or the failure of the call. */
const catalogCall =
  (answer: 'STATED' | 'UNAVAILABLE') =>
  (request: CatalogTaxCategoryRequest): Effect.Effect<CallOutcome<CatalogTaxCategoryResponse>> =>
    Effect.succeed(
      answer === 'UNAVAILABLE'
        ? { _tag: 'Unavailable', reason: 'Catalog is not reachable', retryable: true }
        : {
            _tag: 'Ok',
            value: {
              category: CATEGORY,
              factRef: 'commerce.catalog.attribute-value:tax:variant',
              factRevisionRef: 'commerce.catalog.attribute-value:tax:variant@1',
              observedAt: '2026-12-01T00:00:00.000Z',
              outcome: 'STATED',
              productId: request.productId,
              variantId: request.variantId,
            },
          },
    );

/** What the published Core client states for the seller: its registration country, or the failure of the call. */
const coreCall =
  (answer: { readonly country: string } | 'UNAVAILABLE') =>
  (request: {
    readonly legalEntityRef: SellerPlaceResponse['legalEntityRef'];
  }): Effect.Effect<CallOutcome<SellerPlaceResponse>> =>
    Effect.succeed(
      answer === 'UNAVAILABLE'
        ? { _tag: 'Unavailable', reason: 'Core is not reachable', retryable: true }
        : {
            _tag: 'Ok',
            value: {
              legalEntityRef: request.legalEntityRef,
              registrationCountry: answer.country,
              revision: '2026-12-01T10:00:00.000Z',
            },
          },
    );

const subjectsOf = (kind: Kind, tenantId: string) => {
  const profile = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.customer-context',
    resourceId,
    resourceType: `commerce.customer-context.${resourceType}`,
    tenantId,
  });
  const subjects = {
    COUNTERPARTY: () => ({
      verified: {
        kind: 'PROFILE',
        principalId: principalOfProfile,
        subjectResourceId: counterpartyResourceId,
      } as const,
      view: {
        authorizationSubject: {
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: counterpartyResourceId,
            resourceType: 'party.registry.counterparty',
            tenantId,
          },
          kind: 'COUNTERPARTY',
        },
        kind: 'PROFILE',
        profileRef: profile('counterparty-purchasing-profile', 'profile-9'),
      } satisfies PricingCandidateView['subject'],
    }),
    GUEST: () => ({
      verified: { guestSessionRef, kind: 'GUEST' } as const,
      view: {
        guestEvidenceRef: 'ccc:guest-evidence:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        guestSessionRef,
        kind: 'GUEST',
      } satisfies PricingCandidateView['subject'],
    }),
    RETAIL: () => ({
      verified: { kind: 'PROFILE', principalId: principalOfProfile, subjectResourceId: retailProfileId } as const,
      view: {
        authorizationSubject: { kind: 'RETAIL' },
        kind: 'PROFILE',
        profileRef: profile('retail-customer-profile', retailProfileId),
      } satisfies PricingCandidateView['subject'],
    }),
  } as const;
  return subjects[kind]();
};

interface World {
  readonly principalId: string;
  readonly storefrontId: string;
  readonly tenantId: string;
}

interface OwnerScript {
  readonly catalog?: 'STATED' | 'UNAVAILABLE';
  readonly core?: { readonly country: string } | 'UNAVAILABLE';
}

const pricingViewOf = (world: World, seller: Seller, kind: Kind): PricingCandidateView => ({
  candidateDigest,
  contextRef: `ccc:purchase:${'x'.repeat(60)}`,
  decision: {
    commercialScope: { sellingLegalEntityId: seller.legalEntityId },
    currencyCode: 'CZK',
    lines: [
      {
        catalog: {
          quantity: { resulting: '1' },
          selection: { productRef: { resourceId: 'product-1' }, variantRef: { resourceId: 'variant-1' } },
          unitRef: { resourceId: 'piece' },
        },
        occurrenceId: 'o1',
      },
    ],
    tenantId: world.tenantId,
  },
  scope: { storefrontId: world.storefrontId },
  subject: subjectsOf(kind, world.tenantId).view,
  termsRef,
});

const purchaseOf = (world: World, seller: Seller, kind: Kind) => {
  const base = purchaseBindingInput(['o1'], {
    pricingResultRef: { pricingResultId: termsRef, revision: 1 },
    purchaseCandidateRef: candidateDigest,
    sellingLegalEntityRef: seller.legalEntityId,
    tenantId: world.tenantId,
  });
  return kind === 'COUNTERPARTY'
    ? { ...base, purchasingSubject: { _tag: 'COUNTERPARTY' as const, counterpartyRef: counterpartyResourceId } }
    : base;
};

const verifiedPricingOf = (world: World, kind: Kind) =>
  Schema.decodeUnknownEffect(PurchasePurposePricingVerificationResponseSchema)({
    candidateDigest,
    evaluatedAt: '2026-10-08T10:00:01.000Z',
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    status: 'CURRENT',
    subject: subjectsOf(kind, world.tenantId).verified,
    terms: {
      authority: { kind: 'ORDINARY_CURRENT' },
      contributions: [
        { amount: { amount: '1000', currencyCode: 'CZK' }, contributionFamily: 'BASE_PRICE', occurrenceId: 'o1' },
      ],
      materialSnapshotId: termsRef,
      promotion: { kind: 'PROMOTION_NOT_ASKED' },
      result: {
        candidateRef: 'private-candidate:1958',
        currencyCode: 'CZK',
        lines: [{ occurrenceId: 'o1', publishedLineValue: { amount: '1000', currencyCode: 'CZK' } }],
        monetaryBoundary: 'PRE_TAX',
        pricingNetCommercialTotal: { amount: '1000', currencyCode: 'CZK' },
      },
      termsRef,
    },
    validUntil: '2026-10-08T10:04:00.000Z',
  });

/** One request of the Storefront workload: TAX asks the owners itself first, then decides inside its own transaction. */
const askTax = Effect.fn('PurchasePurposeTaxPostgres.ask')(function* askTax(
  world: World,
  seller: Seller,
  kind: Kind,
  owners: OwnerScript,
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  const pricing = pricingViewOf(world, seller, kind);
  const tax = yield* Schema.decodeUnknownEffect(PurchasePurposeTaxInputSchema)({
    decompositionNeed: 'PER_TAXABLE_SUPPLY_UNIT',
    purchase: purchaseOf(world, seller, kind),
  });
  const verifiedPricing = yield* verifiedPricingOf(world, kind);
  const trusted = {
    legalEntityId: seller.legalEntityId,
    principalId: world.principalId,
    storefrontId: world.storefrontId,
    storefrontWorkload: true,
    tenantId: world.tenantId,
  };
  const askedOwners = yield* askOwners({ pricing, tax }, trusted, 'FIRST_HOP', {
    catalogCategory: catalogCall(owners.catalog ?? 'STATED'),
    sellerPlace: coreCall(owners.core ?? { country: 'CZ' }),
  });
  return yield* taxPurchasePurposeMerchandise(
    { pricing, tax },
    {
      buyerVatStatus: buyerVatStatusDeclarationsForScope(transaction, scope).statusAt,
      evaluate: taxEvaluationForScope(transaction, scope).evaluate,
      isAdmitted: () => Effect.succeed(true),
      owners: askedOwners,
      trusted,
      verifyPricing: () => Effect.succeed(verifiedPricing),
    },
  );
});

/** What the test changes of the default buyer declaration, in its encoded form. */
interface BuyerOverrides {
  readonly expectedCurrentRevision?: number;
  readonly status?: 'NON_PAYER' | 'VAT_PAYER';
  readonly validTo?: string;
  readonly withdraw?: true;
}

const decideOnPostgres = Effect.gen(function* decide() {
  const world: World = { principalId: yield* nextUuid, storefrontId: yield* nextUuid, tenantId: yield* nextUuid };
  const payer: Seller = { legalEntityId: yield* nextUuid, tenantId: world.tenantId };
  const nonPayer: Seller = { legalEntityId: yield* nextUuid, tenantId: world.tenantId };
  const { runtime: runtimeClient } = yield* testDatabaseClients;
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const session = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: yield* nextUuid,
    authContextRef: 'better-auth-session:purchase-purpose-tax-postgres-test',
    authMethod: 'session',
    principalId: world.principalId,
    tenantId: world.tenantId,
  });
  const inCompany = <Value, Failure, Requirements>(
    seller: Seller,
    operation: (
      transaction: ScopedTransactionExecutor,
      scope: OperationalScope,
    ) => Effect.Effect<Value, Failure, Requirements>,
  ) =>
    runtime.transaction((transaction) => {
      const scope: OperationalScope = {
        ...session,
        correlationId: 'purchase-purpose-tax-postgres-test',
        legalEntityId: seller.legalEntityId,
      };
      return installOperationalScope(transaction, scope).pipe(Effect.flatMap((scoped) => operation(scoped, scope)));
    });
  // the persisted state: one VAT-payer seller with the Czech standard rate, one seller that pays no VAT
  yield* inCompany(payer, seedStandardVat);
  yield* inCompany(nonPayer, declareNonPayer);
  const ask = (seller: Seller, kind: Kind, owners: OwnerScript = {}) =>
    inCompany(seller, (transaction, scope) => askTax(world, seller, kind, owners, transaction, scope));

  // A seller that pays no VAT: all three subject kinds reach readiness without any category from Catalog.
  for (const kind of KindSchema.literals) {
    expect(yield* ask(nonPayer, kind)).toMatchObject({
      displayMode: 'NO_TAX_ADDED',
      evidenceOrigins: { pricing: 'OWNER_VERIFIED', sellerPlace: 'OWNER_VERIFIED' },
      status: 'TAXED',
      tax: { _tag: 'SELLER_NOT_VAT_PAYER' },
      verifiedForReadiness: true,
      verifiedZero: false,
    });
  }
  expect(yield* ask(nonPayer, 'GUEST', { catalog: 'UNAVAILABLE' })).toMatchObject({
    status: 'TAXED',
    verifiedForReadiness: true,
  });

  // A VAT-payer seller: a Guest and a Retail customer are shown the gross amount at the persisted rate.
  for (const kind of ['GUEST', 'RETAIL'] as const) {
    expect(yield* ask(payer, kind)).toMatchObject({
      displayMode: 'GROSS',
      evidenceOrigins: {
        catalog: 'OWNER_VERIFIED',
        eligibility: 'OWNER_VERIFIED',
        pricing: 'OWNER_VERIFIED',
        sellerPlace: 'OWNER_VERIFIED',
      },
      status: 'TAXED',
      tax: { _tag: 'TAX_AMOUNT', purchaseTaxTotal: { amount: '210.00', currency: 'CZK' } },
      verifiedForReadiness: true,
    });
  }

  // The buyer VAT status of a Counterparty is TAX's own declaration (D-D): nothing declared is a missing fact.
  const missingBuyer = { fact: 'BUYER_VAT_STATUS', status: 'MISSING_FACT' };
  expect(yield* ask(payer, 'COUNTERPARTY')).toMatchObject(missingBuyer);
  const declareBuyer = (counterpartyRef: string, overrides: BuyerOverrides) =>
    inCompany(payer, (transaction, scope) =>
      Effect.gen(function* declareBuyerStatus() {
        const declaration = yield* Schema.decodeUnknownEffect(DeclareBuyerVatStatusPayloadSchema)({
          _tag: overrides.withdraw === true ? 'withdraw' : 'declare',
          counterpartyRef,
          evidenceNoteRef: 'evidence-note-1',
          expectedCurrentRevision: 0,
          status: 'VAT_PAYER',
          validFrom: '2026-01-01T00:00:00.000Z',
          ...overrides,
        });
        const outcome = yield* buyerVatStatusDeclarationsForScope(transaction, scope).declare({
          ...declaration,
          actionInvocationId: yield* nextUuid,
          actorPrincipalId: scope.principalId,
          legalEntityId: scope.legalEntityId ?? '',
          operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-06-01T00:00:00.000Z')),
          tenantId: scope.tenantId,
        });
        expect(outcome).toMatchObject({ result: { _tag: 'RECORDED' } });
      }),
    );
  // Another Counterparty's declaration is never this buyer's.
  yield* declareBuyer('counterparty-2', {});
  expect(yield* ask(payer, 'COUNTERPARTY')).toMatchObject(missingBuyer);
  // An expired declaration is a missing fact.
  yield* declareBuyer(counterpartyResourceId, { validTo: '2026-06-01T00:00:00.000Z' });
  expect(yield* ask(payer, 'COUNTERPARTY')).toMatchObject(missingBuyer);
  // A declared VAT payer is shown NET; the Tax amount is TAX's own and does not change with the display mode.
  yield* declareBuyer(counterpartyResourceId, { expectedCurrentRevision: 1 });
  expect(yield* ask(payer, 'COUNTERPARTY')).toMatchObject({
    displayMode: 'NET',
    status: 'TAXED',
    tax: { _tag: 'TAX_AMOUNT', purchaseTaxTotal: { amount: '210.00', currency: 'CZK' } },
    verifiedForReadiness: true,
  });
  // The revision to a declared non-payer is shown GROSS.
  yield* declareBuyer(counterpartyResourceId, { expectedCurrentRevision: 2, status: 'NON_PAYER' });
  expect(yield* ask(payer, 'COUNTERPARTY')).toMatchObject({ displayMode: 'GROSS', status: 'TAXED' });
  // A withdrawal makes the status missing again; a declaration of the seller that is no payer is never asked.
  yield* declareBuyer(counterpartyResourceId, { expectedCurrentRevision: 3, withdraw: true });
  expect(yield* ask(payer, 'COUNTERPARTY')).toMatchObject(missingBuyer);
  // The Guest and the Retail customer never read a Counterparty's declaration.
  expect(yield* ask(payer, 'GUEST')).toMatchObject({ displayMode: 'GROSS' });

  // A seller registered outside the Launch jurisdiction is unsupported, by TAX's own place rules.
  expect(yield* ask(payer, 'GUEST', { core: { country: 'DE' } })).toMatchObject({ status: 'UNSUPPORTED' });

  // An outage of an owner is its own retryable answer, never a missing fact and never a guessed Tax.
  expect(yield* ask(payer, 'GUEST', { catalog: 'UNAVAILABLE' })).toMatchObject({
    retryable: true,
    source: 'CATALOG',
    status: 'UNAVAILABLE',
  });
  expect(yield* ask(payer, 'GUEST', { core: 'UNAVAILABLE' })).toMatchObject({
    retryable: true,
    source: 'SELLER_PLACE',
    status: 'UNAVAILABLE',
  });
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Tax purchase-purpose merchandise Tax on PostgreSQL',
  (suite) => {
    suite.effect(
      "decides from the seller's declared regime and governed rule rows, and keeps every owner outage and refusal apart",
      () => Effect.scoped(decideOnPostgres),
    );
  },
);
