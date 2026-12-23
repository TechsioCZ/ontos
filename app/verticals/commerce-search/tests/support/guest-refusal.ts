import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect, Logger, Option, Schema } from 'effect';
import { withGuestTiming } from '../../src/query/guest-timing.ts';

const id = (d: string) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`;
const correlationId = id('f');
const relayScope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id('e'),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId,
    legalEntityId: id('b'),
    principalId: id('c'),
    tenantId: id('a'),
    trustedStorefrontId: Schema.decodeUnknownSync(StorefrontApplicationIdSchema)('shop-test'),
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'timing-test', principalId: id('c') },
);
const timingAnnotations = Schema.Struct({ refusal: Schema.optional(Schema.String) });
const decodeTimingAnnotations = Schema.decodeUnknownOption(timingAnnotations);

/** Run a failing read under Guest timing and return its failure with the refusal tag its timing record logged. */
export const observeGuestRefusal = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const refusals: (string | undefined)[] = [];
  const logger = Logger.make((options) => {
    const { annotations, message } = Logger.formatStructured.log(options);
    if (message === 'Commerce Search guest timing') {
      refusals.push(Option.getOrUndefined(decodeTimingAnnotations(annotations))?.refusal);
    }
  });
  return Effect.gen(function* observe() {
    const failure = yield* effect.pipe(withGuestTiming(relayScope, 'listing'), Effect.flip);
    return { failure, refusal: refusals[0] };
  }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])));
};
