import { StageContextBootstrapError } from '@app/core-runtime/install/stage-context-bootstrap';
import { Layer, Effect, Redacted, Ref, Schema, Stdio } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  STAGE_ACCOUNTS_FILE_ENVIRONMENT_KEY,
  StageAccountsBootstrapError,
  classifyExactStageAccountsRecord,
  parseStageAccountsBootstrapConfig,
  requireStagePasswordForWrite,
  stageAccountsDatabases,
  stageAccountsDryRunLines,
  stageAccountsFailureLine,
  stageAttachmentLine,
  stageDepartureLine,
  stageRunFailure,
} from '../../api/auth/stage-accounts-bootstrap-contract.ts';
import type {
  StageAccountsExecution,
  StageAccountsRehearsal,
} from '../../api/auth/stage-accounts-bootstrap-contract.ts';
import { loadStageAccountsConfiguration } from '../../api/auth/stage-accounts-bootstrap-runtime-infrastructure.ts';
import { makeStageAccountsCommand } from '../../scripts/bootstrap-stage-accounts.mts';

const ACCOUNTS_FILE_PATH = '/operator/stage-accounts.json';

const validEnvironment = {
  BETTER_AUTH_SECRET: 'stage-auth-secret-with-at-least-32-characters',
  BETTER_AUTH_URL: 'https://shell.stage.example.test',
  DATABASE_ADMIN_URL: 'postgresql://db:password@db:5432/db',
  [STAGE_ACCOUNTS_FILE_ENVIRONMENT_KEY]: ACCOUNTS_FILE_PATH,
  ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
} as const;

const validAccountsFile = {
  retiredAccountEmails: ['retired-fixture@example.invalid'],
  retiredTenants: [],
  schemaVersion: 2,
  tenants: [
    {
      accounts: [
        {
          authBindingId: '30000000-0000-4000-8000-0000000000a1',
          displayName: 'Tenant A account',
          email: 'account-a@example.invalid',
          grants: { owner: true, roles: [] },
          password: 'fixture-a-password',
          principalId: '20000000-0000-4000-8000-0000000000a1',
        },
      ],
      defaultLocale: 'cs',
      displayName: 'Tenant A',
      legalEntity: {
        legalEntityId: '11000000-0000-4000-8000-0000000000a0',
        legalName: 'Tenant A Legal',
        registrationCountry: 'CZ',
        registrationNumber: 'FIXTURE-A',
      },
      moduleKey: 'party.registry',
      moduleStateId: '40000000-0000-4000-8000-0000000000a0',
      slug: 'tenant-a',
      tenantId: '10000000-0000-4000-8000-0000000000a0',
    },
  ],
} as const;

const VALID_SOURCE = JSON.stringify(validAccountsFile);
const declaredWorkloadKeys: ReadonlySet<string> = new Set(['fixture.stage-provisioning']);
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const readerFor =
  (source: string, mode = 0o600) =>
  (path: string) =>
    path === ACCOUNTS_FILE_PATH
      ? Effect.succeed({ mode, source })
      : Effect.fail(
          new StageAccountsBootstrapError({
            code: 'stage_accounts_configuration_invalid',
            reason: 'fixture read failure',
          }),
        );

it.effect('builds the stage configuration from the operator accounts file', () =>
  Effect.gen(function* buildsTheStageConfiguration() {
    const configuration = yield* parseStageAccountsBootstrapConfig(
      validEnvironment,
      readerFor(VALID_SOURCE),
      declaredWorkloadKeys,
    );
    expect(configuration).toMatchObject({
      accountsFile: { retiredAccountEmails: validAccountsFile.retiredAccountEmails, schemaVersion: 2 },
      authBaseUrl: 'https://shell.stage.example.test',
      authSecret: 'stage-auth-secret-with-at-least-32-characters',
      databaseAdminUrl: 'postgresql://db:password@db:5432/db',
    });
    const [tenant] = configuration.accountsFile.tenants;
    if (tenant === undefined) {
      return yield* Effect.die(new Error('the fixture declares one tenant'));
    }
    const [account] = tenant.accounts;
    expect(account.email).toBe('account-a@example.invalid');
    expect(account.grants).toEqual({ owner: true, roles: [] });
    expect(Redacted.value(account.password)).toBe('fixture-a-password');
    expect(Redacted.isRedacted(account.password)).toBe(true);
    return yield* Effect.void;
  }),
);

