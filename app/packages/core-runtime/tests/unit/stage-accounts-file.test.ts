import { Effect, Predicate, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { parseStageAccountsFile, StageAccountsFileError } from '../../src/install/stage-accounts-file.ts';

/*
 * The operator accounts file names a stage tenant's v2 authority as data: which account owns the tenant
 * and which further accounts hold the tenant's "Plný přístup" role. A file that names no owner, two
 * owners, or a role that does not exist yet cannot be bootstrapped, so it is refused before anything is
 * written — a tenant without an owner would be created with no authority at all.
 */

const account = (tenant: string, index: number, grants: { owner: boolean; roles: readonly string[] }) => ({
  authBindingId: `30000000-0000-4000-8000-0000000000${tenant}${index}`,
  displayName: `Tenant ${tenant.toUpperCase()} account ${index}`,
  email: `account-${tenant}-${index}@example.invalid`,
  grants,
  password: `fixture-${tenant}-${index}-password`,
  principalId: `20000000-0000-4000-8000-0000000000${tenant}${index}`,
});

const tenant = (suffix: string) => ({
  accounts: [
    account(suffix, 1, { owner: true, roles: [] }),
    account(suffix, 2, { owner: false, roles: ['full_access'] }),
  ],
  defaultLocale: 'cs',
  displayName: `Tenant ${suffix.toUpperCase()}`,
  legalEntity: {
    legalEntityId: `11000000-0000-4000-8000-0000000000${suffix}0`,
    legalName: `Tenant ${suffix.toUpperCase()} Legal`,
    registrationCountry: 'CZ',
    registrationNumber: `FIXTURE-${suffix.toUpperCase()}`,
  },
  moduleKey: 'party.registry',
  moduleStateId: `40000000-0000-4000-8000-0000000000${suffix}0`,
  slug: `tenant-${suffix}`,
  tenantId: `10000000-0000-4000-8000-0000000000${suffix}0`,
});

const validFile = {
  retiredAccountEmails: ['retired-fixture@example.invalid'],
  retiredTenants: [
    {
      legalEntityId: '11000000-0000-4000-8000-0000000000c0',
      principalIds: ['20000000-0000-4000-8000-0000000000c1'],
      tenantId: '10000000-0000-4000-8000-0000000000c0',
    },
  ],
  schemaVersion: 2,
  tenants: [tenant('a'), tenant('b')],
};

const reviewedWorkloads: ReadonlySet<string> = new Set(['fixture.machine-task', 'fixture.other-task']);
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const parse = <File>(file: File, mode = 0o600) =>
  parseStageAccountsFile({ mode, source: JSON.stringify(file) }, reviewedWorkloads);
const rejectionOf = <File>(file: File, mode?: number) => Effect.flip(parse(file, mode));

it.effect('accepts any number of Tenants and accounts with v2 authority as data', () =>
  Effect.gen(function* acceptsValidFile() {
    const parsed = yield* parse(validFile);
    expect(parsed).toMatchObject({
      retiredAccountEmails: validFile.retiredAccountEmails,
      retiredTenants: validFile.retiredTenants,
      schemaVersion: 2,
      tenants: validFile.tenants.map(({ accounts, ...tenantData }) => ({
        ...tenantData,
        accounts: accounts.map(({ authBindingId, displayName, email, grants, principalId }) => ({
          authBindingId,
          displayName,
          email,
          grants,
          principalId,
        })),
      })),
    });
    const [firstTenant] = parsed.tenants;
    const [owner, holder] = firstTenant?.accounts ?? [];
    expect(owner?.grants).toEqual({ owner: true, roles: [] });
    expect(holder?.grants).toEqual({ owner: false, roles: ['full_access'] });
    expect(Redacted.value(owner?.password ?? Redacted.make(''))).toBe('fixture-a-1-password');
    expect(yield* parse({ ...validFile, tenants: [tenant('a')] })).toMatchObject({ tenants: [{ slug: 'tenant-a' }] });
  }),
);

it.effect('rejects a file readable by group or others', () =>
  Effect.gen(function* rejectsLoosePermissions() {
    expect(yield* rejectionOf(validFile, 0o640)).toBeInstanceOf(StageAccountsFileError);
    expect(yield* rejectionOf(validFile, 0o604)).toBeInstanceOf(StageAccountsFileError);
  }),
);

it.effect('rejects malformed files without echoing their values', () =>
  Effect.gen(function* rejectsMalformedFiles() {
    const [first, second] = validFile.tenants;
    const [firstAccount] = first?.accounts ?? [];
    const withAccount = <Patch>(patch: Patch) => ({
      ...validFile,
      tenants: [{ ...first, accounts: [{ ...firstAccount, ...patch }] }, second],
    });
    for (const file of [
      { ...validFile, schemaVersion: 1 },
      { ...validFile, extra: true },
      withAccount({ password: 'short' }),
      withAccount({ email: 'not-an-email' }),
      withAccount({ role: 'anything' }),
      // The legacy grant shape is gone with the relations it named (O62): it is not accepted quietly.
      withAccount({ grants: { explicitActions: 'all', tenantRelations: ['party_identity_reader'] } }),
      withAccount({ grants: { owner: true, roles: ['role_editor_template'] } }),
    ]) {
      const rejection = yield* rejectionOf(file);
      expect(rejection).toBeInstanceOf(StageAccountsFileError);
      expect(rejection.reason).not.toMatch(/fixture-|example\.invalid|short|not-an-email/u);
    }
  }),
);

it.effect('rejects duplicate identities, unknown role keys, and overlapping retirements', () =>
  Effect.gen(function* rejectsInconsistentData() {
    const [first, second] = validFile.tenants;
    const [firstAccount, secondAccount] = first?.accounts ?? [];
    const withAccounts = <Account>(accounts: readonly Account[]) => ({
      ...validFile,
      tenants: [{ ...first, accounts }, second],
    });
    expect(yield* rejectionOf({ ...validFile, tenants: [first, first] })).toBeInstanceOf(StageAccountsFileError);
    expect(
      yield* rejectionOf(withAccounts([firstAccount, { ...secondAccount, email: firstAccount?.email.toUpperCase() }])),
    ).toBeInstanceOf(StageAccountsFileError);
    expect(
      yield* rejectionOf(
        withAccounts([
          firstAccount,
          { ...secondAccount, grants: { owner: false, roles: ['full_access', 'full_access'] } },
        ]),
      ),
    ).toBeInstanceOf(StageAccountsFileError);
    expect(yield* rejectionOf({ ...validFile, retiredAccountEmails: [firstAccount?.email] })).toBeInstanceOf(
      StageAccountsFileError,
    );
    expect(
      yield* rejectionOf({
        ...validFile,
        retiredTenants: [
          { legalEntityId: first?.legalEntity.legalEntityId, principalIds: [], tenantId: first?.tenantId },
        ],
      }),
    ).toBeInstanceOf(StageAccountsFileError);
  }),
);

it.effect('attaches existing logins to Tenants outside the file and retires single Principals', () =>
  Effect.gen(function* attachesAndRetiresLogins() {
    const attachedLogin = {
      authBindingId: '30000000-0000-4000-8000-0000000000d1',
      displayName: 'Attached login',
      email: 'attached-fixture@example.invalid',
      principalId: '20000000-0000-4000-8000-0000000000d1',
      tenantId: '10000000-0000-4000-8000-0000000000d0',
    };
    const retiredPrincipal = {
      email: 'attached-fixture@example.invalid',
      principalId: '20000000-0000-4000-8000-0000000000d9',
      tenantId: '10000000-0000-4000-8000-0000000000d0',
    };
    // A run that only moves logins names no Tenant of its own.
    const loginsOnly = {
      attachedLogins: [attachedLogin],
      retiredAccountEmails: [],
      retiredPrincipals: [retiredPrincipal],
      retiredTenants: [],
      schemaVersion: 2,
      tenants: [],
    };
    expect(yield* parse(loginsOnly)).toMatchObject({
      attachedLogins: [attachedLogin],
      retiredPrincipals: [retiredPrincipal],
      tenants: [],
    });
    const [first] = validFile.tenants;
    const [owner] = first?.accounts ?? [];
    const other = {
      authBindingId: '30000000-0000-4000-8000-0000000000d2',
      principalId: '20000000-0000-4000-8000-0000000000d2',
    };
    for (const attachedLogins of [
      [{ ...attachedLogin, tenantId: first?.tenantId }],
      [{ ...attachedLogin, tenantId: validFile.retiredTenants[0]?.tenantId }],
      [{ ...attachedLogin, principalId: owner?.principalId }],
      [{ ...attachedLogin, authBindingId: owner?.authBindingId }],
      [{ ...attachedLogin, email: validFile.retiredAccountEmails[0] }],
      [attachedLogin, { ...attachedLogin, ...other, email: attachedLogin.email.toUpperCase() }],
    ]) {
      const rejection = yield* rejectionOf({ ...validFile, attachedLogins });
      expect(rejection).toBeInstanceOf(StageAccountsFileError);
      expect(rejection.reason).not.toMatch(/fixture|20000000|10000000/u);
    }
    expect(
      yield* parse({
        ...validFile,
        attachedLogins: [
          attachedLogin,
          { ...attachedLogin, ...other, tenantId: retiredPrincipal.tenantId.replace('d0', 'e0') },
        ],
      }),
    ).toMatchObject({ attachedLogins: [{}, {}] });
    for (const retiredPrincipals of [
      [{ ...retiredPrincipal, principalId: owner?.principalId, tenantId: first?.tenantId }],
      [{ ...retiredPrincipal, principalId: attachedLogin.principalId, tenantId: attachedLogin.tenantId }],
      [{ ...retiredPrincipal, principalId: attachedLogin.principalId.toUpperCase() }],
      [{ ...retiredPrincipal, tenantId: validFile.retiredTenants[0]?.tenantId }],
      [retiredPrincipal, retiredPrincipal],
    ]) {
      const rejection = yield* rejectionOf({ ...validFile, attachedLogins: [attachedLogin], retiredPrincipals });
      expect(rejection).toBeInstanceOf(StageAccountsFileError);
      expect(rejection.reason).not.toMatch(/fixture|20000000|10000000/u);
    }
  }),
);

/** Another spelling of the same UUID. */
const upper = (value: string | undefined) => (value ?? '').toUpperCase();

it.effect('reads every UUID in its one lowercase spelling, so a differently cased id is the same id', () =>
  Effect.gen(function* canonicalizesIdentifiers() {
    const [first] = validFile.tenants;
    const [owner] = first?.accounts ?? [];
    const parsed = yield* parse({
      ...validFile,
      retiredPrincipals: [
        {
          email: 'retired-login@example.invalid',
          principalId: upper('20000000-0000-4000-8000-0000000000e9'),
          tenantId: upper('10000000-0000-4000-8000-0000000000e0'),
        },
      ],
      tenants: [{ ...first, tenantId: upper(first?.tenantId) }, ...validFile.tenants.slice(1)],
    });
    expect(parsed.tenants[0]?.tenantId).toBe(first?.tenantId);
    expect(parsed.retiredPrincipals).toEqual([
      {
        email: 'retired-login@example.invalid',
        principalId: '20000000-0000-4000-8000-0000000000e9',
        tenantId: '10000000-0000-4000-8000-0000000000e0',
      },
    ]);
    // An account retired in another spelling of its own id is the account itself.
    const rejection = yield* rejectionOf({
      ...validFile,
      retiredPrincipals: [
        { email: 'retired-login@example.invalid', principalId: upper(owner?.principalId), tenantId: first?.tenantId },
      ],
    });
    expect(rejection).toBeInstanceOf(StageAccountsFileError);
  }),
);

it.effect('refuses a Tenant with no owner or with two owners', () =>
  Effect.gen(function* refusesUnbootstrappableTenants() {
    const [first, second] = validFile.tenants;
    const [owner, holder] = first?.accounts ?? [];
    const withoutOwner = { ...validFile, tenants: [{ ...first, accounts: [holder] }, second] };
    expect(yield* rejectionOf(withoutOwner)).toBeInstanceOf(StageAccountsFileError);
    const withTwoOwners = {
      ...validFile,
      tenants: [
        {
          ...first,
          accounts: [owner, { ...holder, grants: { owner: true, roles: [] } }],
        },
        second,
      ],
    };
    expect(yield* rejectionOf(withTwoOwners)).toBeInstanceOf(StageAccountsFileError);
  }),
);

it.effect('accepts only the workload declarations explicitly supplied by the caller', () =>
  Effect.gen(function* acceptsDeclaredWorkloadsOnly() {
    const [first, second] = validFile.tenants;
    const principalId = first?.accounts[1]?.principalId;
    const withWorkload = (workloadKey: string) => ({
      ...validFile,
      tenants: [{ ...first, workloads: [{ principalId, workloadKey }] }, second],
    });
    for (const workloadKey of reviewedWorkloads) {
      expect((yield* parse(withWorkload(workloadKey))).tenants[0]?.workloads).toStrictEqual([
        { principalId, workloadKey },
      ]);
    }
    const rejection = yield* rejectionOf(withWorkload('fixture.undeclared-task'));
    expect(rejection).toBeInstanceOf(StageAccountsFileError);
    expect(rejection.reason).not.toContain('fixture.undeclared-task');
  }),
);

it.effect('allows the same declared workload in two tenants when each names its own principals', () =>
  Effect.gen(function* acceptsTenantLocalWorkloads() {
    const workloadKey = 'fixture.machine-task';
    const tenants = validFile.tenants.map((entry) => ({
      ...entry,
      workloads: entry.accounts.map(({ principalId }) => ({ principalId, workloadKey })),
    }));
    const parsed = yield* parse({ ...validFile, tenants });
    expect(parsed.tenants).toHaveLength(2);
    expect(parsed.tenants.map(({ workloads }) => workloads)).toEqual(tenants.map(({ workloads }) => workloads));
    expect(parsed.retiredTenants).toEqual(validFile.retiredTenants);
  }),
);

it.effect('refuses the integrity key: only an enrollment makes the system principal the Shell resolves for it', () =>
  Effect.gen(function* refusesEnrolledOnlyKey() {
    const [first, second] = validFile.tenants;
    const principalId = first?.accounts[0]?.principalId;
    const rejection = yield* rejectionOf({
      ...validFile,
      tenants: [{ ...first, workloads: [{ principalId, workloadKey: 'core.media.integrity' }] }, second],
    });
    expect(rejection).toBeInstanceOf(StageAccountsFileError);
  }),
);

it.effect('refuses another active file tenant principal with the value-free own-tenant error', () =>
  Effect.gen(function* refusesCrossTenantWorkloadPrincipal() {
    const first = tenant('a');
    const second = tenant('b');
    const [foreignAccount] = second.accounts;
    if (foreignAccount === undefined) {
      expect.unreachable('The second tenant fixture needs its own active account');
    }
    expect(validFile.tenants.flatMap(({ accounts }) => accounts).map(({ principalId }) => principalId)).toContain(
      foreignAccount.principalId,
    );
    const failure = yield* parse({
      ...validFile,
      tenants: [
        {
          ...first,
          workloads: [{ principalId: foreignAccount.principalId, workloadKey: 'fixture.machine-task' }],
        },
        second,
      ],
    }).pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'StageAccountsFileError')).toBe(true);
    expect(failure).toBeInstanceOf(StageAccountsFileError);
    expect(failure.cause).toBeUndefined();
    for (const value of [
      first.tenantId,
      second.tenantId,
      foreignAccount.principalId,
      foreignAccount.email,
      foreignAccount.password,
    ]) {
      expect(failure.reason).not.toContain(value);
    }
  }),
);

