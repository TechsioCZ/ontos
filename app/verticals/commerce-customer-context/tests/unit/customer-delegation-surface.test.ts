import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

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

const admittedFor = (caller: 'pricing' | 'privacy' | 'promotion') =>
  [
    ...getVerticalRuntimeActions(commerceCustomerContextRegistration),
    ...getVerticalRuntimeReads(commerceCustomerContextRegistration),
  ]
    .flatMap(({ descriptor }) =>
      Option.match(decodeActorOperation(descriptor), {
        onNone: () => [],
        onSome: ({ accessActor, entrypoint }) =>
          accessActor.callers.includes(caller)
            ? [[accessActor.subject, entrypoint.entrypointKey, ...(accessActor.subjectWorkloads ?? [])].join(' ')]
            : [],
      }),
    )
    .toSorted((left, right) => left.localeCompare(right));

/*
 * Pricing is the reviewed source (ADR-0036). Purchase Context verification answers a context bound to the
 * calling Principal; the Price Group resolution refuses a relayed customer any profile but their own. The proposal
 * basis completion is the buyer's own Action and admits no module (ruling of 13 Dec 2026, "Order chain triggers").
 * The `purchase-proposal-basis` Read, which also admits `pricing`, is served outside this registration and binds every
 * basis to its buyer too.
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
