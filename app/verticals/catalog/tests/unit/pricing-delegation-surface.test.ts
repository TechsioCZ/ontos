import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { catalogRegistration } from '../../vertical.registration.ts';

/*
 * The Shell can delegate a signed-in shop customer from Pricing to this module (ADR-0035, ADR-0036). A delegated
 * context is addressed to the module, not to one operation, so every operation admitting `pricing` can be asked with
 * it. A change to this list changes what a customer can reach, and needs the security review of that delegation.
 *
 * Every one answers Tenant catalog facts only, never a customer fact. A price decision asks the equivalence and
 * compatibility reads; the snapshot and selection-evidence reads are reachable because the rule is per module.
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits delegated Pricing calls to exactly the reviewed operations', () => {
  const admitted = [
    ...getVerticalRuntimeActions(catalogRegistration),
    ...getVerticalRuntimeReads(catalogRegistration),
  ].flatMap(({ descriptor }) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('pricing') ? [`${accessActor.subject} ${entrypoint.entrypointKey}`] : [],
    }),
  );
  expect(admitted.toSorted((left, right) => left.localeCompare(right))).toStrictEqual([
    'identity commerce.catalog.api.pricing-purpose-equivalence',
    'identity commerce.catalog.api.product-variant-snapshot',
    'identity commerce.catalog.api.quantity-basis-compatibility',
    'identity commerce.catalog.api.selection-evidence',
  ]);
});
