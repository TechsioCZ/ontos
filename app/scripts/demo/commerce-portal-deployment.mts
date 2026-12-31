/** Shared by the local seed and the STABLE runner before the workspace is installed. */
export const COMMERCE_PORTAL_NAMESPACE = 'ontos.commerce.portal.better-auth.v1';
const SHELL_AUDIENCE = 'shell-super-app';
export const PARTY_REGISTRY_AUDIENCE = 'party-registry';
export const COMMERCE_AUDIENCE = 'commerce-customer-context';
const PRIVACY_AUDIENCE = 'privacy';
const GATEWAY_CONTEXT_AUDIENCES = [COMMERCE_AUDIENCE, PARTY_REGISTRY_AUDIENCE, PRIVACY_AUDIENCE] as const;
const BINDING_OPERATIONS = ['activate', 'read', 'reserve', 'resolve', 'status'] as const;
const STAFF_NAMESPACE = 'ontos.staff.better-auth.v1';

/** One Tenant's Commerce portal workload: a principal of the tenant and the key it transports (O73). */
export interface CommercePortalWorkload {
  readonly apiKeyName: string;
  readonly channelPrincipalIds?: readonly string[];
  /** The Principal that switches on the customer's own Consent (ADR-0035, Privacy to Customer Context); it holds nothing else. */
  readonly consentRelayPrincipalId?: string;
  readonly displayName: string;
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly tenantId: string;
}

/**
 * The Shell's external identity provider deployment for the portal namespace: per Tenant, its own workload
 * Principal holds exactly the binding operations and gateway-context audiences, in that Tenant only. This is
 * the provider's workload-grant configuration (a canonical v2 boundary), not a SpiceDB relationship.
 */
export const commercePortalExternalIdentityDeployment = (
  workloads: readonly [CommercePortalWorkload, ...CommercePortalWorkload[]],
) => {
  const [attester] = workloads;
  return {
    attesterPrincipalId: attester.principalId,
    authenticationNamespaceId: COMMERCE_PORTAL_NAMESPACE,
    grants: workloads.flatMap(({ channelPrincipalIds = [], consentRelayPrincipalId, principalId, tenantId }) => {
      const workload = {
        receivingAudience: SHELL_AUDIENCE,
        targetAuthenticationNamespaceId: COMMERCE_PORTAL_NAMESPACE,
        tenantId,
        workloadAuthenticationNamespaceId: STAFF_NAMESPACE,
        workloadPrincipalId: principalId,
      };
      return [
        ...BINDING_OPERATIONS.map((operation) => ({ ...workload, operation })),
        // Channel clients can attest an existing session, never reserve or activate a binding.
        ...[principalId, ...channelPrincipalIds].flatMap((workloadPrincipalId) =>
          GATEWAY_CONTEXT_AUDIENCES.map((targetAudience) => ({
            ...workload,
            operation: 'gateway-context' as const,
            targetAudience,
            workloadPrincipalId,
          })),
        ),
        ...(consentRelayPrincipalId === undefined
          ? []
          : [
              {
                ...workload,
                operation: 'delegation-revalidate' as const,
                sourceAudience: PRIVACY_AUDIENCE,
                targetAudience: COMMERCE_AUDIENCE,
                workloadPrincipalId: consentRelayPrincipalId,
              },
            ]),
      ];
    }),
    providerEndpointAudience: SHELL_AUDIENCE,
  };
};

/** Commerce's verification grants: the provider workload each Tenant's portal authenticates as. */
export const commercePortalVerificationWorkloadGrants = (
  deployment: ReturnType<typeof commercePortalExternalIdentityDeployment>,
) => {
  // One grant per Tenant workload principal: the first deployment grant that names it wins.
  const grants: {
    readonly commerceAuthenticationNamespaceId: string;
    readonly operation: 'commerce-portal-authentication.verify-external-authentication.v1';
    readonly receivingAudience: string;
    readonly tenantId: string;
    readonly workloadAuthenticationNamespaceId: string;
    readonly workloadPrincipalId: string;
  }[] = [];
  for (const grant of deployment.grants) {
    if (
      grant.receivingAudience === deployment.providerEndpointAudience &&
      grant.targetAuthenticationNamespaceId === deployment.authenticationNamespaceId &&
      !grants.some(
        (accepted) =>
          accepted.tenantId === grant.tenantId &&
          accepted.workloadPrincipalId === grant.workloadPrincipalId &&
          accepted.workloadAuthenticationNamespaceId === grant.workloadAuthenticationNamespaceId,
      )
    ) {
      grants.push({
        commerceAuthenticationNamespaceId: deployment.authenticationNamespaceId,
        operation: 'commerce-portal-authentication.verify-external-authentication.v1',
        receivingAudience: grant.receivingAudience,
        tenantId: grant.tenantId,
        workloadAuthenticationNamespaceId: grant.workloadAuthenticationNamespaceId,
        workloadPrincipalId: grant.workloadPrincipalId,
      });
    }
  }
  return { grants, providerEndpointAudience: COMMERCE_AUDIENCE };
};
