import { answerSearch, asksForSearch, SEARCH_CALL_BUDGET } from './search-response.ts';
import { CATEGORY_PATH, SEARCH_PATH } from '../search/search-wire.ts';
import type { GateRequest, SecurityHeaderOptions } from '@app/storefront-foundation/bff';
import {
  answer,
  applyAssetHeaders,
  applySafeHeaders,
  chooseMarket,
  dropConditionalHeaders,
  redactLogArguments,
  releaseGate,
  scriptNonceOf,
  sessionOfCookie,
} from '@app/storefront-foundation/bff';
import { pageBudgetExceeded } from '@app/storefront-foundation/d24';
import { b2bProductRouteOf } from '@app/storefront-foundation/host';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { Effect, Exit, Option, Ref, Schema } from 'effect';
import type { Cause, Redacted } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { frameworkNonces } from './framework-nonce.ts';
import { marketChoiceAnswer } from './market-choice-page.ts';
import { FrameworkScripts } from './framework-scripts.ts';
import { newPageHandoff, PAGE_HANDOFF_KEY, releasePage } from './page-handoff.ts';
import type { PageHandoff } from './page-handoff.ts';
import { pageCallBudget } from './page-call-budget.ts';
import { pageReads } from './page-reads.ts';
import { askedQuantityOf } from './purchase-response.ts';
import {
  newCorrelation,
  requestCorrelations,
  withCorrelationOf,
  withRequestIdentity,
} from './request-identity-seam.ts';
import { clearingStaleSelection } from './stale-market-selection.ts';
import { StorefrontSecurity } from './storefront-security.ts';

/** A 304 stands for a copy nobody re-read and a 206 is a part of a page: neither is released. */
const UNRELEASABLE_STATUSES: ReadonlySet<number> = new Set([206, 304]);

/** Bounds how long the framework may render a page the gate released. */
const RENDER_TIMEOUT = '35 seconds';

/**
 * The paths the framework serves by itself, whose answer no owner stands behind: its build output, uploaded files and
 * the two icons. They are not addresses of the storefront, so no host is resolved for them; their responses still carry
 * the safe headers, and keep their own caching and validators.
 */
export const FRAMEWORK_ASSET_PREFIXES: readonly string[] = ['/static/', '/upload/'];
export const FRAMEWORK_ASSET_FILES: readonly string[] = ['/favicon.ico', '/icon.png'];

/** The log levels of the framework's per-request monitors. */
const LOG_LEVELS = ['debug', 'error', 'info', 'trace', 'warn'] as const;

/** What the guard uses of the framework's per-request monitors: every log call of the server goes through one of these. */
export type GuardMonitors = Readonly<
  Record<(typeof LOG_LEVELS)[number], (message: string, ...args: unknown[]) => void>
>;

/** The server's per-request Hono context, as far as the guard uses it. */
export interface GuardContext {
  readonly get: (key: 'monitors') => GuardMonitors | undefined;
  readonly req: { readonly raw: Request };
  get res(): Response;
  set res(next: Response | null);
  readonly set: (key: typeof PAGE_HANDOFF_KEY, value: PageHandoff) => void;
}

/** What a framework request is to the gate: its method, headers, raw path and raw query, and nothing else of it. */
export const gateRequestOf = (request: Request): GateRequest => {
  const { pathname, search } = new URL(request.url);
  return { headers: request.headers, method: request.method, rawPath: pathname, rawQuery: search.replace(/^\?/u, '') };
};

