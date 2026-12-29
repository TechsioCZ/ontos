import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { PURCHASE_CONTEXT_VERIFIER_APPS } from '../../src/services/purchase-purpose-context-production.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * The Shell can delegate a signed-in shop customer from Pricing to this module. A delegated context is addressed to the
 * module, not to one operation, so every operation admitting `pricing` can be asked with it. A change to this list
 * changes what a customer can reach, and needs the security review of that delegation.
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({
      callers: Schema.Array(Schema.String),
      subject: Schema.String,
      subjectWorkloads: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

const operations = [
  ...getVerticalRuntimeActions(commerceCustomerContextRegistration),
  ...getVerticalRuntimeReads(commerceCustomerContextRegistration),
].flatMap(({ descriptor }) => Option.toArray(decodeActorOperation(descriptor)));

const admittedFor = (caller: string) =>
  operations
    .filter(({ accessActor }) => accessActor.callers.includes(caller))
    .map(({ accessActor, entrypoint }) =>
      [accessActor.subject, entrypoint.entrypointKey, ...(accessActor.subjectWorkloads ?? [])].join(' '),
    )
    .toSorted((left, right) => left.localeCompare(right));

/*
 * The Cart and the owners that answer about the same purchase candidate verify a
 * purchase-purpose context they were handed (E29 #1930, AD-1). That is a private-data admission: the answer states the
 * subject the context was issued to. A change to this list changes who can learn it, and needs its owner's security
 * review (ADR-0041).
 */
it('pins exactly the owners admitted to verify, in the Read and in the verifier set', () => {
  const owners = ['assortment', 'availability', 'commerce-cart', 'pricing', 'promotion', 'tax'];
  expect([...PURCHASE_CONTEXT_VERIFIER_APPS].toSorted()).toStrictEqual(owners);
  for (const caller of owners) {
    const admitted = admittedFor(caller).filter((entry) => entry.includes('purchase-purpose-context'));
    expect(admitted, caller).toStrictEqual([
      'identity commerce.customer-context.api.verify-purchase-purpose-context commerce.storefront-client',
    ]);
  }
  for (const caller of ['symmy-integration', 'commerce-storefront-api', 'payment', 'commerce-order', 'privacy']) {
    expect(
      admittedFor(caller).some((entry) => entry.includes('verify-purchase-purpose-context')),
      caller,
    ).toBe(false);
  }
});

/*
 * Pricing is the reviewed source (ADR-0036). Purchase Context verification answers a context bound to the
 * calling Principal; the Price Group resolution refuses a relayed customer any profile but their own; only the buyer
 * can complete a proposal basis. The `purchase-proposal-basis` Read, which also admits `pricing`, is
 * served outside this registration and binds every basis to its buyer too.
 */
it('admits delegated Pricing calls to exactly the reviewed operations', () => {
  expect(admittedFor('pricing')).toStrictEqual([
    'identity commerce.customer-context.api.customer-price-group-resolution commerce.storefront-client',
    'identity commerce.customer-context.api.pricing-purchase-context-verification commerce.storefront-client',
    // The Price Group of the holder of a verified purchase-purpose context, for the storefront workload only (E29 Q2): the
    // staff resolution above stays closed to a workload, and this Read refuses a customer's own relayed assertion.
    'identity commerce.customer-context.api.purchase-price-group-resolution commerce.storefront-client',
    'identity commerce.customer-context.api.verify-purchase-purpose-context commerce.storefront-client',
  ]);
});

/*
 * Promotion verifies the purchase-purpose context it was handed (the voucher code resolution), as the other first-hop
 * owners do, and reaches no other operation of this registration.
 */
it('admits delegated Promotion calls to the purchase-purpose context verification only', () => {
  expect(admittedFor('promotion')).toStrictEqual([
    'identity commerce.customer-context.api.verify-purchase-purpose-context commerce.storefront-client',
  ]);
});

/*
 * Privacy is the reviewed source for a customer's own Consent (#332). It relays the customer only to the Retail
 * consent binding Read, under `rights`: the customer's own capability and their bound profile's `retail.consent.manage`
 * decide, as in a direct call. Two other operations name `privacy`, and a relayed customer reaches neither for other
 * reasons than that they admit only Privacy's workloads (they admit registered workloads in addition, not
 * exclusively): the handler guard `requireStaffOrSystemRequester` of the source profile subject Read refuses a
 * portal customer, and the ICO facts Read is decided by a `rights` capability no shop portal role holds (ADR-0035,
 * amendment of 8 December 2026: Privacy to Customer Context). The retention obligations Read (#1661) also admits
 * Privacy, under `rights`: it is a tenant-level statement of configuration and names no customer.
 */
it('admits delegated Privacy calls to the consent binding Read and to operations bound to Privacy workloads', () => {
  expect(admittedFor('privacy')).toStrictEqual([
    'identity commerce.customer-context.api.source-profile-subject commerce.customer-context.source-profile-proof',
    'rights commerce.customer-context.api.customer-profile-organization-ico-facts commerce.customer-context.organization-ico-facts.read',
    'rights commerce.customer-context.api.privacy-retention-obligations',
    'rights commerce.customer-context.api.retail-consent-binding',
  ]);
});
