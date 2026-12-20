import { randomUUID } from 'node:crypto';
import { Clock, Context, Effect, Option, Redacted, Schema } from 'effect';
import type { FileSystem } from 'effect';
import type { HttpClient } from 'effect/http';
import { FetchHttpClient } from 'effect/http';
import { resolveExternalSubject } from '../../packages/shared-contracts/src/external-identity-client.ts';
import { ResolveExternalSubjectRequestSchema } from '../../packages/shared-contracts/src/external-identity.ts';
import { COMMERCE_PORTAL_AUTH_PUBLIC_BASE_PATH } from '../../verticals/commerce-customer-context/shared/deployment-paths.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import type { PortalEndpoint } from './customers.mts';
import { readPrivateSession } from './private-session.mts';
import { SHELL_API } from './http.mts';
import type { PortalSignIn } from './portal.mts';

interface Authority {
  readonly apiKey: Redacted.Redacted;
  readonly compositionRevision: string;
  readonly portal: PortalEndpoint;
  /** Trusted DEV configuration, never a URL from a credential or a session response. */
  readonly shellOrigin: string;
  readonly tenantId: string;
}
const refused = () =>
  stepFailed(
    'storefront',
    'business actor binding',
    'live portal session and active tenant binding',
    'binding not confirmed',
  );
const uuid = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const origin = (value: string) =>
  URL.canParse(value) && new URL(value).protocol === 'https:' && new URL(value).origin === value;

const invalidAuthority = (
  { apiKey, compositionRevision, portal, shellOrigin, tenantId }: Authority,
  login: Pick<PortalSignIn, 'authBaseUrl' | 'session' | 'status' | 'subject'>,
) => {
  const { authBaseUrl, trustedOrigin } = portal;
  return (
    !origin(shellOrigin) ||
    !origin(trustedOrigin) ||
    login.authBaseUrl !== authBaseUrl ||
    authBaseUrl !== `${shellOrigin}${COMMERCE_PORTAL_AUTH_PUBLIC_BASE_PATH}` ||
    !uuid(tenantId) ||
    !Redacted.isRedacted(apiKey) ||
    !/^[!-~]+$/u.test(Redacted.value(apiKey)) ||
    !Schema.is(ResolveExternalSubjectRequestSchema.fields.compositionRevision)(compositionRevision)
  );
};
export const resolveBusinessBinding = (
  authority: Authority,
  login: Pick<PortalSignIn, 'authBaseUrl' | 'session' | 'status' | 'subject'>,
) =>
  Effect.gen(function* bind() {
    const {
      apiKey,
      compositionRevision,
      portal: { trustedOrigin },
      shellOrigin,
      tenantId,
    } = authority;
    if (
      invalidAuthority(authority, login) ||
      login.status !== 201 ||
      Option.isNone(login.session) ||
      Option.isNone(login.subject)
    ) {
      return yield* refused();
    }
    const { authenticationNamespaceId, expiresAt, providerSubjectId, sessionRef, subjectType } =
      yield* readPrivateSession(login.session.value, login.subject.value, trustedOrigin);
    const expires = expiresAt.epochMilliseconds;
    // Only the cookie read proves possession. Shell resolves this exact subject, without echoing it.
    const payload = yield* Schema.decodeUnknownEffect(ResolveExternalSubjectRequestSchema)({
      authenticationNamespaceId,
      authenticationRef: sessionRef,
      compositionRevision,
      providerSubjectId,
      subjectType,
    });
    const binding = yield* resolveExternalSubject(payload, {
      apiKey,
      baseUrl: shellOrigin + SHELL_API,
      requestCorrelation: randomUUID(),
    });
    if (
      binding.authenticationNamespaceId !== authenticationNamespaceId ||
      binding.tenantId !== tenantId ||
      !uuid(binding.principalId) ||
      expires <= (yield* Clock.currentTimeMillis)
    ) {
      return yield* refused();
    }
    return { recipient: { principalId: binding.principalId, tenantId }, subject: login.subject.value };
  }).pipe(
    Effect.mapError(refused),
    Effect.updateContext((context: Context.Context<HttpClient.HttpClient | FileSystem.FileSystem>) =>
      Context.add(context, FetchHttpClient.RequestInit, { cache: 'no-store', credentials: 'omit', redirect: 'error' }),
    ),
    Effect.withTracerEnabled(false),
  );
