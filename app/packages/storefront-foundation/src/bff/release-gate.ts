import '../d24/server-only.ts';
import type {
  StorefrontMarketChoices,
  StorefrontMarketSelection,
  StorefrontPublicOutcome,
  StorefrontRequestContext,
} from '@app/storefront-url-contracts';
import { Duration, Effect, Match, Option, Result } from 'effect';

import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import type { OwnerFactsError } from '../resolution/owner-answer.ts';
import { fixedTextOf, publicResponseOf, responseFor, waitHeader } from '../resolution/public-response.ts';
import { StorefrontUrlResolution } from '../resolution/url-resolution.ts';
import type { ResolutionDiagnostic } from '../resolution/resolution-diagnostic.ts';
import type { MarketSelectionRequiredError } from './market-selection-required-error.ts';
import { selectionOfCookie } from './market-selection.ts';
import type { PageRefusedError } from './page-refused-error.ts';
import { buildRequestContext, hostOfRequest } from './request-context.ts';
import { applySafeHeaders, safeHeaders } from './security-headers.ts';
import type { SecurityHeaderOptions } from './security-headers.ts';
import { retryAfterOfUnavailable } from '../d24/owner-unavailable-retry-error.ts';

type OkOutcome = Extract<StorefrontPublicOutcome, { readonly outcome: 'OK' }>;

/** What the gate needs of an incoming request; a framework request is adapted to it. */
export interface GateRequest {
  readonly headers: Headers;
  readonly method: string;
  readonly rawPath: string;
  readonly rawQuery: string;
}

/** What went wrong in a mandatory read, as far as a visitor may be told. */
export type MandatoryReadFailure = MarketSelectionRequiredError | OwnerFactsError | PageRefusedError;

export type GateDecision<View> =
  /** Every mandatory read succeeded: the framework may now render, with these headers and no others of its own. */
  | {
      readonly context: StorefrontRequestContext;
      readonly headers: Headers;
      readonly kind: 'RENDER';
      readonly outcome: OkOutcome;
      readonly view: View;
    }
  /**
   * Answered here: a refusal, a redirect, a required Market choice, an outage. Nothing was rendered and nothing needs to be.
   * A required choice also states the owner's choices, for an application that offers them.
   */
  | { readonly choices?: StorefrontMarketChoices; readonly kind: 'ANSWER'; readonly response: Response };

export interface ReleaseGateOptions<View, Failure extends MandatoryReadFailure, Requirements> {
  /** The most time the mandatory reads of one page may take together. */
  readonly deadline?: Duration.Input;
  /**
   * The soonest an absent answer (404) leaves, counted from the request's arrival at the gate: a hidden target makes its
   * owner do more than an unknown address does, and the timing of the answer must not tell the two apart. It hides only a
   * difference between answers that are both faster than it. None unless the deployment states one.
   */
  readonly notFoundFloor?: Duration.Input | undefined;
  readonly profile: StorefrontDeploymentProfile;
  /**
   * Everything the page cannot be answered without. Nothing is committed to the response until it all succeeded. The
   * Market the address resolution read for the request is in `context.market`: a page reads that one and does not ask the
   * owner again (the homepage has none yet, and reads its own). The Market the visitor chose, if they did, is passed on
   * too: a read must not ask for a choice they already made.
   */
  readonly reads: (page: {
    readonly context: StorefrontRequestContext;
    readonly marketSelection?: StorefrontMarketSelection;
    readonly outcome: OkOutcome;
  }) => Effect.Effect<View, Failure, Requirements>;
  readonly request: GateRequest;
  /** How the headers of every answer and of a released page are made; the deployment's own policy. */
  readonly security?: SecurityHeaderOptions;
}

const DEFAULT_DEADLINE = Duration.seconds(8);

/** The fixed body of a refusal with this status. */
export const answerBody = fixedTextOf;

