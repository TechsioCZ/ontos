import { DateTime, Effect, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import { withAdmissionReads } from '../../src/access/enforcement/admission-reads.ts';
import type { PrincipalResolutionRecord } from '../../src/auth/principal-resolver.ts';
import {
  classifyApiKeyPrincipal,
  classifyAvailableTenants,
  classifyDefaultPrincipal,
  classifySelectedPrincipal,
  makePrincipalResolver,
} from '../../src/auth/principal-resolver.ts';
import { makeTestDatabase } from '../support/database.ts';

const activeRecord: PrincipalResolutionRecord = {
  authBindingId: 'binding-1',
  bindingCreatedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
  bindingRevokedAt: null,
  bindingStatus: 'active',
  displayName: 'Ada Lovelace',
  principalId: 'principal-1',
  principalKind: 'human',
  principalStatus: 'active',
  tenantId: 'tenant-1',
  tenantName: 'Zeta tenant',
  tenantStatus: 'active',
};
it.effect('lists safe eligible tenants by name and tenant ID', () =>
  Effect.gen(function* listsEligibleTenants() {
    const records = [
      activeRecord,
      {
        ...activeRecord,
        bindingCreatedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-02-01T00:00:00.000Z')),
        displayName: 'Grace Hopper',
        principalId: 'principal-2',
        tenantId: 'tenant-2',
        tenantName: 'Alpha tenant',
      },
      {
        ...activeRecord,
        principalId: 'principal-3',
        tenantId: 'tenant-3',
        tenantName: 'Alpha tenant',
      },
      {
        ...activeRecord,
        bindingStatus: 'disabled',
        principalId: 'principal-disabled',
        tenantId: 'tenant-disabled',
        tenantName: 'Hidden binding',
      },
      {
        ...activeRecord,
        principalId: 'principal-inactive',
        principalStatus: 'disabled',
        tenantId: 'tenant-principal-inactive',
        tenantName: 'Hidden principal',
      },
      {
        ...activeRecord,
        principalId: 'principal-suspended',
        tenantId: 'tenant-suspended',
        tenantName: 'Hidden tenant',
        tenantStatus: 'suspended',
      },
    ];

    const result = yield* classifyAvailableTenants(records);
    expect(result).toEqual([
      { name: 'Alpha tenant', tenantId: 'tenant-2' },
      { name: 'Alpha tenant', tenantId: 'tenant-3' },
      { name: 'Zeta tenant', tenantId: 'tenant-1' },
    ]);
  }),
);
it.effect('lists and resolves one active tenant binding', () =>
  Effect.gen(function* listsAndResolvesActiveTenant() {
    expect(yield* classifyAvailableTenants([activeRecord])).toEqual([{ name: 'Zeta tenant', tenantId: 'tenant-1' }]);
    expect(yield* classifyDefaultPrincipal([activeRecord])).toEqual({
      authBindingId: 'binding-1',
      displayName: 'Ada Lovelace',
      principalId: 'principal-1',
      principalKind: 'human',
      tenantId: 'tenant-1',
    });
    expect(yield* classifySelectedPrincipal([activeRecord], 'tenant-1')).toEqual({
      authBindingId: 'binding-1',
      displayName: 'Ada Lovelace',
      principalId: 'principal-1',
      principalKind: 'human',
      tenantId: 'tenant-1',
    });
  }),
);
it.effect('chooses the oldest eligible binding and breaks creation ties by tenant ID', () =>
  Effect.gen(function* choosesOldestBinding() {
    const result = yield* classifyDefaultPrincipal([
      activeRecord,
      {
        ...activeRecord,
        displayName: 'Tie winner',
        principalId: 'principal-0',
        tenantId: 'tenant-0',
      },
      {
        ...activeRecord,
        bindingCreatedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-02-01T00:00:00.000Z')),
        principalId: 'principal-2',
        tenantId: 'tenant-2',
      },
    ]);

    expect(result).toEqual({
      authBindingId: 'binding-1',
      displayName: 'Tie winner',
      principalId: 'principal-0',
      principalKind: 'human',
      tenantId: 'tenant-0',
    });
  }),
);
it.effect('resolves only the exact eligible selected tenant', () =>
  Effect.gen(function* resolvesExactTenant() {
    const selected = {
      ...activeRecord,
      displayName: 'Grace Hopper',
      principalId: 'principal-2',
      tenantId: 'tenant-2',
    };
    expect(yield* classifySelectedPrincipal([activeRecord, selected], 'tenant-2')).toEqual({
      authBindingId: 'binding-1',
      displayName: 'Grace Hopper',
      principalId: 'principal-2',
      principalKind: 'human',
      tenantId: 'tenant-2',
    });
    expect(
      Predicate.isTagged(
        yield* Effect.flip(classifySelectedPrincipal([activeRecord, selected], 'foreign-tenant')),
        'PrincipalBindingMissingError',
      ),
    ).toBe(true);
  }),
);
it.effect('rejects Better Auth user bindings to non-human principals', () =>
  Effect.all(
    (['service', 'integration', 'agent', 'system'] as const).map((principalKind) =>
      Effect.gen(function* rejectsNonHumanPrincipal() {
        const record = { ...activeRecord, principalKind };
        expect(
          Predicate.isTagged(yield* Effect.flip(classifyDefaultPrincipal([record])), 'PrincipalInactiveError'),
        ).toBe(true);
        expect(
          Predicate.isTagged(
            yield* Effect.flip(classifySelectedPrincipal([record], record.tenantId)),
            'PrincipalInactiveError',
          ),
        ).toBe(true);
        expect(
          Predicate.isTagged(yield* Effect.flip(classifyAvailableTenants([record])), 'PrincipalInactiveError'),
        ).toBe(true);
      }),
    ),
  ),
);
it.effect('resolves exactly one API-key subject for human, service, integration or agent principals', () =>
  Effect.gen(function* resolvesApiKeySubject() {
    yield* Effect.all(
      (['human', 'service', 'integration', 'agent'] as const).map((principalKind) =>
        Effect.gen(function* resolvesPrincipalKind() {
          const resolved = yield* classifyApiKeyPrincipal([{ ...activeRecord, principalKind }]);
          expect(resolved.principalKind).toBe(principalKind);
          expect(resolved.authBindingId).toBe(activeRecord.authBindingId);
        }),
      ),
    );
    expect(
      Predicate.isTagged(
        yield* Effect.flip(classifyApiKeyPrincipal([activeRecord, { ...activeRecord, tenantId: 't-2' }])),
        'PrincipalBindingAmbiguousError',
      ),
    ).toBe(true);
  }),
);
it.effect('never resolves an API key of a system principal, whatever binding it holds', () =>
  // Every Shell API-key path (agent key caller, MCP, external-identity workloads, gateway delegation and its issuer,
  // identity lifecycle) resolves a verified key through `resolveBetterAuthApiKey`, which classifies it here: the
  // platform's own system principals (the release actor) act through Core's writers, never with a key.
  Effect.gen(function* refusesSystemPrincipalKey() {
    const refused = yield* Effect.flip(classifyApiKeyPrincipal([{ ...activeRecord, principalKind: 'system' }]));
    expect(Predicate.isTagged(refused, 'PrincipalInactiveError')).toBe(true);
  }),
);
it.effect('fails closed for empty, inactive, and duplicate eligible resolver states', () =>
  Effect.gen(function* rejectsInvalidResolverStates() {
    expect(Predicate.isTagged(yield* Effect.flip(classifyAvailableTenants([])), 'PrincipalBindingMissingError')).toBe(
      true,
    );
    expect(
      Predicate.isTagged(
        yield* Effect.flip(classifyAvailableTenants([{ ...activeRecord, bindingStatus: 'revoked' }])),
        'PrincipalBindingInactiveError',
      ),
    ).toBe(true);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(classifyAvailableTenants([{ ...activeRecord, bindingStatus: 'pending' }])),
        'PrincipalBindingInactiveError',
      ),
    ).toBe(true);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(
          classifyAvailableTenants([
            {
              ...activeRecord,
              bindingRevokedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-03-01T00:00:00.000Z')),
            },
          ]),
        ),
        'PrincipalBindingInactiveError',
      ),
    ).toBe(true);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(classifyAvailableTenants([{ ...activeRecord, principalStatus: 'disabled' }])),
        'PrincipalInactiveError',
      ),
    ).toBe(true);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(classifyAvailableTenants([{ ...activeRecord, tenantStatus: 'suspended' }])),
        'TenantInactiveError',
      ),
    ).toBe(true);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(
          classifyAvailableTenants([activeRecord, { ...activeRecord, principalId: 'duplicate-principal' }]),
        ),
        'PrincipalBindingAmbiguousError',
      ),
    ).toBe(true);
  }),
);
it.effect('types database failures as resolver unavailability', () =>
  Effect.gen(function* sanitizesResolverDatabaseFailure() {
    const error = yield* Effect.flip(
      makePrincipalResolver(
        {
          executor: yield* makeTestDatabase(() =>
            Effect.fail(
              new SqlError({
                reason: new ConnectionError({
                  cause: new Error('secret database error'),
                }),
              }),
            ),
          ),
        },
        { authenticationNamespaceId: 'test.staff.better-auth.v1' },
      ).listAvailableTenants('subject'),
    );
    if (!Predicate.isTagged(error, 'PrincipalResolverUnavailableError')) {
      expect.unreachable('Expected resolver unavailability');
    }
    expect(error.reason).not.toMatch(/secret database error/u);
  }),
);

