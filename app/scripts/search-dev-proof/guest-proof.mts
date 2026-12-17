import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { NodeServices } from '@effect/platform-node';
import { Clock, Config, Console, Effect, Layer, Option, Redacted, Schema } from 'effect';
import type { Cause } from 'effect';
import { Flag } from 'effect/cli';
import type { CliError } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { commerceStorefrontApiApiContract as edge } from '../../verticals/commerce-storefront-api/shared/api.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { ownerCallContext, signIn } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import { loadConfig } from './config.mts';
import type { ProofAccount } from './config.mts';
import { exchange } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { devOrigin as origin, observeRelease, validSha } from './readiness.mts';
import { check, ProofRecorder, ProofRecorderLive } from './report.mts';
import { idempotencyKey } from './seed.mts';
import { bearerRevision, edgeRequest, issueToken, questionOf } from './storefront.mts';
import type { StorefrontRoute } from './storefront.mts';

export const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const storefront = 'ontos-demo-search';
const phase = 'storefront';

export class GuestProofRefused extends Schema.TaggedError<GuestProofRefused>()('GuestProofRefused', {
  message: Schema.String,
}) {}
export const refuse = (message: string) => new GuestProofRefused({ message });
export const failed = (step: string, expected: string) => stepFailed(phase, step, expected, 'not confirmed');
export const readBudget = Effect.timeoutOrElse({
  duration: '10 seconds',
  orElse: () => Effect.fail(failed('DEV read', 'response within 10 seconds')),
});

const ready = Effect.fn('GuestProof.ready')(function* ready(sha: string) {
  const { release } = yield* observeRelease;
  if (release === null || release.edgeSha !== sha) {
    return yield* failed('DEV readiness', 'healthy pinned storefront release');
  }
  return release.buildMarker;
});

const loadTarget = Effect.gen(function* loadTarget() {
  const home = yield* Config.String('HOME');
  // The shared loader records paths and client identifiers. Keep those diagnostics off this proof's output.
  const loaded = yield* loadConfig({
    accounts: `${home}/.config/ontos-dev/accounts.json`,
    devConfig: `${home}/.config/ontos-zerops/dev-config.json`,
    outPath: '/dev/null',
    storefrontApi: Option.none(),
    storefrontClient: `${home}/.config/ontos-dev/storefront-search-client.json`,
  }).pipe(
    Effect.updateService(ProofRecorder, (recorder) => ({
      ...recorder,
      add: (item) => recorder.add(check(item.phase, item.step, item.verdict)),
    })),
  );
  if (Option.isNone(loaded) || Option.isNone(loaded.value.storefrontClient)) {
    return yield* refuse('The existing private DEV proof configuration is required.');
  }
  const config = loaded.value;
  const client = loaded.value.storefrontClient.value;
  const { owner } = config.accounts;
  if (
    config.shellOrigin !== origin ||
    config.storefrontApi !== `${origin}${edge.apiPrefix}` ||
    config.demoTenant.tenantId !== tenantId ||
    config.demoTenant.legalEntityId !== legalEntityId ||
    owner.tenantId !== tenantId ||
    client.storefrontAppId !== storefront ||
    client.sellingLegalEntityId !== legalEntityId
  ) {
    return yield* refuse('Not the approved DEV Demo tenant, seller and storefront.');
  }
  return { client, config, owner };
});

type Target = Effect.Success<typeof loadTarget>;

// Check the signed-in identity again before each write, including a failure-path retirement or withdrawal.
const requireOwner = Effect.fn('GuestProof.requireOwner')(function* requireOwner(
  session: StaffSession,
  owner: ProofAccount,
) {
  const current = yield* session.client.authentication.currentSession({}).pipe(
    Effect.mapError(() => failed('owner session', 'authenticated Demo owner')),
    readBudget,
  );
  if (
    session.shellOrigin !== origin ||
    session.tenantId !== tenantId ||
    session.principalId !== owner.principalId ||
    current.state !== 'authenticated' ||
    current.identity.tenantId !== tenantId ||
    current.identity.legalEntityId !== legalEntityId ||
    current.identity.principalId !== owner.principalId ||
    current.identity.email !== owner.email ||
    current.identity.impersonating === true
  ) {
    return yield* failed('owner session', 'non-impersonated Demo owner in the approved company');
  }
  return yield* Effect.void;
});

const guestTransport = Effect.fn('GuestProof.transport')(function* guestTransport(
  { client, config }: Target,
  sha: string,
  build: string,
) {
  const issued = yield* issueToken(config, client).pipe(readBudget);
  const compositionRevision = bearerRevision(issued, client, config.demoTenant, build, yield* Clock.currentTimeMillis);
  if (compositionRevision === undefined || Option.isNone(issued.token)) {
    return yield* refuse('Storefront client binding or release mismatch.');
  }
  const token = Redacted.make(issued.token.value.access_token);
  const http = yield* HttpClient.HttpClient;
  const pinned = ready(sha).pipe(
    Effect.flatMap((current) =>
      current === build ? Effect.void : Effect.fail(failed('DEV release', 'unchanged build')),
    ),
  );
  const post = (route: StorefrontRoute, body: JsonBody) => exchange(http, edgeRequest(config, route, token, body));
  return { compositionRevision, pinned, post };
});

// Listing never opens a staff session. Defer client setup until the proof has validated its question and evidence.
export const listingGuest = Effect.fn('GuestProof.listing')(function* listingGuest(sha: string) {
  if (!validSha(sha)) {
    return yield* refuse('Require --sha <DEV storefront edge SHA>.');
  }
  const open = yield* Effect.cached(
    Effect.gen(function* open() {
      const target = yield* loadTarget;
      return yield* guestTransport(target, sha, yield* ready(sha));
    }),
  );
  const pinned = open.pipe(Effect.flatMap((guest) => guest.pinned));
  const read = Effect.fnUntraced(function* read(route: 'full' | 'listing', body: JsonBody) {
    const guest = yield* open;
    yield* guest.pinned;
    // The proof, not the transport, must verify the deliberate cross-operation 409.
    return yield* guest.post(route, body);
  });
  return { pinned, read };
});

