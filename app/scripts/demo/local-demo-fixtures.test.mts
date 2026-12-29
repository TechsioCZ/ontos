import { NodeServices } from '@effect/platform-node';
import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { fileURLToPath } from 'node:url';

import { CreateTaskCommandSchema } from '@app/work-tasks/contracts/apply-command';
import type { CreateTaskCommand } from '@app/work-tasks/contracts/apply-command';
import {
  localFixturePlans,
  makeBootstrapFixtures,
  reconcileTasks,
  validateLocalFixtureTarget,
} from './local-demo-fixtures.mts';

const shellOrigin = 'http://localhost:3020';
const environment = {
  BETTER_AUTH_SECRET: 'not-a-real-secret-used-for-local-fixture-tests',
  BETTER_AUTH_URL: shellOrigin,
  DATABASE_ADMIN_URL: 'postgresql://admin:test@localhost:5433/siampark_demo',
  DATABASE_URL: 'postgresql://ontos_runtime:test@localhost:5433/siampark_demo',
  ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'http://127.0.0.1:3041/active',
  ONTOS_DEMO_DATABASE_NAME: 'siampark_demo',
  ONTOS_SHELL_URL: shellOrigin,
  SPICEDB_CA_CERT: '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----',
  SPICEDB_ENDPOINT: 'localhost:50051',
  SPICEDB_PRESHARED_KEY: 'test',
  ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'development',
};

it.effect('requires a local demo database, matching local auth/Shell and local composition', () =>
  Effect.gen(function* validatesLocalTarget() {
    expect((yield* validateLocalFixtureTarget(environment)).shellOrigin).toBe(shellOrigin);
    const cold = {
      ...environment,
      DATABASE_ADMIN_URL: `${environment.DATABASE_ADMIN_URL}_cold_42`,
      DATABASE_URL: `${environment.DATABASE_URL}_cold_42`,
      ONTOS_DEMO_DATABASE_NAME: 'siampark_demo_cold_42',
    };
    expect((yield* validateLocalFixtureTarget(cold)).shellOrigin).toBe(shellOrigin);
    expect(
      Exit.isFailure(
        yield* Effect.exit(validateLocalFixtureTarget({ ...cold, DATABASE_URL: environment.DATABASE_URL })),
      ),
    ).toBe(true);
    for (const patch of [
      { ONTOS_SHELL_URL: 'https://staging.example' },
      { ONTOS_SHELL_URL: 'http://localhost:3021' },
      { ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'https://composition.example/active' },
      { ONTOS_DEMO_DATABASE_NAME: 'other_demo' },
      { DATABASE_ADMIN_URL: 'postgresql://admin:test@db.example:5433/siampark_demo' },
      { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage' },
    ]) {
      expect(Exit.isFailure(yield* Effect.exit(validateLocalFixtureTarget({ ...environment, ...patch })))).toBe(true);
    }
  }),
);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('the two independent tenants get task-only readers and distinct, valid fixture data', () =>
    Effect.gen(function* checksFixtureScope() {
      const root = fileURLToPath(new URL('../..', import.meta.url));
      const fixtures = yield* makeBootstrapFixtures(root);
      expect(fixtures).toHaveLength(2);
      const ids = new Set<string>();
      for (const fixture of fixtures) {
        const [owner, reader] = fixture.accounts;
        if (owner === undefined || reader === undefined) {
          return yield* Effect.die('Missing fixture owner or reader');
        }
        for (const id of [
          fixture.tenant.tenantId,
          fixture.legalEntity.legalEntityId,
          owner.authUserId,
          owner.principalId,
          reader.authUserId,
          reader.principalId,
        ]) {
          expect(ids.has(id)).toBe(false);
          ids.add(id);
        }
        expect(fixture.access.assignments).toEqual([
          {
            legalEntityId: fixture.legalEntity.legalEntityId,
            principalId: reader.principalId,
            roleKey: 'local-demo-task-reader',
          },
        ]);
        expect(fixture.access.workloads).toHaveLength(0);
        expect(fixture.access.memberships.every(({ kind }) => kind === 'member')).toBe(true);
        expect(
          fixture.access.roles.flatMap(({ cells }) => cells.map((cell) => [cell.capabilityKey, cell.mode])),
        ).toEqual([
          ['work.tasks.api-records.read', 'run'],
          ['work.tasks.navigation-records.read', 'run'],
          ['work.tasks.page-records.read', 'run'],
          ['work.tasks.page-work-tasks-home.read', 'run'],
        ]);
      }
      const allTasks = localFixturePlans.flatMap(({ owner, reader, tasks }) => {
        expect(owner.email).toMatch(/\.example$/u);
        expect(reader.email).toMatch(/\.example$/u);
        expect(tasks).toHaveLength(24);
        return tasks.map((task) => Schema.decodeUnknownSync(CreateTaskCommandSchema)(task));
      });
      expect(new Set(allTasks.map(({ title }) => title)).size).toBe(48);
      return yield* Effect.void;
    }),
  );
});

it.effect('resumes a partially populated board without changing edited or unrelated tasks', () =>
  Effect.gen(function* resumesFixtureTasks() {
    const [plan] = localFixturePlans;
    if (plan === undefined) {
      return yield* Effect.die('Missing fixture plan');
    }
    const [first, ...missing] = plan.tasks;
    if (first === undefined) {
      return yield* Effect.die('Missing first fixture task');
    }
    const items = [
      { title: `${first.title.slice(0, first.title.indexOf(']') + 1)} Upravený úkol` },
      { title: 'Ruční úkol' },
    ];
    let revision = 8;
    const create = (task: CreateTaskCommand, expected: number) =>
      Effect.sync(() => {
        expect(expected).toBe(revision);
        items.push({ title: task.title });
        revision += 1;
        return { revision };
      });
    expect(yield* reconcileTasks({ items, revision }, plan.tasks, create)).toBe(23);
    expect(items.slice(2)).toEqual(missing.map(({ title }) => ({ title })));
    expect(yield* reconcileTasks({ items, revision }, plan.tasks, create)).toBe(0);
    expect(items).toHaveLength(25);
    return yield* Effect.void;
  }),
);
