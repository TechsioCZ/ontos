/**
 * The binding of a resolution (Commerce Quantity, Payment Terms) to the pre-write purchase candidate (#1950, #1960,
 * #1930). The purchase-purpose context the caller presents is verified again from the owner facts for exactly this
 * candidate, subject, Market and Storefront before anything is resolved. A refusal is a typed outcome of the
 * resolution; an owner that cannot answer fails it as unavailable. Nothing the caller states is taken as a fact.
 */
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { OperationalScope } from '@app/core-runtime';
import { Context, Effect, Match, Option } from 'effect';

import { PurchaseCandidateRefused } from '../../shared/domain/purchase-candidate-binding.ts';
import { PurchaseCandidateUnavailable } from '../../shared/domain/purchase-candidate-unavailable.ts';
import type { PurchaseCandidateBinding } from '../../shared/domain/purchase-candidate-binding.ts';
import {
  purchasePurposeContextHolderPrincipal,
  purchasePurposeContextHolderPrincipalOrGuest,
} from './purchase-purpose-context.service.ts';
import { isStorefrontClientCaller } from './storefront-candidate-required.ts';
import type { PurchasePurposeContextAuthority } from './purchase-purpose-context.service.ts';
import type { CounterpartyPurchasingProfileLookup } from './purchase-purpose-market.ts';

/** Who buys: a Guest, a Retail profile, or a Counterparty (named by the request or, failing that, the binding). */
export type PurchaseCandidateSubject =
  | { readonly kind: 'GUEST' }
  | { readonly kind: 'RETAIL'; readonly profileResourceId: string }
  | {
      readonly counterpartyResourceId?: string;
      readonly kind: 'COUNTERPARTY';
      /** The Purchasing Profile the request names: it must be the one the verified Counterparty holds. */
      readonly profileResourceId?: string;
    };

export interface PurchaseCandidatePort {
  readonly verify: (input: {
    readonly binding: PurchaseCandidateBinding;
    readonly channelId: string;
    readonly marketId: string;
    readonly sellingLegalEntityId: string;
    readonly storefrontId: string;
    readonly subject: PurchaseCandidateSubject;
    readonly tenantId: string;
  }) => Effect.Effect<void, PurchaseCandidateRefused | PurchaseCandidateUnavailable>;
}

/** The Context tag of the port; its `Service` is the type of the fail-closed default. */
class PurchaseCandidatePortTag extends Context.Service<PurchaseCandidatePortTag, PurchaseCandidatePort>()(
  '@app/commerce-customer-context/services/purchase-candidate-binding/PurchaseCandidatePortTag',
) {}

/** Fail-closed default: a candidate-bound resolution without an authority is unavailable, never verified. */
export const unavailablePurchaseCandidatePort: PurchaseCandidatePortTag['Service'] = {
  verify: () =>
    Effect.fail(
      new PurchaseCandidateUnavailable({ reason: 'The purchase-purpose context authority is not configured' }),
    ),
};

const refused = (reason: 'CONTEXT_MISMATCH' | 'CONTEXT_NOT_AUTHORIZED') =>
  Effect.fail(new PurchaseCandidateRefused({ reason }));

type Holder = PurchasePurposeContextRequest['scope']['holder'];

/** The holder the subject and the binding state, or `undefined` where the claim cannot name one. */
export const candidateHolderOf = (
  input: Parameters<PurchaseCandidatePort['verify']>[0],
  principalId: string,
): Holder | undefined => {
  const { binding, subject } = input;
  if (subject.kind === 'GUEST') {
    return binding.continuity === undefined ? undefined : { continuity: binding.continuity, kind: 'GUEST' };
  }
  if (subject.kind === 'RETAIL') {
    return {
      kind: 'PRINCIPAL',
      principalId,
      purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: subject.profileResourceId },
    };
  }
  const counterpartyResourceId = subject.counterpartyResourceId ?? binding.counterpartyResourceId;
  return counterpartyResourceId === undefined
    ? undefined
    : { kind: 'PRINCIPAL', principalId, purchasingSubject: { counterpartyResourceId, kind: 'COUNTERPARTY' } };
};

const profileUnverifiable = (cause: unknown): PurchaseCandidateUnavailable =>
  Object.defineProperty(
    new PurchaseCandidateUnavailable({ reason: 'The Counterparty profile cannot be verified' }),
    'cause',
    { configurable: true, value: cause },
  );

