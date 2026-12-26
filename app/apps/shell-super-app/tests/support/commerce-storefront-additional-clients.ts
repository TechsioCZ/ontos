/*
 * A further storefront of the world (a B2B application beside the B2C one) holds the operator's credentials for the same
 * owners the world's own storefront does: every `gateway-context` grant of that storefront's workload is granted to the
 * further storefront's workload too, so its client and its customers are admitted wherever the world's storefront is.
 */
interface WorkloadGrant {
  readonly operation: string;
  readonly targetAudience?: string | undefined;
  readonly workloadPrincipalId: string;
}

export const withAdditionalStorefrontClients = <Setup extends { readonly grants: readonly WorkloadGrant[] }>(
  setup: Setup,
  storefrontPrincipalId: string,
  further: readonly { readonly principalId: string }[],
): Setup => {
  const copies = further.flatMap(({ principalId }) =>
    setup.grants
      .filter(
        (grant) =>
          grant.operation === 'gateway-context' &&
          grant.workloadPrincipalId === storefrontPrincipalId &&
          !setup.grants.some(
            (held) =>
              held.operation === grant.operation &&
              held.targetAudience === grant.targetAudience &&
              held.workloadPrincipalId === principalId,
          ),
      )
      .map((grant) => ({ ...grant, workloadPrincipalId: principalId })),
  );
  return { ...setup, grants: [...setup.grants, ...copies] };
};