it.effect('accepts 12–128 for new staff passwords and never includes the rejected value in the error', () =>
  Effect.gen(function* stagePasswordBounds() {
    yield* requireStagePasswordForWrite(Redacted.make('a'.repeat(12)));
    yield* requireStagePasswordForWrite(Redacted.make('a'.repeat(128)));
    for (const password of ['a'.repeat(11), 'a'.repeat(129)]) {
      const error = yield* Effect.flip(requireStagePasswordForWrite(Redacted.make(password)));
      expect(error.code).toBe('stage_accounts_configuration_invalid');
      expect(error.reason).not.toContain(password);
    }
  }),
);

it.effect('refuses to run outside stage or without the accounts file', () =>
  Effect.gen(function* refusesWithoutAccountsFile() {
    expect(
      yield* Effect.flip(
        parseStageAccountsBootstrapConfig(
          { ...validEnvironment, ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'production' },
          readerFor(VALID_SOURCE),
          declaredWorkloadKeys,
        ),
      ),
    ).toMatchObject({ code: 'stage_accounts_configuration_invalid' });
    expect(
      yield* Effect.flip(
        parseStageAccountsBootstrapConfig(
          { ...validEnvironment, [STAGE_ACCOUNTS_FILE_ENVIRONMENT_KEY]: undefined },
          readerFor(VALID_SOURCE),
          declaredWorkloadKeys,
        ),
      ),
    ).toMatchObject({ code: 'stage_accounts_configuration_invalid' });
    expect(
      yield* Effect.flip(
        parseStageAccountsBootstrapConfig(
          { ...validEnvironment, [STAGE_ACCOUNTS_FILE_ENVIRONMENT_KEY]: '/operator/missing.json' },
          readerFor(VALID_SOURCE),
          declaredWorkloadKeys,
        ),
      ),
    ).toMatchObject({ code: 'stage_accounts_configuration_invalid' });
  }),
);

it.effect('reports accounts file validation failures as configuration errors without values', () =>
  Effect.gen(function* reportsInvalidFiles() {
    const loose = yield* Effect.flip(
      parseStageAccountsBootstrapConfig(validEnvironment, readerFor(VALID_SOURCE, 0o644), declaredWorkloadKeys),
    );
    expect(loose).toMatchObject({
      code: 'stage_accounts_configuration_invalid',
    });
    const malformed = yield* Effect.flip(
      parseStageAccountsBootstrapConfig(
        validEnvironment,
        readerFor(JSON.stringify({ ...validAccountsFile, schemaVersion: 1 })),
        declaredWorkloadKeys,
      ),
    );
    expect(malformed.code).toBe('stage_accounts_configuration_invalid');
    expect(malformed.reason).not.toMatch(/fixture-|example\.invalid/u);
  }),
);

it.effect('threads only the explicitly supplied workload declarations through the infrastructure loader', () =>
  Effect.gen(function* threadsReviewedWorkloads() {
    const [tenant] = validAccountsFile.tenants;
    const [account] = tenant.accounts;
    const workloadKey = 'fixture.stage-provisioning';
    const source = yield* encodeFile({
      ...validAccountsFile,
      tenants: [{ ...tenant, workloads: [{ principalId: account.principalId, workloadKey }] }],
    });
    const reader = readerFor(source);
    const configuration = yield* loadStageAccountsConfiguration(reader, declaredWorkloadKeys, validEnvironment);
    const [loaded] = configuration.accountsFile.tenants;
    if (loaded === undefined) {
      return yield* Effect.die(new Error('the fixture declares one tenant'));
    }
    expect(loaded.workloads).toEqual([{ principalId: account.principalId, workloadKey }]);
    const failure = yield* loadStageAccountsConfiguration(reader, new Set(), validEnvironment).pipe(Effect.flip);
    expect(failure.code).toBe('stage_accounts_configuration_invalid');
    expect(failure.reason).not.toContain(workloadKey);
    expect(failure.reason).not.toContain(account.principalId);
    expect(failure.reason).not.toContain(account.email);
    expect(failure.reason).not.toContain(account.password);
    return yield* Effect.void;
  }),
);

