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
interface CustomerOperation {
  readonly entrypointKey: string;
  readonly moduleId: string;
  readonly schemaVersion: string;
}

export const organizationOperations = [
  { entrypointKey: 'party.registry.update-party', moduleId: partyModule, schemaVersion: '1' },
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
  additional: readonly CustomerOperation[],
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
          { entrypointKey: 'party.registry.counterparty-customer-onboard', moduleId: partyModule, schemaVersion: '1' },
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
