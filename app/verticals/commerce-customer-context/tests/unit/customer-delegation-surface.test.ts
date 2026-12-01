import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * The Shell can delegate a signed-in shop customer from Privacy to this module. A delegated context is addressed to
 * the module, not to one operation, so every operation admitting `privacy` can be asked with it. `rights` still asks
 * the customer's own Permission; `identity` asks none, and the operation itself must tell whose record is whose.
 * A change to this list changes what a customer can reach, and needs the security review of that delegation.
 *
 * `source-profile-subject` admits `identity` for Privacy's staff and job callers and refuses a customer itself
 * (`source-profile-subject-caller.test.ts`).
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits delegated Privacy calls to exactly the reviewed operations', () => {
  const admitted = [
    ...getVerticalRuntimeActions(commerceCustomerContextRegistration),
    ...getVerticalRuntimeReads(commerceCustomerContextRegistration),
  ].flatMap(({ descriptor }) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('privacy') ? [`${accessActor.subject} ${entrypoint.entrypointKey}`] : [],
    }),
  );
  expect(admitted.toSorted((left, right) => left.localeCompare(right))).toStrictEqual([
    'identity commerce.customer-context.api.source-profile-subject',
    'rights commerce.customer-context.api.customer-profile-organization-ico-facts',
    'rights commerce.customer-context.api.retail-consent-binding',
  ]);
});