it.effect('rejects malformed workloads even when a caller includes them in its supplied set', () =>
  Effect.gen(function* refusesMalformedWorkloads() {
    const [tenant] = validAccountsFile.tenants;
    const [account] = tenant.accounts;
    const workloadKey = 'invalid workload';
    const failure = yield* parseStageAccountsBootstrapConfig(
      validEnvironment,
      readerFor(
        yield* encodeFile({
          ...validAccountsFile,
          tenants: [{ ...tenant, workloads: [{ principalId: account.principalId, workloadKey }] }],
        }),
      ),
      new Set([workloadKey]),
    ).pipe(Effect.flip);
    expect(failure.code).toBe('stage_accounts_configuration_invalid');
    expect(failure.reason).not.toContain(workloadKey);
    expect(failure.reason).not.toContain(account.password);
  }),
);

it("passes every code Core refuses or fails a run under through to the operator's output line", () => {
  const reason =
    'The connected app Client 236 (https://client-236.example/metadata) of a retired stage Principal acts in company 00000000-0000-4000-8000-000000000005, which the acting tenant owner does not administer at the decision time';
  for (const code of [
    'stage_connected_app_not_administered',
    'stage_last_administrator',
    'stage_context_bootstrap_failed',
  ] as const) {
    const failure = stageRunFailure(new StageContextBootstrapError({ cause: 'a driver failure', code, reason }));
    expect(failure).toBeInstanceOf(StageAccountsBootstrapError);
    expect({ cause: failure.cause, code: failure.code, reason: failure.reason }).toEqual({
      cause: undefined,
      code,
      reason,
    });
    expect(stageAccountsFailureLine(failure)).toContain(code);
  }
  expect(
    stageAccountsFailureLine(
      new StageAccountsBootstrapError({ code: 'stage_accounts_persistence_failed', reason: 'The pool is closed' }),
    ),
  ).toContain('stage_accounts_persistence_failed');
});

it.effect('treats an exact record as idempotent and rejects conflicting state', () =>
  Effect.gen(function* treatsAnExactRecordAsIdempotent() {
    const expected = { name: 'Tenant A', slug: 'tenant-a', status: 'active' } as const;
    expect(yield* classifyExactStageAccountsRecord('tenant', undefined, expected)).toBe('create');
    expect(yield* classifyExactStageAccountsRecord('tenant', expected, expected)).toBe('existing');
    expect(
      yield* Effect.flip(classifyExactStageAccountsRecord('tenant', { ...expected, name: 'Other tenant' }, expected)),
    ).toMatchObject({ code: 'stage_accounts_conflict' });
  }),
);

/** The operator command line as the script reads it; the run it selects is recorded instead of started. */
const runsSelectedBy = (argv: readonly string[]) =>
  Effect.gen(function* parseCommandLine() {
    const selected = yield* Ref.make<readonly StageAccountsExecution[]>([]);
    const outcome = yield* makeStageAccountsCommand((execution) =>
      Ref.update(selected, (runs) => [...runs, execution]),
    ).pipe(
      Effect.provideContext(yield* Layer.build(Stdio.layerTest({ args: Effect.succeed(argv) }))),
      Effect.match({
        onFailure: ({ code }) => ({ refused: { code } }),
        onSuccess: () => ({ refused: false as const }),
      }),
    );
    return { ...outcome, runs: yield* Ref.get(selected) };
  });

it.effect(
  'rehearses by default or with --dry-run, runs for real only with exactly --commit, and refuses anything else unrun',
  () =>
    Effect.gen(function* parsesTheCommandLine() {
      expect(yield* runsSelectedBy([])).toEqual({ refused: false, runs: ['dry-run'] });
      expect(yield* runsSelectedBy(['--dry-run'])).toEqual({ refused: false, runs: ['dry-run'] });
      expect(yield* runsSelectedBy(['--commit'])).toEqual({ refused: false, runs: ['commit'] });
      for (const argv of [
        ['--commit=true'],
        ['--commit=false'],
        ['--commit', 'true'],
        ['--commit', 'false'],
        ['--no-commit'],
        ['--dry-run', '--commit'],
        ['--commit', '--dry-run'],
        ['--commit', '--commit'],
        ['--dry-run', '--dry-run'],
        ['--dry-run=false'],
        ['--dry-run', 'no'],
        ['--no-dry-run'],
        ['--commit', 'stray'],
        ['stray'],
        ['commit'],
        ['--COMMIT'],
        ['--commit '],
        ['-c'],
        ['--', '--commit'],
        ['--help'],
        [''],
      ]) {
        expect(yield* runsSelectedBy(argv)).toEqual({
          refused: {
            code: 'stage_accounts_configuration_invalid',
          },
          runs: [],
        });
      }
    }),
);

