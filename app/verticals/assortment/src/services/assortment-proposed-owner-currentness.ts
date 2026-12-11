import type { OperationalScope } from '@app/core-runtime';
import { Context } from 'effect';
import type { DateTime, Effect } from 'effect';
import type { CreateApplicabilityBindingPayload } from '../../shared/actions/policy-administration.ts';
import type { CatalogProductRef } from '../../shared/domain/decision-contracts.ts';

export interface AssortmentProposedOwnerCurrentnessService {
  readonly bindingScope: (
    scope: OperationalScope,
    at: DateTime.Utc,
    binding: CreateApplicabilityBindingPayload,
  ) => Effect.Effect<boolean>;
  readonly product: (scope: OperationalScope, at: DateTime.Utc, product: CatalogProductRef) => Effect.Effect<boolean>;
}

export class AssortmentProposedOwnerCurrentness extends Context.Service<
  AssortmentProposedOwnerCurrentness,
  AssortmentProposedOwnerCurrentnessService
>()('@app/assortment/services/assortment-proposed-owner-currentness/AssortmentProposedOwnerCurrentness') {}