it.effect('uses exactly one supplied workload set, with no retained declarations between calls', () =>
  Effect.gen(function* isolatesReviewedDeclarations() {
    const first = tenant('a');
    const workloadKey = 'another.integration-task';
    const withWorkload = {
      ...validFile,
      tenants: [{ ...first, workloads: [{ principalId: first.accounts[0]?.principalId, workloadKey }] }],
    };
    const contents = { mode: 0o600, source: yield* encodeFile(withWorkload) };
    const parsed = yield* parseStageAccountsFile(contents, new Set([workloadKey]));
    expect(parsed.tenants[0]?.workloads).toEqual([{ principalId: first.accounts[0]?.principalId, workloadKey }]);
    for (const declared of [new Set<string>(), reviewedWorkloads]) {
      const failure = yield* parseStageAccountsFile(contents, declared).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(StageAccountsFileError);
      expect(failure.reason).not.toContain(workloadKey);
      expect(failure.reason).not.toContain(first.accounts[0]?.principalId);
    }
    expect(
      (yield* parseStageAccountsFile({ mode: 0o600, source: yield* encodeFile(validFile) }, new Set())).tenants,
    ).toHaveLength(2);
  }),
);

it.effect('does not let supplied declarations bypass workload syntax or account identity checks', () =>
  Effect.gen(function* validatesDeclaredWorkloadData() {
    const first = tenant('a');
    for (const workloadKey of ['', '*', 'invalid workload', 'upper.Task']) {
      const file = {
        ...validFile,
        tenants: [{ ...first, workloads: [{ principalId: first.accounts[0]?.principalId, workloadKey }] }],
      };
      const failure = yield* parseStageAccountsFile(
        { mode: 0o600, source: yield* encodeFile(file) },
        new Set([workloadKey]),
      ).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(StageAccountsFileError);
      expect(failure.reason).not.toContain('fixture-');
    }
    const workloadKey = 'fixture.machine-task';
    const workload = { principalId: '20000000-0000-4000-8000-000000000099', workloadKey };
    expect(yield* rejectionOf({ ...validFile, tenants: [{ ...first, workloads: [workload] }] })).toBeInstanceOf(
      StageAccountsFileError,
    );
    const ownWorkload = { principalId: first.accounts[0]?.principalId, workloadKey };
    expect(
      yield* rejectionOf({ ...validFile, tenants: [{ ...first, workloads: [ownWorkload, ownWorkload] }] }),
    ).toBeInstanceOf(StageAccountsFileError);
  }),
);

it.effect('requires explicit valid base-module intent without a legacy default', () =>
  Effect.gen(function* explicitModuleIntent() {
    const first = tenant('a');
    for (const moduleKey of [undefined, '', '*', 'module access']) {
      expect(yield* rejectionOf({ ...validFile, tenants: [{ ...first, moduleKey }] })).toBeInstanceOf(
        StageAccountsFileError,
      );
    }
    const alternate = yield* parse({ ...validFile, tenants: [{ ...first, moduleKey: 'another.owner' }] });
    expect(alternate.tenants[0]?.moduleKey).toBe('another.owner');
  }),
);
