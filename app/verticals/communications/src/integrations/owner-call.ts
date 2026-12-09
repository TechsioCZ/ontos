import type { OperationalScope } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import {
  readVerifiedGatewayRecovery,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { Context, Effect, Option } from 'effect';

import { OWNER_ASK_CONSUMERS, ownerAskRequirementKey } from '../handoff/requirement-keys.ts';
import type { OwnerAsk, OwnerAskConsumer } from '../handoff/requirement-keys.ts';

type GatewayWorkloadSubject = Extract<GatewayDelegationSubject, { readonly _tag: 'RegisteredWorkload' }>;

/**
 * The authority under which Communications asks ANOTHER owner something Now. An owner is always asked under the
 * authority of the operation that needs the answer, never under a credential of its own: an intake Action asks as the
 * registered source workload it runs for, the pre-handoff worker asks as its verified Outbox delivery. The call names
 * the operation requirement the manifest declares for that question, so the issuer can check it again.
 */
export interface OwnerCall {
  readonly correlation: () => string;
  /** Whether the operation in progress declares a requirement for this question at all; without one it is not asked. */
  readonly mayAsk: (ask: OwnerAsk) => boolean;
  readonly subjectFor: (question: {
    /** Which published owner Read is asked; the call names the requirement of ITS consuming entrypoint for it. */
    readonly ask: OwnerAsk;
    readonly declarationKey: string;
    readonly decodedRequest: unknown;
  }) => GatewayDelegationSubject;
}

/**
 * The call of the operation in progress, carried by the fiber like Core's own current worker binding. A Current-gate
 * adapter reads it at each check, so it can only ever ask under the authority of the operation that is running; with no
 * call there is no authority to ask under and the gate fails closed.
 */
export const CurrentOwnerCall = Context.Reference<Option.Option<OwnerCall>>(
  '@app/communications/integrations/owner-call/CurrentOwnerCall',
  { defaultValue: () => Option.none() },
);

/** Runs a program under the authority of one operation: every Current gate it asks reads exactly this call. */
export const underOwnerCall = (call: OwnerCall) => Effect.updateService(CurrentOwnerCall, () => Option.some(call));

/** An Action runs as a human principal (delegated as itself) or as a registered workload / recovery (its requirement). */
export const actionOwnerCall = (scope: OperationalScope): OwnerCall => ({
  correlation: () => scope.correlationId,
  mayAsk: (ask) => ownerAskRequirementKey(OWNER_ASK_CONSUMERS.SUBMIT, ask) !== undefined,
  subjectFor: ({ ask, declarationKey, decodedRequest }) => {
    const requirementKey = ownerAskRequirementKey(OWNER_ASK_CONSUMERS.SUBMIT, ask);
    const required = requirementKey === undefined ? {} : { operationRequirementKey: requirementKey };
    const recovery = readVerifiedGatewayRecovery(scope);
    if (scope.authMethod !== 'system' && readVerifiedGatewayWorkload(scope) === undefined && recovery === undefined) {
      return { _tag: 'Assertion', scope };
    }
    return recovery === undefined
      ? { _tag: 'RegisteredAssertion', declarationKey, ...required, scope }
      : {
          _tag: 'RegisteredAssertion',
          declarationKey,
          ...required,
          recoveryRequestHash: computeCanonicalValueHash(decodedRequest),
          scope,
        };
  },
});

/**
 * The worker asks as its own verified, claimed delivery; the issuer re-proves the claim and the live lease. `consumer` is the
 * entrypoint of the worker itself: the manifest binds each requirement to exactly one consuming entrypoint.
 * `legalEntityId` is the intent's own company: the issuer compares it with the delivery's originating invocation and
 * refuses a company that invocation did not run in, so it is never dropped to get an answer.
 */
export const workerOwnerCall = (
  context: OutboxWorkerHandlerContext,
  consumer: Exclude<OwnerAskConsumer, typeof OWNER_ASK_CONSUMERS.SUBMIT>,
  legalEntityId?: GatewayWorkloadSubject['legalEntityId'],
): OwnerCall => ({
  correlation: () => context.correlationId ?? context.deliveryId,
  mayAsk: (ask) => ownerAskRequirementKey(consumer, ask) !== undefined,
  subjectFor: ({ ask, declarationKey }) => {
    const requirementKey = ownerAskRequirementKey(consumer, ask);
    const subject: GatewayWorkloadSubject = { _tag: 'RegisteredWorkload', context, declarationKey };
    const scoped = legalEntityId === undefined ? subject : { ...subject, legalEntityId };
    return requirementKey === undefined ? scoped : { ...scoped, operationRequirementKey: requirementKey };
  },
});
