import { extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';

import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/** Public contract data for test compositions, without the private owner registration. */
export const commerceCustomerContextOwnerDescriptors = extractVerticalRuntimeSafeDescriptors(
  commerceCustomerContextRegistration,
);