const decideInPage = Effect.fn('StorefrontBff.decide')(function* decide(request: GateRequest) {
  const { profile } = yield* StorefrontDeployment;
  const security = yield* StorefrontSecurity;
  const session = Option.getOrUndefined(sessionOfCookie(request.headers.get('cookie')));
  const reads = pageReads(profile, askedQuantityOf(request.headers), session);
  const decided = yield* releaseGate({
    notFoundFloor: security.notFoundFloor,
    profile,
    reads,
    request,
    security,
  });
  // Optional reads may mask an owner outage. Never release a partially budgeted page.
  if (yield* pageBudgetExceeded) {
    return { kind: 'ANSWER', response: answer(request.method, 503, {}, security) } as const;
  }
  // A required Market choice is offered to the visitor; every other answer is the gate's own.
  return decided.kind === 'ANSWER' && decided.choices !== undefined
    ? ({
        kind: 'ANSWER',
        response: yield* marketChoiceAnswer(profile, request, decided.choices, decided.response),
      } as const)
    : decided;
});

/**
 * The gate for a request, with every read of its page under one budget and one correlation id, which is the one on the
 * server's records of the request and the one the Storefront API is told; a failure is written to the log, with its
 * cause, under that id.
 */
export const decideWithin = (calls: number, correlation?: string) => (request: GateRequest) =>
  decideInPage(request).pipe(
    Effect.tapCause((cause) => Effect.logError('The storefront request could not be answered', cause)),
    withRequestIdentity(calls, correlation),
  );

/** The gate for a request, under the call budget of the deployment's fullest page (`pageCallBudget`). */
export const decideStorefrontRequest = Effect.fn('StorefrontBff.decideRequest')(function* decideRequest(
  request: GateRequest,
  correlation?: string,
) {
  const { profile } = yield* StorefrontDeployment;
  return yield* decideWithin(pageCallBudget(profile), correlation)(request);
});

const ExemptionSchema = Schema.Literals(['ASSET', 'NONE', 'RESERVED']);
type Exemption = typeof ExemptionSchema.Type;

/** Which of the framework's own paths, or of the deployment's reserved ones, a path is. */
export const exemptionOf = (
  profile: Pick<StorefrontDeploymentProfile, 'reservedPaths'> & {
    readonly d24: Pick<StorefrontDeploymentProfile['d24'], 'channel'>;
  },
  pathname: string,
): Exemption => {
  if (
    FRAMEWORK_ASSET_FILES.includes(pathname) ||
    FRAMEWORK_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  ) {
    return 'ASSET';
  }
  // The B2B product page is the application's own address, not one the address authority decides.
  return b2bProductRouteOf(profile, pathname).kind === 'SERVED' ||
    [CATEGORY_PATH, SEARCH_PATH, ...profile.reservedPaths].some(
      (reserved) => pathname === reserved || pathname.startsWith(`${reserved}/`),
    )
    ? 'RESERVED'
    : 'NONE';
};

/**
 * Makes every log call through the request's monitors safe before the framework's own logger sees it: the framework's
 * error log carries the request's headers (everything but the cookie), so a credential, a session and an identifier in a
 * URL would be written to the log of the server.
 */
export const redactMonitors = (monitors: GuardMonitors, secrets: readonly Redacted.Redacted[]): void => {
  for (const level of LOG_LEVELS) {
    const write = monitors[level].bind(monitors);
    Reflect.set(monitors, level, (message: string, ...args: unknown[]) => {
      const [safeMessage, ...safeArgs] = redactLogArguments([message, ...args], secrets);
      write(String(safeMessage), ...safeArgs);
    });
  }
};

/**
 * Assigns a response as the context's own. Once `next()` has returned, the context is already finalized and a response
 * that is merely returned is thrown away, so it has to be assigned; assigning over an existing response, Hono copies its
 * headers onto the new one, so the old one is cleared first.
 */
export const replaceResponse = (context: GuardContext, response: Response): void => {
  context.res = null;
  context.res = response;
};

/** The two policies of a response: the one of a page the framework rendered, and the one of every other response. */
interface Policies {
  /** For the framework's HTML: the response's nonce and the hashes of the build's own inline scripts. */
  readonly page: SecurityHeaderOptions;
  /** For a response with no script of its own: an answer of the guard, an asset. */
  readonly plain: SecurityHeaderOptions;
}

