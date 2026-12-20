import { Effect, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { FenceLegacyIcoAuthorityActionApi } from '../../shared/apis/fence-legacy-ico-authority-action.ts';
import { partyRegistryCommandsApi, PartyCommandAliasWriteRejectedProblemSchema } from '../../shared/command-api.ts';

import { partyRegistryManifest } from '../../vertical.manifest.ts';

const ref = (id: string) => ({
  moduleId: 'party.registry',
  resourceId: id,
  resourceType: 'party.registry.party',
  tenantId: '10000000-0000-4000-8000-000000000001',
});

it('publishes a named command endpoint for each registered non-engagement business action', () => {
  const actions = partyRegistryManifest.publicSurface.actions
    .map(({ descriptor }) => descriptor.actionKey.replace(/^party\.registry\./u, ''))
    .filter((slug) => !slug.includes('engagement') && slug !== 'execute-privacy-measure');
  const endpoints = [
    ...Object.values(partyRegistryCommandsApi.groups.partyCommands.endpoints),
    ...Object.values(FenceLegacyIcoAuthorityActionApi.groups.fenceLegacyIcoAuthorityAction.endpoints),
  ];

  expect(endpoints.map((endpoint) => endpoint.path).toSorted()).toEqual(
    actions.map((slug) => `/party-registry/actions/${slug}`).toSorted(),
  );
  for (const slug of actions) {
    const name = slug
      .split('-')
      .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join('');
    expect(
      slug === 'fence-legacy-ico-authority'
        ? FenceLegacyIcoAuthorityActionApi.groups.fenceLegacyIcoAuthorityAction.endpoints.execute.path.endsWith(slug)
        : Object.hasOwn(partyRegistryCommandsApi.groups.partyCommands.endpoints, name),
    ).toBe(true);
  }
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