/** Whether the Purchasing Profile a request names is the one the verified Counterparty holds for this Principal. */
const bindCounterpartyProfile = (
  input: Parameters<PurchaseCandidatePort['verify']>[0],
  principalId: string,
  counterpartyProfile: CounterpartyPurchasingProfileLookup | undefined,
): Effect.Effect<void, PurchaseCandidateRefused | PurchaseCandidateUnavailable> => {
  const { subject } = input;
  if (subject.kind !== 'COUNTERPARTY' || subject.profileResourceId === undefined) {
    return Effect.void;
  }
  const counterpartyResourceId = subject.counterpartyResourceId ?? input.binding.counterpartyResourceId;
  if (counterpartyProfile === undefined) {
    return Effect.fail(new PurchaseCandidateUnavailable({ reason: 'The Counterparty profile cannot be verified' }));
  }
  if (counterpartyResourceId === undefined) {
    return refused('CONTEXT_MISMATCH');
  }
  return counterpartyProfile({ counterpartyResourceId, principalId }).pipe(
    Effect.mapError(profileUnverifiable),
    Effect.flatMap((profileId) =>
      Option.contains(profileId, subject.profileResourceId) ? Effect.void : refused('CONTEXT_MISMATCH'),
    ),
  );
};

/**
 * How a resolution entered as the Storefront workload verifies a signed-in holder's context (E29 D2): the holder is the
 * Principal the sealed context states, never the Principal of the request, and the owner facts are read for that holder.
 */
export interface WorkloadHolderVerification {
  readonly authorityFor: (holderPrincipalId: string) => PurchasePurposeContextAuthority;
  readonly trusted: { readonly legalEntityId: string; readonly storefrontId: string; readonly tenantId: string };
}

/**
 * The Principal whose rights a signed-in candidate is verified for: the one the sealed context states when the caller is
 * the Storefront workload, the request's own Principal otherwise. `none` when a workload holds no context of a person.
 */
export const candidateHolderPrincipalOf = (
  contextRef: string,
  principalId: string,
  workload: WorkloadHolderVerification | undefined,
) =>
  workload === undefined
    ? Effect.succeed(Option.some(principalId))
    : purchasePurposeContextHolderPrincipal(workload.trusted, contextRef);

/**
 * The holder a verified resolution is recorded as issued to: the Principal of the sealed context for the Storefront
 * workload, the request's own Principal for a caller that is the holder. `none` leaves the answer unbound.
 */
export const evidenceHolderPrincipalOf = (scope: OperationalScope, contextRef: string) =>
  isStorefrontClientCaller(scope)
    ? purchasePurposeContextHolderPrincipalOrGuest(
        {
          legalEntityId: scope.legalEntityId ?? '',
          storefrontId: scope.trustedStorefrontId ?? '',
          tenantId: scope.tenantId,
        },
        contextRef,
        // A Guest's context states no Principal: the Storefront workload holds it, as when the candidate is verified.
        scope.principalId,
      )
    : Effect.succeed(Option.some(scope.principalId));

export const purchaseCandidatePort = (
  authority: PurchasePurposeContextAuthority,
  principalId: string,
  counterpartyProfile?: CounterpartyPurchasingProfileLookup,
  workload?: WorkloadHolderVerification,
): PurchaseCandidatePort => ({
  verify: Effect.fn('PurchaseCandidatePort.verify')(function* verifyCandidate(input) {
    const guest = input.subject.kind === 'GUEST';
    const holderPrincipal = guest
      ? Option.some(principalId)
      : yield* candidateHolderPrincipalOf(input.binding.contextRef, principalId, workload);
    if (Option.isNone(holderPrincipal)) {
      return yield* refused('CONTEXT_MISMATCH');
    }
    const holder = candidateHolderOf(input, holderPrincipal.value);
    if (holder === undefined || (input.channelId !== 'B2C' && input.channelId !== 'B2B')) {
      return yield* refused('CONTEXT_MISMATCH');
    }
    const verifying = guest || workload === undefined ? authority : workload.authorityFor(holderPrincipal.value);
    return yield* verifying
      .verify({
        contextRef: input.binding.contextRef,
        // The operation the candidate names; absent, the resolution prepares the Cart write for this candidate.
        request: {
          candidateDigest: input.binding.candidateDigest,
          operation: input.binding.operation ?? 'PREPARE',
          purpose: 'PURCHASE',
          scope: {
            channelId: input.channelId,
            holder,
            marketId: input.marketId,
            sellingLegalEntityId: input.sellingLegalEntityId,
            storefrontId: input.storefrontId,
            tenantId: input.tenantId,
          },
        },
      })
      .pipe(
        Effect.flatMap((outcome) =>
          Match.value(outcome).pipe(
            Match.tag('PURCHASE_CONTEXT_VERIFIED', () =>
              bindCounterpartyProfile(input, holderPrincipal.value, counterpartyProfile),
            ),
            Match.tag('PURCHASE_CONTEXT_MISMATCH', () => refused('CONTEXT_MISMATCH')),
            Match.tag('PURCHASE_CONTEXT_NOT_AUTHORIZED', () => refused('CONTEXT_NOT_AUTHORIZED')),
            Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', ({ reason }) =>
              Effect.fail(new PurchaseCandidateUnavailable({ reason })),
            ),
            Match.exhaustive,
          ),
        ),
      );
  }),
});