/**
 * The framework's response with the safe headers and the policy for it. The body is the framework's and goes through
 * untouched, streamed as it comes: the inline scripts of a page are allowed by the nonce of this response, which the
 * framework itself wrote on those it renders per request (see `exposeNonceToFramework`), and by the hashes of the build's
 * own, never by what a script says, so a script that content or a visitor got into the page stays blocked.
 */
const securePage = (context: GuardContext, { page, plain }: Policies): void => {
  const rendered = context.res;
  const isHtml = rendered.headers.get('content-type')?.startsWith('text/html') === true;
  replaceResponse(
    context,
    new Response(rendered.body, {
      headers: applySafeHeaders(new Headers(rendered.headers), isHtml ? page : plain),
      status: rendered.status,
    }),
  );
};

/** The framework's own render of the request, bounded: its failure or its time out is a value, never a defect. */
type Rendering = Effect.Effect<Exit.Exit<Option.Option<void>, Cause.UnknownError>>;

/** Why a render that may not be served did not complete: a class of failure, nothing of what the framework threw. */
const unrenderedClassOf = Exit.match<Option.Option<void>, Cause.UnknownError, string, string>({
  onFailure: () => 'RENDER_FAILED',
  onSuccess: Option.match({ onNone: () => 'RENDER_TIMEOUT', onSome: () => 'RENDER_UNRELEASABLE' }),
});

/** The server's record of such a render, under the request's correlation id and nothing of the request. */
const recordUnrendered = (rendered: Exit.Exit<Option.Option<void>, Cause.UnknownError>, correlation: string) =>
  Effect.logWarning('The storefront page was not answered', {
    failure: unrenderedClassOf(rendered),
    status: 503,
  }).pipe(withCorrelationOf(correlation));

/** Lets the framework answer a path that is no address of the storefront, and makes its headers safe. */
const passThrough = Effect.fn('StorefrontBff.passThrough')(function* passThroughEffect(
  context: GuardContext,
  rendering: Rendering,
  exemption: Exclude<Exemption, 'NONE'>,
  policies: Policies,
  correlation: string,
) {
  const method = context.req.raw.method.toUpperCase();
  const finished = yield* rendering;
  if (Exit.isFailure(finished) || Option.isNone(finished.value)) {
    yield* recordUnrendered(finished, correlation);
    replaceResponse(context, answer(method, 503, {}, policies.plain));
    return;
  }
  if (exemption === 'RESERVED') {
    securePage(context, policies);
    return;
  }
  const served = context.res;
  replaceResponse(
    context,
    new Response(served.body, {
      headers: applyAssetHeaders(new Headers(served.headers), policies.plain),
      status: served.status,
    }),
  );
});

/** The framework's render of one request, with the nonce of its response and its correlation id standing beside it. */
const renderedUnder = <Rendered>(nonce: string, correlation: string, render: () => Rendered): Rendered =>
  frameworkNonces.run(nonce, () => requestCorrelations.run(correlation, render));

const prepareRendering = Effect.fn('StorefrontBff.prepareRendering')(function* prepare(
  context: GuardContext,
  next: () => PromiseLike<void>,
) {
  const security = yield* StorefrontSecurity;
  const scriptHashes = yield* Ref.get(yield* FrameworkScripts);
  const random = yield* SecureRandom.SecureRandom;
  const nonce = scriptNonceOf(yield* random.randomBytes(16));
  const policies: Policies = { page: { ...security, scriptHashes, scriptNonce: nonce }, plain: security };
  // The framework renders under the nonce of this response and writes it on the inline scripts it renders itself.
  // The route that renders it waits for the one page the gate releases, and for none when the gate releases none.
  const handoff = yield* newPageHandoff;
  const correlation = yield* newCorrelation;
  context.set(PAGE_HANDOFF_KEY, handoff);
  const rendering: Rendering = Effect.tryPromise(() => renderedUnder(nonce, correlation, () => next())).pipe(
    Effect.timeoutOption(RENDER_TIMEOUT),
    Effect.exit,
  );
  return { correlation, handoff, policies, rendering, security };
});

