import { expect, it } from 'effect-rstest';

import { ONTOS_SPICEDB_SCHEMA } from '../../src/permissions/schema.ts';

/** Every distinct subject type a relation accepts, with `with expiration`/`with <caveat>` removed. */
const subjectTypesOf = (types: string): readonly string[] => [
  ...new Set(
    types
      .split('|')
      .map((type) => type.trim().split(' with ')[0] ?? '')
      .filter((type) => type.length > 0),
  ),
];

const v2Relations = [
  ...ONTOS_SPICEDB_SCHEMA.matchAll(/definition\s+(?<name>access_\w+|agent)\s*\{(?<body>[^}]*)\}/gu),
].flatMap(({ groups }) =>
  [...(groups?.['body'] ?? '').matchAll(/^[ \t]*relation[ \t]+(?<relation>\w+):(?<types>.+)$/gmu)].map((match) => ({
    key: `${groups?.['name']}.${match.groups?.['relation']}`,
    types: subjectTypesOf(match.groups?.['types'] ?? ''),
  })),
);

/** The human-only relations of the reference schema: an agent must never reach them (P4, D2). */
const HUMAN_ONLY_RELATIONS = [
  'access_assignment.holder',
  'access_delegation.manager',
  'access_legal_entity.access_admin',
  'access_mandate.executor',
  'access_tenant.owner',
];

it('restricts access relations to human and agent identities and reserves human-only roles', () => {
  for (const key of HUMAN_ONLY_RELATIONS) {
    expect(v2Relations.find((relation) => relation.key === key)?.types, key).toEqual(['access_human']);
  }
});

it('pins every v2 relation to the human or agent types the reference allows', () => {
  const ALLOWED = new Set([
    'access_assignment',
    'access_assignment#agent_holder',
    'access_assignment#holder',
    'access_capability',
    'access_delegation',
    'access_grant',
    'access_human',
    'access_installation',
    'access_legal_entity',
    'access_projection',
    'access_role_binding',
    'access_scope',
    'access_team',
    'access_tenant',
    'agent',
  ]);
  const unexpected = v2Relations.flatMap(({ key, types }) =>
    types.filter((type) => !ALLOWED.has(type)).map((type) => `${key}: ${type}`),
  );
  expect(unexpected).toEqual([]);
  // Membership, suspension, agent holding, team and record links are the only agent relations.
  expect(
    v2Relations
      .filter(({ types }) => types.includes('agent'))
      .map(({ key }) => key)
      .toSorted(),
  ).toEqual([
    'access_assignment.agent_holder',
    'access_legal_entity.member',
    'access_legal_entity.suspended',
    'access_record.assigned',
    'access_record.creator',
    'access_record.entrusted',
    'access_team.member',
    'access_tenant.member',
    'access_tenant.suspended',
  ]);
});
