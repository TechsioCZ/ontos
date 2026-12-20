import {
  SymmyCustomerSourceIntakeConsumerModule,
  SymmyCustomerSourceIntakeOperation,
} from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';

export const customerIntakeContext = (
  principalId: string,
  source: NonNullable<SourceProcessingEligibilityRequest['source']>,
  target: SourceProcessingEligibilityRequest['target'],
  partySourceReference?: SourceProcessingEligibilityRequest['partySourceReference'],
) => {
  const request: SourceProcessingEligibilityRequest = {
    consumerModuleId: SymmyCustomerSourceIntakeConsumerModule,
    operation: SymmyCustomerSourceIntakeOperation,
    source,
    target,
  };
  if (partySourceReference !== undefined) {
    Object.assign(request, { partySourceReference });
  }
  return { authMethod: 'api_key', principalId, request };
};

const jobKey = 'integration.symmy.execute-symmy-job';

export const customerFixtureWorkloads = [
  'integration.symmy-admit',
  'integration.symmy-poll',
  'party.registry.source-write',
  'party.registry.source-read',
  'commerce.customer-context.source-write',
  'commerce.customer-context.source-read',
  'commerce.customer-context.source-profile-proof',
  'privacy.core.source-processing-check',
] as const;
export const customerWorkerKey = jobKey;

const partyModule = 'party.registry';
const customerModule = 'commerce.customer-context';
/**
 * What the enrollment of every customers route lists beside the plan's own creates: the owner writes that keep an
 * existing customer equal to the ERP, and the reads the Shell makes of what the owners hold before it admits.
 */
export const customerRouteOperations = [
  ['party.registry.update-party', partyModule],
  ['party.registry.replace-party-official-identifier', partyModule],
  ['party.registry.update-contact-point', partyModule],
  ['party.registry.end-contact-point', partyModule],
  ['party.registry.api.source-contact-points', partyModule],
  ['commerce.customer-context.update-saved-address', customerModule],
  ['commerce.customer-context.remove-saved-address', customerModule],
  ['commerce.customer-context.set-customer-profile-note', customerModule],
  ['commerce.customer-context.api.customer-profile-source', customerModule],
  ['commerce.customer-context.api.customer-profile-source-facts', customerModule],
  ['commerce.customer-context.api.saved-address-source-bindings', customerModule],
].map(([entrypointKey = '', moduleId = '']) => ({ entrypointKey, moduleId, schemaVersion: '1' }));

/**
 * The standing Privacy authorization of a customers route: what the owners may do with the customers it names, also
 * the current profile read the Shell makes before it admits a customer that already exists.
 */
export const customerStandingGrants = [
  ...(['CREATE', 'UPDATE', 'EVIDENCE_READ', 'ADD_CONTACT_POINT', 'PROFILE_EXPORT'] as const).map((operation) => ({
    allowTargetless: false,
    consumerModuleId: 'party.registry' as const,
    operation,
    targetKinds: ['PARTY' as const],
  })),
  ...(['customer-profile-source.write', 'customer-profile-source.read'] as const).map((operation) => ({
    allowTargetless: false,
    consumerModuleId: 'commerce.customer-context' as const,
    operation,
    targetKinds: ['RETAIL_CUSTOMER_PROFILE' as const],
  })),
];
