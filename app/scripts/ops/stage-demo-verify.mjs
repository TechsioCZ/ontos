// One post-deploy verification pass of stage (no load: the stage Workers CPU budget is capped).
// Signs in as a persona, times three authenticated /cs documents, checks the OAuth metadata and the
// storefront homes (each must list products: an empty frame that answers 200 fails), then signs the session out through the native action even when a check
// failed. A page document slower than DOCUMENT_ACCEPTANCE_MS is reported as a GitHub warning and does not
// fail the pass; every status, transport, session and timeout failure does. OAuth metadata and the auth
// writes are checked for status only, because the page budget is not their contract.
// usage: STAGE_SHELL_URL=https://<shell> STAGE_STOREFRONT_URL=https://<storefront> \
//   [STAGE_STOREFRONT_URLS=https://<a>,https://<b>,…] node scripts/ops/stage-demo-verify.mjs
// (the deploy workflow exports both from app/topology/stage-edge.json)
import { NodeRuntime } from '@effect/platform-node';
import { Clock, Config, Console, Data, Duration, Effect, Option, Redacted, Ref, Schema } from 'effect';

import { SignInPayloadSchema } from '../../apps/shell-super-app/shared/browser-api.ts';
import {
  problemDetailsContentType,
  problemDetailsFields,
} from '../../packages/shared-contracts/src/problem-details.ts';

const DEFAULT_PERSONA = 'management@najempark.demo';
export const DEFAULT_PASSWORD = Redacted.make('password1234');
const REQUEST_TIMEOUT_MS = 60_000;
const SIGN_OUT_TIMEOUT_MS = 10_000;

/** Page budget for a document response, reported as a warning. Deliberately has no environment or flag override. */
export const DOCUMENT_ACCEPTANCE_MS = 1500;

/**
 * A healthy storefront home today is 160–290 kB; the empty frame N1 answered during the 2026-11-13 outage was 70 kB.
 * A home below this floor fails even when it answers 200. The product count is the primary assertion.
 */
export const STOREFRONT_HOME_MIN_BYTES = 100_000;
/** A product card or link on a storefront home: every storefront links its products under `/produkt/`. */
const PRODUCT_LINK = /href="[^"]*\/produkt\//gu;
/** What a storefront renders when its catalogue read failed (the Merchandise problem or its codes). */
const UNAVAILABLE_MARKERS = [
  'RecordsUnavailableProblem',
  'merchandise_persistence_unavailable',
  'read_handler_unavailable',
];

/**
 * The storefront home's content contract: at least one product link, no "catalogue unavailable" marker, and not a
 * near-empty frame. Returns the failures (empty when the home is healthy).
 * @param {string} label The probe label.
 * @param {string} html The home's document.
 * @returns {string[]} The problems found, empty for a healthy home.
 */
export const storefrontHomeProblems = (label, html) => {
  const problems = [];
  const products = html.match(PRODUCT_LINK)?.length ?? 0;
  if (products === 0) {
    problems.push(`${label} lists no product`);
  }
  const marker = UNAVAILABLE_MARKERS.find((entry) => html.includes(entry));
  if (marker !== undefined) {
    problems.push(`${label} shows the catalogue as unavailable (${marker})`);
  }
  const bytes = new TextEncoder().encode(html).length;
  if (bytes < STOREFRONT_HOME_MIN_BYTES) {
    problems.push(`${label} is ${String(bytes)} bytes, below the ${String(STOREFRONT_HOME_MIN_BYTES)}-byte floor`);
  }
  return problems;
};

