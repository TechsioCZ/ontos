import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { GatewayAudienceSchema } from '@app/shared-contracts';
import { Context, Schema } from 'effect';

/**
 * The operations are part of workload grant configuration, not request authority. `delegation-revalidate` has no HTTP
 * route: it is the per-Tenant opt-in under which Shell itself asks the authentication owner about a customer session
 * before it delegates that customer's request to the grant's `targetAudience`. `sourceAudience` names the calling module
 * on such a grant where the relay of that module needs an opt-in of its own (ADR-0036); no other operation reads it.
 */
const ExternalIdentityWorkloadOperationSchema = Schema.Literals([
  'activate',
  'delegation-revalidate',
  'gateway-context',
  'read',
  'resolve',
  'reserve',
  'status',
]);
export type ExternalIdentityWorkloadOperation = typeof ExternalIdentityWorkloadOperationSchema.Type;

const ExternalIdentityWorkloadGrantSchema = Schema.Struct({
  operation: ExternalIdentityWorkloadOperationSchema,
  receivingAudience: GatewayAudienceSchema,
  resolveWorkload: Schema.optionalKey(Schema.Literal('core.identity-resolver')),
  sourceAudience: Schema.optionalKey(GatewayAudienceSchema),
  targetAudience: Schema.optionalKey(GatewayAudienceSchema),
  targetAuthenticationNamespaceId: Schema.optionalKey(AuthenticationNamespaceIdSchema),
  tenantId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')),
  workloadAuthenticationNamespaceId: AuthenticationNamespaceIdSchema,
  workloadPrincipalId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('PrincipalId')),
}).check(
  Schema.makeFilter((grant) =>
    grant.resolveWorkload === undefined ||
    (grant.operation === 'resolve' &&
      grant.targetAuthenticationNamespaceId !== undefined &&
      grant.targetAudience === undefined &&
      grant.sourceAudience === undefined)
      ? undefined
      : 'A session resolver requires an exact namespace-only resolve grant',
  ),
);

export const ExternalIdentityHttpConfigurationSchema = Schema.Struct({
  grants: Schema.Array(ExternalIdentityWorkloadGrantSchema),
  providerEndpointAudience: GatewayAudienceSchema,
});
export type ExternalIdentityWorkloadGrant = typeof ExternalIdentityWorkloadGrantSchema.Type;
export type ExternalIdentityHttpConfiguration = typeof ExternalIdentityHttpConfigurationSchema.Type;

/** Trusted Shell deployment configuration for the external-identity workload boundary. */
export class ExternalIdentityHttpConfigurationService extends Context.Service<
  ExternalIdentityHttpConfigurationService,
  ExternalIdentityHttpConfiguration
>()('@app/shell-super-app/api/auth/external-identity/configuration/ExternalIdentityHttpConfigurationService') {}
