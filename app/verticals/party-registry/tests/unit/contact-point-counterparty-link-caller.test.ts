import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { admitContactPointCounterpartyLinkCaller } from '../../src/api/contact-point-counterparty-link.read.ts';

const REVISION = 'a'.repeat(64);
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'portal-session:fictional',
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  authMethod: 'session',
  principalId: '40000000-0000-4000-8000-000000000002',
  tenantId: '40000000-0000-4000-8000-000000000003',
});
const actor = (appId: string) => ({
  appId,
  buildMarker: 'fictional-build',
  principalId: '40000000-0000-4000-8000-000000000004',
});

it.effect(
  'lets only Customer Context ask whether a Contact Point is a Counterparty’s, and refuses every other caller alike',
  () =>
    Effect.gen(function* barrier() {
      yield* admitContactPointCounterpartyLinkCaller(
        trustVerifiedGatewayPrincipalContext(principal, REVISION, undefined, actor('commerce-customer-context')),
      );
      const refusals = yield* Effect.forEach(
        [
          // a person holding the key who asks for themselves, and every other module, whatever they relay
          trustVerifiedGatewayPrincipalContext(principal, REVISION),
          trustVerifiedGatewayPrincipalContext(principal, REVISION, undefined, actor('catalog')),
          trustVerifiedGatewayPrincipalContext(principal, REVISION, undefined, actor('communications')),
        ],
        (scope) => admitContactPointCounterpartyLinkCaller(scope).pipe(Effect.flip),
      );
      for (const refusal of refusals) {
        expect(Schema.is(ReadPermissionDenied)(refusal)).toBe(true);
        expect(refusal).toStrictEqual(refusals[0]);
      }
    }),
);
