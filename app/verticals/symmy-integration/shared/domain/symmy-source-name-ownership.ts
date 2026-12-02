const entrypointKey = 'party.registry.api.organization-record-facts';
const workerKey = 'integration.symmy.execute-symmy-job';

/** The one Party facts call the current job worker makes to prove source-name ownership. */
export const symmySourceNameOwnership = {
  call: {
    audience: 'party-registry',
    declarationKey: 'party.registry.organization-record-facts.read',
    entrypointKey,
    jobKey: workerKey,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey,
    workloadKey: 'party.registry.source-read',
  },
  destinationModuleId: 'party.registry',
  requirementKey: `integration.symmy.requirement.worker.${entrypointKey}`,
} as const;