/** Static assets do not need a routing profile, but still use the framework's bounded, header-safe response. */
export const serveAsset = Effect.fn('StorefrontBff.serveAsset')(function* serveAsset(
  context: GuardContext,
  next: Parameters<typeof prepareRendering>[1],
) {
  const { correlation, handoff, policies, rendering } = yield* prepareRendering(context, next);
  yield* releasePage(handoff, Option.none());
  yield* passThrough(context, rendering, 'ASSET', policies, correlation);
  return Option.none<Response>();
});

/**
 * The storefront's pre-middleware: nothing is rendered until the page's mandatory reads have all succeeded. A refusal,
 * a redirect, a required Market choice (409, never indexed) or an outage is answered here (the response is some) and the
 * framework never renders it; the Market a visitor chose reaches the resolver and the page reads; any failure not
 * foreseen is a plain 503 that tells the visitor nothing. A page that is rendered (none) leaves with the safe headers,
 * a policy that allows the framework's own inline scripts by nonce and hash only, and none of the framework's own headers that reveal how it is built or
 * could make a validator of it. The framework's own paths and the deployment's reserved ones are not addresses: they
 * are let through, with the safe headers, and no host is resolved for them.
 */
export const guardStorefrontRequest = Effect.fn('StorefrontBff.guard')(function* guard(
  context: GuardContext,
  next: Parameters<typeof prepareRendering>[1],
) {
  const { credentials, profile } = yield* StorefrontDeployment;
  const { correlation, handoff, policies, rendering, security } = yield* prepareRendering(context, next);
  const monitors = context.get('monitors');
  if (monitors !== undefined) {
    redactMonitors(monitors, [credentials.clientId, credentials.clientSecret]);
  }
  const request = context.req.raw;
  if (asksForSearch(request)) {
    yield* releasePage(handoff, Option.none());
    return Option.some(yield* answerSearch(request).pipe(withRequestIdentity(SEARCH_CALL_BUDGET, correlation)));
  }
  const method = request.method.toUpperCase();
  const exemption = exemptionOf(profile, new URL(request.url).pathname);
  if (exemption !== 'NONE') {
    yield* releasePage(handoff, Option.none());
    yield* passThrough(context, rendering, exemption, policies, correlation);
    return Option.none<Response>();
  }
  // The one change a visitor can make: the Market they chose. Nothing of it renders, and no owner is asked.
  if (method === 'POST') {
    yield* releasePage(handoff, Option.none());
    return Option.some(yield* chooseMarket(profile, request, security).pipe(withCorrelationOf(correlation)));
  }
  const decided = yield* Effect.exit(decideStorefrontRequest(gateRequestOf(request), correlation));
  if (Exit.isFailure(decided)) {
    yield* releasePage(handoff, Option.none());
    return Option.some(answer(method, 503, {}, security));
  }
  if (decided.value.kind === 'ANSWER') {
    yield* releasePage(handoff, Option.none());
    return Option.some(yield* clearingStaleSelection(request.headers.get('cookie'), decided.value.response));
  }
  yield* releasePage(handoff, Option.some(decided.value.view.page));
  // No validator of ours exists to compare: nothing the framework renders may be answered 304 from a stale copy.
  dropConditionalHeaders(request.headers);
  const rendered = yield* rendering;
  if (Exit.isFailure(rendered) || Option.isNone(rendered.value) || UNRELEASABLE_STATUSES.has(context.res.status)) {
    yield* recordUnrendered(rendered, correlation);
    replaceResponse(context, answer(method, 503, {}, security));
    return Option.none<Response>();
  }
  securePage(context, policies);
  return Option.none<Response>();
});