it.effect('takes two distinct logins of one database and refuses another server, port or database', () =>
  Effect.gen(function* requiresOneDatabase() {
    const admin = 'postgresql://stage_admin:admin@db18:5432/ontos';
    const pair = yield* stageAccountsDatabases({
      DATABASE_ADMIN_URL: admin,
      DATABASE_URL: 'postgresql://ontos_runtime:runtime@db18:5432/ontos',
    });
    expect([pair.admin.user, pair.runtime.user]).toEqual(['stage_admin', 'ontos_runtime']);
    for (const runtime of [
      'postgresql://ontos_runtime:runtime@replica:5432/ontos',
      'postgresql://ontos_runtime:runtime@db18:5433/ontos',
      'postgresql://ontos_runtime:runtime@db18:5432/ontos_copy',
    ]) {
      const refused = yield* Effect.flip(stageAccountsDatabases({ DATABASE_ADMIN_URL: admin, DATABASE_URL: runtime }));
      expect(refused.code).toBe('stage_accounts_configuration_invalid');
    }
    const sameLogin = yield* Effect.flip(stageAccountsDatabases({ DATABASE_ADMIN_URL: admin, DATABASE_URL: admin }));
    expect(sameLogin.code).toBe('stage_accounts_configuration_invalid');
    expect(sameLogin.reason).not.toContain('admin@');
  }),
);

it.effect(
  'reads both URLs as the driver connects with them: no identity override, and names decoded as it decodes them',
  () =>
    Effect.gen(function* comparesWhatTheDriverReaches() {
      const admin = 'postgresql://stage_admin:admin@db18:5432/ontos';
      const runtime = 'postgresql://ontos_runtime:runtime@db18:5432/ontos';
      // `%64b18` is `db18` to the driver, as host and as database name.
      const encoded = yield* stageAccountsDatabases({
        DATABASE_ADMIN_URL: 'postgresql://stage_admin:admin@%64b18:5432/%64b18',
        DATABASE_URL: 'postgresql://ontos_runtime:runtime@db18:5432/db18',
      });
      expect([encoded.admin.host, encoded.admin.database]).toEqual(['db18', 'db18']);
      // The driver connects `//ontos` to the database `/ontos`, another database than `ontos`.
      const doubled = yield* Effect.flip(
        stageAccountsDatabases({
          DATABASE_ADMIN_URL: admin,
          DATABASE_URL: 'postgresql://ontos_runtime:runtime@db18:5432//ontos',
        }),
      );
      expect(doubled.code).toBe('stage_accounts_configuration_invalid');
      // A query parameter the driver would connect to another database, server or user with is refused on either URL.
      for (const parameter of ['dbname=other', 'host=replica', 'port=5433', 'user=stage_admin']) {
        for (const environment of [
          { DATABASE_ADMIN_URL: admin, DATABASE_URL: `${runtime}?${parameter}` },
          { DATABASE_ADMIN_URL: `${admin}?${parameter}`, DATABASE_URL: runtime },
        ] as const) {
          const refused = yield* Effect.flip(stageAccountsDatabases(environment));
          expect(refused.code).toBe('stage_accounts_configuration_invalid');
        }
      }
    }),
);

