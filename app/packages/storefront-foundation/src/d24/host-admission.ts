import './server-only.ts';
import { HostBindingRevisionSchema } from '@app/storefront-url-contracts';
import type { HostResolution } from '@app/storefront-url-contracts';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { StorefrontDeployment } from '../host/deployment.ts';
import { HostAdmissionUnavailableError } from '../host/host-admission-unavailable-error.ts';
import { HostAdmission } from '../host/host-admission.ts';
import { isApprovedHost } from '../host/host-binding.ts';
import type { StorefrontDeploymentProfile } from '../host/profile.ts';

/** Select the presentation template. Only the API decides what this address actually serves. */
export const resourceOperation = (profile: StorefrontDeploymentProfile, path: string) => {
  const [, first, second] = path.split('/');
  const prefixed = profile.languages.find(({ language, urlSegment }) => (urlSegment ?? language) === first);
  const namespace = prefixed === undefined ? first : second;
  const routes = prefixed === undefined ? profile.languages : [prefixed];
  if (routes.some((route) => route.namespaces.product === namespace)) {
    return 'products.localized';
  }
  if (routes.some((route) => route.namespaces.content === namespace)) {
    return 'contents.localized';
  }
  return 'contents.homepage';
};

/** Only the host of this authenticated resource request was admitted. Never discover hosts or reuse admission. */
export const D24HostAdmission = Layer.effect(
  HostAdmission,
  Effect.gen(function* makeHostAdmission() {
    const { profile, requestHost, response } = yield* StorefrontDeployment;
    return HostAdmission.of({
      resolve: Effect.fn('D24HostAdmission.resolve')(function* resolveHost(host) {
        if (!isApprovedHost(profile, host) || (requestHost !== undefined && host !== requestHost)) {
          return { outcome: 'UNKNOWN_HOST' } satisfies HostResolution;
        }
        if (requestHost === undefined || response?.context.channel !== profile.d24.channel) {
          return yield* new HostAdmissionUnavailableError({
            reason: 'Missing authenticated resource response for this host and channel',
          });
        }
        const bindingRevision = yield* Schema.decodeUnknownEffect(HostBindingRevisionSchema)(
          response.hostRevision,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new HostAdmissionUnavailableError({
                cause: Redacted.make(cause),
                reason: 'Invalid authenticated host revision',
              }),
          ),
        );
        return {
          binding: { application: profile.application, bindingRevision, host, state: 'CURRENT' },
          outcome: 'BOUND',
        } satisfies HostResolution;
      }),
    });
  }),
);
