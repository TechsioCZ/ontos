import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { readCounterpartyCurrent } from '../../src/api/counterparty-current.read.ts';
import type { CounterpartyCurrentSource } from '../../src/api/counterparty-current.read.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const partyId = '60000000-0000-4000-8000-000000000001';
const facts = {
  counterpartyArchived: false,
  legalEntityId,
  partyArchived: false,
  partyId,
  storedPartyId: partyId,
};
const source = (found: Option.Option<typeof facts>): CounterpartyCurrentSource => ({
  read: (counterpartyId) => Effect.succeed(counterpartyId === counterpartyRef.resourceId ? found : Option.none()),
});
const ask = (found: Option.Option<typeof facts>, ref = counterpartyRef) =>
  readCounterpartyCurrent({ counterpartyRef: ref }, tenantId, source(found));

it.effect('answers a live Counterparty of a live canonical Party with identities only', () =>
  Effect.gen(function* current() {
    expect(yield* ask(Option.some(facts))).toStrictEqual({
      counterpartyRef,
      legalEntityRef: {
        moduleId: 'core.identity',
        resourceId: legalEntityId,
        resourceType: 'core.identity.legal-entity',
        tenantId,
      },
      partyRef: { moduleId: 'party.registry', resourceId: partyId, resourceType: 'party.registry.party', tenantId },
      status: 'CURRENT',
    });
  }),
);

it.effect('decides an archived, merged or absent Counterparty as not Current, with its reason', () =>
  Effect.gen(function* notCurrent() {
    expect(yield* ask(Option.some({ ...facts, counterpartyArchived: true }))).toStrictEqual({
      reason: 'COUNTERPARTY_ARCHIVED',
      status: 'NOT_CURRENT',
    });
    expect(yield* ask(Option.some({ ...facts, partyArchived: true }))).toStrictEqual({
      reason: 'PARTY_ARCHIVED',
      status: 'NOT_CURRENT',
    });
    expect(yield* ask(Option.some({ ...facts, storedPartyId: '60000000-0000-4000-8000-000000000002' }))).toStrictEqual({
      reason: 'PARTY_MERGED',
      status: 'NOT_CURRENT',
    });
    // The selected company cannot see a Counterparty of another company: the source finds nothing.
    expect(yield* ask(Option.none())).toStrictEqual({ reason: 'NOT_FOUND', status: 'NOT_CURRENT' });
  }),
);

it.effect('answers a Counterparty of another Tenant as not found without reading it', () =>
  Effect.gen(function* foreignTenant() {
    const otherTenant = { ...counterpartyRef, tenantId: '90000000-0000-4000-8000-000000000009' };
    const unread: CounterpartyCurrentSource = { read: () => Effect.die('a foreign Counterparty was read') };
    expect(yield* readCounterpartyCurrent({ counterpartyRef: otherTenant }, tenantId, unread)).toStrictEqual({
      reason: 'NOT_FOUND',
      status: 'NOT_CURRENT',
    });
  }),
);
