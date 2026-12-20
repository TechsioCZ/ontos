import type { FileSystem } from 'effect';
import { stepFailed } from '../search-local/outcomes.mts';
import { Clock, Context, Effect, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import {
  CommerceSessionReferenceSchema,
  ExternalUserSubjectSchema,
} from '../../verticals/commerce-customer-context/shared/portal-auth-contracts.ts';
import { COMMERCE_PORTAL_AUTH_INTERNAL_BASE_PATH } from '../../verticals/commerce-customer-context/shared/deployment-paths.ts';
import { unitApiBaseUrl } from '../ops/owner-runtime-configuration.mts';
import { readHostedUnits } from '../zerops/hosted-units.mts';
import { exchange } from './http.mts';

const authenticated = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      account: Schema.Struct({ email: Schema.String, name: Schema.String }),
      session: Schema.Struct({
        ...ExternalUserSubjectSchema.fields,
        authenticatedAt: Schema.DateTimeUtcFromString,
        createdAt: Schema.DateTimeUtcFromString,
        expiresAt: Schema.DateTimeUtcFromString,
        policyVersion: Schema.String,
        sessionRef: CommerceSessionReferenceSchema,
        updatedAt: Schema.DateTimeUtcFromString,
      }),
      state: Schema.Literal('authenticated'),
    }),
  ),
);

const refused = () =>
  stepFailed('storefront', 'private portal session', 'authenticated customer session', 'not confirmed');
export const readPrivateSession = (session: Redacted.Redacted, subject: Redacted.Redacted, origin: string) =>
  Effect.gen(function* read() {
    const cookie = Redacted.value(session);
    if (
      !URL.canParse(origin) ||
      new URL(origin).origin !== origin ||
      new URL(origin).protocol !== 'https:' ||
      !/^(?:__Secure-)?commerce-portal\.session_token=[^;,\s]+$/u.test(cookie)
    ) {
      return yield* refused();
    }
    const units = yield* readHostedUnits;
    const [owner, duplicate] = units.filter(({ id }) => id === 'commerce-customer-context');
    if (
      !owner ||
      duplicate ||
      !Number.isInteger(owner.port) ||
      owner.port < 1 ||
      owner.port > 65_535 ||
      units.some((unit) => unit !== owner && unit.port === owner.port)
    ) {
      return yield* refused();
    }
    const base = unitApiBaseUrl(`http://127.0.0.1:${String(owner.port)}`, owner.id);
    const answer = yield* exchange(
      yield* HttpClient.HttpClient,
      HttpClientRequest.get(`${base}${COMMERCE_PORTAL_AUTH_INTERNAL_BASE_PATH}/get-session`).pipe(
        HttpClientRequest.setHeaders({ cookie, origin }),
      ),
    );
    const receipt = authenticated(answer.body);
    if (
      answer.status !== 200 ||
      Option.isNone(receipt) ||
      receipt.value.session.providerSubjectId !== Redacted.value(subject) ||
      Redacted.value(subject).trim() === '' ||
      receipt.value.session.expiresAt.epochMilliseconds <= (yield* Clock.currentTimeMillis)
    ) {
      return yield* refused();
    }
    return receipt.value.session;
  }).pipe(
    Effect.mapError(refused),
    Effect.updateContext((context: Context.Context<HttpClient.HttpClient | FileSystem.FileSystem>) =>
      Context.add(context, FetchHttpClient.RequestInit, { cache: 'no-store', credentials: 'omit', redirect: 'error' }),
    ),
    Effect.withTracerEnabled(false),
  );

export const verifiedSessionExpiry = (session: Redacted.Redacted, subject: Redacted.Redacted, trustedOrigin: string) =>
  readPrivateSession(session, subject, trustedOrigin).pipe(
    Effect.map(({ expiresAt }) => Redacted.make(expiresAt.epochMilliseconds)),
  );
