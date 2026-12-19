import { extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';

import { catalogRegistration } from '../../vertical.registration.ts';

/** Public contract data for test compositions, without the private owner registration. */
export const catalogOwnerDescriptors = extractVerticalRuntimeSafeDescriptors(catalogRegistration);
