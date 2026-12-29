import type { OperationalScope } from '@app/core-runtime';
import { Context, Effect } from 'effect';

import type { AvailabilityConsumerRequest } from '../../shared/domain/availability-consumer-contract.ts';
import { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import { AvailabilityCurrentnessEvaluator } from '../../shared/domain/availability-currentness-evaluator-port.ts';
import { AvailabilityCurrentnessEvidence } from '../../shared/domain/availability-currentness-evidence-port.ts';
import { AvailabilityOwnerValidityVerifier } from '../../shared/domain/availability-currentness-owner-port.ts';
import { AvailabilityCurrentnessPolicy } from '../../shared/domain/availability-currentness-policy-port.ts';
import type { AvailabilityAssortmentOwner } from '../../shared/domain/availability-assortment-owner.ts';
import type { AvailabilityCatalogOwner } from '../../shared/domain/availability-catalog-owner.ts';
import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import { availabilityConsumerContractService } from './availability-consumer-contract.service.ts';
import { availabilityConsumerOwnerService } from './availability-consumer-owner.service.ts';
import { availabilityCustomerConfigurationFor } from './availability-customer-configuration.service.ts';
import { availabilityEvaluationService } from './availability-evaluation.service.ts';
import { availabilityInventoryEvidenceForSet } from './availability-inventory-evidence.service.ts';
import type { AvailabilityInventoryReads } from './availability-inventory-evidence.service.ts';
import { availabilityPromisePolicyService } from './availability-promise-policy.service.ts';
import { openAvailabilitySetRounds } from './availability-set-rounds.ts';
import type { AvailabilitySetRounds } from './availability-set-rounds.ts';

/** The owners an execution builds over the rounds of its own: an owner that answers several items puts its questions in them. */
type OwnersOver<Owners> = (rounds: Pick<AvailabilitySetRounds, 'askTogether'>) => Owners;

/** The owners one decision rests on, and the trusted scope it is made in. */
export interface AvailabilityDecisionExecution {
  readonly inventory: AvailabilityInventoryReads;
  readonly owners: OwnersOver<{
    readonly assortment: AvailabilityAssortmentOwner;
    readonly catalog: AvailabilityCatalogOwner;
  }>;
  readonly purchasingContext: OwnersOver<AvailabilityPurchasingContextOwner>;
  readonly scope: OperationalScope;
}

/**
 * One Availability decision of one governed execution. The owner and its currentness ports exist per execution: they
 * close over this request's scope and the calls it makes.
 */
export const runAvailabilityDecision = Effect.fn('AvailabilityDecision.run')(function* run(
  input: AvailabilityConsumerRequest,
  execution: AvailabilityDecisionExecution,
) {
  const rounds = openAvailabilitySetRounds();
  const owner = availabilityConsumerOwnerService({
    ...execution.owners(rounds),
    customerConfigurationId: yield* availabilityCustomerConfigurationFor(execution.scope),
    inventoryEvidence: rounds.askTogether((questions) =>
      availabilityInventoryEvidenceForSet(execution.inventory, questions),
    ),
    purchasingContext: execution.purchasingContext(rounds),
    scope: execution.scope,
    sideBySide: rounds.sideBySide,
  });
  const ports = Context.make(AvailabilityConsumerOwner, owner).pipe(
    Context.add(AvailabilityCurrentnessEvidence, { readCurrent: owner.readCurrent }),
    Context.add(AvailabilityOwnerValidityVerifier, { verify: owner.verify }),
    Context.add(AvailabilityCurrentnessEvaluator, { evaluate: availabilityEvaluationService }),
    Context.add(AvailabilityCurrentnessPolicy, availabilityPromisePolicyService),
  );
  return yield* availabilityConsumerContractService(input, execution.scope).pipe(Effect.provideContext(ports));
});
