/**
 * Pricing's one question to Customer Context about a purchase-purpose context (#898, #1930): is the context I was
 * handed verified, from the owner facts, for this holder, this candidate and this operation?
 *
 * The question is asked as Pricing's own registered workload (ADR-0041, `pricing.purchase-context-verification`):
 * Customer Context admits it only to state which subject the context was issued to, and Pricing compares that with its
 * own first-hop actor. A relayed customer is never the answer: the owner verifies a relayed customer only for the
 * context issued to itself.
 *
 * GAP (ADR-0041 admission shape): the Shell issues a workload credential for a registered job, and no request-time
 * workload credential for this call exists yet. The production port therefore asks with the only credential the
 * integration has today, the same-principal assertion, which Customer Context's Read does not admit; the call fails
 * closed as `UNAVAILABLE` until the workload admission is decided and signed off (G1). Every test supplies its own port.
 */
import { requireModuleOperation } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { executeVerifyPurchasePurposeContextWithAuthorization } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context/client';
import type {
  VerifyPurchasePurposeContextRequest,
  VerifyPurchasePurposeContextResponse,
} from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { VerifyPurchasePurposeContextResponseSchema } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { Context, Effect, Redacted, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { acquireOwnerGatewayConnection } from './owner-gateway-connection.ts';
import { PurchasePurposeContextVerifierUnavailable } from './purchase-purpose-context-verifier-unavailable.ts';

export { PurchasePurposeContextVerifierUnavailable } from './purchase-purpose-context-verifier-unavailable.ts';

export const purchasePurposeContextVerifyRequirements = {
  issue: 'commerce.pricing.requirement.purchase-purpose-pricing-context-verify',
  verification: 'commerce.pricing.requirement.purchase-purpose-pricing-verification-context-verify',
} as const;

export type PurchasePurposeContextVerifyRequirement =
  (typeof purchasePurposeContextVerifyRequirements)[keyof typeof purchasePurposeContextVerifyRequirements];

export interface PurchasePurposeContextVerifierService {
  readonly verify: (
    request: VerifyPurchasePurposeContextRequest,
  ) => Effect.Effect<VerifyPurchasePurposeContextResponse, PurchasePurposeContextVerifierUnavailable>;
}

/** Installed by the composition (or a test) that owns the admitted way to ask Customer Context. */
export class PurchasePurposeContextVerifier extends Context.Service<
  PurchasePurposeContextVerifier,
  PurchasePurposeContextVerifierService
>()('@app/pricing/integrations/purchase-purpose-context-verifier/PurchasePurposeContextVerifier') {}

type VerifyClientEffect = ReturnType<typeof executeVerifyPurchasePurposeContextWithAuthorization>;
type VerifyClientFailure = VerifyClientEffect extends Effect.Effect<unknown, infer Failure, unknown> ? Failure : never;

export type PurchasePurposeContextExecutor = (
  payload: VerifyPurchasePurposeContextRequest,
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: { readonly baseUrl: URL; readonly compositionRevision: string },
) => Effect.Effect<unknown, VerifyClientFailure>;

const executeAuthorized: PurchasePurposeContextExecutor = (payload, credential, correlation, options) =>
  executeVerifyPurchasePurposeContextWithAuthorization(payload, Redacted.value(credential), correlation, options);

const unavailable = (reason: 'OWNER_UNAVAILABLE' | 'ANSWER_UNVERIFIABLE', cause?: unknown) =>
  new PurchasePurposeContextVerifierUnavailable(cause === undefined ? { reason } : { cause, reason });

export const makePurchasePurposeContextVerifier = (dependencies: {
  readonly acquire: typeof acquireOwnerGatewayConnection;
  readonly compositionRevision: string;
  readonly crypto: SecureRandom.SecureRandom['Service'];
  readonly execute: PurchasePurposeContextExecutor;
  readonly requestCorrelation: string;
  readonly requirement: PurchasePurposeContextVerifyRequirement;
  readonly scope: OperationalScope;
}): PurchasePurposeContextVerifierService => ({
  verify: Effect.fn('PurchasePurposeContextVerifier.verify')(function* verify(request) {
    yield* requireModuleOperation(dependencies.requirement).pipe(
      Effect.mapError((cause) => unavailable('OWNER_UNAVAILABLE', cause)),
    );
    const { baseUrl, credential } = yield* dependencies
      .acquire(
        {
          audience: 'commerce-customer-context',
          compositionRevision: dependencies.compositionRevision,
          legalEntityScope: 'subject',
          requestCorrelation: dependencies.requestCorrelation,
          scope: dependencies.scope,
        },
        dependencies.crypto,
      )
      .pipe(Effect.mapError((cause) => unavailable('OWNER_UNAVAILABLE', cause)));
    const raw = yield* dependencies
      .execute(request, credential, dependencies.requestCorrelation, {
        baseUrl,
        compositionRevision: dependencies.compositionRevision,
      })
      .pipe(Effect.mapError((cause) => unavailable('OWNER_UNAVAILABLE', cause)));
    return yield* Schema.decodeUnknownEffect(VerifyPurchasePurposeContextResponseSchema)(raw).pipe(
      Effect.mapError((cause) => unavailable('ANSWER_UNVERIFIABLE', cause)),
    );
  }),
});

export const purchasePurposeContextVerifierFor = (
  environment: {
    readonly compositionRevision: string;
    readonly requestCorrelation: string;
    readonly requirement: PurchasePurposeContextVerifyRequirement;
    readonly scope: OperationalScope;
  },
  crypto: SecureRandom.SecureRandom['Service'],
): PurchasePurposeContextVerifierService =>
  makePurchasePurposeContextVerifier({
    ...environment,
    acquire: (input, source) => acquireOwnerGatewayConnection(input, source),
    crypto,
    execute: executeAuthorized,
  });