/** The gateway's authentication problem on the wire: every RFC 9457 member the gateway sends, with its own type. */
const GatewayAuthenticationRequiredSchema = Schema.fromJsonString(
  Schema.Struct({
    ...problemDetailsFields,
    status: Schema.Literal(401),
    type: Schema.Literal('https://ontos.dev/problems/gateway-authentication-required'),
  }),
);
const QUOTED_STRING = /"(?:[^"\\]|\\.)*"/gu;
/** A scheme opens a challenge and is followed by a space or nothing; a parameter is followed by "=", spaced or not. */
const CHALLENGE_SCHEME = /^(?<scheme>[\w!#$%&'*+.^`|~-]+)(?:\s(?!\s*=)|$)/u;

/**
 * Whether a WWW-Authenticate value, which may list several challenges, offers the API key scheme.
 * @param {string} challenges The header value, as Fetch joins repeated fields.
 */
const offersApiKey = (challenges) =>
  challenges
    .replaceAll(QUOTED_STRING, '""')
    .split(',')
    .some((part) => CHALLENGE_SCHEME.exec(part.trim())?.groups?.['scheme']?.toLowerCase() === 'apikey');

/**
 * The Symmy REST ingress's answer to a caller without a key: the gateway's whole 401 authentication problem with the
 * API key challenge, never a redirect into the web app or its HTML. A status other than 401 is the only problem
 * reported for that answer. Media types and authentication schemes compare without case, as HTTP defines them.
 * @param {{ status: number, location: string | null, contentType: string | null, challenge: string | null, body: string }} answer The unauthenticated answer.
 * @returns {{ reason: 'body' | 'content' | 'status', problem: string }[]} The problems found, empty for the expected answer.
 */
export const symmyIngressAnswerProblems = ({ body, challenge, contentType, location, status }) => {
  if (status !== 401) {
    const redirectedTo = location === null ? '' : ` to ${location}`;
    return [{ problem: `answered ${String(status)}${redirectedTo}, not 401`, reason: 'status' }];
  }
  /** @type {{ problem: string, reason: 'body' | 'content' | 'status' }[]} */
  const problems = [];
  const mediaType = (contentType ?? '').split(';')[0]?.trim().toLowerCase();
  if (mediaType !== problemDetailsContentType) {
    problems.push({ problem: `answered content-type ${contentType ?? 'none'}`, reason: 'content' });
  }
  if (!offersApiKey(challenge ?? '')) {
    problems.push({ problem: 'answered without the ApiKey challenge', reason: 'content' });
  }
  if (Option.isNone(Schema.decodeUnknownOption(GatewayAuthenticationRequiredSchema)(body))) {
    problems.push({
      problem: `answered not the gateway authentication problem: ${body.slice(0, 200)}`,
      reason: 'body',
    });
  }
  return problems;
};

/** A request or body read failed at the private fetch adapter. */
export const StageTransportError = Data.TaggedError('StageTransportError');

/** A typed probe failure retained in the verification report. */
export class StageVerificationFailure extends Data.TaggedError('StageVerificationFailure') {
  /**
   * @param {string} label The probe that failed.
   * @param {'transport' | 'body' | 'content' | 'status' | 'session' | 'timeout' | 'payload' | 'summary'} reason The failed contract.
   * @param {string} message The operator-facing failure description.
   */
  constructor(label, reason, message) {
    super({ message });
    this.label = label;
    this.reason = reason;
  }
}

/**
 * @typedef {{
 *   status: number,
 *   headers: Headers,
 *   body: Effect.Effect<string, InstanceType<typeof StageTransportError>>
 * }} StageResponse
 */

/**
 * @typedef {(url: string, init: RequestInit) => Effect.Effect<StageResponse, InstanceType<typeof StageTransportError>>} StageTransport
 */

/**
 * Native Promises remain inside this private HTTP edge. The probe owns the abort signal and scope
 * for both receiving headers and consuming the body.
 * @type {StageTransport}
 */
const fetchTransport = (url, init) =>
  Effect.tryPromise({
    catch: (cause) => Object.assign(new StageTransportError(undefined), { message: String(cause) }),
    try: fetch.bind(globalThis, url, init),
  }).pipe(
    Effect.map((response) => ({
      body: Effect.tryPromise({
        catch: (cause) => Object.assign(new StageTransportError(undefined), { message: String(cause) }),
        try: response.text.bind(response),
      }),
      headers: response.headers,
      status: response.status,
    })),
  );

/** @param {StageResponse} response The session cookies whose lifetime this pass owns. */
const sessionCookie = (response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');

/** @param {bigint} started The monotonic clock reading at the start of a probe. */
const elapsedMillis = (started) =>
  Clock.monotonicTimeNanos.pipe(Effect.map((now) => Duration.toMillis(Duration.nanos(now - started))));

/** @param {StageVerificationFailure[]} failures The pass-local report. */
const recordInto =
  (failures) =>
  /** @param {StageVerificationFailure} failure A typed failure to retain. */
  (failure) =>
    Effect.sync(() => {
      failures.push(failure);
    });

/** @param {string} label The request whose transport failed. */
const transportFailure =
  (label) =>
  /** @param {InstanceType<typeof StageTransportError>} error The private transport diagnostic. */
  (error) =>
    new StageVerificationFailure(label, 'transport', `${label} failed: ${error.message}`);

/** @param {AbortController} controller The probe's request and body lifetime. */
const abortRequest = (controller) => Effect.sync(() => controller.abort());

/**
 * @param {StageTransport} transport The Effect-shaped HTTP port.
 * @param {StageVerificationFailure[]} failures The pass-local report.
 * @param {string[]} warnings The pass-local page budget overruns.
 */
const makeProbe = (transport, failures, warnings) => {
  const recordFailure = recordInto(failures);
  /**
   * @param {string} label The probe label.
   * @param {string} url The absolute endpoint.
   * @param {{budgetMs?: number, init?: RequestInit, onBody?: (body: string) => string[], onResponse?: (response: StageResponse) => Effect.Effect<void>, timeoutMs?: number}} [options] Probe policy.
   */
  return (
    label,
    url,
    { budgetMs, init, onBody = () => [], onResponse = () => Effect.void, timeoutMs = REQUEST_TIMEOUT_MS } = {},
  ) =>
    Effect.scoped(
      Effect.gen(function* probeDocument() {
        const started = yield* Clock.monotonicTimeNanos;
        const controller = yield* Effect.acquireRelease(
          Effect.sync(() => new AbortController()),
          abortRequest,
        );
        // Register an issued session before body consumption can fail or be interrupted.
        const response = yield* Effect.uninterruptibleMask((restore) =>
          restore(
            transport(url, { ...init, redirect: 'manual', signal: controller.signal }).pipe(
              Effect.mapError(transportFailure(label)),
            ),
          ).pipe(Effect.tap(onResponse)),
        );
        const elapsed = yield* elapsedMillis(started);
        const body = yield* response.body.pipe(
          Effect.catchTag('StageTransportError', (error) =>
            recordFailure(new StageVerificationFailure(label, 'body', `${label} body failed: ${error.message}`)).pipe(
              Effect.as(null),
            ),
          ),
        );
        const total = yield* elapsedMillis(started);
        yield* Console.log(
          `${label} ${response.status} ttfb=${(elapsed / 1000).toFixed(2)}s total=${(total / 1000).toFixed(2)}s`,
        );
        if (response.status === 200 && body !== null) {
          yield* Effect.forEach(
            onBody(body),
            (problem) => recordFailure(new StageVerificationFailure(label, 'content', problem)),
            { discard: true },
          );
        }
        if (response.status !== 200) {
          yield* recordFailure(new StageVerificationFailure(label, 'status', `${label} answered ${response.status}`));
        } else if (budgetMs !== undefined && total > budgetMs) {
          yield* Effect.sync(() => {
            warnings.push(`${label} took ${Math.round(total)}ms, over the ${budgetMs}ms page budget`);
          });
        }
      }),
    ).pipe(
      // Resource finalizers are masked; the timed child must still be interruptible at its deadline.
      Effect.interruptible,
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(new StageVerificationFailure(label, 'timeout', `${label} timed out after ${timeoutMs}ms`)),
      }),
      Effect.catchTag('StageVerificationFailure', recordFailure),
    );
};

/**
 * @param {ReturnType<typeof makeProbe>} probe The pass-local probe.
 * @param {string} shellUrl The Shell origin that issued the session.
 */
const signOutSession =
  (probe, shellUrl) =>
  /** @param {Ref.Ref<string>} session The session issued to this verification pass. */
  (session) =>
    Ref.get(session).pipe(
      Effect.flatMap((cookie) =>
        cookie === ''
          ? Effect.void
          : probe('sign-out', `${shellUrl}/shell-super-app-api/auth/sign-out`, {
              init: { headers: { cookie, origin: shellUrl }, method: 'POST' },
              timeoutMs: SIGN_OUT_TIMEOUT_MS,
            }),
      ),
    );

/**
 * @param {Ref.Ref<string>} session The session issued to this verification pass.
 * @param {ReturnType<typeof recordInto>} recordFailure The pass-local report sink.
 */
const receiveSession =
  (session, recordFailure) =>
  /** @param {StageResponse} response The sign-in headers, before body consumption. */
  (response) => {
    const cookie = sessionCookie(response);
    return Ref.set(session, cookie).pipe(
      Effect.andThen(
        cookie === ''
          ? recordFailure(
              new StageVerificationFailure('sign-in', 'session', 'sign-in answered without a session cookie'),
            )
          : Effect.void,
      ),
    );
  };

/**
 * The probe of one storefront home: status, budget and its content contract ({@link storefrontHomeProblems}).
 * @param {ReturnType<typeof makeProbe>} probe The pass-local probe.
 * @param {number} count How many storefronts the pass checks (one keeps the plain label).
 */
const storefrontHome =
  (probe, count) =>
  /** @param {string} origin The storefront origin. */
  (origin) => {
    const label = count === 1 ? 'storefront home' : `storefront home ${new URL(origin).host}`;
    return probe(label, `${origin}/cs`, {
      budgetMs: DOCUMENT_ACCEPTANCE_MS,
      onBody: (html) => storefrontHomeProblems(label, html),
    });
  };

/**
 * Runs one sequential verification pass and retains typed failures and page budget warnings without
 * skipping later probes.
 * Clock and Console come from Effect services; tests replace only the Effect-shaped HTTP port.
 * @param {object} options The pass configuration.
 * @param {Redacted.Redacted} [options.password] The persona's password.
 * @param {string} [options.persona] The account the pass signs in with.
 * @param {string} options.shellUrl The Shell origin.
 * @param {string} options.storefrontUrl The storefront origin.
 * @param {readonly string[]} [options.storefrontUrls] Every storefront whose home is checked (default: storefrontUrl).
 * @param {StageTransport} [options.transport] The HTTP transport.
 * @returns {Effect.Effect<{failures: StageVerificationFailure[], warnings: string[]}>} Failures in probe order,
 * including finalization, and the page budget overruns.
 */
export const verifyStage = ({
  password = DEFAULT_PASSWORD,
  persona = DEFAULT_PERSONA,
  shellUrl,
  storefrontUrl,
  storefrontUrls = [storefrontUrl],
  transport = fetchTransport,
}) =>
  Effect.suspend(() => {
    /** @type {StageVerificationFailure[]} */
    const failures = [];
    /** @type {string[]} */
    const warnings = [];
    const recordFailure = recordInto(failures);
    const probe = makeProbe(transport, failures, warnings);
    const pass = Effect.gen(function* verifyOwnedSession() {
      yield* Effect.forEach(
        ['oauth-authorization-server', 'oauth-protected-resource'],
        (label) => probe(label, `${shellUrl}/.well-known/${label}`),
        { concurrency: 1, discard: true },
      );
      const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(SignInPayloadSchema)))({
        email: persona,
        password,
      }).pipe(
        Effect.mapError(
          () => new StageVerificationFailure('sign-in', 'payload', 'sign-in payload did not match the Shell contract'),
        ),
      );
      const session = yield* Effect.acquireRelease(Ref.make(''), signOutSession(probe, shellUrl));
      yield* probe('sign-in', `${shellUrl}/shell-super-app-api/auth/sign-in`, {
        init: {
          body,
          headers: { 'content-type': 'application/json', origin: shellUrl },
          method: 'POST',
        },
        onResponse: receiveSession(session, recordFailure),
      });
      const cookie = yield* Ref.get(session);
      if (cookie !== '') {
        yield* Effect.forEach(
          [1, 2, 3],
          (attempt) =>
            probe(`/cs #${attempt} (${persona})`, `${shellUrl}/cs`, {
              budgetMs: DOCUMENT_ACCEPTANCE_MS,
              init: { headers: { cookie } },
            }),
          { concurrency: 1, discard: true },
        );
      }
      yield* Effect.forEach(storefrontUrls, storefrontHome(probe, storefrontUrls.length), {
        concurrency: 1,
        discard: true,
      });
    });
    return Effect.scoped(pass).pipe(
      Effect.catchTag('StageVerificationFailure', recordFailure),
      Effect.as({ failures, warnings }),
    );
  });

