import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { promotionRegistration } from '../../vertical.registration.ts';

/*
 * The Shell can delegate a signed-in shop customer from Pricing to this module (ADR-0035, ADR-0036): Pricing asks the
 * Current Promotion proof of every price calculation. A delegated context is addressed to the module, not to one
 * operation, so every operation admitting `pricing` can be asked with it. A change to this list changes what a
 * relayed customer can reach, and needs the security review of that delegation.
 *
 * The verify Read is the one Pricing calls; it admits the verified subject without a capability check. The issue
 * Action is admitted only for a caller who holds its own capability, so a relayed customer cannot write a proof.
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits delegated Pricing calls to exactly the reviewed operations, and a write only with its own capability', () => {
  const admitted = [
    ...getVerticalRuntimeActions(promotionRegistration),
    ...getVerticalRuntimeReads(promotionRegistration),
  ].flatMap(({ descriptor }) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('pricing') ? [`${accessActor.subject} ${entrypoint.entrypointKey}`] : [],
    }),
  );
  expect(admitted.toSorted((left, right) => left.localeCompare(right))).toStrictEqual([
    'identity commerce.promotion.api.verify-promotion-proof',
    'rights commerce.promotion.issue-promotion-proof',
  ]);
});
