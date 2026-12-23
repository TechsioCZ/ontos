import { Clock, Effect, Option, Redacted, Schema } from 'effect';
import { ExplainAccessPayloadSchema } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '../../packages/core-runtime/src/auth/staff-authentication-namespace.ts';
import { moduleReleaseApiBaseUrl } from '../../packages/core-runtime/src/http/module-release-identity.ts';
import { GatewayContextV2ClaimsSchema } from '../../packages/shared-contracts/src/gateway-context.ts';
import type { OwnerCallContext, StaffSession } from '../search-local/session.mts';
import { tenantContext } from './storefront.mts';

const issuedClaims = (context: OwnerCallContext) => {
  const parts = Redacted.value(context.credential).slice('Bearer '.length).split('.');
  const [, payload] = parts;
  if (parts.length !== 3 || payload === undefined || parts.includes('')) {
    return Option.none<typeof GatewayContextV2ClaimsSchema.Type>();
  }
  return Schema.decodeUnknownOption(Schema.fromJsonString(GatewayContextV2ClaimsSchema), { onExcessProperty: 'error' })(
    Buffer.from(payload, 'base64url').toString('utf-8'),
  );
};
const ownerPrincipal = (principal: (typeof GatewayContextV2ClaimsSchema.Type)['principal'], session: StaffSession) =>
  principal.authMethod === 'api_key' &&
  principal.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID &&
  principal.principalId === session.principalId &&
  principal.tenantId === session.tenantId &&
  principal.legalEntityId === undefined &&
  principal.trustedStorefrontId === undefined &&
  principal.trustedStorefrontResourceId === undefined &&
  principal.tenantActionKey === undefined &&
  principal.tenantContextOnly === undefined;
// Compare only the fresh answer from Shell's authenticated exchange, never a caller-provided JWT.
export const assortmentAuthority = (session: StaffSession, key: Redacted.Redacted) =>
  Effect.gen(function* verifyAuthority() {
    const context = yield* tenantContext(session, key, 'assortment', 'business: assortment credential');
    const claims = issuedClaims(context);
    if (Option.isNone(claims)) {
      return Option.none<OwnerCallContext>();
    }
    const { aud, compositionRevision, exp, iat, operation, principal, routeScope, targetBuildMarker, tokenUse } =
      claims.value;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    if (
      aud !== 'assortment' ||
      context.baseUrl !== new URL(moduleReleaseApiBaseUrl(aud, targetBuildMarker), session.shellOrigin).href ||
      compositionRevision !== session.compositionRevision ||
      context.compositionRevision !== compositionRevision ||
      iat > now ||
      exp <= now ||
      routeScope !== undefined ||
      operation !== undefined ||
      tokenUse !== undefined ||
      !ownerPrincipal(principal, session)
    ) {
      return Option.none<OwnerCallContext>();
    }
    // Issuance authenticates the key, not the protected Actions. A company grant is not a tenant grant.
    for (const capabilityKey of ['commerce.assortment.rule.create', 'commerce.assortment.rule.retire']) {
      const payload = yield* Schema.decodeUnknownEffect(ExplainAccessPayloadSchema)({
        capabilityKey,
        mode: 'run',
        scope: { kind: 'tenant' },
      });
      const decision = yield* session.client.accessAdminExplain.explainAccess({ payload });
      if (decision.outcome !== 'ALLOWED') {
        return Option.none<OwnerCallContext>();
      }
    }
    return Option.some(context);
  }).pipe(
    Effect.orElseSucceed(() => Option.none<OwnerCallContext>()),
    Effect.withTracerEnabled(false),
  );
