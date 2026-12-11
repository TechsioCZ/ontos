import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  AuthenticationNamespaceIdSchema,
  AuthenticationNamespaceRegistrationSchema,
} from '../../src/auth/external-identity-contracts.ts';
import {
  AuthenticationNamespaceRegistry,
  makeAuthenticationNamespaceRegistry,
} from '../../src/auth/external-identity/verifier.ts';
import { managedPrincipalsRead, selfApiKeyBindingsRead } from '../../src/auth/principal-administration-reads.ts';
import { getReadHandler, projectReadResultFields } from '../../src/reads/definition.ts';
import type { TestAccessOutcome } from '../../src/testing/access-gate.ts';
import { makeReadTestHarness } from '../../src/testing/reads.ts';

/**
 * O58/A1: the Core identity administration reads carry sensitive field groups. A caller that lacks a
 * group receives the projection without those fields; the parent admin read still decides the list.
 * The declared paths are proven against the exact result shapes (Option/DateTime payloads), which the
 * projection must keep intact for the fields it does not redact (C25, O17, O74).
 */

const managedSchema = Schema.toType(managedPrincipalsRead.descriptor.resultSchema);
const selfSchema = Schema.toType(selfApiKeyBindingsRead.descriptor.resultSchema);
/** The wire codec: a handler returns the decoded (Option/DateTime-typed) shape from JSON input. */
const managedJson = Schema.toCodecJson(managedPrincipalsRead.descriptor.resultSchema);
const selfJson = Schema.toCodecJson(selfApiKeyBindingsRead.descriptor.resultSchema);

const managedList = () =>
  Schema.decodeUnknownSync(managedJson)({
    items: [
      {
        authBindingId: '00000000-0000-4000-8000-0000000000a1',
        bindingCreatedAt: '2026-11-03T09:00:00.000Z',
        bindingRevokedAt: null,
        bindingStatus: 'active',
        displayName: 'Ada Lovelace',
        kind: 'service',
        principalId: '00000000-0000-4000-8000-0000000000a2',
        principalStatus: 'active',
      },
    ],
    nextOffset: null,
  });

const selfList = () =>
  Schema.decodeUnknownSync(selfJson)({
    items: [
      {
        authBindingId: '00000000-0000-4000-8000-0000000000b1',
        createdAt: '2026-11-03T09:00:00.000Z',
        revokedAt: null,
        status: 'active',
      },
    ],
    nextOffset: null,
  });

const deniedPathsOf = (groups: readonly { readonly fields: readonly string[] }[]): readonly (readonly string[])[] =>
  groups.flatMap((group) => group.fields.map((field) => field.split('.')));

it('declares the personal-data and authentication-metadata field groups on the identity reads (O58)', () => {
  expect(
    managedPrincipalsRead.descriptor.accessFieldGroups?.map((group) => [
      group.key,
      group.kind,
      group.fieldClass,
      group.fields,
    ]),
  ).toEqual([
    ['core.identity.principal.read-personal-data', 'field_read', 'personal_data', ['items.displayName']],
    [
      'core.identity.principal.read-authentication-metadata',
      'field_read',
      'authentication_metadata',
      ['items.authBindingId', 'items.bindingCreatedAt', 'items.bindingRevokedAt', 'items.bindingStatus'],
    ],
  ]);
  expect(
    selfApiKeyBindingsRead.descriptor.accessFieldGroups?.map((group) => [group.key, group.fieldClass, group.fields]),
  ).toEqual([
    [
      'core.identity.self-api-key.read-authentication-metadata',
      'authentication_metadata',
      ['items.authBindingId', 'items.createdAt', 'items.revokedAt', 'items.status'],
    ],
  ]);
  expect(Object.isFrozen(managedPrincipalsRead.descriptor.accessFieldGroups)).toBe(true);
});

it('omits every declared managed-principal field when its groups are denied and keeps the rest (O17, O58)', () => {
  const groups = managedPrincipalsRead.descriptor.accessFieldGroups ?? [];
  const projected = projectReadResultFields(managedList(), deniedPathsOf(groups), managedSchema);
  const [item] = Option.getOrThrow(projected).items;
  // Only the identity and status remain; the personal name and the credential metadata are gone.
  expect(item).toEqual({
    kind: 'service',
    principalId: '00000000-0000-4000-8000-0000000000a2',
    principalStatus: 'active',
  });
});

