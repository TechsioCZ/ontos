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
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

const admittedFor = (caller: 'pricing') =>
  [
    ...getVerticalRuntimeActions(commerceCustomerContextRegistration),
    ...getVerticalRuntimeReads(commerceCustomerContextRegistration),
  ]
    .flatMap(({ descriptor }) =>
      Option.match(decodeActorOperation(descriptor), {
        onNone: () => [],
        onSome: ({ accessActor, entrypoint }) =>
          accessActor.callers.includes(caller) ? [`${accessActor.subject} ${entrypoint.entrypointKey}`] : [],
      }),
    )
    .toSorted((left, right) => left.localeCompare(right));

/*
 * Pricing is the reviewed source (ADR-0035). Purchase Context verification answers a context bound to the
 * calling Principal; the Price Group resolution refuses a relayed customer any profile but their own; the proposal
 * basis completion binds the basis to its buyer. The `purchase-proposal-basis` Read, which also admits `pricing`, is
 * served outside this registration and binds every basis to its buyer too.
 */
it('admits delegated Pricing calls to exactly the reviewed operations', () => {
  expect(admittedFor('pricing')).toStrictEqual([
    'identity commerce.customer-context.api.customer-price-group-resolution',
    'identity commerce.customer-context.api.pricing-purchase-context-verification',
    'identity commerce.customer-context.complete-purchase-proposal-basis',
  ]);
});