it.effect('resolves a current human through a transaction-bound database port', () =>
  Effect.gen(function* resolvesThroughReadOnlyPort() {
    const database = yield* makeTestDatabase(() => Effect.succeed([activeRecord]));
    const resolved = yield* database.transaction(
      Effect.fn('PrincipalResolverReadPortTest.read')(function* read(transaction) {
        // Resolution may audit an inactive principal's denial, so the port also carries the transaction's insert.
        const selectOnly = {
          insert: transaction.insert.bind(transaction),
          select: transaction.select.bind(transaction),
        };
        return yield* makePrincipalResolver(
          { executor: selectOnly },
          { authenticationNamespaceId: 'test.staff.better-auth.v1' },
        ).resolveBetterAuthUserForTenant('subject', activeRecord.tenantId);
      }),
    );
    expect(resolved).toEqual({
      authBindingId: activeRecord.authBindingId,
      displayName: activeRecord.displayName,
      principalId: activeRecord.principalId,
      principalKind: activeRecord.principalKind,
      tenantId: activeRecord.tenantId,
    });
  }),
);

it.effect('resolves one API key once per admission and again outside it', () =>
  Effect.gen(function* resolvesKeyOncePerAdmission() {
    let reads = 0;
    const executor = yield* makeTestDatabase(() =>
      Effect.sync(() => {
        reads += 1;
        return [activeRecord];
      }),
    );
    const resolve = makePrincipalResolver(
      { executor },
      { authenticationNamespaceId: 'test.staff.better-auth.v1' },
    ).resolveBetterAuthApiKey('api-key');
    const asked = Effect.all([resolve, resolve], { concurrency: 1 });
    yield* withAdmissionReads(asked);
    expect(reads).toBe(1);
    yield* asked;
    expect(reads).toBe(3);
  }),
);
