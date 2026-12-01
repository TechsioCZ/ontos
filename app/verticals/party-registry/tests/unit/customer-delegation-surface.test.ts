import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { partyRegistryRegistration } from '../../vertical.registration.ts';

/*
 * The Shell can delegate a signed-in shop customer from Privacy to this module. A delegated context is addressed to
 * the module, not to one operation, so every operation admitting `privacy` can be asked with it. `rights` still asks
 * the customer's own Permission; `identity` asks none, and the operation itself must tell whose record is whose.
 * A change to this list changes what a customer can reach, and needs the security review of that delegation.
 *
 * `person-party-evidence` admits `identity` and says nothing but whether one Party, named by its random identifier,
 * is a current person; it refuses staff and job requesters itself.
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits delegated Privacy calls to exactly the reviewed operations', () => {
  const admitted = [
    ...getVerticalRuntimeActions(partyRegistryRegistration),
    ...getVerticalRuntimeReads(partyRegistryRegistration),
  ].flatMap(({ descriptor }) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('privacy') ? [`${accessActor.subject} ${entrypoint.entrypointKey}`] : [],
    }),
  );
  expect(admitted.toSorted((left, right) => left.localeCompare(right))).toStrictEqual([
    'identity party.registry.api.person-party-evidence',
    'rights party.registry.api.organization-ico-facts',
    'rights party.registry.api.organization-record-facts',
    'rights party.registry.api.party-detail',
    'rights party.registry.api.source-person-admission',
  ]);
});
