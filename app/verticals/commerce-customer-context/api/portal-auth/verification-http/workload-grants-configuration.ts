import { Config, Effect, Layer, Option, Schema } from 'effect';

import { commerceCustomerContextApiContract } from '../../../shared/api.ts';
import {
  CommercePortalAuthVerificationWorkloadGrantConfiguration,
  CommercePortalAuthVerificationWorkloadGrantsSchema,
} from './workload-grants.ts';
import type { CommercePortalAuthVerificationWorkloadGrants } from './workload-grants.ts';

/**
 * Operator grants of the private verification route: which Shell-issued workload principal may ask, per Tenant. A
 * deployment that names none, or names an unreadable value, grants nobody; the route then refuses every caller.
 */
const GRANTS_VARIABLE = 'COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS';

const noGrants: CommercePortalAuthVerificationWorkloadGrants = Object.freeze({
  grants: [],
  providerEndpointAudience: commerceCustomerContextApiContract.ownerId,
});

export const commercePortalAuthVerificationWorkloadGrantsLive = Layer.effect(
  CommercePortalAuthVerificationWorkloadGrantConfiguration,
  Config.option(
    Config.schema(Schema.fromJsonString(CommercePortalAuthVerificationWorkloadGrantsSchema), GRANTS_VARIABLE),
  ).pipe(
    Effect.map(Option.getOrElse(() => noGrants)),
    Effect.catchTag('ConfigError', () =>
      Effect.logWarning('Commerce portal verification grants are unreadable; no workload is granted').pipe(
        Effect.as(noGrants),
      ),
    ),
  ),
);
