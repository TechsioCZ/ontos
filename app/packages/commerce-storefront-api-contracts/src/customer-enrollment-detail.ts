/**
 * One enrollment a storefront started, as the Commerce Portal realm projects it (ADR-0039). Starting one is in
 * `customer-enrollments`.
 */
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontCustomerEnrollmentParamsSchema,
  StorefrontCustomerEnrollmentSchema,
  enrollmentBoundaryCodes,
} from './customer-enrollments.ts';
import { edgeTest, CUSTOMER_CONTEXT, publicRead } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';

/** The realm's read of one Attempt, owned by Commerce Customer Context. */
export const PORTAL_ENROLLMENT_READ = `${CUSTOMER_CONTEXT}.api.portal-enrollment-read`;

const readCodes = [
  ...enrollmentBoundaryCodes,
  'CUSTOMER_ENROLLMENT_NOT_FOUND',
  'OWNER_SERVICE_TIMEOUT',
] as const satisfies readonly StorefrontProblemCode[];

const customerEnrollmentDetailEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/customer-enrollments/:attemptId', {
    error: storefrontProblemSchemas,
    params: StorefrontCustomerEnrollmentParamsSchema,
    success: StorefrontCustomerEnrollmentSchema,
  }),
] as const;

export const CustomerEnrollmentDetailChannelApi = HttpApi.make('CustomerEnrollmentDetailChannelApi').add(
  HttpApiGroup.make('customer-enrollment-detail')
    .add(...customerEnrollmentDetailEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(customerEnrollmentDetailEndpoints, {
        read: publicRead({
          audience: { actors: ['guest'], channels: ['B2C'] },
          errorCodes: readCodes,
          negative: [edgeTest('storefront-registered-access', 'ID-03', 'RD-08')],
          ownerOperations: [PORTAL_ENROLLMENT_READ],
          positive: [edgeTest('storefront-registered-access', 'RD-09')],
          purpose:
            'One enrollment this storefront started, as the Commerce Portal realm projects it. An enrollment another storefront client started answers `404` CUSTOMER_ENROLLMENT_NOT_FOUND exactly as an unknown one.',
        }),
      }),
    ),
);
