import { SymmyRouteExecutionConfigurationSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Schema } from 'effect';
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

export const customerWorkerKey = 'integration.symmy.execute-symmy-job';

const partyModule = 'party.registry';
const customerModule = 'commerce.customer-context';
/**
 * What the enrollment of every customers route lists beside the plan's own creates: the owner writes that keep an
 * existing customer equal to the ERP, and the reads the Shell makes of what the owners hold before it admits.
 */
const customerRouteOperations = [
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

export const organizationOperations = [
  { entrypointKey: 'party.registry.counterparty-customer-onboard', moduleId: partyModule, schemaVersion: '1' },
  {
    entrypointKey: 'commerce.customer-context.create-counterparty-purchasing-profile',
    moduleId: customerModule,
    schemaVersion: '1',
  },
];

/** Public enrollment carries operations. The owner constructs the executable plan from the submitted customers. */
export const customerRouteConfiguration = (
  source: {
    readonly issuer: string;
    readonly namespace: string;
    readonly recordType: string;
    readonly routeRef: string;
  },
  recordId: string,
  additional: readonly (typeof customerRouteOperations)[number][],
) =>
  Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)({
    items: [
      {
        effects: [
          { entrypointKey: 'party.registry.create-party', moduleId: partyModule, schemaVersion: '1' },
          {
            entrypointKey: 'commerce.customer-context.ensure-retail-customer-profile',
            moduleId: customerModule,
            schemaVersion: '1',
          },
          ...customerRouteOperations,
          ...additional,
        ].map((operation, index) => ({ effectKey: `operation-${index}`, operation })),
        itemKey: 'customer',
        source: {
          entityKind: source.recordType,
          issuerId: source.issuer,
          sourceNamespace: source.namespace,
          sourceRecordId: recordId,
        },
      },
    ],
    sourceRouteId: source.routeRef,
  });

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
