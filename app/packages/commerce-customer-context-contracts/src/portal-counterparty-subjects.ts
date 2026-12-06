/**
 * The consumer view of `commerce.customer-context.api.portal-counterparty-subjects`: which Counterparties the proven
 * person may currently act for in the company and Storefront of its credential. The caller states nothing.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  CounterpartyPermissionCodeViewSchema,
  CounterpartyPurchasingProfileViewRefSchema,
  CounterpartyViewRefSchema,
} from './counterparty-refs.ts';
import { ownerReadProblems } from './owner-problems.ts';

export const PortalCounterpartySubjectsViewRequestSchema = Schema.Struct({});

export const PortalCounterpartySubjectsViewSchema = Schema.Union([
  Schema.TaggedStruct('COUNTERPARTY_SUBJECTS_AVAILABLE', {
    counterparties: Schema.Array(
      Schema.Struct({
        counterpartyRef: CounterpartyViewRefSchema,
        permissions: Schema.Array(CounterpartyPermissionCodeViewSchema),
        profileRef: CounterpartyPurchasingProfileViewRefSchema,
        state: Schema.optionalKey(Schema.Literals(['ACTIVE', 'SUSPENDED', 'ARCHIVED'])),
      }),
    ),
  }),
  Schema.TaggedStruct('COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED', {}),
]);
export type PortalCounterpartySubjectsView = typeof PortalCounterpartySubjectsViewSchema.Type;

export const PortalCounterpartySubjectsReadApi = HttpApi.make('PortalCounterpartySubjectsReadApi').add(
  HttpApiGroup.make('portalCounterpartySubjects').add(
    HttpApiEndpoint.post('execute', '/reads/portal-counterparty-subjects', {
      error: ownerReadProblems('PortalCounterpartySubjects'),
      payload: PortalCounterpartySubjectsViewRequestSchema,
      success: PortalCounterpartySubjectsViewSchema,
    }),
  ),
);
