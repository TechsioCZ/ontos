import {
  CallForbiddenSchema,
  CallNotFoundSchema,
  CallRejectedSchema,
  CallUnavailableSchema,
} from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import type {
  CatalogTaxCategoryQuestion,
  CatalogTaxCategoryResponse,
} from '@app/catalog-selection-contracts/catalog-tax-category';
import { PurchasePurposeTaxInputSchema } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import { Effect, Match, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { askOwners } from '../../src/api/purchase-purpose-tax-services.ts';
import {
  catalogTaxCategoryFromCall,
  catalogTaxCategoryKeyOf,
} from '../../src/integrations/catalog-tax-category-owner.ts';
import type { CatalogTaxCategoryCall } from '../../src/integrations/catalog-tax-category-owner.ts';
import type { CatalogTaxCategoryAnswer, SellerPlaceAnswer } from '../../src/integrations/purchase-owner-facts.ts';
import { purchaseBindingInput } from './tax-domain-fixtures.ts';
import { sellerPlaceFromCall } from '../../src/integrations/seller-place-owner.ts';
import type { SellerPlaceCall, SellerPlaceResponse } from '../../src/integrations/seller-place-owner.ts';

/*
 * What TAX makes of the answers of Catalog and Core (E29, #892): a fact only when the owner answered for exactly the
 * thing asked, an outage when it did not, and a missing fact when the owner knows none. A caller states none of them.
 */
const productId = '11111111-1111-4111-8111-111111111111';
const variantId = '22222222-2222-4222-8222-222222222222';
const packageDefinitionId = '33333333-3333-4333-8333-333333333333';
const asked: CatalogTaxCategoryQuestion = { productId, variantId };
const stated: CatalogTaxCategoryResponse['items'][number] = {
  category: 'cz-standard-goods',
  factRef: 'fact-1',
  factRevisionRef: 'fact-1@2',
  observedAt: '2026-12-22T10:00:00.000Z',
  outcome: 'STATED',
  productId,
  variantId,
};

const catalogOk = (
  ...items: CatalogTaxCategoryResponse['items'][number][]
): CallOutcome<CatalogTaxCategoryResponse> => ({
  _tag: 'Ok',
  value: { items },
});
const failure = CallUnavailableSchema.make({ reason: 'down', retryable: true });
const notFound = CallNotFoundSchema.make({ reason: 'none' });
const forbidden = CallForbiddenSchema.make({ reason: 'no' });
const rejected = CallRejectedSchema.make({ code: 'x', reason: 'no' });

const catalogCall =
  (outcome: CallOutcome<CatalogTaxCategoryResponse>): CatalogTaxCategoryCall =>
  () =>
    Effect.succeed(outcome);

/** The vocabulary of an answer as one word, so an assertion never compares a tag by hand. */
const catalogWord = (answer: CatalogTaxCategoryAnswer): string =>
  Match.value(answer).pipe(
    Match.tag('STATED', ({ category }) => `STATED:${category}`),
    Match.tag('NOT_STATED', () => 'NOT_STATED'),
    Match.tag('UNAVAILABLE', () => 'UNAVAILABLE'),
    Match.exhaustive,
  );
const placeWord = (answer: SellerPlaceAnswer): string =>
  Match.value(answer).pipe(
    Match.tag('RESOLVED', ({ countryCode }) => `RESOLVED:${countryCode}`),
    Match.tag('NOT_FOUND', () => 'NOT_FOUND'),
    Match.tag('UNAVAILABLE', () => 'UNAVAILABLE'),
    Match.exhaustive,
  );

it.effect('takes a category only from an answer about the very selection asked', () =>
  Effect.gen(function* categories() {
    const word = (outcome: CallOutcome<CatalogTaxCategoryResponse>, request = asked) =>
      catalogTaxCategoryFromCall(catalogCall(outcome))([[catalogTaxCategoryKeyOf(request), request]]).pipe(
        Effect.map((answers) => answers.map(([, answer]) => catalogWord(answer)).join(',')),
      );
    expect(yield* word(catalogOk(stated))).toBe('STATED:cz-standard-goods');
    expect(yield* word(catalogOk({ ...stated, category: ' ' }))).toBe('UNAVAILABLE');
    // Another Variant, an answer for a pack that was not asked, and a pack answered with the Variant's: none is a category.
    expect(yield* word(catalogOk({ ...stated, variantId: productId }))).toBe('UNAVAILABLE');
    expect(yield* word(catalogOk({ ...stated, packageDefinitionId }))).toBe('UNAVAILABLE');
    expect(yield* word(catalogOk(stated), { ...asked, packageDefinitionId })).toBe('UNAVAILABLE');
    // Catalog states none, several or cannot conclude: the category is not stated and nothing is defaulted.
    for (const outcome of ['NOT_STATED', 'AMBIGUOUS', 'INDETERMINATE'] as const) {
      expect(yield* word(catalogOk({ outcome }))).toBe('NOT_STATED');
    }
    expect(yield* word(notFound)).toBe('NOT_STATED');
    // A refusal, a rejected request and an outage are outages: retry may change them, none is "not stated".
    for (const outcome of [forbidden, rejected, failure]) {
      expect(yield* word(outcome)).toBe('UNAVAILABLE');
    }
  }),
);

it.effect('bounds ordered batches and refuses shifted, incomplete or unknown classifications', () =>
  Effect.gen(function* batches() {
    const questions = Array.from({ length: 31 }, (_, index) => {
      const question = { productId, variantId: `variant-${index}` };
      return [catalogTaxCategoryKeyOf(question), question] as const;
    });
    const sizes: number[] = [];
    const answers = yield* catalogTaxCategoryFromCall(({ items }) => {
      sizes.push(items.length);
      return Effect.succeed(catalogOk(...items.map((question) => ({ ...stated, ...question }))));
    })(questions);
    expect(sizes).toStrictEqual([30, 1]);
    expect(answers.map(([key]) => key)).toStrictEqual(questions.map(([key]) => key));
    expect(answers.every(([, answer]) => catalogWord(answer) === 'STATED:cz-standard-goods')).toBe(true);
    const pack = { ...asked, packageDefinitionId };
    for (const result of [
      catalogOk(stated),
      catalogOk({ ...stated, ...pack }, stated),
      catalogOk(stated, stated, stated),
    ]) {
      const refused = yield* catalogTaxCategoryFromCall(catalogCall(result))([
        ['variant', asked],
        ['pack', pack],
      ]);
      expect(refused.map(([, answer]) => catalogWord(answer))).toStrictEqual(['UNAVAILABLE', 'UNAVAILABLE']);
    }
  }),
);

const legalEntityRef = {
  moduleId: 'core.identity',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'core.identity.legal-entity',
  tenantId: '55555555-5555-4555-8555-555555555555',
} as const;
const sellerOk = (value: SellerPlaceResponse): CallOutcome<SellerPlaceResponse> => ({ _tag: 'Ok', value });
const placeCall =
  (outcome: CallOutcome<SellerPlaceResponse>): SellerPlaceCall =>
  () =>
    Effect.succeed(outcome);

it.effect('takes the seller place from Core only for the entity asked in the Tenant asked', () =>
  Effect.gen(function* sellerPlaces() {
    const word = (outcome: CallOutcome<SellerPlaceResponse>) =>
      sellerPlaceFromCall(placeCall(outcome))({ legalEntityRef }).pipe(Effect.map(placeWord));
    expect(yield* word(sellerOk({ legalEntityRef, registrationCountry: 'CZ', revision: 'r1' }))).toBe('RESOLVED:CZ');
    for (const foreign of [
      { ...legalEntityRef, resourceId: '66666666-6666-4666-8666-666666666666' },
      { ...legalEntityRef, tenantId: '77777777-7777-4777-8777-777777777777' },
    ]) {
      expect(yield* word(sellerOk({ legalEntityRef: foreign, registrationCountry: 'CZ', revision: 'r' }))).toBe(
        'UNAVAILABLE',
      );
    }
    expect(yield* word(notFound)).toBe('NOT_FOUND');
    expect(yield* word(failure)).toBe('UNAVAILABLE');
  }),
);

const trusted = {
  legalEntityId: legalEntityRef.resourceId,
  principalId: 'principal-1',
  storefrontId: 'storefront-1',
  storefrontWorkload: true,
  tenantId: legalEntityRef.tenantId,
};
const input = {
  pricing: {
    decision: {
      commercialScope: { sellingLegalEntityId: legalEntityRef.resourceId },
      tenantId: legalEntityRef.tenantId,
    },
    scope: { storefrontId: 'storefront-1' },
  },
  tax: Schema.decodeUnknownSync(PurchasePurposeTaxInputSchema)({
    decompositionNeed: 'PER_TAXABLE_SUPPLY_UNIT',
    purchase: purchaseBindingInput(['o1', 'o2']),
  }),
};
/** What the fixture purchase asks Catalog, and what Catalog answers for exactly that. */
const fixtureAsked: CatalogTaxCategoryQuestion = { productId: 'product-1', variantId: 'variant-1' };
const fixtureStated = { ...stated, ...fixtureAsked };

it.effect(
  'puts no question to an owner for a request outside the trusted scope or from another caller than the workload',
  () =>
    Effect.gen(function* scoped() {
      let calls = 0;
      const counting = {
        catalogCategory: (request: Parameters<CatalogTaxCategoryCall>[0]) => {
          expect(request.items).toStrictEqual([fixtureAsked]);
          calls += 1;
          return Effect.succeed(catalogOk(fixtureStated));
        },
        sellerPlace: () => {
          calls += 1;
          return Effect.succeed(sellerOk({ legalEntityRef, registrationCountry: 'CZ', revision: 'r' }));
        },
      };
      const key = catalogTaxCategoryKeyOf(fixtureAsked);
      for (const refused of [
        { ...trusted, tenantId: 'another-tenant' },
        { ...trusted, legalEntityId: 'another-seller' },
        { ...trusted, storefrontId: 'another-storefront' },
        { ...trusted, storefrontWorkload: false },
      ]) {
        const owners = yield* askOwners(input, refused, 'FIRST_HOP', counting);
        expect(placeWord(owners.sellerPlace)).toBe('UNAVAILABLE');
        expect(
          Array.from(owners.catalog.entries(), ([entryKey, answer]) => [entryKey, catalogWord(answer)]),
        ).toStrictEqual([[key, 'UNAVAILABLE']]);
      }
      expect(calls).toBe(0);
      const owners = yield* askOwners(input, trusted, 'FIRST_HOP', counting);
      expect(calls).toBe(2);
      expect(placeWord(owners.sellerPlace)).toBe('RESOLVED:CZ');
      expect(
        Array.from(owners.catalog.entries(), ([entryKey, answer]) => [entryKey, catalogWord(answer)]),
      ).toStrictEqual([[key, 'STATED:cz-standard-goods']]);
    }),
);
