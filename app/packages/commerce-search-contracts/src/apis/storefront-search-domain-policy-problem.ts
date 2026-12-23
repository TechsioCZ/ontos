import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';

import { SignedInSelectionDeniedReasonSchema } from '../domain/company-selection.ts';

/** Customer Context denied the selected Retail profile on Search's own admission: the shopper's refusal, not a 403. */
export const StorefrontSearchDomainPolicyProblemSchema = makeProblemDetailsSchema(
  'StorefrontSearchDomainPolicyProblem',
  422,
  {
    reasonCode: SignedInSelectionDeniedReasonSchema,
  },
);
export type StorefrontSearchDomainPolicyProblem = typeof StorefrontSearchDomainPolicyProblemSchema.Type;
