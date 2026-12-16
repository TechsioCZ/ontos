import './server-only.ts';
import type { HostResolution } from '@app/storefront-url-contracts';
import { Effect, Layer, Schema } from 'effect';

import { withOptional } from '../optional-key.ts';
import { StorefrontDeployment } from '../host/deployment.ts';
import { HostAdmissionRefusedError } from '../host/host-admission-refused-error.ts';
import { HostAdmissionUnavailableError } from '../host/host-admission-unavailable-error.ts';
import { HostAdmission } from '../host/host-admission.ts';
import { hostResolutionFromBindings, isApprovedHost } from '../host/host-binding.ts';
import type { OwnerFactsError } from '../resolution/owner-answer.ts';
import { OwnerConfigurationError } from '../resolution/owner-configuration-error.ts';
import { D24Reader } from './d24-reader.ts';

const unavailable = (reason: string) => new HostAdmissionUnavailableError({ reason });

/**
 * What the API's refusal of the client says. `STOREFRONT_NOT_CURRENT` is every state in which the application does not
 * serve (suspended, retired, a draft, never bound) and the API does not say which, and `STOREFRONT_AUTHENTICATION_FAILED`
 * is a client that is revoked or not accepted: both are answers, apart from an owner that could not answer.
 */
const isConfigurationFailure = Schema.is(OwnerConfigurationError);

const refusalOf = (error: OwnerFactsError): HostAdmissionRefusedError | undefined => {
  if (
    !isConfigurationFailure(error) ||
    (error.ownerCode !== 'STOREFRONT_NOT_CURRENT' && error.ownerCode !== 'STOREFRONT_AUTHENTICATION_FAILED')
  ) {
    return undefined;
  }
  return new HostAdmissionRefusedError(
    withOptional(
      {
        ownerCode: error.ownerCode,
        reason: `The Storefront API refused the deployment's client: ${error.ownerCode}`,
      },
      'storefrontLifecycle',
      error.storefrontLifecycle,
    ),
  );
};

const ownerFailure = (error: OwnerFactsError) =>
  refusalOf(error) ??
  unavailable(`The Storefront API could not say which application serves the host: ${error.reason}`);

/**
 * Host admission from the Storefront API's own answer about the deployment's client. The API verifies the client and
 * answers its application, Tenant and Current hosts; the gate admits a host only when that answer, the host the request
 * names and the profile all agree. A refusal, an outage, an answer off the contract and a read outside a page are the
 * deployment's failure to know, never an unknown host, and nothing is remembered between requests: a binding revoked or
 * a host released stops admitting with the next read.
 */
export const D24HostAdmission = Layer.effect(
  HostAdmission,
  Effect.gen(function* makeHostAdmission() {
    const { profile, response } = yield* StorefrontDeployment;
    const reader = yield* D24Reader;
    const [{ language }] = profile.languages;
    return HostAdmission.of({
      resolve: Effect.fn('D24HostAdmission.resolve')(function* resolveHost(host) {
        // A host the profile does not approve is no host of this deployment, and asking the API about it spends the
        // page's shared call budget for nothing: the answer is the same without it.
        if (!isApprovedHost(profile, host)) {
          return { outcome: 'UNKNOWN_HOST' } satisfies HostResolution;
        }
        if (response !== undefined) {
          return yield* Effect.fromResult(hostResolutionFromBindings({ answer: response.binding, host, profile }));
        }
        const result = yield* reader
          .read({
            call: (client) => client.pages.read({ query: { host, path: '/' } }),
            context: {
              application: profile.application,
              channel: profile.d24.channel,
              host,
              language: profile.defaultLanguage ?? language,
            },
            operation: 'pages.read',
          })
          .pipe(Effect.mapError(ownerFailure));
        if (result.outcome !== 'ANSWER') {
          return yield* unavailable(`The Storefront API refused the host binding read with ${result.outcome}`);
        }
        return yield* Effect.fromResult(hostResolutionFromBindings({ answer: result.value.binding, host, profile }));
      }),
    });
  }),
);