/** A refusal with its fixed body, safe headers and no more; a HEAD gets the same without the body. */
export const answer = (
  method: string,
  status: number,
  extra: Readonly<Record<string, string>> = {},
  security: SecurityHeaderOptions = {},
): Response => {
  const body = answerBody(status);
  const headers = applySafeHeaders(new Headers({ 'content-type': 'text/plain; charset=utf-8', ...extra }), security);
  headers.set('content-length', String(new TextEncoder().encode(body).byteLength));
  return new Response(method.toUpperCase() === 'HEAD' ? null : body, { headers, status });
};

/**
 * What the log keeps of an owner's own answer: its code, its correlation id and the lifecycle it states of the
 * application, and nothing else of it.
 */
const ownerEvidenceOf = (owner: Pick<ResolutionDiagnostic, 'correlationId' | 'ownerCode' | 'storefrontLifecycle'>) =>
  withOptional(
    withOptional(withOptional({}, 'ownerCode', owner.ownerCode), 'ownerCorrelation', owner.correlationId),
    'storefrontLifecycle',
    owner.storefrontLifecycle,
  );

/** The reason class of a failed read and the owner's evidence; its cause stays out of the log. */
const evidenceOf = (failure: Exclude<MandatoryReadFailure, MarketSelectionRequiredError>) =>
  Match.value(failure).pipe(
    Match.tag('PageRefusedError', ({ refusal }) => ({ refusal: refusal.outcome, ...ownerEvidenceOf(refusal) })),
    Match.tag('OwnerCapabilityMissingError', ({ capability, reason }) => ({ capability, reason })),
    Match.orElse((owner) => ({ reason: owner.reason, ...ownerEvidenceOf(owner) })),
  );

/**
 * The server's record of a page the gate could not answer, under the correlation id its caller put on the log: the class
 * of the failure and the status, and nothing of the request, the visitor or the target. An outage is a warning and
 * absence is information.
 */
const recordUnanswered = (failure: string, status: number, evidence: Readonly<Record<string, string>> = {}) =>
  (status >= 429 ? Effect.logWarning : Effect.logInfo)('The storefront page was not answered', {
    failure,
    status,
    ...evidence,
  });

/**
 * The response of a public outcome that is not a page: the one projection of the outcome to status, headers and body
 * (`publicResponseOf`), made safe. A redirect leaves only for an origin the deployment approved.
 */
const responseOfOutcome = (
  method: string,
  outcome: Exclude<StorefrontPublicOutcome, { readonly outcome: 'OK' }>,
  profile: StorefrontDeploymentProfile,
  security: SecurityHeaderOptions,
): Response => {
  const { body, headers, status } = responseFor(
    publicResponseOf(
      outcome,
      profile.approvedHosts.map(({ origin }) => origin),
    ),
    method,
  );
  return new Response(body, { headers: applySafeHeaders(new Headers(headers), security), status });
};

const answerOfFailure = (
  method: string,
  failure: Exclude<MandatoryReadFailure, MarketSelectionRequiredError>,
  security: SecurityHeaderOptions,
): Response =>
  Match.value(failure).pipe(
    Match.tag('PageRefusedError', () => answer(method, 404, {}, security)),
    Match.tag('OwnerRateLimitedError', ({ retryAfterSeconds }) =>
      answer(method, 429, waitHeader(retryAfterSeconds), security),
    ),
    Match.tag('OwnerUnavailableError', (unavailable) => {
      const wait = retryAfterOfUnavailable(unavailable);
      return answer(method, 503, waitHeader(wait), security);
    }),
    Match.orElse(() => answer(method, 503, {}, security)),
  );

