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

const admittedFor = (caller: 'pricing' | 'privacy') =>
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
 * calling Principal; the Price Group resolution refuses a relayed customer any profile but their own; the proposal
 * basis completion binds the basis to its buyer. The `purchase-proposal-basis` Read, which also admits `pricing`, is
 * served outside this registration and binds every basis to its buyer too.
 */
it('admits delegated Pricing calls to exactly the reviewed operations', () => {
  expect(admittedFor('pricing')).toStrictEqual([
    'identity commerce.customer-context.api.customer-price-group-resolution',
    'identity commerce.customer-context.api.pricing-purchase-context-verification commerce.storefront-client',
    'identity commerce.customer-context.complete-purchase-proposal-basis',
  ]);
});

/*
 * Privacy is the reviewed source for a customer's own Consent (#332). It relays the customer only to the Retail
 * consent binding Read, under `rights`: the customer's own capability and their bound profile's `retail.consent.manage`
 * decide, as in a direct call. The two other operations naming `privacy` admit only Privacy's registered workloads, so
 * a relayed customer assertion reaches neither.
 */
it('admits delegated Privacy calls to the consent binding Read and to operations bound to Privacy workloads', () => {
  expect(admittedFor('privacy')).toStrictEqual([
    'identity commerce.customer-context.api.source-profile-subject commerce.customer-context.source-profile-proof',
    'rights commerce.customer-context.api.customer-profile-organization-ico-facts commerce.customer-context.organization-ico-facts.read',
    'rights commerce.customer-context.api.retail-consent-binding',
  ]);
});
