import type { InstalledModuleCatalog } from '@app/core-runtime';
import type { GateInput } from '@app/core-runtime/access/enforcement';

export const searchProviders = (catalog: InstalledModuleCatalog) =>
  catalog.contracts.flatMap((contract) =>
    contract.manifest.publicSurface.shellContributions.search.flatMap((contribution) => {
      const descriptor = contract.manifest.publicSurface.search.find(({ key }) => key === contribution.searchKey);
      return descriptor === undefined
        ? []
        : [
            {
              appId: contract.deployment.appId,
              contribution,
              descriptor,
              moduleId: contract.manifest.module.id,
            },
          ];
    }),
  );

export type SearchProvider = ReturnType<typeof searchProviders>[number];

/**
 * The scope a provider is decided in (O7, O12, O78). The search descriptor states it directly as
 * `legalEntityScope`, the same vocabulary as the provider read's own declaration, so the Shell never
 * infers a scope from a coarse filter. A descriptor that has not been migrated yet is company-owned
 * business data, exactly as it was before the coarse filter was retired.
 */
export const providerLegalEntityScope = (provider: SearchProvider): GateInput['legalEntityScope'] =>
  provider.descriptor.legalEntityScope ?? 'required';
