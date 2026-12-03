const fixedStages = new Set([
  'ModuleStateCheckUnavailableError',
  'OperationContextUnavailable',
  'ReadEvidencePersistenceError',
  'ReadHandlerUnavailable',
  'ReadPermissionUnavailable',
  'ReadPolicyEvaluationError',
  'GuestUnavailable',
  'GuestScopeMismatch',
  'GuestNotCurrent',
  'GuestBoundaryExpired',
  'InventoryChangedEpoch',
  'InventoryInvalidChain',
  'InventoryOwnerUnavailable',
  'InventoryPageBudget',
  'DisclosureInputInvalid',
  'DisclosureContextMismatch',
  'DisclosureInclusionInvalid',
  'TitleIdentityMismatch',
  'TitleLocalizationMismatch',
  'InventoryFenceMismatch',
  'QueryRuntimeAbsent',
  'QueryInvalid',
  'QueryProjectionUnavailable',
  'QueryHitMismatch',
  'CccScopeUnavailable',
  'CccRegistryInitialUnavailable',
  'CccMarketEligibleUnavailable',
  'CccMarketPolicyUnavailable',
  'CccMarketResolutionUnavailable',
  'CccRegistryRecheckUnavailable',
  'CccRegistryCallUnavailable',
  'CccRegistryFactUnavailable',
  'CccRegistryFactUnverifiable',
]);
for (const call of ['Guest', 'Inventory', 'Disclosure', 'Title', 'InventoryFence']) {
  for (const outcome of [
    'DelegationUnavailable',
    'ProviderUnreachable',
    'InvalidRequest',
    'InvalidAnswer',
    'MissingRequirement',
    'CompositionMismatch',
    'CallerNotAdmitted',
    'CallBudget',
    'Forbidden',
    'NotFound',
    'Rejected',
    'Unavailable',
  ]) {
    fixedStages.add(`${call}${outcome}`);
  }
}

export const extractStorefrontReadFailureStages = (tail: string, correlationId: string): readonly string[] => {
  const stages = new Set<string>();
  for (const match of tail.matchAll(
    /\bstorefront-read-failure (?<correlation>[0-9a-f-]{36}) (?<stage>[A-Za-z]+)(?=["\r\n]|$)/gu,
  )) {
    const { correlation, stage } = match.groups ?? {};
    if (correlation === correlationId && stage !== undefined && fixedStages.has(stage)) {
      stages.add(stage);
    }
  }
  return [...stages];
};
