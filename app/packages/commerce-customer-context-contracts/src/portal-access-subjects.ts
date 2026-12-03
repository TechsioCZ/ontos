/**
 * The consumer view of `commerce.customer-context.api.portal-access-subjects`: which Retail profiles the proven
 * person may currently use in the company of its credential. The caller states nothing.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { ownerReadProblems } from './owner-problems.ts';
import { RetailCustomerProfileViewRefSchema } from './retail-address-book.ts';

export const PortalAccessSubjectsViewRequestSchema = Schema.Struct({});

export const PortalAccessSubjectsViewSchema = Schema.Union([
  Schema.TaggedStruct('SUBJECTS_AVAILABLE', {
    retailProfiles: Schema.Array(
      Schema.Struct({
        profileRef: RetailCustomerProfileViewRefSchema,
        state: Schema.Literals(['ACTIVE', 'SUSPENDED', 'ARCHIVED']),
      }),
    ),
  }),
  Schema.TaggedStruct('SUBJECTS_RECONCILIATION_REQUIRED', {}),
]);
export type PortalAccessSubjectsView = typeof PortalAccessSubjectsViewSchema.Type;

export const PortalAccessSubjectsReadApi = HttpApi.make('PortalAccessSubjectsReadApi').add(
  HttpApiGroup.make('portalAccessSubjects').add(
    HttpApiEndpoint.post('execute', '/reads/portal-access-subjects', {
      error: ownerReadProblems('PortalAccessSubjects'),
      payload: PortalAccessSubjectsViewRequestSchema,
      success: PortalAccessSubjectsViewSchema,
    }),
  ),
);
