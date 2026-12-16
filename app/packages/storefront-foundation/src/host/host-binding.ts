import type { StorefrontHostBindingsResponse } from '@app/commerce-storefront-api-contracts/host-bindings';
import type { StorefrontApplicationHostsResponse } from '@app/storefront-registry-contracts/storefront-application-hosts';
import type {
  CanonicalPublicUrl,
  HostResolution,
  NormalizedHost,
  NormalizedPath,
  StorefrontApplicationIdentity,
} from '@app/storefront-url-contracts';
import { CanonicalPublicUrlSchema, HostBindingRevisionSchema } from '@app/storefront-url-contracts';
import { Result, Schema } from 'effect';

import { HostAdmissionUnavailableError } from './host-admission-unavailable-error.ts';
import type { StorefrontDeploymentProfile } from './profile.ts';

const isSameHost = (left: string, right: string): boolean => left === right;

const unavailable = (reason: string): Result.Result<never, HostAdmissionUnavailableError> =>
  Result.fail(new HostAdmissionUnavailableError({ reason }));

export interface HostResolutionInput {
  /** What the Registry answered the deployment's own client Principal. */
  readonly answer: StorefrontApplicationHostsResponse;
  /** The application this deployment's profile declares; the Registry's answer must be about it, Tenant included. */
  readonly application: StorefrontApplicationIdentity;
  readonly host: NormalizedHost;
}

/** The whole identity: the Tenant, the declared application id and the Registry UUID, each compared and none assumed. */
const isSameApplication = (
  application: StorefrontApplicationIdentity,
  answer: { readonly storefrontAppId: string; readonly storefrontApplicationId: string; readonly tenantId: string },
): boolean =>
  answer.tenantId === application.tenantId &&
  answer.storefrontAppId === application.storefrontAppId &&
  answer.storefrontApplicationId === application.storefrontApplicationId;

/**
 * What the Registry's answer about the deployment's own application says of one host.
 *
 * - `BOUND` only for a CURRENT host of an ACTIVE application the profile names, carrying a current-only binding.
 * - `NOT_CURRENT` for a host the application held and released, and for one whose application is not serving: a SUSPENDED
 *   one is `APPLICATION_SUSPENDED`, and a DRAFT, RETIRED or not-yet/no-longer effective one is `APPLICATION_NOT_ACTIVE`
 *   with its exact lifecycle, so a permanent retirement is never read as a suspension. None admits a request or frees the
 *   host's addresses.
 * - `UNKNOWN_HOST` for a host the application does not hold; a host another application or Tenant holds is never listed
 *   by the Registry, so it reads the same.
 * - `CONFLICT` for a host listed twice, which the Registry's unique key cannot produce and no consumer may resolve.
 *
 * A Registry that could not answer, a client with no binding, and an answer about another application than the profile's
 * are the deployment's failure to know, never one of these values.
 */
export const hostResolutionFromRegistry = ({
  answer,
  application,
  host,
}: HostResolutionInput): Result.Result<HostResolution, HostAdmissionUnavailableError> => {
  if (answer.outcome === 'UNAVAILABLE') {
    return unavailable('The Storefront Registry could not answer');
  }
  if (answer.outcome === 'NOT_BOUND') {
    return unavailable('The storefront client is not bound to an application');
  }
  if (!isSameApplication(application, answer)) {
    return unavailable(
      'The Registry binds the storefront client to another Tenant or application than the profile declares',
    );
  }
  const listed = answer.hosts.filter((entry) => isSameHost(entry.host, host));
  const [entry] = listed;
  if (entry === undefined) {
    return Result.succeed({ outcome: 'UNKNOWN_HOST' });
  }
  if (listed.length > 1) {
    return Result.succeed({ outcome: 'CONFLICT' });
  }
  if (entry.state === 'RELEASED') {
    return Result.succeed({ outcome: 'NOT_CURRENT', reason: 'BINDING_RELEASED' });
  }
  if (answer.lifecycle === 'SUSPENDED') {
    return Result.succeed({ outcome: 'NOT_CURRENT', reason: 'APPLICATION_SUSPENDED' });
  }
  if (answer.lifecycle !== 'ACTIVE') {
    return Result.succeed({
      lifecycle: answer.lifecycle,
      outcome: 'NOT_CURRENT',
      reason: 'APPLICATION_NOT_ACTIVE',
    });
  }
  return Schema.decodeUnknownResult(HostBindingRevisionSchema)(entry.revision).pipe(
    Result.mapError(
      () => new HostAdmissionUnavailableError({ reason: 'The Registry answered an invalid host revision' }),
    ),
    Result.map((bindingRevision): HostResolution => ({
      binding: { application, bindingRevision, host, state: 'CURRENT' },
      outcome: 'BOUND',
    })),
  );
};

