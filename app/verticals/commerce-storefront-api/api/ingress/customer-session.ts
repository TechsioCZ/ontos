import {
  COMMERCE_PORTAL_COOKIE_PREFIX,
  presentsStaffSession,
} from '@app/commerce-customer-context-contracts/portal-session';
import type { PortalSessionView } from '@app/commerce-customer-context-contracts/portal-session';
import { readPortalSession } from '@app/commerce-customer-context-contracts/portal-session/client';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import { ExternalSessionCredentialSchema } from '@app/shared-contracts/external-identity';
import { Config, Effect, Match, Predicate, Redacted, Schema } from 'effect';
import type { Option } from 'effect';

/*
 * The customer half of a channel request (#1418). The storefront backend presents the Commerce Portal session cookie
 * it holds; the edge keeps only portal-realm cookies, asks the pinned portal realm which session they prove, and never
 * records the value. Shell proves possession again before it issues any customer assertion.
 */

/** A presented session that is not usable now. It carries no cause: provider values may quote the credential. */
export class CustomerSessionRefused extends Schema.TaggedError<CustomerSessionRefused>()('CustomerSessionRefused', {
  code: Schema.Literals([
    'AUTHORIZATION_UNAVAILABLE',
    'CUSTOMER_SESSION_EXPIRED',
    'CUSTOMER_SESSION_INVALID',
    /** The session stands, but what the route does is only the customer's, never a staff member's who acts as them. */
    'STAFF_OPERATION_REFUSED',
    'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  ]),
}) {}

const refused = (code: CustomerSessionRefused['code']) => Effect.fail(new CustomerSessionRefused({ code }));

export interface VerifiedCustomerSession {
  readonly credential: Redacted.Redacted;
  readonly providerSubjectId: string;
  readonly sessionRef: string;
}

const isPortalCookie = (pair: string) =>
  pair.includes('=') && pair.replace(/^__Secure-/u, '').startsWith(COMMERCE_PORTAL_COOKIE_PREFIX);

/** The portal-realm cookies of a presented value; every other cookie stops here. */
export const portalCredential = (presented: Redacted.Redacted): Option.Option<Redacted.Redacted> =>
  Schema.decodeOption(ExternalSessionCredentialSchema)(
    Redacted.make(
      Redacted.value(presented)
        .split(';')
        .map((pair) => pair.trim())
        .filter(isPortalCookie)
        .join('; '),
    ),
  );

/** The portal realm of this deployment; never taken from a request, a token or a gateway answer. */
const portalBaseUrl = Config.schema(Schema.URLFromString, 'ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL');

const refusalOf = <Failure>(failure: Failure): CustomerSessionRefused['code'] => {
  if (Predicate.isTagged(failure, 'CommercePortalAuthSessionForbiddenProblem')) {
    return Predicate.hasProperty(failure, 'code') && failure.code === 'staff_session_refused'
      ? 'STAFF_OPERATION_REFUSED'
      : 'CUSTOMER_SESSION_INVALID';
  }
  if (!Predicate.isTagged(failure, 'CommercePortalAuthSessionAuthenticationProblem')) {
    return 'AUTHORIZATION_UNAVAILABLE';
  }
  return Predicate.hasProperty(failure, 'code') && failure.code === 'session_expired'
    ? 'CUSTOMER_SESSION_EXPIRED'
    : 'CUSTOMER_SESSION_INVALID';
};

const provenSession = (view: PortalSessionView, credential: Redacted.Redacted) =>
  Match.value(view).pipe(
    Match.when({ state: 'authenticated' }, ({ session }) =>
      Effect.succeed<VerifiedCustomerSession>({
        credential,
        providerSubjectId: session.providerSubjectId,
        sessionRef: session.sessionRef,
      }),
    ),
    // The realm proves no session for these cookies, so the request is refused rather than continued as a Guest.
    Match.orElse(() => refused('CUSTOMER_SESSION_INVALID')),
  );

export const verifyCustomerSession = Effect.fn('CustomerSession.verify')(function* verify<Failure, Requirements>(
  presented: Redacted.Redacted,
  requestCorrelation: string,
  /** What a staff member's session is asked for besides: the proof of this shop, taken only for such a session. */
  staff: {
    readonly client: Readonly<Record<string, string>>;
    readonly operation: string;
    readonly shopProof: Effect.Effect<Redacted.Redacted, Failure, Requirements>;
  },
) {
  const credential = yield* presented.pipe(
    portalCredential,
    Effect.fromOption,
    Effect.catchTag('NoSuchElementError', () => refused('CUSTOMER_SESSION_INVALID')),
  );
  const baseUrl = yield* portalBaseUrl.pipe(
    Effect.catchTag('ConfigError', () => refused('STOREFRONT_CONFIGURATION_UNAVAILABLE')),
  );
  const options = credential.pipe(Redacted.value, presentsStaffSession)
    ? {
        baseUrl,
        requestCorrelation,
        staff: { authorization: yield* staff.shopProof, client: staff.client, operation: staff.operation },
      }
    : { baseUrl, requestCorrelation };
  const view = yield* readPortalSession(credential, options).pipe(Effect.catch((error) => refused(refusalOf(error))));
  return yield* provenSession(view, credential);
});

const accessRefused: StorefrontProblemCause = { code: 'PROFILE_ACCESS_DENIED' };

/**
 * The public meaning of Shell refusing a customer context. A subject without a binding in this Tenant, or whose binding
 * is not usable, has no profile access; an unreadable authority, or a refusal of this edge, its storefront client or its
 * deployment, is never a refusal of the customer.
 */
export const customerGatewayRefusal = (
  failure: { readonly _tag: string; readonly refusal?: unknown },
  change: boolean,
): StorefrontProblemCause =>
  Match.value(failure).pipe(
    Match.withReturnType<StorefrontProblemCause>(),
    Match.when({ _tag: 'ExternalIdentityUnauthorizedProblem' }, () => ({ code: 'STOREFRONT_AUTHENTICATION_FAILED' })),
    Match.when({ _tag: 'ExternalIdentityNotFoundProblem' }, () => accessRefused),
    Match.when({ _tag: 'ExternalIdentityIneligibleProblem' }, () => accessRefused),
    Match.when({ _tag: 'ExternalIdentityForbiddenProblem', refusal: 'workload' }, () => ({
      code: 'AUTHORIZATION_UNAVAILABLE',
    })),
    Match.when({ _tag: 'ExternalIdentityForbiddenProblem' }, () =>
      change ? { code: 'ACTION_PERMISSION_DENIED' } : accessRefused,
    ),
    Match.when({ _tag: 'ExternalIdentityThrottledProblem' }, () => ({ code: 'REQUEST_LIMIT_EXCEEDED' })),
    Match.orElse(() => ({ code: 'AUTHORIZATION_UNAVAILABLE' })),
  );
