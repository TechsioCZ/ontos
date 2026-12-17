import './server-only.ts';
import { HostBindingRevisionSchema } from '@app/storefront-url-contracts';
import type { HostResolution } from '@app/storefront-url-contracts';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { StorefrontDeployment } from '../host/deployment.ts';
import { HostAdmissionUnavailableError } from '../host/host-admission-unavailable-error.ts';
import { HostAdmission } from '../host/host-admission.ts';
import { isApprovedHost } from '../host/host-binding.ts';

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
