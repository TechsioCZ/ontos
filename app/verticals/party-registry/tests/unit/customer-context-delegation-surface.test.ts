import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { counterpartyReadRead } from '../../src/api/counterparty-read.read.ts';
import { partyRegistryRegistration } from '../../vertical.registration.ts';

/*
 * The Shell can delegate a signed-in shop customer from Customer Context to this module (ADR-0035, amendment of
 * 8 December 2026): a Counterparty Access Administrator who invites a person, or sends an invitation again, is asked
 * whether the named e-mail contact belongs to the Counterparty's company. A delegated context is addressed to the
 * module, not to one operation, so every operation admitting `commerce-customer-context` can be asked with it. A change
 * to this list changes what a customer can reach, and needs the security review of that delegation.
 *
 * - `identity` admits the relayed person without any Party Registry Permission. The invitation needs only
 *   `contact-point-counterparty-link`, which answers TIED or NOT_TIED and no contact value. `counterparty-read`,
 *   `party-match` and `create-party` are reachable because the rule is per module; Customer Context asks the last two
 *   only for an enrolment Attempt (`Originator`), which the Shell never relays for a customer.
 * - `rights` asks the person's own Party Registry Permission, which a shop customer does not hold.
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits delegated Customer Context calls to exactly the reviewed operations', () => {
  const admitted = [
    ...getVerticalRuntimeActions(partyRegistryRegistration),
    ...getVerticalRuntimeReads(partyRegistryRegistration),
    // registered by its client module, so the registration does not list it
    { descriptor: counterpartyReadRead.descriptor },
  ].flatMap(({ descriptor }) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('commerce-customer-context')
          ? [`${accessActor.subject} ${entrypoint.entrypointKey}`]
          : [],
    }),
  );
  expect(admitted.toSorted((left, right) => left.localeCompare(right))).toStrictEqual([
    'identity party.registry.api.contact-point-counterparty-link',
    'identity party.registry.api.counterparty-read',
    'identity party.registry.api.party-match',
    'identity party.registry.create-party',
    'rights party.registry.api.counterparty-migration-correlation',
    'rights party.registry.api.counterparty-organization-ico-facts',
    'rights party.registry.api.guest-party-resolution',
    'rights party.registry.api.legacy-ico-inventory',
    'rights party.registry.api.organization-business-name-export',
    'rights party.registry.api.organization-record-facts',
    'rights party.registry.api.party-contact-point-detail',
    'rights party.registry.api.party-detail',
    'rights party.registry.api.source-person-admission',
  ]);
});
