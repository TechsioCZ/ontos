import { Context, Effect, Layer, Schema, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { decodeTrustedPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import {
  SystemPrincipalContextResolver,
  SystemPrincipalContextResolverLive,
  registeredAdmissionAuthContextRef,
  systemPrincipalContextResolverFromRepository,
} from '../../src/auth/system-principal-context.ts';
import { registerSystemWorkload } from '../../src/auth/system-workload-registration.ts';

import { CoreDatabase } from '../../src/db/client.ts';
import { makeTestDatabase } from '../support/database.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-000000000001';

const resolverFor = (record: {
  readonly kind: 'human' | 'service' | 'system';
  readonly principalStatus: 'active' | 'disabled';
  readonly tenantStatus: 'active' | 'suspended';
}) =>
  systemPrincipalContextResolverFromRepository({
    load: () => Effect.succeedSome(record),
    loadEnrolled: () => Effect.succeed([{ principalId }]),
  });

it.effect('constructs one immutable trusted system context from a branded registration', () =>
  Effect.gen(function* testScenario1() {
    const registration = registerSystemWorkload({
      jobKey: 'inventory-reconcile',
    });
    const context = yield* resolverFor({
      kind: 'system',
      principalStatus: 'active',
      tenantStatus: 'active',
    }).resolveEnrolled({
      registration,
      runReference: 'run-42',
      tenantId,
    });

    expect(Object.isFrozen(registration)).toBe(true);
    expect(Object.isFrozen(context)).toBe(true);
    expect(context).toEqual({
      authContextRef: 'job:inventory-reconcile:run:run-42',
      authMethod: 'system',
      principalId,
      tenantId,
    });
    expect(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)(context)).toEqual(context);
    expect(yield* decodeTrustedPrincipalContext(context)).toEqual(context);
    expect(yield* Effect.flip(decodeTrustedPrincipalContext({ ...context }))).toBeDefined();
  }),
);

it.effect('rejects forged registrations, unsafe refs, wrong kinds, and inactive state', () =>
  Effect.gen(function* testScenario2() {
    const registration = registerSystemWorkload({
      jobKey: 'inventory-reconcile',
    });
    const forged = { ...registration };
    const invalid = yield* Effect.flip(
      resolverFor({
        kind: 'system',
        principalStatus: 'active',
        tenantStatus: 'active',
      }).resolveEnrolled({
        registration: forged,
        runReference: 'run-42',
        tenantId,
      }),
    );
    const wrongKind = yield* Effect.flip(
      resolverFor({
        kind: 'human',
        principalStatus: 'active',
        tenantStatus: 'active',
      }).resolveEnrolled({
        registration,
        runReference: 'run-42',
        tenantId,
      }),
    );
    const inactive = yield* Effect.flip(
      resolverFor({
        kind: 'system',
        principalStatus: 'disabled',
        tenantStatus: 'active',
      }).resolveEnrolled({
        registration,
        runReference: 'run-42',
        tenantId,
      }),
    );

    expect(Predicate.isTagged(invalid, 'SystemPrincipalContextInvalidError')).toBe(true);
    expect(Predicate.isTagged(wrongKind, 'SystemPrincipalContextDeniedError')).toBe(true);
    expect(Predicate.isTagged(inactive, 'SystemPrincipalContextDeniedError')).toBe(true);
    expect(() => registerSystemWorkload({ jobKey: 'unsafe:key' })).toThrow(TypeError);
  }),
);

it.effect('permits service principals only when the trusted registration opts in', () =>
  Effect.gen(function* testScenario3() {
    const denied = yield* Effect.flip(
      resolverFor({
        kind: 'service',
        principalStatus: 'active',
        tenantStatus: 'active',
      }).resolveEnrolled({
        registration: registerSystemWorkload({ jobKey: 'service-job' }),
        runReference: 'run-1',
        tenantId,
      }),
    );
    const allowed = yield* resolverFor({
      kind: 'service',
      principalStatus: 'active',
      tenantStatus: 'active',
    }).resolveEnrolled({
      registration: registerSystemWorkload({
        allowServicePrincipal: true,
        jobKey: 'service-job',
      }),
      runReference: 'run-1',
      tenantId,
    });

    expect(Predicate.isTagged(denied, 'SystemPrincipalContextDeniedError')).toBe(true);
    expect(allowed.authMethod).toBe('system');
  }),
);

it('enforces mode-specific trusted context cross-field invariants', () => {
  const binding = '30000000-0000-4000-8000-000000000001';
  const original = '40000000-0000-4000-8000-000000000001';
  const valid = [
    {
      authBindingId: binding,
      authContextRef: 'better-auth-session:session-id',
      authMethod: 'session',
      principalId,
      tenantId,
    },
    {
      authBindingId: binding,
      authContextRef: 'better-auth-api-key:key-id',
      authMethod: 'api_key',
      principalId,
      tenantId,
    },
    {
      authBindingId: binding,
      authContextRef: 'better-auth-session:impersonated-session-id',
      authMethod: 'support_impersonation',
      impersonatedByPrincipalId: original,
      principalId,
      tenantId,
    },
  ];
  for (const context of valid) {
    expect(() => Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(context)).not.toThrow();
  }
  expect(() =>
    Schema.decodeSync(TrustedPrincipalContextSchema)({
      authContextRef: 'better-auth-api-key:key-id',
      authMethod: 'api_key',
      principalId,
      tenantId,
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeSync(TrustedPrincipalContextSchema)({
      authBindingId: binding,
      authContextRef: 'better-auth-session:nested',
      authMethod: 'support_impersonation',
      impersonatedByPrincipalId: principalId,
      principalId,
      tenantId,
    }),
  ).toThrow();
});

it.effect('provides the native enrolled resolver, and no other, through the public Core capability', () =>
  Effect.scoped(
    Effect.gen(function* resolveThroughCoreCapability() {
      let active = true;
      const executor = yield* makeTestDatabase((statement, parameters) => {
        if (statement.includes('access_workload_bindings')) {
          expect(parameters).toContain('fixture-worker');
          return Effect.succeed([{ principalId }]);
        }
        // The enrollment read's own transaction statements.
        if (!statement.includes('"principals"')) {
          return Effect.succeed([]);
        }
        expect(parameters).toEqual([tenantId, principalId, 1]);
        return Effect.succeed([
          { kind: 'system', principalStatus: active ? 'active' : 'disabled', tenantStatus: 'active' },
        ]);
      });
      const resolverLayer = SystemPrincipalContextResolverLive.pipe(
        Layer.provide(Layer.succeed(CoreDatabase, { executor })),
      );
      const services = yield* Layer.build(resolverLayer);
      const resolver = Context.get(services, SystemPrincipalContextResolver);
      // A caller names a workload and a Tenant, never the Principal.
      expect(Object.keys(resolver)).toEqual(['resolveEnrolled']);
      const resolve = resolver.resolveEnrolled({
        registration: registerSystemWorkload({ jobKey: 'fixture-worker' }),
        runReference: 'fixture-run',
        tenantId,
      });
      const context = yield* resolve;
      expect(yield* decodeTrustedPrincipalContext(context)).toEqual(context);
      active = false;
      const denied = yield* Effect.flip(resolve);
      expect(Predicate.isTagged(denied, 'SystemPrincipalContextDeniedError')).toBe(true);
    }),
  ),
);

it.effect(
  'selects exactly one enrolled principal for each tenant and refuses ambiguity without caller identity input',
  () =>
    Effect.gen(function* enrolledTenantPrincipal() {
      const registration = registerSystemWorkload({ jobKey: 'integration.source-worker' });
      const otherTenant = '10000000-0000-4000-8000-000000000002';
      const otherPrincipal = '20000000-0000-4000-8000-000000000002';
      const identities = new Map([
        [tenantId, principalId],
        [otherTenant, otherPrincipal],
      ]);
      const resolver = systemPrincipalContextResolverFromRepository({
        load: () =>
          Effect.succeedSome({
            kind: 'system' as const,
            principalStatus: 'active' as const,
            tenantStatus: 'active' as const,
          }),
        loadEnrolled: (input) => Effect.succeed([{ principalId: identities.get(input.tenantId) ?? principalId }]),
      });
      expect((yield* resolver.resolveEnrolled({ registration, runReference: 'run-one', tenantId })).principalId).toBe(
        principalId,
      );
      expect(
        (yield* resolver.resolveEnrolled({ registration, runReference: 'run-two', tenantId: otherTenant })).principalId,
      ).toBe(otherPrincipal);
      const ambiguous = systemPrincipalContextResolverFromRepository({
        load: () =>
          Effect.succeedSome({
            kind: 'system' as const,
            principalStatus: 'active' as const,
            tenantStatus: 'active' as const,
          }),
        loadEnrolled: () => Effect.succeed([{ principalId }, { principalId: otherPrincipal }]),
      });
      expect(
        (yield* Effect.flip(ambiguous.resolveEnrolled({ registration, runReference: 'run-three', tenantId }))).code,
      ).toBe('system_principal_context_denied');
      expect(
        (yield* Effect.flip(
          resolver.resolveEnrolled({ registration: { ...registration }, runReference: 'run-four', tenantId }),
        )).code,
      ).toBe('system_principal_context_invalid');
    }),
);

it.effect('derives admission auth references only from registered workload and immutable invocation facts', () =>
  Effect.gen(function* registeredAdmissionReferenceFacts() {
    const registration = registerSystemWorkload({ jobKey: 'integration.symmy.dispatch' });
    const actionInvocationId = '30000000-0000-4000-8000-000000000001';
    expect(yield* registeredAdmissionAuthContextRef(registration, actionInvocationId)).toBe(
      `job:integration.symmy.dispatch:run:${actionInvocationId}`,
    );
    expect(
      Predicate.isTagged(
        yield* Effect.flip(registeredAdmissionAuthContextRef({ ...registration }, actionInvocationId)),
        'SystemPrincipalContextInvalidError',
      ),
    ).toBe(true);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(registeredAdmissionAuthContextRef(registration, 'caller-selected-ref')),
        'SystemPrincipalContextInvalidError',
      ),
    ).toBe(true);
  }),
);

it.effect('looks up a system principal only by its recorded workload, and a service principal only without one', () =>
  Effect.scoped(
    Effect.gen(function* enrolledLookupPredicate() {
      const lookups: string[] = [];
      const executor = yield* makeTestDatabase((statement) => {
        if (statement.includes('access_workload_bindings')) {
          // Parentheses are the query builder's business; the pairing of kind and recorded workload is not.
          lookups.push(statement.replaceAll(/\$\d+/gu, '?').replaceAll(/[()]/gu, ''));
        }
        return Effect.succeed([]);
      });
      const services = yield* Layer.build(
        SystemPrincipalContextResolverLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, { executor }))),
      );
      const resolver = Context.get(services, SystemPrincipalContextResolver);
      for (const allowServicePrincipal of [false, true]) {
        const denied = yield* Effect.flip(
          resolver.resolveEnrolled({
            registration: registerSystemWorkload({ allowServicePrincipal, jobKey: 'fixture-worker' }),
            runReference: 'fixture-run',
            tenantId,
          }),
        );
        expect(Predicate.isTagged(denied, 'SystemPrincipalContextDeniedError')).toBe(true);
      }
      const [systemOnly, withService] = lookups;
      const recorded = '"principals"."system_workload_key" = ?';
      const unrecorded = '"principals"."system_workload_key" is null';
      expect(systemOnly).toContain(recorded);
      expect(systemOnly).not.toContain(unrecorded);
      expect(withService).toContain(`"core"."principals"."kind" = ? and "core".${recorded}`);
      expect(withService).toContain(`"core"."principals"."kind" = ? and "core".${unrecorded}`);
    }),
  ),
);