/**
 * @param {string} value A comma-separated list of storefront origins.
 * @returns {string[]} The origins, trimmed, without empty entries.
 */
const storefrontOrigins = (value) =>
  value
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');

/** @param {StageTransport} [transport] The private transport replaced only by tests. */
export const verifyStageFromConfig = (transport = fetchTransport) =>
  Effect.gen(function* verifyStageCommand() {
    const settings = yield* Config.all({
      persona: Config.String('STAGE_VERIFY_PERSONA').pipe(Config.withDefault(DEFAULT_PERSONA)),
      shellUrl: Config.String('STAGE_SHELL_URL'),
      storefrontUrl: Config.String('STAGE_STOREFRONT_URL'),
      storefrontUrls: Config.String('STAGE_STOREFRONT_URLS').pipe(Config.map(storefrontOrigins), Config.option),
    });
    const { storefrontUrls, ...rest } = settings;
    const origins = Option.getOrElse(storefrontUrls, () => [rest.storefrontUrl]);
    const { failures, warnings } = yield* verifyStage({
      ...rest,
      storefrontUrls: origins.length > 0 ? origins : [rest.storefrontUrl],
      transport,
    });
    yield* Effect.forEach(warnings, (warning) => Console.log(`::warning title=Stage page budget::${warning}`), {
      discard: true,
    });
    if (failures.length > 0) {
      yield* Effect.fail(
        new StageVerificationFailure(
          'stage verification',
          'summary',
          `stage verification FAILED: ${failures.map((failure) => failure.message).join('; ')}`,
        ),
      );
    }
    yield* Console.log('stage verification PASS');
  }).pipe(Effect.tapError((failure) => Console.error(failure.message)));

if (import.meta.main) {
  NodeRuntime.runMain(verifyStageFromConfig(), { disableErrorReporting: true });
}