it('returns the whole managed-principal list when the caller holds every field group (negative control)', () => {
  const complete = managedList();
  expect(Option.getOrThrow(projectReadResultFields(complete, [], managedSchema))).toEqual(complete);
});

it('omits every declared self API-key field when its group is denied, keeping the row (O17, O58)', () => {
  const groups = selfApiKeyBindingsRead.descriptor.accessFieldGroups ?? [];
  const projected = Option.getOrThrow(projectReadResultFields(selfList(), deniedPathsOf(groups), selfSchema));
  // The row is still present (the list is not emptied), only its declared fields are redacted.
  expect(projected.items).toHaveLength(1);
  expect(projected.items[0]).toEqual({});
});

const staffNamespaceId = Schema.decodeSync(AuthenticationNamespaceIdSchema)('test.staff.better-auth.v1');
const staffNamespaces = makeAuthenticationNamespaceRegistry([
  Schema.decodeSync(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences: ['core-runtime-test'],
    authenticationNamespaceId: staffNamespaceId,
    provider: 'test-provider',
    requiresOperationAdmission: false,
    reservationPrincipalKind: 'human',
    subjectTypes: ['user'],
    trustedAttesterPrincipalIds: [],
  }),
]);
const managedScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '11111111-1111-4111-8111-111111111111',
    authContextRef: 'better-auth-session:managed-principals',
    authMethod: 'session',
    principalId: '22222222-2222-4222-8222-222222222222',
    tenantId: '33333333-3333-4333-8333-333333333333',
  }),
  authenticationNamespaceId: staffNamespaceId,
  correlationId: 'managed-principals',
};

/** The real Read lifecycle, factory and handler over a scripted gate and scripted SQL. */
const managedOrdering = (nameGrant: TestAccessOutcome) =>
  Effect.gen(function* listManagedPrincipals() {
    const harness = yield* makeReadTestHarness({
      access: {
        'core.identity.principal.list-managed': 'allowed',
        'core.identity.principal.read-authentication-metadata': 'allowed',
        'core.identity.principal.read-personal-data': nameGrant,
      },
      executeOwnerQuery: () => Effect.succeed([]),
      operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-01T12:00:00.000Z')),
      ownerAuthorizationDecision: 'allowed',
      scope: managedScope,
    });
    yield* harness.runtime.runRead({
      input: { limit: 10, offset: 0 },
      principal: managedScope,
      registration: managedPrincipalsRead,
      transport: { correlationId: managedScope.correlationId },
    });
    return harness.snapshot().ownerQueries[0]?.sql.split(' order by ')[1]?.split(' limit ')[0];
  }).pipe(Effect.scoped, Effect.provideService(AuthenticationNamespaceRegistry, staffNamespaces));

it.layer(NodeCrypto.layer)('managed principal name ordering', (suite) => {
  suite.effect('orders by the name only for a caller that may read it', () =>
    Effect.gen(function* nameOrdering() {
      const ties = '"core"."principals"."principal_id" asc, "core"."principal_auth_bindings"."created_at" asc';
      expect(yield* managedOrdering('allowed')).toBe(`"core"."principals"."display_name" asc, ${ties}`);
      expect(yield* managedOrdering('denied')).toBe(ties);
    }),
  );
});

it.effect('treats a missing field decision on the managed list as a denial', () =>
  Effect.gen(function* missingDecision() {
    const asked: boolean[] = [];
    yield* getReadHandler(managedPrincipalsRead)(
      { limit: 10, offset: 0 },
      {
        readKey: managedPrincipalsRead.descriptor.readKey,
        scope: managedScope,
        services: {
          listManaged: ({ orderByDisplayName }) =>
            Effect.sync(() => {
              asked.push(orderByDisplayName);
              return { items: [], nextOffset: Option.none() };
            }),
          listSelf: () => Effect.die('unused self list'),
        },
      },
    );
    expect(asked).toEqual([false]);
  }),
);