/** What a Guest proof needs from its caller: the owner session, a pinned release check and the Guest transport. */
export interface GuestProofParts {
  readonly audience: 'catalog' | 'content';
  readonly owner: ProofAccount;
  readonly pinned: Effect.Effect<void, HarnessStepError, HttpClient.HttpClient>;
  readonly post: (
    route: StorefrontRoute,
    body: JsonBody,
  ) => Effect.Effect<Exchange, HarnessStepError, HttpClient.HttpClient>;
  /** A confirmed step of the proof, e.g. the record it created: printed by a command, recorded by the main run. */
  readonly progress: (step: string, detail: string) => Effect.Effect<void, never, ProofRecorder>;
  readonly runId: string;
  readonly session: StaffSession;
}

export const assembleGuestProof = ({ audience, owner, pinned, post, progress, runId, session }: GuestProofParts) => {
  const read = Effect.fn('GuestProof.read')(function* read(route: StorefrontRoute, query: string) {
    const answer = yield* post(route, questionOf(route, query)).pipe(readBudget);
    if (answer.status !== 200) {
      return yield* stepFailed(phase, route, 'HTTP 200', String(answer.status ?? 'transport failure'));
    }
    return answer;
  });
  // Serial actions only. If any preflight fails, even a release finalizer must not try to regain authority.
  let blocked = false;
  let pinnedOwnerUrl: string | undefined;
  const context = Effect.fn('GuestProof.context')(function* context(step: string) {
    if (blocked) {
      return yield* failed(step, 'unbroken release and authority');
    }
    blocked = true;
    yield* pinned;
    yield* requireOwner(session, owner);
    const issued = yield* ownerCallContext(session, phase, step, audience).pipe(readBudget);
    const { baseUrl } = issued;
    const marker = new URL(baseUrl).pathname.split('/').at(-2);
    if (
      issued.compositionRevision !== session.compositionRevision ||
      marker === undefined ||
      marker.length === 0 ||
      baseUrl !== `${origin}${moduleReleaseApiBaseUrl(audience, marker)}` ||
      (pinnedOwnerUrl !== undefined && pinnedOwnerUrl !== baseUrl)
    ) {
      return yield* failed(step, 'pinned owner gateway');
    }
    pinnedOwnerUrl = baseUrl;
    blocked = false;
    return issued;
  });
  const action = (step: string) =>
    ({
      audience,
      context: context(step),
      idempotencyKey: idempotencyKey({ runId }, step),
      phase,
      session,
      step,
    }) as const;
  return { action, pinned, progress, read, runId };
};

const prepare = Effect.fn('GuestProof.prepare')(function* prepare(
  audience: 'catalog' | 'content',
  { apply, sha }: { readonly apply: boolean; readonly sha: string },
) {
  if (!apply || !validSha(sha)) {
    return yield* refuse('Require --apply and --sha <DEV storefront edge SHA>.');
  }
  const target = yield* loadTarget;
  const { owner } = target;
  const build = yield* ready(sha);
  const session = yield* signIn(phase, origin, { ...owner, legalEntityId });
  yield* Effect.addFinalizer(() =>
    session.client.authentication.signOut({}).pipe(Effect.timeout('10 seconds'), Effect.ignore),
  );
  yield* requireOwner(session, owner);
  const { compositionRevision, pinned, post } = yield* guestTransport(target, sha, build);
  if (compositionRevision !== session.compositionRevision) {
    return yield* refuse('Storefront client and owner composition mismatch.');
  }
  const runId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  return assembleGuestProof({
    audience,
    owner,
    pinned,
    post,
    progress: (step, detail) => Console.log(detail.length === 0 ? `${step}.` : `${step}: ${detail}.`),
    runId,
    session,
  });
});

export type GuestProof = ReturnType<typeof assembleGuestProof>;
export const proofFlags = {
  apply: Flag.Boolean('apply').pipe(
    Flag.withDefault(false),
    Flag.withDescription('Apply one new, governed DEV proof.'),
  ),
  sha: Flag.String('sha').pipe(Flag.withDescription('Full source SHA of the installed DEV storefront edge unit')),
};

// Stay within the one five-minute guest token, with no renewal or retry.
export const withGuestProof = <E, R>(
  audience: 'catalog' | 'content',
  flags: { readonly apply: boolean; readonly sha: string },
  prove: (proof: GuestProof) => Effect.Effect<void, E, R>,
) => prepare(audience, flags).pipe(Effect.flatMap(prove), Effect.timeout('4 minutes'), Effect.scoped);

export const proofHttp = Layer.merge(
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' }),
);
export const proofServices = Layer.mergeAll(
  NodeServices.layer,
  ProofRecorderLive,
  SecureRandom.layerWebCrypto,
  proofHttp,
);
export const cliOptions = { renderErrors: false, version: '1.0.0' };

// Neither CLI parser failures nor owner/transport errors are safe to print verbatim.
type ProofFailure = Effect.Error<ReturnType<typeof prepare>> | CliError.CliError | Cause.TimeoutError;
export const reportFailure = (error: ProofFailure) =>
  Console.error(
    Schema.is(GuestProofRefused)(error)
      ? `FAIL DEV proof: ${error.message}`
      : 'FAIL DEV proof: stopped; inspect the last confirmed step before any new run.',
  );
