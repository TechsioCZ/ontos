import { ReadPermissionDenied } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeReadRuntime } from '../../packages/core-runtime/src/reads/runtime.ts';
import { testOperationalScopeResolver } from '../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import { openModuleEntrypointGateway } from '../../packages/core-runtime/tests/support/open-module-entrypoint-gateway.ts';
import { projectOwnerCandidatesRead } from '../../verticals/projects/src/api/project-owner-candidates.read.ts';
import { projectsBackendRegistration } from '../../verticals/projects/vertical.runtime-declaration.ts';
import {
  openRuntimeCoreDatabase,
  templateDatabaseLayer,
  withAccessAdminCase,
} from '../../apps/shell-super-app/tests/support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../../apps/shell-super-app/tests/support/access-admin-real-gate-fixture.ts';

/*
 * The Projects owner-candidate Read (`projects.core.api.project-owner-candidates`, #1779 F26-02) under a REAL field
 * grant and a REAL field denial. The Read runs through Core's Read runtime over the case database as the runtime role,
 * with the access gate the Shell composes: the real decision engine over this case's intent and the integration
 * SpiceDB. Only the person's own roles change between the three asks, so every difference in the answer is the
 * engine's field decision, applied by Core's field-group redaction and the owner's own query.
 *
 * Not exercised here: the Projects HTTP route and gateway assertion (the unit suites cover the handler), the
 * released-field-paths service (the runtime governs the deployed descriptor's paths, as a composition without it
 * does), and a browser.
 */

const READ = 'projects.core.project.owner-candidates.read';
const NAME_GROUP = 'projects.core.project.owner-candidates.personal.read';

const candidatesOf = (accessCase: AccessAdminCase) =>
  Effect.gen(function* openRead() {
    const database = yield* openRuntimeCoreDatabase(accessCase);
    const runtime = makeReadRuntime(
      database,
      openModuleEntrypointGateway,
      testOperationalScopeResolver,
      {
        legalEntities: () => Effect.succeed([]),
        modules: () => Effect.succeed([]),
        resources: () => Effect.succeed([]),
        tenants: () => Effect.succeed([]),
      },
      { accessDecision: accessCase.boundGate, ownerRegistration: projectsBackendRegistration },
    );
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(
      yield* accessCase.scopeFor('member'),
    ).pipe(Effect.orDie);
    return (query: string) =>
      runtime.runRead({
        input: { prefix: 'PRJ', query },
        principal,
        registration: projectOwnerCandidatesRead,
        transport: { correlationId: 'projects-owner-candidates-field-grant' },
      });
  });

const people = (accessCase: AccessAdminCase) => ({
  member: accessCase.ids.get('member')?.principalId ?? '',
  owner: accessCase.ids.get('owner')?.principalId ?? '',
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the Projects owner-candidate read decides the name field on every ask',
  (suite) => {
    suite.effect(
      'refuses a caller without the read grant, hides and ignores the name without the field grant, and uses it with the grant',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* realFieldGrantAndDenial() {
              const { member, owner } = people(accessCase);
              const ask = yield* candidatesOf(accessCase);

              // 1. No grant at all: the read is refused before the owner's query runs.
              const refused = yield* ask('P14 owner').pipe(Effect.flip);
              expect(Schema.is(ReadPermissionDenied)(refused)).toBe(true);

              // 2. The read grant alone: a real field denial. Nobody's name is returned and the query selects nothing,
              //    so the same first-50-by-id page answers a query that matches a person and one that matches no one.
              yield* accessCase.assignRole({ capabilityKeys: [READ], persona: 'member' });
              const hiddenMatching = yield* ask('P14 owner');
              const hiddenUnmatched = yield* ask('no such person');
              expect(hiddenMatching).toEqual(hiddenUnmatched);
              expect(hiddenMatching.candidates.length).toBeGreaterThan(1);
              expect(hiddenMatching.candidates.filter(({ displayName }) => displayName !== undefined)).toEqual([]);
              expect(hiddenMatching.candidates.map(({ principalId }) => principalId)).toContain(owner);

              // 3. The name grant is added: the field is visible and the query narrows by it.
              yield* accessCase.assignRole({ capabilityKeys: [NAME_GROUP], persona: 'member' });
              const named = yield* ask('P14 owner');
              expect(named.candidates).toEqual([{ displayName: 'P14 owner', principalId: owner }]);
              const namedMember = yield* ask('P14 member');
              expect(namedMember.candidates).toEqual([{ displayName: 'P14 member', principalId: member }]);
              expect((yield* ask('no such person')).candidates).toEqual([]);
            }),
          ),
        ),
      { timeout: 150_000 },
    );
  },
);