/** Whether the deployment's profile approves the host: the first leg of the gate, which needs no call to be decided. */
export const isApprovedHost = (
  profile: Pick<StorefrontDeploymentProfile, 'approvedHosts'>,
  host: NormalizedHost,
): boolean => profile.approvedHosts.some((approved) => isSameHost(approved.host, host));

export interface HostBindingsResolutionInput {
  /** What the Storefront API's host binding read answered the deployment's own client. */
  readonly answer: StorefrontHostBindingsResponse;
  readonly host: NormalizedHost;
  /** The configuration: the application the deployment declares and the hosts it approves. */
  readonly profile: Pick<StorefrontDeploymentProfile, 'application' | 'approvedHosts'>;
}

/**
 * The serving gate. A host is `BOUND` only when three things agree: the host the request names is one the profile
 * approves, the application the API verified the client for is the profile's own (Tenant, declared id and Registry id,
 * each compared and none assumed), and the API lists the host as Current for that application now. A host any of them
 * does not hold, among them one the application released, is `UNKNOWN_HOST` and admits nothing.
 *
 * An answer about another Tenant or application than the profile's is the deployment's failure to know, never a value
 * of the answer: the configuration and the verified client disagree, and no request is served until they agree.
 * Nothing the gate answers is kept as permission; the caller asks again for the next request.
 */
export const hostResolutionFromBindings = ({
  answer,
  host,
  profile,
}: HostBindingsResolutionInput): Result.Result<HostResolution, HostAdmissionUnavailableError> => {
  if (!isSameApplication(profile.application, answer)) {
    return unavailable(
      'The Storefront API verified the client for another Tenant or application than the profile declares',
    );
  }
  if (!isApprovedHost(profile, host)) {
    return Result.succeed({ outcome: 'UNKNOWN_HOST' });
  }
  const listed = answer.hosts.filter((entry) => isSameHost(entry.host, host));
  const [entry] = listed;
  if (entry === undefined) {
    return Result.succeed({ outcome: 'UNKNOWN_HOST' });
  }
  if (listed.length > 1) {
    return Result.succeed({ outcome: 'CONFLICT' });
  }
  return Schema.decodeUnknownResult(HostBindingRevisionSchema)(entry.revision).pipe(
    Result.mapError(
      () => new HostAdmissionUnavailableError({ reason: 'The Storefront API answered an invalid host revision' }),
    ),
    Result.map((bindingRevision): HostResolution => ({
      binding: { application: profile.application, bindingRevision, host, state: 'CURRENT' },
      outcome: 'BOUND',
    })),
  );
};

export class PublicUrlRefused extends Schema.TaggedError<PublicUrlRefused>()('PublicUrlRefused', {
  reason: Schema.Literals(['HOST_NOT_APPROVED', 'HOST_NOT_BOUND', 'URL_INVALID', 'WRONG_APPLICATION']),
}) {}

export interface ApprovedPublicUrlInput {
  readonly path: NormalizedPath;
  readonly profile: Pick<StorefrontDeploymentProfile, 'application' | 'approvedHosts'>;
  readonly resolution: HostResolution;
}

/**
 * The absolute URL of a path on a host the Registry binds now. It exists only from a `BOUND` resolution of the profile's
 * own application, on a host the deployment approved, and its scheme and port are the approved origin's: a request, a
 * header or a stored URL never contributes to it.
 */
export const approvedPublicUrl = ({
  path,
  profile,
  resolution,
}: ApprovedPublicUrlInput): Result.Result<CanonicalPublicUrl, PublicUrlRefused> => {
  if (resolution.outcome !== 'BOUND') {
    return Result.fail(new PublicUrlRefused({ reason: 'HOST_NOT_BOUND' }));
  }
  const { application, host } = resolution.binding;
  if (
    application.tenantId !== profile.application.tenantId ||
    application.storefrontAppId !== profile.application.storefrontAppId ||
    application.storefrontApplicationId !== profile.application.storefrontApplicationId
  ) {
    return Result.fail(new PublicUrlRefused({ reason: 'WRONG_APPLICATION' }));
  }
  const approved = profile.approvedHosts.find((candidate) => candidate.host === host);
  if (approved === undefined) {
    return Result.fail(new PublicUrlRefused({ reason: 'HOST_NOT_APPROVED' }));
  }
  return Schema.decodeUnknownResult(CanonicalPublicUrlSchema)(`${approved.origin}${path}`).pipe(
    Result.mapError(() => new PublicUrlRefused({ reason: 'URL_INVALID' })),
  );
};
