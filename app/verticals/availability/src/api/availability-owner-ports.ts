import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Context, Effect } from 'effect';

import { availabilityInventoryEvidenceForSet } from '../services/availability-inventory-evidence.service.ts';
import type { AvailabilityInventoryReads } from '../services/availability-inventory-evidence.service.ts';
import type { CurrentAvailabilityCalls } from './current-availability.read.ts';
import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import { AvailabilityCurrentnessEvaluator } from '../../shared/domain/availability-currentness-evaluator-port.ts';
import { AvailabilityCurrentnessEvidence } from '../../shared/domain/availability-currentness-evidence-port.ts';
import { AvailabilityOwnerValidityVerifier } from '../../shared/domain/availability-currentness-owner-port.ts';
import { AvailabilityCurrentnessPolicy } from '../../shared/domain/availability-currentness-policy-port.ts';
import {
  availabilityAssortmentOwnerService,
  purchaseDecisionsForSet,
} from '../services/availability-assortment-owner.service.ts';
import {
  availabilityCatalogOwnerService,
  stockMeaningsForSet,
} from '../services/availability-catalog-owner.service.ts';
import { availabilityConsumerOwnerService } from '../services/availability-consumer-owner.service.ts';
import { availabilityCustomerConfigurationFor } from '../services/availability-customer-configuration.service.ts';
import { availabilityEvaluationService } from '../services/availability-evaluation.service.ts';
import { availabilityPromisePolicyService } from '../services/availability-promise-policy.service.ts';
import type { AvailabilitySelectionOwners } from '../services/availability-public-evidence-owners.service.ts';
import {
  availabilityPurchasingContextOwnerService,
  purchasingContextForSet,
} from '../services/availability-purchasing-context-owner.service.ts';
import { openAvailabilitySetRounds } from '../services/availability-set-rounds.ts';
import type { AvailabilitySetRounds } from '../services/availability-set-rounds.ts';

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
  /** An owner that answers several items at once puts its questions in the rounds of the execution. */
  ownersOver: (rounds: Pick<AvailabilitySetRounds, 'askTogether'>) => AvailabilitySelectionOwners,
  /** A use that decides on a purchasing context of its own states it, given the display one. */
  purchasingContextFor: (display: AvailabilityPurchasingContextOwner) => AvailabilityPurchasingContextOwner = (
    display,
  ) => display,
) {
  const rounds = openAvailabilitySetRounds();
  const purchasingContext = purchasingContextFor(
    availabilityPurchasingContextOwnerService(
      rounds.askTogether(purchasingContextForSet((request) => context.call('purchasingContext', request))),
      context.scope,
    ),
  );
  const customerConfigurationId = yield* availabilityCustomerConfigurationFor(context.scope);
  const inventory: AvailabilityInventoryReads = {
    backendConfiguration: (request) => context.call('backendConfiguration', request),
    binding: (request) => context.call('binding', request),
    positionSet: (request) => context.call('positionSet', request),
    sharing: (request) => context.call('sharing', request),
    stockEvidence: (request) => context.call('stockEvidence', request),
  };
  const owner = availabilityConsumerOwnerService({
    ...ownersOver(rounds),
    customerConfigurationId,
    inventoryEvidence: rounds.askTogether((questions) => availabilityInventoryEvidenceForSet(inventory, questions)),
    purchasingContext,
    scope: context.scope,
    sideBySide: rounds.sideBySide,
  });
  // The owner and its currentness ports exist per execution: they close over this request's scope and calls.
  const ports = Context.make(AvailabilityConsumerOwner, owner).pipe(
    Context.add(AvailabilityCurrentnessEvidence, { readCurrent: owner.readCurrent }),
    Context.add(AvailabilityOwnerValidityVerifier, { verify: owner.verify }),
    Context.add(AvailabilityCurrentnessEvaluator, { evaluate: availabilityEvaluationService }),
    Context.add(AvailabilityCurrentnessPolicy, availabilityPromisePolicyService),
  );
  return { ports, purchasingContext, rounds };
});

export const availabilityOwnerPorts = (context: AvailabilityOwnerContext) =>
  availabilitySelectionOwnerPorts(context, ({ askTogether }) => ({
    assortment: availabilityAssortmentOwnerService(
      askTogether(purchaseDecisionsForSet((request) => context.call('assortment', request))),
    ),
    catalog: availabilityCatalogOwnerService(
      askTogether(stockMeaningsForSet((request) => context.call('selectionMeaning', request))),
    ),
  }));
