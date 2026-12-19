import { requireModuleOperation } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import {
  CurrentStorefrontApplicationForbiddenProblemSchema,
  CurrentStorefrontApplicationRequestSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
import type {
  CurrentStorefrontApplicationRequest,
  CurrentStorefrontApplicationResponse,
  StorefrontChannel,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { executeCurrentStorefrontApplicationWithAuthorization } from '@app/storefront-registry-contracts/current-storefront-application/client';
import { Context, DateTime, Effect, Layer, Match, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

/*
 * Content's binding to Storefront Registry's published Current read: the one place that turns its answer into whether
 * a Storefront context may be used now. Content reaches no table, source or provider of that owner, sends the requester
 * and nobody else, and asks again every time: nothing is remembered and nothing is inferred.
 */

/** The requirement of the module manifest that covers the call `selection.change` makes. */
export const CHANGE_SELECTION_STOREFRONT_REQUIREMENT =
  'commerce.content.requirement.change-selection-storefront-current';

/** How long an Action waits for the owner, so its transaction is never held for an owner that does not answer. */
const ACTION_ANSWER_TIMEOUT = '10 seconds';

export interface StorefrontContext {
  readonly channel: StorefrontChannel;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

/**
 * What the owner confirms now. A confirmation names the registration it confirms, so that an application id registered
 * again is never taken for the one before it. `NOT_ELIGIBLE` is the owner's answer that the Storefront is not Current for the channel,
 * `NOT_PERMITTED` that it refuses this requester, and `OWNER_UNAVAILABLE` that there is no answer to hold to.
 */
export type StorefrontConfirmation =
  | {
      readonly nextApplicabilityBoundary?: string;
      /** The channels the confirmed registration publishes to anyone, when it states them. */
      readonly publicPublicationChannels?: readonly StorefrontChannel[];
      readonly storefrontApplicationId: string;
      readonly verification: 'ELIGIBLE';
    }
  | { readonly verification: 'NOT_ELIGIBLE' | 'NOT_PERMITTED' | 'OWNER_UNAVAILABLE' };

/** The declared call of the running read; Core carries the requester, the credential and the route. */
export interface StorefrontRead {
  readonly call: (
    request: CurrentStorefrontApplicationRequest,
  ) => Effect.Effect<CallOutcome<CurrentStorefrontApplicationResponse>>;
}

/** The admitted Action execution whose requester is relayed. */
export interface StorefrontActionExecution {
  readonly compositionRevision: string;
  readonly scope: OperationalScope;
}

export class StorefrontContextVerifier extends Context.Service<
  StorefrontContextVerifier,
  {
    /** Asks for a read, through its declared call, with no transaction of the read open. */
    readonly confirm: (context: StorefrontContext, read: StorefrontRead) => Effect.Effect<StorefrontConfirmation>;
    /** Asks for the running `selection.change`, under its requirement. */
    readonly verify: (
      context: StorefrontContext,
      execution: StorefrontActionExecution,
    ) => Effect.Effect<StorefrontConfirmation>;
  }
>()('@app/content/integrations/storefront-context-verifier/StorefrontContextVerifier') {}

const NOT_ELIGIBLE: StorefrontConfirmation = { verification: 'NOT_ELIGIBLE' };
const NOT_PERMITTED: StorefrontConfirmation = { verification: 'NOT_PERMITTED' };
const OWNER_UNAVAILABLE: StorefrontConfirmation = { verification: 'OWNER_UNAVAILABLE' };

/** The question about this context at this instant. */
const askedNow = Effect.fnUntraced(function* askedNow({ channel, storefrontAppId, tenantId }: StorefrontContext) {
  const effectiveAt = DateTime.formatIso(yield* DateTime.now);
  return yield* Schema.decodeEffect(CurrentStorefrontApplicationRequestSchema)({
    effectiveAt,
    requestedChannel: channel,
    storefrontAppId,
    tenantId,
  });
});

/**
 * The owner's answer, held to the question. The published schema already requires a `CURRENT` answer to apply at the
 * asked instant and to allow the asked channel; an answer about anything else, or a `CURRENT` one that does not name
 * the registration it is about, is no answer.
 */
const judged = (
  asked: CurrentStorefrontApplicationRequest,
  answer: CurrentStorefrontApplicationResponse,
): StorefrontConfirmation => {
  if (
    answer.tenantId !== asked.tenantId ||
    answer.storefrontAppId !== asked.storefrontAppId ||
    answer.requestedChannel !== asked.requestedChannel ||
    answer.effectiveAt !== asked.effectiveAt
  ) {
    return OWNER_UNAVAILABLE;
  }
  return Match.value(answer).pipe(
    Match.discriminatorsExhaustive('outcome')({
      CHANNEL_NOT_ALLOWED: () => NOT_ELIGIBLE,
      CURRENT: ({
        nextApplicabilityBoundary,
        publicPublicationChannels,
        storefrontApplicationId,
      }): StorefrontConfirmation => {
        if (storefrontApplicationId === undefined) {
          return OWNER_UNAVAILABLE;
        }
        const confirmed: Extract<StorefrontConfirmation, { readonly verification: 'ELIGIBLE' }> = {
          storefrontApplicationId,
          verification: 'ELIGIBLE',
        };
        const withBoundary =
          nextApplicabilityBoundary === undefined ? confirmed : { ...confirmed, nextApplicabilityBoundary };
        return publicPublicationChannels === undefined ? withBoundary : { ...withBoundary, publicPublicationChannels };
      },
      NOT_CURRENT: () => NOT_ELIGIBLE,
      NOT_FOUND: () => NOT_ELIGIBLE,
      STALE: () => OWNER_UNAVAILABLE,
      UNAVAILABLE: () => OWNER_UNAVAILABLE,
      UNVERIFIABLE: () => OWNER_UNAVAILABLE,
    }),
  );
};

const confirm = (context: StorefrontContext, read: StorefrontRead) =>
  askedNow(context).pipe(
    Effect.flatMap((asked) =>
      read.call(asked).pipe(
        Effect.map((outcome) =>
          Match.value(outcome).pipe(
            Match.tag('Ok', ({ value }) => judged(asked, value)),
            Match.tag('Forbidden', () => NOT_PERMITTED),
            Match.tag('NotFound', 'Rejected', 'Unavailable', () => OWNER_UNAVAILABLE),
            Match.exhaustive,
          ),
        ),
      ),
    ),
    Effect.catchTag('SchemaError', () => Effect.succeed(OWNER_UNAVAILABLE)),
  );

const isRequesterRefusal = Schema.is(CurrentStorefrontApplicationForbiddenProblemSchema);

/**
 * What a failed relay means. Only the owner's refusal of the requester says so; everything else, also a relayed
 * credential the owner does not accept, is no answer about anyone.
 */
export const confirmationOfFailure = <Failure>(failure: Failure): StorefrontConfirmation =>
  isRequesterRefusal(failure) ? NOT_PERMITTED : OWNER_UNAVAILABLE;

/** The tag of a failure, which names its kind and carries no credential, request or message. */
const failureTag = <Failure>(failure: Failure): string =>
  Predicate.hasProperty(failure, '_tag') && Predicate.isString(failure._tag) ? failure._tag : 'Untagged';

/**
 * The call of `selection.change`: the requester relayed as itself, with no company, to the owner the gateway names,
 * under the composition the Action was admitted under.
 */
const relayRequester = Effect.fn('ContentStorefront.relayRequester')(function* relayRequester(
  context: StorefrontContext,
  { compositionRevision, scope }: StorefrontActionExecution,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  yield* requireModuleOperation(CHANGE_SELECTION_STOREFRONT_REQUIREMENT);
  const asked = yield* askedNow(context);
  const delegation = yield* acquireDelegatedGatewayContext(
    {
      audience: 'storefront-registry',
      callingAppId: 'content',
      legalEntityScope: 'tenant',
      requestCorrelation: scope.correlationId,
      subject: { _tag: 'Assertion', scope },
    },
    crypto,
  );
  if (delegation.compositionRevision !== compositionRevision) {
    return OWNER_UNAVAILABLE;
  }
  const answer = yield* executeCurrentStorefrontApplicationWithAuthorization(
    asked,
    delegation.authorization,
    scope.correlationId,
    { baseUrl: new URL(delegation.apiBaseUrl), compositionRevision },
  );
  return judged(asked, answer);
});

/** The production verifier: it asks Storefront Registry, and holds anything but its answer as no confirmation. */
export const StorefrontContextVerifierLive = Layer.effect(
  StorefrontContextVerifier,
  Effect.gen(function* makeStorefrontContextVerifier() {
    const crypto = yield* SecureRandom.SecureRandom;
    const verify = (context: StorefrontContext, execution: StorefrontActionExecution) =>
      relayRequester(context, execution, crypto).pipe(
        Effect.timeout(ACTION_ANSWER_TIMEOUT),
        Effect.matchEffect({
          onFailure: (error) => {
            const confirmation = confirmationOfFailure(error);
            return confirmation.verification === 'NOT_PERMITTED'
              ? Effect.succeed(confirmation)
              : Effect.logWarning('Storefront Registry gave no answer to a selection change', {
                  failure: failureTag(error),
                }).pipe(Effect.as(confirmation));
          },
          onSuccess: (answer) => Effect.succeed(answer),
        }),
      );
    return { confirm, verify };
  }),
);
