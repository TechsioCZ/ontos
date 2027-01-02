import { Effect, Predicate, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClientError } from 'effect/http';
import { withGatewaySpan } from './browser-propagation.ts';
import { ReferenceGatewayCredentialsSchema } from './reference-gateway.ts';

import {
  DocumentCompositionRevisionError,
  adoptCompositionRevision,
  getDocumentCompositionRevision,
} from './document-composition-revision.ts';
import { isDocumentAppDenied } from './document-denied-apps.ts';
import { GatewayContextResponseSchema, GatewayForbiddenProblemSchema, issueGatewayContext } from './gateway-context.ts';
import type {
  GatewayContextClientError,
  GatewayContextClientOptions,
  GatewayContextResponse,
} from './gateway-context.ts';

export type OperationGatewayIssuer<Audience extends string, Failure> = (
  payload: { readonly audience: Audience; readonly compositionRevision: string },
  options?: GatewayContextClientOptions,
) => Effect.Effect<GatewayContextResponse, Failure>;

export type OperationGatewayAttempt<Success, Failure> = (
  authorizationHeader: string,
  target: Pick<GatewayContextResponse, 'apiBaseUrl' | 'compositionRevision'>,
) => Effect.Effect<Success, Failure>;

export interface OperationGatewayOptions extends GatewayContextClientOptions {
  /**
   * `'caller'`: an uncertain commit returns at once, for a caller that proves the outcome with its own governed reads.
   * Omitted, the gateway asks again with the same idempotency key until Core can say whether the Action committed.
   */
  readonly uncertainCommit?: 'caller';
}

// eslint-disable-next-line effect-native/require-context-service-for-service-interface -- This browser gateway is an audience-bound value, not an injectable application service. expires: 2027-03-31.
export interface OperationGateway<IssuerFailure> {
  readonly invoke: <Success, AttemptFailure>(
    attempt: OperationGatewayAttempt<Success, AttemptFailure>,
    options?: OperationGatewayOptions,
  ) => Effect.Effect<Success, IssuerFailure | AttemptFailure | DocumentCompositionRevisionError | Schema.SchemaError>;
}

