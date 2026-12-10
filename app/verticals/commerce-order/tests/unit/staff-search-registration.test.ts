import { describe, expect, it } from 'effect-rstest';
import { admitCoreSearchStaffUnit } from '@app/core-runtime/search/foundation/contracts';
import { acceptanceBundleResourceDescriptor } from '../../shared/resources/acceptance-bundle.ts';
import { commitmentAttemptResourceDescriptor } from '../../shared/resources/commitment-attempt.ts';
import { finalizationIntentResourceDescriptor } from '../../shared/resources/finalization-intent.ts';
import { orderResourceDescriptor } from '../../shared/resources/order.ts';
import { proofRequestResourceDescriptor } from '../../shared/resources/proof-request.ts';
import { committedOrderApprovalEvidenceRead } from '../../src/api/committed-order-approval-evidence.read.ts';
import { orderCommitmentStateRead } from '../../src/api/order-commitment-state.read.ts';
import { orderFinalizationWorkRead } from '../../src/api/order-finalization-work.read.ts';
import { preparedOrderApprovalBindingRead } from '../../src/api/prepared-order-approval-binding.read.ts';
import { preparedOrderPricingBindingRead } from '../../src/api/prepared-order-pricing-binding.read.ts';
import { verifyOrderCommitmentBindingRead } from '../../src/api/verify-order-commitment-binding.read.ts';
import { commerceOrderManifest } from '../../vertical.manifest.ts';

const registrations = commerceOrderManifest.publicSurface.staffSearch ?? [];
const blockedReason = 'Core Access does not evaluate the visibility dimension buyer-subject';

const adoptionOf = (resourceType: string) => {
  const registration = registrations.find(({ unit }) => unit.resourceType === resourceType);
  return registration === undefined ? undefined : admitCoreSearchStaffUnit(registration.declaration);
};

/*
 * F-3/F-4/F-8: the staff-facing Order commitment state read answers only for the Order's buyer
 * principal and reports every other Order as not found; Core Access cannot evaluate that buyer-subject
 * rule, so the Order is blocked and has no staff index writer. The other resource types are parts of
 * one Order's work with no text of their own. Every Order read is scoped to the selling Legal Entity.
 */
describe('Commerce Order staff search registration', () => {
  it('registers every resource type of the module once, written by the module, in the required company scope', () => {
    expect(registrations.map(({ declaration, unit }) => [unit, declaration.legalEntityScope])).toEqual(
      [
        orderResourceDescriptor,
        acceptanceBundleResourceDescriptor,
        commitmentAttemptResourceDescriptor,
        finalizationIntentResourceDescriptor,
        proofRequestResourceDescriptor,
      ].map((resource) => [
        { moduleId: resource.owningModuleId, resourceType: resource.key, writerModuleKey: resource.owningModuleId },
        'required',
      ]),
    );
    expect(commerceOrderManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted()).toEqual(
      registrations.map(({ unit }) => unit.resourceType).toSorted(),
    );
  });

  it('blocks the Order on the buyer-subject dimension and has nothing to search in its work parts', () => {
    expect(adoptionOf(orderResourceDescriptor.key)).toEqual({ kind: 'blocked', reason: blockedReason });
    for (const part of [
      acceptanceBundleResourceDescriptor,
      commitmentAttemptResourceDescriptor,
      finalizationIntentResourceDescriptor,
      proofRequestResourceDescriptor,
    ]) {
      expect(adoptionOf(part.key)).toEqual({ kind: 'nothing-to-search' });
    }
  });

  it('scopes every Order read to the selling Legal Entity, the company scope of every unit', () => {
    expect(
      [
        committedOrderApprovalEvidenceRead,
        orderCommitmentStateRead,
        orderFinalizationWorkRead,
        preparedOrderApprovalBindingRead,
        preparedOrderPricingBindingRead,
        verifyOrderCommitmentBindingRead,
      ].map(({ descriptor }) => [descriptor.accessKind, descriptor.legalEntityScope]),
    ).toEqual(Array.from({ length: 6 }, () => ['detail', 'required']));
  });

  it('keeps the Order reads that skip the buyer check limited to their calling modules', () => {
    expect(orderFinalizationWorkRead.descriptor.accessActor?.callers).toEqual(['commerce-order']);
    expect(committedOrderApprovalEvidenceRead.descriptor.accessActor?.callers).toEqual(['commerce-customer-context']);
  });
});
