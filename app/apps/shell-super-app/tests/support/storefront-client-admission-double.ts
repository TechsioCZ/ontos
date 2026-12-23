import { Effect, Option } from 'effect';

import type { StorefrontClientAdmissionService } from '../../api/auth/storefront-client/admission.ts';

/** No Principal is a storefront client unless a case says so; token admission is refused unless a case supplies it. */
export const makeStorefrontClientAdmissionDouble = (
  overrides: Partial<StorefrontClientAdmissionService> = {},
): StorefrontClientAdmissionService => ({
  admitStorefrontClient: () => Effect.succeed(Option.none()),
  isStorefrontClient: () => Effect.succeed(false),
  requireCurrent: () => Effect.die('This fixture issues no storefront token'),
  requireCurrentAccessToken: () => Effect.die('This fixture presents no storefront access token'),
  ...overrides,
});