const deniedAudienceProblem = GatewayForbiddenProblemSchema.make({
  detail: 'The authenticated principal cannot open this module in the current company.',
  status: GatewayForbiddenProblemSchema.fields.status.literal,
  title: 'Gateway context forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});

/**
 * The document session's issuer. An audience the shell's composition found definitely denied fails as the issuer's
 * own GatewayForbiddenProblem without a request (see document-denied-apps.ts); modules still authorize every call.
 */
const skippingDeniedAudiences =
  (
    issuer: OperationGatewayIssuer<string, GatewayContextClientError>,
  ): OperationGatewayIssuer<string, GatewayContextClientError> =>
  (payload, options = {}) =>
    Effect.suspend(() =>
      options.baseUrl === undefined && options.cookie === undefined && isDocumentAppDenied(payload.audience)
        ? Effect.fail(deniedAudienceProblem)
        : issuer(payload, options),
    );

const browserGatewayContextIssuer = skippingDeniedAudiences(issueGatewayContext);

const revisionMismatch = 'revision-mismatch';
const isReloadRequired = Predicate.isTagged('GatewayReloadRequiredProblem');
const isTransientProblem = Schema.is(
  Schema.Union([
    Schema.Struct({ code: Schema.Literal('action_permission_check_failed') }),
    Schema.Struct({ status: Schema.Literal(503) }),
    Schema.Struct({ response: Schema.Struct({ status: Schema.Literals([502, 503]) }) }),
  ]),
);

/**
 * A deploy switched the release this document was opened with: the Shell refuses an assertion for the old revision,
 * or the module API refuses the old revision or module build with a plain 409.
 */
const releaseChanged = <E>(error: E): boolean =>
  isReloadRequired(error) ||
  (Schema.is(DocumentCompositionRevisionError)(error) && error.reason === revisionMismatch) ||
  (HttpClientError.isHttpClientError(error) &&
    error.response?.status === 409 &&
    error.request.url.includes('/module-api/'));

/**
 * The tab can no longer reach the release its document was built from: only a page reload loads the new one
 * (`reloadKeepingDrafts` keeps the unsaved drafts across it).
 */
export const releaseGone = <E>(error: E): boolean =>
  Predicate.isTagged(error, 'DocumentCompositionRevisionError') || isReloadRequired(error);

/** Short outages while a deploy switches instances (the owner's permission check, the Shell issuer). */
const transientlyUnavailable = <E>(error: E): boolean =>
  Predicate.isTagged(error, 'GatewayUnavailableProblem') ||
  isTransientProblem(error) ||
  (HttpClientError.isHttpClientError(error) && (error.response?.status === 502 || error.response?.status === 503));

const revisionMetaPattern = /<meta\b[^>]*\bname="ontos-composition-revision"[^>]*>/u;
const revisionContentPattern = /\bcontent="(?<revision>[\da-f]{64})"/u;

/** The release the Shell serves now, read from a fresh render of this page (the document's own pin stays sealed). */
const currentReleaseRevision = Effect.gen(function* readCurrentReleaseRevision() {
  const fetchPage = yield* FetchHttpClient.Fetch;
  // Keep the request cancellable until its body is read, not only until headers arrive.
  const controller = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (current) => Effect.sync(() => current.abort()),
  );
  const response = yield* Effect.tryPromise((): PromiseLike<Response> =>
    fetchPage(globalThis.location.href, {
      headers: { accept: 'text/html', 'cache-control': 'no-cache' },
      signal: controller.signal,
    }),
  );
  return response.status === 200 ? yield* Effect.tryPromise((): PromiseLike<string> => response.text()) : '';
}).pipe(
  Effect.scoped,
  Effect.map((html) => {
    const tag = revisionMetaPattern.exec(html)?.[0];
    return tag === undefined ? undefined : revisionContentPattern.exec(tag)?.groups?.['revision'];
  }),
  Effect.timeout('15 seconds'),
  Effect.orElseSucceed((): string | undefined => undefined),
);

const isUncertainCommit = Schema.is(
  Schema.Struct({ resolution: Schema.Literal('RESOLVE_COMMIT'), retryCommand: Schema.Literal(false) }),
);

/** A 409 a caller may answer with a new command; an already committed Action (`retryCommand: false`) is not one. */
const isRestartableConflict = <E>(error: E): boolean =>
  Predicate.hasProperty(error, 'status') &&
  error.status === 409 &&
  !(Predicate.hasProperty(error, 'retryCommand') && error.retryCommand === false) &&
  !releaseChanged(error);

/** Attempts of one call across a deploy: the release switch takes about a minute on stage. */
const RECOVERY_ROUNDS = 6;
const recoveryDelayMillis = (round: number) => (round === 0 ? 0 : 1500 * round);

/**
 * Runs `once` and, when a deploy got in the way, adopts the new release and runs it again with the same inputs (the
 * caller's idempotency key included), so an open editor saves without a reload. When the new release still refuses
 * the tab after every round, the call fails as one `DocumentCompositionRevisionError` (`releaseGone`), whichever
 * refusal came last, so every editor offers the reload. Other failures pass through.
 *
 * An uncertain commit (503) is asked again too: for the same key Core answers a committed Action with its saved reply
 * and never commits it twice, so this is how the caller learns that its Action went through.
 * When that repeat meets a conflict, the call fails as the uncertain commit: callers restart a plain conflict with a
 * new key, and an Action whose commit was uncertain must never be started a second time.
 */
const recoveringAcrossDeploys = <Success, Failure>(
  once: Effect.Effect<Success, Failure>,
  uncertainCommit: OperationGatewayOptions['uncertainCommit'],
) => {
  const recover = (
    error: Failure,
    round: number,
    earlierUncertainty?: Failure,
  ): Effect.Effect<Success, Failure | DocumentCompositionRevisionError> => {
    if (!('document' in globalThis) || (uncertainCommit === 'caller' && isUncertainCommit(error))) {
      return Effect.fail(error);
    }
    const uncertainty = earlierUncertainty ?? (isUncertainCommit(error) ? error : undefined);
    if (uncertainty !== undefined && isRestartableConflict(error)) {
      return Effect.fail(uncertainty);
    }
    if (round >= RECOVERY_ROUNDS) {
      return Effect.fail(
        releaseChanged(error)
          ? new DocumentCompositionRevisionError({ cause: error, reason: revisionMismatch })
          : error,
      );
    }
    const retry = Effect.matchEffect(once, {
      onFailure: (nextFailure) => recover(nextFailure, round + 1, uncertainty),
      onSuccess: Effect.succeed,
    });
    if (releaseChanged(error)) {
      return Effect.sleep(recoveryDelayMillis(round)).pipe(
        Effect.andThen(currentReleaseRevision),
        Effect.flatMap((revision) => {
          if (revision !== undefined) {
            adoptCompositionRevision(revision);
          }
          return retry;
        }),
      );
    }
    if (transientlyUnavailable(error)) {
      return Effect.sleep(500 + recoveryDelayMillis(round)).pipe(Effect.andThen(retry));
    }
    return Effect.fail(error);
  };
  return Effect.matchEffect(once, { onFailure: (failure) => recover(failure, 0), onSuccess: Effect.succeed });
};

const makeOperationGatewayWithIssuer = <Audience extends string, IssuerFailure>(
  audience: Audience,
  issuer: OperationGatewayIssuer<Audience, IssuerFailure>,
): OperationGateway<IssuerFailure> => {
  const acquireFor = (compositionRevision: string, options: GatewayContextClientOptions) =>
    issuer({ audience, compositionRevision }, options).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(GatewayContextResponseSchema, { onExcessProperty: 'error' })),
    );

  return {
    invoke: <Success, AttemptFailure>(
      attempt: OperationGatewayAttempt<Success, AttemptFailure>,
      options: OperationGatewayOptions = {},
    ) =>
      recoveringAcrossDeploys(
        getDocumentCompositionRevision().pipe(
          Effect.flatMap((documentRevision) =>
            acquireFor(documentRevision, options).pipe(
              Effect.flatMap(
                ({
                  apiBaseUrl,
                  compositionRevision,
                  token,
                }): Effect.Effect<Success, AttemptFailure | DocumentCompositionRevisionError> => {
                  if (compositionRevision !== documentRevision) {
                    return Effect.fail(new DocumentCompositionRevisionError({ reason: revisionMismatch }));
                  }
                  const authorization = Redacted.make(`Bearer ${token}`);
                  return attempt(Redacted.value(authorization), { apiBaseUrl, compositionRevision });
                },
              ),
            ),
          ),
        ),
        options.uncertainCommit,
      ).pipe(withGatewaySpan),
  };
};

