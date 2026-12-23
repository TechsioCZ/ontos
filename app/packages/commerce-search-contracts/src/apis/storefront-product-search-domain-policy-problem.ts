import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';

import { SignedInSelectionDeniedReasonSchema } from '../domain/company-selection.ts';

/** Customer Context denied the selected Retail profile on Search's own admission: the shopper's refusal, not a 403. */
export const StorefrontProductSearchDomainPolicyProblemSchema = makeProblemDetailsSchema(
  'StorefrontProductSearchDomainPolicyProblem',
  422,
  {
    reasonCode: SignedInSelectionDeniedReasonSchema,
  },
);
export type StorefrontProductSearchDomainPolicyProblem = typeof StorefrontProductSearchDomainPolicyProblemSchema.Type;