const legalEntityId = '30000000-0000-4000-8000-000000000001';

it.effect('binds an enrolled system principal to one Legal Entity and keeps its system trust', () =>
  Effect.gen(function* testBoundScenario() {
    const registration = registerSystemWorkload({ jobKey: 'inventory-reconcile' });
    const resolver = resolverFor({ kind: 'system', principalStatus: 'active', tenantStatus: 'active' });
    const bound = yield* resolver.resolveEnrolled({ legalEntityId, registration, runReference: 'run-42', tenantId });
    const tenantWide = yield* resolver.resolveEnrolled({ registration, runReference: 'run-42', tenantId });

    expect(bound).toEqual({
      authContextRef: 'job:inventory-reconcile:run:run-42',
      authMethod: 'system',
      legalEntityId,
      principalId,
      tenantId,
    });
    expect(Object.isFrozen(bound)).toBe(true);
    // Trust survives the Action runtime's own decode, and only the resolver's object carries it.
    const decoded = yield* decodeTrustedPrincipalContext(bound);
    expect(decoded).toEqual(bound);
    // The decoded copy is still trusted: it decodes again, which a plain copy does not.
    expect(yield* decodeTrustedPrincipalContext(decoded)).toEqual(bound);
    expect(yield* Effect.flip(decodeTrustedPrincipalContext({ ...bound }))).toBeDefined();
    expect(yield* Effect.flip(decodeTrustedPrincipalContext({ ...tenantWide, legalEntityId }))).toBeDefined();
    // Without a Legal Entity the principal is exactly what it was.
    expect(tenantWide).toEqual({
      authContextRef: 'job:inventory-reconcile:run:run-42',
      authMethod: 'system',
      principalId,
      tenantId,
    });
    expect(yield* decodeTrustedPrincipalContext(tenantWide)).toEqual(tenantWide);
  }),
);

it.effect('refuses a malformed Legal Entity and never binds one to a denied principal', () =>
  Effect.gen(function* testBoundRefusals() {
    const registration = registerSystemWorkload({ jobKey: 'inventory-reconcile' });
    const resolver = resolverFor({ kind: 'system', principalStatus: 'active', tenantStatus: 'active' });
    const malformed = yield* Effect.flip(
      resolver.resolveEnrolled({ legalEntityId: 'not-a-uuid', registration, runReference: 'run-42', tenantId }),
    );
    const disabled = yield* Effect.flip(
      resolverFor({ kind: 'system', principalStatus: 'disabled', tenantStatus: 'active' }).resolveEnrolled({
        legalEntityId,
        registration,
        runReference: 'run-42',
        tenantId,
      }),
    );
    expect(Predicate.isTagged(malformed, 'SystemPrincipalContextInvalidError')).toBe(true);
    expect(Predicate.isTagged(disabled, 'SystemPrincipalContextDeniedError')).toBe(true);
  }),
);
