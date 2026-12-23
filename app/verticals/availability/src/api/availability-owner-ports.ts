import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Context, Effect, Option } from 'effect';

import type { AvailabilityInventoryReads } from '../services/availability-inventory-evidence.service.ts';
import type { CurrentAvailabilityCalls } from './current-availability.read.ts';
import { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import { AvailabilityCurrentnessEvaluator } from '../../shared/domain/availability-currentness-evaluator-port.ts';
import { AvailabilityCurrentnessEvidence } from '../../shared/domain/availability-currentness-evidence-port.ts';
import { AvailabilityOwnerValidityVerifier } from '../../shared/domain/availability-currentness-owner-port.ts';
import { AvailabilityCurrentnessPolicy } from '../../shared/domain/availability-currentness-policy-port.ts';
import { availabilityAssortmentOwnerService } from '../services/availability-assortment-owner.service.ts';
import { availabilityCatalogOwnerService } from '../services/availability-catalog-owner.service.ts';
import {
  availabilityConsumerOwnerService,
  openingBackendForSet,
} from '../services/availability-consumer-owner.service.ts';
import { availabilityCustomerConfigurationFor } from '../services/availability-customer-configuration.service.ts';
import { availabilityEvaluationService } from '../services/availability-evaluation.service.ts';
import { availabilityPromisePolicyService } from '../services/availability-promise-policy.service.ts';
import type { AvailabilitySelectionOwners } from '../services/availability-public-evidence-owners.service.ts';
import { availabilityPurchasingContextOwnerService } from '../services/availability-purchasing-context-owner.service.ts';

/** The owner calls the shared ports relay for every read that answers current availability of a Selection. */
type AvailabilityOwnerCalls = Pick<
  CurrentAvailabilityCalls,
  | 'assortment'
  | 'backendConfiguration'
  | 'binding'
  | 'positionSet'
  | 'purchasingContext'
  | 'selectionMeaning'
  | 'sharing'
  | 'stockEvidence'
>;

/** What the shared owners use of an execution: the trusted scope and the declared calls. */
type AvailabilityOwnerContext = Pick<
  ReadRunContext<Readonly<Record<string, never>>, AvailabilityOwnerCalls, NoAccessQuestions>,
  'call' | 'scope'
>;

export const availabilitySelectionOwnerPorts = Effect.fn('AvailabilitySelectionOwnerPorts.make')(function* make(
  context: AvailabilityOwnerContext,
  owners: AvailabilitySelectionOwners,
) {
  const purchasingContext = availabilityPurchasingContextOwnerService(
    (request) => context.call('purchasingContext', request),
    context.scope,
  );
  const customerConfigurationId = yield* availabilityCustomerConfigurationFor(context.scope);
  const inventory: AvailabilityInventoryReads = {
    backendConfiguration: (request) => context.call('backendConfiguration', request),
    binding: (request) => context.call('binding', request),
    positionSet: (request) => context.call('positionSet', request),
    sharing: (request) => context.call('sharing', request),
    stockEvidence: (request) => context.call('stockEvidence', request),
  };
  const opening = Option.isSome(customerConfigurationId)
    ? yield* openingBackendForSet(inventory.backendConfiguration, customerConfigurationId.value)
    : inventory.backendConfiguration;
  const owner = availabilityConsumerOwnerService(
    {
      ...owners,
      customerConfigurationId,
      inventory,
      purchasingContext,
      scope: context.scope,
    },
    opening,
  );
  // The owner and its currentness ports exist per execution: they close over this request's scope and calls.
  const ports = Context.make(AvailabilityConsumerOwner, owner).pipe(
    Context.add(AvailabilityCurrentnessEvidence, { readCurrent: owner.readCurrent }),
    Context.add(AvailabilityOwnerValidityVerifier, { verify: owner.verify }),
    Context.add(AvailabilityCurrentnessEvaluator, { evaluate: availabilityEvaluationService }),
    Context.add(AvailabilityCurrentnessPolicy, availabilityPromisePolicyService),
  );
  return { ports, purchasingContext };
});

export const availabilityOwnerPorts = Effect.fn('AvailabilityOwnerPorts.make')(function* availabilityOwnerPorts(
  context: AvailabilityOwnerContext,
) {
  return yield* availabilitySelectionOwnerPorts(context, {
    assortment: availabilityAssortmentOwnerService((request) => context.call('assortment', request)),
    catalog: availabilityCatalogOwnerService((request) => context.call('selectionMeaning', request)),
  });
});
