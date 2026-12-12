import type { OperationalScope } from '@app/core-runtime';
import { Context, Schema } from 'effect';
import type { DateTime, Effect } from 'effect';
import type { CounterpartyNotCurrentReason } from '@app/party-registry-currentness-contracts/counterparty-current';
import type { CreateApplicabilityBindingPayload } from '../../shared/actions/policy-administration.ts';
import type { AssortmentPurchasingSubject, CatalogProductRef } from '../../shared/domain/decision-contracts.ts';

/**
 * What Catalog proves about a proposed Product: Current, decidedly not an ACTIVE Product of the Tenant, or nothing
 * provable now (a transient owner failure).
 */
export const ProposedProductCurrentnessSchema = Schema.Literals(['current', 'not_active', 'unavailable']);
export type ProposedProductCurrentness = typeof ProposedProductCurrentnessSchema.Type;

type CounterpartySubject = Extract<AssortmentPurchasingSubject, { readonly kind: 'COUNTERPARTY' }>;

/**
 * What Party Registry proves about a proposed Counterparty of the selected company: Current, decidedly not Current
 * (with Party Registry's reason), or nothing provable now (a transient owner failure).
 */
export type ProposedCounterpartyCurrentness =
  | Readonly<{ readonly status: 'current' }>
  | Readonly<{ readonly reason: CounterpartyNotCurrentReason; readonly status: 'not_current' }>
  | Readonly<{ readonly status: 'unavailable' }>;

export interface AssortmentProposedOwnerCurrentnessService {
  readonly bindingScope: (
    scope: OperationalScope,
    at: DateTime.Utc,
    binding: CreateApplicabilityBindingPayload,
  ) => Effect.Effect<boolean>;
  readonly counterparty: (
    scope: OperationalScope,
    counterpartyRef: CounterpartySubject['counterpartyRef'],
  ) => Effect.Effect<ProposedCounterpartyCurrentness>;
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
