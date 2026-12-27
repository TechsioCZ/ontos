import { expect, it } from 'effect-rstest';

import { directSubmissionRead } from '../../src/api/direct-submission.read.ts';
import { checkoutEntryRead } from '../../src/api/checkout-entry.read.ts';
import { deliveryOfferSourceRead } from '../../src/api/delivery-offer-source.read.ts';
import { finalCandidateOutputRead } from '../../src/api/final-candidate-output.read.ts';
import { orderCommitmentContextRead } from '../../src/api/order-commitment-context.read.ts';
import { restoreCartRead } from '../../src/api/restore-cart.read.ts';
import { commerceCartManifest } from '../../vertical.manifest.ts';

/*
 * The Cart handoff Reads (E29 #1977, #1992, #1993, #1995, #1996) are the customer's own first hop: only the Storefront API edge
 * asks, as the signed-in customer or as the storefront workload of a Guest. A later consumer (Delivery, Checkout, Order)
 * keeps its own admission; none is admitted here. Each Read is registered in the manifest and calls no owner itself.
 */
const reads = [
  deliveryOfferSourceRead,
  checkoutEntryRead,
  finalCandidateOutputRead,
  orderCommitmentContextRead,
  restoreCartRead,
];

it('admits only the Storefront API edge, for the customer or the storefront workload, to every handoff Read', () => {
  for (const read of reads) {
    expect(read.descriptor.accessActor).toMatchObject({
      callers: ['commerce-storefront-api'],
      subject: 'rights',
      subjectWorkloads: ['commerce.storefront-client'],
    });
    expect(read.descriptor.accessDeclaration).toMatchObject({ risk: 'sensitive' });
  }
});

it('registers every handoff Read in the manifest of the Cart', () => {
  const registered = (commerceCartManifest.publicSurface.operationContracts ?? []).map(
    ({ operationKey }) => operationKey,
  );
  for (const key of [
    'directSubmission.execute',
    'deliveryOfferSource.execute',
    'checkoutEntry.execute',
    'finalCandidateOutput.execute',
    'orderCommitmentContext.execute',
    'restoreCart.execute',
  ]) {
    expect(registered).toContain(key);
  }
});

it('restricts the confirmed personal choices to Order acting for the originating holder', () => {
  expect(directSubmissionRead.descriptor.accessActor).toMatchObject({
    callers: ['commerce-order'],
    subject: 'rights',
    subjectWorkloads: ['commerce.storefront-client'],
  });
  expect(directSubmissionRead.descriptor.accessDeclaration).toMatchObject({ risk: 'sensitive' });
  expect(directSubmissionRead.descriptor.accessFieldGroups).toMatchObject([
    {
      fieldClass: 'personal_data',
      fields: ['choices.contact', 'choices.invoice', 'choices.destination', 'currentDecision'],
    },
    { fieldClass: 'financial_amounts', fields: ['pricing', 'submission.terms', 'currentDecision'] },
  ]);
});
