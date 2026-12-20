import { Effect, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { FenceLegacyIcoAuthorityActionApi } from '../../shared/apis/fence-legacy-ico-authority-action.ts';
import { partyRegistryCommandsApi, PartyCommandAliasWriteRejectedProblemSchema } from '../../shared/command-api.ts';
import { CreateCrmClientPartyActionApi } from '../../shared/apis/create-crm-client-party-action.ts';
import { EnrollRetailCustomerActionApi } from '../../shared/apis/enroll-retail-customer-action.ts';
import { UpdateRetailCustomerProfileActionApi } from '../../shared/apis/update-retail-customer-profile-action.ts';

const ref = (id: string) => ({
  moduleId: 'party.registry',
  resourceId: id,
  resourceType: 'party.registry.party',
  tenantId: '10000000-0000-4000-8000-000000000001',
});

it('publishes distinct command routes', () => {
  const endpoints = [
    ...Object.values(partyRegistryCommandsApi.groups.partyCommands.endpoints),
    CreateCrmClientPartyActionApi.groups.createCrmClientPartyAction.endpoints.execute,
    EnrollRetailCustomerActionApi.groups.enrollRetailCustomerAction.endpoints.execute,
    UpdateRetailCustomerProfileActionApi.groups.updateRetailCustomerProfileAction.endpoints.execute,
    ...Object.values(FenceLegacyIcoAuthorityActionApi.groups.fenceLegacyIcoAuthorityAction.endpoints),
  ];
  const paths = endpoints.map(({ path }) => path);
  expect(new Set(paths).size).toBe(paths.length);
  expect(paths).toContain('/party-registry/actions/update-retail-customer-profile');
  expect(paths).toContain('/party-registry/actions/enroll-retail-customer');
  expect(paths).toContain('/party-registry/actions/create-crm-client-party');
});

it.effect('alias conflict preserves both canonical and submitted references', () =>
  Effect.gen(function* decodeContract2() {
    const input = {
      _tag: 'PartyCommandAliasWriteRejectedProblem',
      aliasPartyRef: ref('10000000-0000-4000-8000-000000000002'),
      canonicalPartyRef: ref('10000000-0000-4000-8000-000000000003'),
      code: 'party_alias_write_rejected',
      detail: 'Retry with the canonical Party.',
      status: 409,
      title: 'Canonical Party required',
      type: 'urn:ontos:party:alias-write-rejected',
    };
    const decodedProblemEffect: Effect.Effect<
      typeof PartyCommandAliasWriteRejectedProblemSchema.Type,
      Schema.SchemaError,
      never
    > = Schema.decodeUnknownEffect(PartyCommandAliasWriteRejectedProblemSchema)(input);
    const decodedProblem = yield* decodedProblemEffect;
    expect(Schema.is(PartyCommandAliasWriteRejectedProblemSchema)(decodedProblem)).toBe(true);
    expect(Struct.omit(decodedProblem, ['_tag'])).toEqual(Struct.omit(input, ['_tag']));
  }),
);
