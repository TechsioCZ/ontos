import { guardRenderFailure } from '@app/storefront-foundation/render';

import { withStoredCorrelation } from './request-identity-seam.ts';

/**
 * The render-failure guard of the foundation, under the correlation id of the request it guards: the guard of the
 * storefront stood the id beside the request before it let the framework render, so the record of a render that did not
 * complete carries the same `requestId` as the reads of that page, and an operator can join the two.
 */
export const refuseFailedRender = (...args: Parameters<typeof guardRenderFailure>) =>
  withStoredCorrelation(guardRenderFailure(...args));
