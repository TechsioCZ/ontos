import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Layer, Option, Redacted, Schema } from 'effect';
import type { Cause } from 'effect';
import { Flag } from 'effect/cli';
import type { CliError } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { decodeJwt } from 'jose';

import {
  GatewayContextV2ClaimsSchema,
  STOREFRONT_ACCESS_TOKEN_USE,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import {
  commerceStorefrontApiApiContract as edge,
  commerceStorefrontApiReadinessSchema,
} from '../../verticals/commerce-storefront-api/shared/api.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import { ownerCallContext, signIn } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import { loadConfig } from './config.mts';
import { decodeAnswer, exchange } from './http.mts';
import type { JsonBody } from './http.mts';
import { check, ProofRecorder, ProofRecorderLive } from './report.mts';
import { idempotencyKey } from './seed.mts';
import { edgeRequest, issueToken, questionOf } from './storefront.mts';
import type { StorefrontRoute } from './storefront.mts';

const origin = 'https://ontos.web-revolution.cz';
export const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const storefront = 'ontos-demo-search';
const phase = 'storefront';

class GuestProofRefused extends Schema.TaggedError<GuestProofRefused>()('GuestProofRefused', {
  message: Schema.String,
}) {}
export const refuse = (message: string) => new GuestProofRefused({ message });
export const failed = (step: string, expected: string) => stepFailed(phase, step, expected, 'not confirmed');
const readBudget = Effect.timeoutOrElse({
  duration: '10 seconds',
  orElse: () => Effect.fail(failed('DEV read', 'response within 10 seconds')),
});

// The public edge publishes the app container's release. Its schema requires every readiness check and no skew.
const ready = Effect.fn('GuestProof.ready')(function* ready(sha: string) {
  const http = yield* HttpClient.HttpClient;
  const answer = yield* exchange(http, HttpClientRequest.get(`${origin}${edge.readinessPath}`)).pipe(readBudget);
  const status = decodeAnswer(commerceStorefrontApiReadinessSchema, answer);
  if (
    answer.status !== 200 ||
    Option.isNone(status) ||
    status.value.marker.appId !== edge.ownerId ||
    status.value.marker.surface !== 'api' ||
    status.value.marker.sourceRevision !== sha ||
    status.value.marker.buildMarker.length === 0
  ) {
    return yield* failed('DEV readiness', 'healthy pinned storefront release');
  }
  return status.value.marker.buildMarker;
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
  { owner }: Target,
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

const validSha = (sha: string) => /^[a-f0-9]{40}$/u.test(sha);

const guestTransport = Effect.fn('GuestProof.transport')(function* guestTransport(
  { client, config }: Target,
  sha: string,
  build: string,
) {
  // Local decoding can only veto a mismatch. The real edge authenticates each storefront request.
  const issued = yield* issueToken(config, client).pipe(readBudget);
  const claims = issued.token.pipe(
    Option.flatMap(Option.liftThrowable(({ access_token }) => decodeJwt(access_token))),
    Option.flatMap(Schema.decodeUnknownOption(GatewayContextV2ClaimsSchema, { onExcessProperty: 'error' })),
    Option.getOrUndefined,
  );
  if (
    issued.answer.status !== 200 ||
    Option.isNone(issued.token) ||
    claims?.tokenUse !== STOREFRONT_ACCESS_TOKEN_USE ||
    claims.targetBuildMarker !== build ||
    claims.principal.tenantId !== tenantId ||
    claims.principal.legalEntityId !== legalEntityId ||
    claims.principal.principalId !== client.clientId ||
    claims.principal.trustedStorefrontId !== client.storefrontAppId
  ) {
    return yield* refuse('Storefront client binding or release mismatch.');
  }
  const token = Redacted.make(issued.token.value.access_token);
  const http = yield* HttpClient.HttpClient;
  const pinned = ready(sha).pipe(
    Effect.flatMap((current) =>
      current === build ? Effect.void : Effect.fail(failed('DEV release', 'unchanged build')),
    ),
  );
  const post = (route: StorefrontRoute, body: JsonBody) =>
    exchange(http, edgeRequest(config, route, token, body)).pipe(readBudget);
  return { compositionRevision: claims.compositionRevision, pinned, post };
});

// Listing never opens a staff session. Defer client setup until the proof has validated its question and evidence.
export const listingGuest = Effect.fn('GuestProof.listing')(function* listingGuest(sha: string) {
  if (!validSha(sha)) {
    return yield* refuse('Require --sha <full DEV commit>.');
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

const prepare = Effect.fn('GuestProof.prepare')(function* prepare(
  audience: string,
  { apply, sha }: { readonly apply: boolean; readonly sha: string },
) {
  if (!apply || !validSha(sha)) {
    return yield* refuse('Require --apply and --sha <full DEV commit>.');
  }
  const target = yield* loadTarget;
  const { owner } = target;
  const build = yield* ready(sha);
  const session = yield* signIn(phase, origin, { ...owner, legalEntityId });
  yield* Effect.addFinalizer(() =>
    session.client.authentication.signOut({}).pipe(Effect.timeout('10 seconds'), Effect.ignore),
  );
  yield* requireOwner(session, target);
  const { compositionRevision, pinned, post } = yield* guestTransport(target, sha, build);
  if (compositionRevision !== session.compositionRevision) {
    return yield* refuse('Storefront client and owner composition mismatch.');
  }
  const runId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const read = Effect.fn('GuestProof.read')(function* read(route: StorefrontRoute, query: string) {
    const answer = yield* post(route, questionOf(route, query));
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
    yield* Console.log(`Checking DEV release and owner access for ${step}.`);
    yield* pinned;
    yield* requireOwner(session, target);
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
  return { action, pinned, read, runId, sha };
});

export type GuestProof = Effect.Success<ReturnType<typeof prepare>>;
export const proofFlags = {
  apply: Flag.Boolean('apply').pipe(
    Flag.withDefault(false),
    Flag.withDescription('Apply one new, governed DEV proof.'),
  ),
  sha: Flag.String('sha').pipe(Flag.withDescription('Full commit currently deployed to DEV')),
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