/** What the gate decides, as soon as it knows. */
const decide = Effect.fnUntraced(function* decide<View, Failure extends MandatoryReadFailure, Requirements>({
  deadline = DEFAULT_DEADLINE,
  profile,
  reads,
  request,
  security = {},
}: ReleaseGateOptions<View, Failure, Requirements>) {
  const method = request.method.toUpperCase();
  const rawHost = hostOfRequest(profile, request.headers);
  // The deployment's own allowlist comes before anything is asked of anyone: a host it does not approve is answered as an
  // absent address, however the resolution would have judged it, and the visitor's request reaches no owner.
  if (rawHost === undefined || !profile.approvedHosts.some(({ host }) => host === rawHost)) {
    yield* recordUnanswered('HOST_NOT_APPROVED', 404);
    return { kind: 'ANSWER', response: answer(method, 404, {}, security) } as const;
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return { kind: 'ANSWER', response: answer(method, 405, { allow: 'GET, HEAD' }, security) } as const;
  }
  const marketSelection = selectionOfCookie(request.headers.get('cookie'));
  const resolution = yield* (yield* StorefrontUrlResolution).resolve(
    withOptional({ rawHost, rawPath: request.rawPath, rawQuery: request.rawQuery }, 'marketSelection', marketSelection),
  );
  const { publicOutcome } = resolution;
  if (publicOutcome.outcome !== 'OK') {
    const response = responseOfOutcome(method, publicOutcome, profile, security);
    return publicOutcome.outcome === 'SELECTION_REQUIRED'
      ? ({ choices: publicOutcome.choices, kind: 'ANSWER', response } as const)
      : ({ kind: 'ANSWER', response } as const);
  }
  const context = yield* buildRequestContext(
    withOptional(
      { profile, rawHost, resolved: { application: publicOutcome.application, language: publicOutcome.language } },
      'market',
      resolution.market,
    ),
  ).pipe(Effect.result);
  if (Result.isFailure(context)) {
    yield* recordUnanswered('RequestContextRefusedError', 404, { refusal: context.failure.reason });
    return { kind: 'ANSWER', response: answer(method, 404, {}, security) } as const;
  }
  const outcome = publicOutcome;
  const page = withOptional({ context: context.success, outcome }, 'marketSelection', marketSelection);
  const done = yield* reads(page).pipe(Effect.timeoutOption(deadline), Effect.result);
  if (Result.isFailure(done)) {
    const failure: MandatoryReadFailure = done.failure;
    return yield* Match.value(failure).pipe(
      Match.tag('MarketSelectionRequiredError', ({ choices }) =>
        Effect.succeed({
          choices,
          kind: 'ANSWER',
          response: responseOfOutcome(method, { choices, outcome: 'SELECTION_REQUIRED' }, profile, security),
        } as const),
      ),
      Match.orElse((other) => {
        const response = answerOfFailure(method, other, security);
        return recordUnanswered(other._tag, response.status, evidenceOf(other)).pipe(
          Effect.as({ kind: 'ANSWER', response } as const),
        );
      }),
    );
  }
  if (Option.isNone(done.success)) {
    yield* recordUnanswered('DEADLINE', 503);
    return { kind: 'ANSWER', response: answer(method, 503, {}, security) } as const;
  }
  return {
    context: context.success,
    headers: safeHeaders(security),
    kind: 'RENDER',
    outcome,
    view: done.success.value,
  } as const;
});

/**
 * The gate every storefront page passes through. The address is resolved, and for a page its mandatory reads all
 * complete, before a status, a header or a byte is committed; if any fails, the whole response is a refusal and no
 * partially rendered page ever reaches a visitor. GET and HEAD decide identically and differ only in carrying no body.
 * Nothing it answers is cacheable, carries a validator or a revealing header, or tells a hidden target from an absent
 * one. It sends nothing of the visitor to an owner but the Market they chose: the reads see the context, never the request.
 */
export const releaseGate = Effect.fn('ReleaseGate.releaseGate')(function* gate<
  View,
  Failure extends MandatoryReadFailure,
  Requirements,
>(options: ReleaseGateOptions<View, Failure, Requirements>) {
  const [took, decision] = yield* Effect.timed(decide(options));
  if (decision.kind === 'ANSWER' && decision.response.status === 404) {
    yield* Duration.fromInputUnsafe(options.notFoundFloor ?? 0).pipe(Duration.subtract(took), Effect.sleep);
  }
  return decision;
});
