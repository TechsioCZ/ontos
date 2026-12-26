import { Effect } from 'effect';

import type {
  CurrentPricingDecisionCalculated,
  CurrentPricingDecisionExternalOwnerEvidencePort,
} from '../../../src/services/current-pricing-decision-whole-evaluation.service.ts';

type LoadInput = Parameters<CurrentPricingDecisionExternalOwnerEvidencePort['loadFresh']>[0];

/** The owner-evidence input of an attempt that has already found its Prices and calculated its total. */
export const afterCalculation = ({
  attempt,
  commercialTotal,
  purchaseContextEvidence,
  request,
}: CurrentPricingDecisionCalculated & Pick<LoadInput, 'purchaseContextEvidence' | 'request'>): LoadInput => ({
  calculated: Effect.succeed({ attempt, commercialTotal }),
  dispatchCatalog: (call) => call,
  found: Effect.succeed({
    exactPrices: commercialTotal.sourceEvidence.preRound.rawComposition.lines.map(
      ({ unitPriceCalculation }) => unitPriceCalculation.input.exactPrice,
    ),
    requestedAt: attempt.snapshot.requestedAt,
  }),
  purchaseContextEvidence,
  request,
});
