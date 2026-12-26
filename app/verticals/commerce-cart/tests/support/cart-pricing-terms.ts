import { PricingMaterialChangeClassificationSchema } from '@app/pricing-contracts/domain/material-change';
import { PricingProposedTermsSnapshotSchema } from '@app/pricing-contracts/domain/price-reconfirmation';
import { Effect, Schema } from 'effect';
import type { CartOwnerPortSet } from '../../src/services/cart-owner-ports.ts';

const decodeTerms = Schema.decodeUnknownSync(PricingProposedTermsSnapshotSchema);
const decodeChange = Schema.decodeUnknownSync(PricingMaterialChangeClassificationSchema);

/** What the scripted Pricing proposes for every occurrence now; a test changes `amount` between two reads. */
export interface PricingScript {
  amount: string;
  /** The proposal is backed by a valid Quotation, as a Guest's accepted Quotation is. */
  quotation?: boolean;
  /** The merchandise Tax of the proposal is not established by TAX; absent, TAX verified it. */
  tax?: 'NOT_ESTABLISHED';
}

/** The `termsRef` the scripted Pricing issues for the same amount and the same number of occurrences. */
export const termsRefOf = (amount: string, occurrences: number) => `terms:${amount}:${occurrences}`;

/**
 * A scripted whole-candidate Pricing: one CZK proposal per call with a fresh material snapshot and a content-derived
 * `termsRef`, and, when it is given the terms the customer accepted, its own classification of the change.
 */
let evaluations = 0;
export const scriptedPricing = (script: PricingScript): CartOwnerPortSet['pricing'] => ({
  evaluate: (request) =>
    Effect.sync(() => {
      evaluations += 1;
      const snapshot = `snapshot:${evaluations}`;
      const total = (Number(script.amount) * request.occurrences.length).toString();
      const terms = decodeTerms({
        authority:
          script.quotation === true
            ? {
                kind: 'VALID_QUOTATION',
                quotationRef: 'quotation:1',
                quotationValidationRef: 'validation:1',
                validUntil: '2999-12-31T00:00:00.000Z',
              }
            : { kind: 'ORDINARY_CURRENT' },
        materialSnapshotId: snapshot,
        result: {
          candidateRef: 'candidate',
          currencyCode: 'CZK',
          lines: request.occurrences.map(({ occurrenceId }) => ({
            occurrenceId,
            publishedLineValue: { amount: script.amount, currencyCode: 'CZK' },
          })),
          monetaryBoundary: 'PRE_TAX',
          pricingNetCommercialTotal: { amount: total, currencyCode: 'CZK' },
        },
        termsRef: termsRefOf(script.amount, request.occurrences.length),
      });
      const covered = request.occurrences.map(({ occurrenceId }) => occurrenceId);
      const { previousTerms } = request;
      if (previousTerms === undefined) {
        return {
          coveredOccurrenceIds: covered,
          currencyCode: 'CZK',
          merchandiseTax: script.tax ?? 'VERIFIED',
          status: 'PRICED',
          terms,
        };
      }
      const unchanged = previousTerms.termsRef === terms.termsRef;
      const materialChange = decodeChange(
        unchanged
          ? {
              _tag: 'NON_MATERIAL',
              currentSnapshotId: snapshot,
              previousSnapshotId: previousTerms.materialSnapshotId,
              reason: 'EXACT_MATERIAL_STATE',
            }
          : {
              _tag: 'MATERIAL_CHANGED',
              currentSnapshotId: snapshot,
              previousSnapshotId: previousTerms.materialSnapshotId,
              reasons: ['PRICE_SCHEDULE_BOUNDARY_CROSSED'],
            },
      );
      return {
        coveredOccurrenceIds: covered,
        currencyCode: 'CZK',
        materialChange,
        merchandiseTax: script.tax ?? 'VERIFIED',
        status: 'PRICED',
        terms,
      };
    }),
});
