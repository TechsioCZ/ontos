import { randomUUID } from 'node:crypto';
import { Clock, Config, Effect, Option, Record, Schema } from 'effect';
import type { Redacted } from 'effect';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '../../packages/core-runtime/src/auth/staff-authentication-namespace.ts';
import { moduleReleaseApiBaseUrl } from '../../packages/core-runtime/src/http/module-release-identity.ts';
import {
  GatewayContextV2ClaimsSchema,
  shellGatewayContextContract,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { ShellOriginSchema } from '../storefront-operator.mts';

export class SetupFailure extends Schema.TaggedError<SetupFailure>()('StorefrontSetupFailure', {
  reason: Schema.String,
}) {}

export interface OperatorTarget {
  readonly sellerId: string;
  readonly shellOrigin: string;
  readonly tenantId: string;
}
const refused = () => new SetupFailure({ reason: 'Shell did not issue the requested API key context' });
const decodeClaims = Effect.fn('StorefrontSetup.decodeClaims')(function* decodeClaims(token: string) {
  const parts = token.split('.');
  const [, body] = parts;
  if (parts.length !== 3 || parts.includes('') || body === undefined) {
    return yield* refused();
  }
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayContextV2ClaimsSchema))(
    Buffer.from(body, 'base64url').toString('utf-8'),
  );
});
const matchesOperator = (
  principal: typeof GatewayContextV2ClaimsSchema.Type.principal,
  args: OperatorTarget,
  scope: 'seller' | 'tenant',
) =>
  principal.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID &&
  principal.impersonatedByPrincipalId === undefined &&
  principal.tenantId === args.tenantId &&
  principal.legalEntityId === (scope === 'seller' ? args.sellerId : undefined) &&
  principal.authMethod === 'api_key';
/** Each exchange is single-use. Keep every operator call on the same Shell composition. */
export const operatorSession = Effect.fn('StorefrontSetup.operatorSession')(function* session(args: OperatorTarget) {
  const shell = yield* Schema.decodeUnknownEffect(ShellOriginSchema)(args.shellOrigin).pipe(
    Effect.mapError(() => new SetupFailure({ reason: 'Expected a bare HTTPS Shell origin, or loopback HTTP' })),
  );
  const apiKey = yield* Config.Redacted('ONTOS_OPERATOR_API_KEY').pipe(
    Effect.mapError(
      () => new SetupFailure({ reason: 'Set ONTOS_OPERATOR_API_KEY to the staff operator’s managed API key' }),
    ),
  );
  let revision: string | undefined;
  return (
    ...argsForIssue:
      | [
          audience: 'catalog' | 'inventory' | 'assortment' | 'storefront-registry' | 'commerce-market-catalog',
          scope?: 'seller' | 'tenant',
        ]
      | [audience: 'storefront-registry', scope: 'tenant', publicationReader: Redacted.Redacted]
  ) =>
    Effect.gen(function* authority() {
      const [audience, scope = 'seller'] = argsForIssue;
      // PROFILE and addresses require a separately enrolled tenant reader, never the operator's key.
      const credential = argsForIssue.length === 3 ? argsForIssue[2] : apiKey;
      if (
        argsForIssue.length === 3 &&
        (audience !== 'storefront-registry' || scope !== 'tenant' || credential === undefined)
      ) {
        return yield* refused();
      }
      const correlation = randomUUID();
      const context = yield* issueApiKeyGatewayContext(
        {
          audience,
          ...Record.getSomes({
            compositionRevision: Option.fromNullishOr(revision),
            legalEntityId: scope === 'seller' ? Option.some(args.sellerId) : Option.none(),
          }),
        },
        {
          apiKey: credential,
          baseUrl: `${shell.origin}${shellGatewayContextContract.apiPrefix}`,
          requestCorrelation: correlation,
        },
      );
      const claims = yield* decodeClaims(context.token);
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      if (
        claims.aud !== audience ||
        claims.iat > now ||
        claims.exp <= now ||
        context.expiresAt !== claims.exp ||
        claims.operation !== undefined ||
        claims.routeScope !== undefined ||
        claims.tokenUse !== undefined ||
        !matchesOperator(claims.principal, args, scope) ||
        context.compositionRevision !== claims.compositionRevision ||
        (revision !== undefined && revision !== context.compositionRevision) ||
        context.apiBaseUrl !== moduleReleaseApiBaseUrl(audience, claims.targetBuildMarker)
      ) {
        return yield* refused();
      }
      revision = context.compositionRevision;
      return {
        authorization: `Bearer ${context.token}`,
        correlation,
        options: { baseUrl: new URL(context.apiBaseUrl, shell), compositionRevision: revision },
      };
    }).pipe(Effect.mapError(refused));
});
export type OperatorSession = Effect.Success<ReturnType<typeof operatorSession>>;
