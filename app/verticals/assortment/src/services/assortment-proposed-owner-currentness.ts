import type { OperationalScope } from '@app/core-runtime';
import { Context, Schema } from 'effect';
import type { DateTime, Effect } from 'effect';
import type { CreateApplicabilityBindingPayload } from '../../shared/actions/policy-administration.ts';
import type { CatalogProductRef } from '../../shared/domain/decision-contracts.ts';

/**
 * What Catalog proves about a proposed Product: Current, decidedly not an ACTIVE Product of the Tenant, or nothing
 * provable now (a transient owner failure).
 */
export const ProposedProductCurrentnessSchema = Schema.Literals(['current', 'not_active', 'unavailable']);
export type ProposedProductCurrentness = typeof ProposedProductCurrentnessSchema.Type;

export interface AssortmentProposedOwnerCurrentnessService {
  readonly bindingScope: (
    scope: OperationalScope,
    at: DateTime.Utc,
    binding: CreateApplicabilityBindingPayload,
  ) => Effect.Effect<boolean>;
  readonly product: (
    scope: OperationalScope,
    at: DateTime.Utc,
    product: CatalogProductRef,
  ) => Effect.Effect<ProposedProductCurrentness>;
}

export class AssortmentProposedOwnerCurrentness extends Context.Service<
  AssortmentProposedOwnerCurrentness,
  AssortmentProposedOwnerCurrentnessService
>()('@app/assortment/services/assortment-proposed-owner-currentness/AssortmentProposedOwnerCurrentness') {}