it('prints what the move transaction would write, every write the dry run skipped, and no secret', () => {
  const tenantId = '10000000-0000-4000-8000-0000000000e0';
  const app = {
    authBindingId: '30000000-0000-4000-8000-0000000000e2',
    clientId: 'https://client.example/metadata',
    clientName: 'E-shop client',
    endedByThisRun: false,
    grantId: '50000000-0000-4000-8000-0000000000e1',
    lastUsedAt: new Date('2026-11-19T10:00:00.000Z'),
    legalEntityId: '11000000-0000-4000-8000-0000000000e0',
    principalId: '20000000-0000-4000-8000-0000000000e1',
    revokedByPrincipalId: null,
    revokeReason: null,
    status: 'active',
    tenantId,
    userPrincipalId: '20000000-0000-4000-8000-0000000000e1',
  };
  const draft = {
    ...app,
    clientName: 'Draft client',
    grantId: '50000000-0000-4000-8000-0000000000e2',
    lastUsedAt: null,
    status: 'draft',
  };
  // A person an earlier run retired, whose draft consent went live after the archive: the replay archives nothing, yet
  // it still denies that draft.
  const lateDraft = {
    ...draft,
    clientName: 'Late draft client',
    grantId: '50000000-0000-4000-8000-0000000000e4',
    principalId: '20000000-0000-4000-8000-0000000000e4',
    userPrincipalId: '20000000-0000-4000-8000-0000000000e4',
  };
  const lateReplay = {
    archives: false,
    bindings: [],
    connectedApps: [lateDraft],
    directory: 0,
    email: 'late@example.invalid',
    ended: { assignments: 0, delegations: 0, memberships: 0, teamPlaces: 0 },
    principalId: '20000000-0000-4000-8000-0000000000e4',
    revocationEvents: 0,
    tenantId,
  };
  const rehearsal: StageAccountsRehearsal = {
    accounts: [
      { email: 'existing@example.invalid', status: 'existing', verifiesEmail: true },
      { email: 'new@example.invalid', status: 'created', verifiesEmail: false },
      { email: 'changed@example.invalid', status: 'password-reset', verifiesEmail: false },
    ],
    attachments: [
      {
        authBindingId: '30000000-0000-4000-8000-0000000000f1',
        created: true,
        email: 'leaver@example.invalid',
        principalId: '20000000-0000-4000-8000-0000000000f1',
        providerUserId: 'auth-user-1',
        tenantId: '10000000-0000-4000-8000-0000000000f0',
      },
      {
        authBindingId: '30000000-0000-4000-8000-0000000000f2',
        created: false,
        email: 'moved@example.invalid',
        principalId: '20000000-0000-4000-8000-0000000000f2',
        providerUserId: 'auth-user-2',
        tenantId: '10000000-0000-4000-8000-0000000000f0',
      },
    ],
    completedConnectedApps: [{ ...app, status: 'revoked' }],
    connectedApps: [
      { ...app, endedByThisRun: true },
      { ...draft, endedByThisRun: true },
    ],
    departures: [
      {
        archives: true,
        bindings: [
          { provider: 'better_auth', status: 'disabled', subjectType: 'oauth_grant' },
          { provider: 'better_auth', status: 'active', subjectType: 'user' },
          { provider: 'better_auth', status: 'active', subjectType: 'oauth_grant' },
          { provider: 'better_auth', status: 'disabled', subjectType: 'oauth_grant' },
        ],
        connectedApps: [app, draft],
        directory: 1,
        email: 'leaver@example.invalid',
        ended: { assignments: 2, delegations: 1, memberships: 3, teamPlaces: 0 },
        principalId: '20000000-0000-4000-8000-0000000000e1',
        revocationEvents: 1,
        tenantId,
      },
      {
        archives: false,
        bindings: [],
        connectedApps: [],
        directory: 0,
        email: 'gone@example.invalid',
        ended: { assignments: 0, delegations: 0, memberships: 0, teamPlaces: 0 },
        principalId: '20000000-0000-4000-8000-0000000000e3',
        revocationEvents: 0,
        tenantId,
      },
      lateReplay,
    ],
    leftTenantIds: [tenantId],
    retiredAccountEmails: ['old@example.invalid'],
    retiredTenantIds: ['10000000-0000-4000-8000-0000000000d0'],
    tenantIds: ['10000000-0000-4000-8000-0000000000c0'],
  };
  const report = stageAccountsDryRunLines(rehearsal).join('\n');
  for (const attachment of rehearsal.attachments) {
    for (const line of [report, stageAttachmentLine(attachment, 'commit')]) {
      expect(line).toContain(attachment.authBindingId);
      expect(line).toContain(attachment.principalId);
      expect(line).not.toContain(attachment.providerUserId);
    }
  }
  for (const departure of rehearsal.departures) {
    expect(report).toContain(departure.principalId);
    expect(stageDepartureLine(departure, 'commit')).toContain(departure.principalId);
    for (const grant of departure.connectedApps) {
      expect(report).toContain(grant.grantId);
    }
  }
  for (const account of rehearsal.accounts) {
    expect(report).toContain(account.email);
  }
  for (const id of [...rehearsal.retiredAccountEmails, ...rehearsal.tenantIds, ...rehearsal.retiredTenantIds]) {
    expect(report).toContain(id);
  }
  expect(report).toContain('oauth.connection.revoked');
});