export function makeOperationGateway<const Audience extends string>(
  audience: Audience,
): OperationGateway<GatewayContextClientError>;
export function makeOperationGateway<const Audience extends string, IssuerFailure>(
  audience: Audience,
  acquire: OperationGatewayIssuer<Audience, IssuerFailure>,
): OperationGateway<IssuerFailure>;
export function makeOperationGateway<const Audience extends string, IssuerFailure>(
  audience: Audience,
  acquire?: OperationGatewayIssuer<Audience, IssuerFailure>,
): OperationGateway<GatewayContextClientError | IssuerFailure> {
  // Generated boundaries can pass the default issuer explicitly. Every invocation
  // still acquires its own single-use assertion, including concurrent attempts.
  return acquire === undefined || Object.is(acquire, issueGatewayContext)
    ? makeOperationGatewayWithIssuer(audience, browserGatewayContextIssuer)
    : makeOperationGatewayWithIssuer(audience, acquire);
}

/** Acquire an assertion for every receiving provider audience. */
export const makeReferenceGatewayCredentials = (audiences: readonly string[]) =>
  Effect.forEach(
    audiences,
    (audience) =>
      makeOperationGateway(audience).invoke((authorization) =>
        Effect.succeed({ audience, authorization: Redacted.make(authorization) }),
      ),
    { concurrency: 1 },
  ).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(ReferenceGatewayCredentialsSchema))),
    Effect.map(Redacted.make),
  );
