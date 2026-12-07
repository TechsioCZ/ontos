import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { Config, Effect, Schema } from 'effect';
import type { Redacted } from 'effect';

/**
 * How a process of this deployment calls this module's OWN protected Actions under a managed integration API key: the
 * Shell gateway turns the key into a fresh `communications` assertion, which calls this module's API. Both addresses are
 * deployment variables:
 * - `ONTOS_SHELL_GATEWAY_BASE_URL`: the Shell gateway;
 * - `ONTOS_COMMUNICATIONS_API_BASE_URL`: this module's API.
 */
const OWN_API_VARIABLES = {
  apiBaseUrl: 'ONTOS_COMMUNICATIONS_API_BASE_URL',
  shellBaseUrl: 'ONTOS_SHELL_GATEWAY_BASE_URL',
} as const;

const COMMUNICATIONS_AUDIENCE = 'communications';

/** An HTTP(S) origin of the gateway or of this module's API: no credentials, query or fragment. */
const ServiceUrlSchema = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
      ? undefined
      : 'The URL must be HTTP(S) without credentials, query or fragment',
  ),
);

/** A deployment variable that is unset or unusable, named and never echoed. */
export class OwnApiNotConfigured extends Schema.TaggedError<OwnApiNotConfigured>()('OwnApiNotConfigured', {
  variable: Schema.String,
}) {}

// the configuration failure is not kept: it can repeat the value it could not read
const urlOf = (variable: string) =>
  Config.schema(ServiceUrlSchema, variable).pipe(
    Effect.catchTag('ConfigError', () => Effect.fail(new OwnApiNotConfigured({ variable }))),
  );

/** The assertion one API key bought, and where it calls this module. The Shell decides who the key is. */
export const ownApiCall = Effect.fn('Communications.ownApiCall')(function* call(input: {
  readonly apiKey: Redacted.Redacted;
  readonly compositionRevision: string;
  readonly requestCorrelation: string;
}) {
  // one after the other, so a broken deployment names one missing variable in a fixed order
  const [shellBaseUrl, baseUrl] = yield* Effect.all(
    [urlOf(OWN_API_VARIABLES.shellBaseUrl), urlOf(OWN_API_VARIABLES.apiBaseUrl)],
    { concurrency: 1 },
  );
  const issued = yield* issueApiKeyGatewayContext(
    { audience: COMMUNICATIONS_AUDIENCE, compositionRevision: input.compositionRevision },
    { apiKey: input.apiKey, baseUrl: shellBaseUrl, requestCorrelation: input.requestCorrelation },
  );
  return { authorization: `Bearer ${issued.token}`, baseUrl, compositionRevision: issued.compositionRevision };
});
