import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import { NodeFileSystem } from '@effect/platform-node';
import { Effect, FileSystem, Redacted } from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import { expect, it } from 'effect-rstest';

import { parseStageAccountsFile, STAGE_DECLARED_WORKLOAD_KEYS } from '../../src/install/stage-accounts-file.ts';
import { coreSystemWorkloadKeys } from '../../src/modules/core-system-workloads.ts';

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

const parse = <File>(file: File, mode = 0o600) => parseStageAccountsFile({ mode, source: JSON.stringify(file) });
const rejectionReason = <File>(file: File, mode?: number) =>
  Effect.flip(parse(file, mode)).pipe(Effect.map(({ reason }) => reason));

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
    const [owner, holder] = firstTenant.accounts;
    expect(owner?.grants).toEqual({ owner: true, roles: [] });
    expect(holder?.grants).toEqual({ owner: false, roles: ['full_access'] });
    expect(Redacted.value(owner?.password ?? Redacted.make(''))).toBe('fixture-a-1-password');
    expect(yield* parse({ ...validFile, tenants: [tenant('a')] })).toMatchObject({ tenants: [{ slug: 'tenant-a' }] });
  }),
);

it.effect('rejects a file readable by group or others', () =>
  Effect.gen(function* rejectsLoosePermissions() {
    expect(yield* rejectionReason(validFile, 0o640)).toMatch(/chmod 600/u);
    expect(yield* rejectionReason(validFile, 0o604)).toMatch(/chmod 600/u);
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
      { ...validFile, tenants: [] },
      withAccount({ password: 'short' }),
      withAccount({ email: 'not-an-email' }),
      withAccount({ role: 'anything' }),
      // The legacy grant shape is gone with the relations it named (O62): it is not accepted quietly.
      withAccount({ grants: { explicitActions: 'all', tenantRelations: ['party_identity_reader'] } }),
      withAccount({ grants: { owner: true, roles: ['role_editor_template'] } }),
    ]) {
      const failure = yield* Effect.flip(parse(file));
      expect(failure.reason).toMatch(/documented schema/u);
      // The whole failure, cause included, is what an operator log prints.
      expect(`${String(failure.cause)} ${inspect(failure, { depth: 10 })}`).not.toMatch(
        /fixture-|example\.invalid|'short'|"short"|not-an-email/u,
      );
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
    expect(yield* rejectionReason({ ...validFile, tenants: [first, first] })).toMatch(/own ID/u);
    expect(
      yield* rejectionReason(
        withAccounts([firstAccount, { ...secondAccount, email: firstAccount?.email.toUpperCase() }]),
      ),
    ).toMatch(/own email/u);
    expect(
      yield* rejectionReason(
        withAccounts([
          firstAccount,
          { ...secondAccount, grants: { owner: false, roles: ['full_access', 'full_access'] } },
        ]),
      ),
    ).toMatch(/roles must be unique/u);
    expect(yield* rejectionReason({ ...validFile, retiredAccountEmails: [firstAccount?.email] })).toMatch(/Retired/u);
    expect(
      yield* rejectionReason({
        ...validFile,
        retiredTenants: [
          { legalEntityId: first?.legalEntity.legalEntityId, principalIds: [], tenantId: first?.tenantId },
        ],
      }),
    ).toMatch(/documented schema/u);
  }),
);

it.effect('refuses a Tenant with no owner or with two owners', () =>
  Effect.gen(function* refusesUnbootstrappableTenants() {
    const [first, second] = validFile.tenants;
    const [owner, holder] = first?.accounts ?? [];
    const withoutOwner = { ...validFile, tenants: [{ ...first, accounts: [holder] }, second] };
    expect(yield* rejectionReason(withoutOwner)).toMatch(/exactly one owner/u);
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
    expect(yield* rejectionReason(withTwoOwners)).toMatch(/exactly one owner/u);
  }),
);

const buildFactsWorkloadKey = 'commerce.customer-context.discovery-build-facts';

it.effect('accepts only the workloads a carrier declares, and refuses module-to-module workload keys', () =>
  Effect.gen(function* acceptsDeclaredWorkloadsOnly() {
    const [first, second] = validFile.tenants;
    const principalId = first?.accounts[1]?.principalId;
    const withWorkload = (workloadKey: string) => ({
      ...validFile,
      tenants: [{ ...first, workloads: [{ principalId, workloadKey }] }, second],
    });
    for (const workloadKey of [
      buildFactsWorkloadKey,
      'commerce.assortment.discovery-build-facts',
      'commerce.storefront-client',
      'commerce.storefront-registry.storefront-client',
      'commerce.search.discovery-projection',
      'core.identity-provider',
      'payment.provider-notification-ingress',
      'payment.provider-reconciliation',
    ]) {
      expect((yield* parse(withWorkload(workloadKey))).tenants[0]?.workloads).toStrictEqual([
        { principalId, workloadKey },
      ]);
    }
    const undeclaredKey = 'commerce.customer-context.undeclared-build-facts';
    const reason = yield* rejectionReason(withWorkload(undeclaredKey));
    expect(reason).toMatch(/documented schema/u);
    expect(reason).not.toContain(undeclaredKey);
    expect(yield* rejectionReason(withWorkload('commerce.order-approval-consumer'))).toMatch(/documented schema/u);
    expect(yield* rejectionReason(withWorkload('commerce.storefront.guest-discovery'))).toMatch(/documented schema/u);
  }),
);

it.effect('registers build facts only for a principal of the tenant declaring the workload', () =>
  Effect.gen(function* requiresTenantLocalPrincipal() {
    const [first, second] = validFile.tenants;
    const withWorkloads = (workloads: readonly { principalId: string | undefined; workloadKey: string }[]) => ({
      ...validFile,
      tenants: [{ ...first, workloads }, second],
    });
    const foreign = { principalId: second?.accounts[0]?.principalId, workloadKey: buildFactsWorkloadKey };
    const local = { principalId: first?.accounts[0]?.principalId, workloadKey: buildFactsWorkloadKey };
    expect(yield* rejectionReason(withWorkloads([foreign]))).toMatch(/principal of its own tenant/u);
    expect((yield* parse(withWorkloads([local]))).tenants[0]?.workloads).toStrictEqual([local]);
    expect(yield* rejectionReason(withWorkloads([local, local]))).toMatch(/only once/u);
  }),
);

it.effect('refuses the integrity key: only an enrollment makes the system principal the Shell resolves for it', () =>
  Effect.gen(function* refusesEnrolledOnlyKey() {
    const [first, second] = validFile.tenants;
    const principalId = first?.accounts[0]?.principalId;
    const reason = yield* rejectionReason({
      ...validFile,
      tenants: [{ ...first, workloads: [{ principalId, workloadKey: 'core.media.integrity' }] }, second],
    });
    expect(reason).toContain('core.identity.change-system-workload-enrollment');
  }),
);

it.effect('refuses a workload that names a principal of another Tenant', () =>
  Effect.gen(function* refusesForeignPrincipal() {
    const [first, second] = validFile.tenants;
    const principalId = second?.accounts[0]?.principalId;
    const reason = yield* rejectionReason({
      ...validFile,
      tenants: [{ ...first, workloads: [{ principalId, workloadKey: 'core.identity-provider' }] }, second],
    });
    expect(reason).toMatch(/principal of its own tenant/u);
  }),
);

it.effect('accepts every stage key as declared and refuses a core system key beside them as a whole file', () =>
  Effect.gen(function* decidesEveryKey() {
    const [first, second] = validFile.tenants;
    const principalId = first?.accounts[1]?.principalId;
    const withKeys = (keys: readonly string[]) => ({
      ...validFile,
      tenants: [{ ...first, workloads: keys.map((workloadKey) => ({ principalId, workloadKey })) }, second],
    });
    const accepted = [...STAGE_DECLARED_WORKLOAD_KEYS];
    const parsed = yield* parse(withKeys(accepted));
    // Exactly the named bindings come out: nothing is added, widened or renamed.
    expect(parsed.tenants[0]?.workloads).toStrictEqual(accepted.map((workloadKey) => ({ principalId, workloadKey })));
    for (const workloadKey of coreSystemWorkloadKeys) {
      expect(yield* rejectionReason(withKeys([...accepted, workloadKey]))).toContain(
        'core.identity.change-system-workload-enrollment',
      );
    }
  }),
);

/** The repository's `app/` root, where every carrier package lives. */
const APP_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
/** Where carriers declare `accessWorkload`: the Core runtime, the verticals and the Shell API. */
const CARRIER_ROOTS = ['packages/core-runtime/src', 'verticals', 'apps/shell-super-app/api'];
const ACCESS_WORKLOAD_LIST = /accessWorkload:\s*\{[^}]*?workloads:\s*\[(?<keys>[^\]]*)\]/gu;

const STRING_LITERAL = /^(?<quote>['"])(?<value>[^'"\\]+)\k<quote>$/u;
const LITERAL_CONSTANT =
  /^(?:export\s+)?const\s+(?<name>[$\w]+)\s*=\s*(?<literal>['"][^'"\\]+['"])(?:\s+as\s+const)?;/gmu;
const NAMED_IMPORT = /^import\s*\{(?<names>[^}]+)\}\s*from\s*['"](?<path>\.[^'"]+)['"];?/gmu;

const workloadConstants = (source: string) =>
  new Map(
    Array.from(source.matchAll(LITERAL_CONSTANT), ({ groups }) => [
      groups?.['name'],
      groups?.['literal']?.match(STRING_LITERAL)?.groups?.['value'],
    ]),
  );

const declaredWorkloadKeys = (source: string, importedConstant: (name: string) => string | undefined) => {
  const constants = workloadConstants(source);
  return [...source.matchAll(ACCESS_WORKLOAD_LIST)].flatMap(({ groups }) =>
    (groups?.['keys'] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .flatMap((entry) => {
        const key = STRING_LITERAL.exec(entry)?.groups?.['value'] ?? constants.get(entry) ?? importedConstant(entry);
        expect(key, `Unresolved accessWorkload.workloads entry: ${entry}`).toBeDefined();
        return key === undefined ? [] : [key];
      }),
  );
};

const resolveImportedConstant = (sources: ReadonlyMap<string, string>, file: string, source: string) => {
  const imports = [...source.matchAll(NAMED_IMPORT)];
  return (name: string) => {
    const binding = imports.find(
      ({ groups }) => groups?.['names']?.split(',').some((entry) => entry.trim() === name) === true,
    );
    const path = binding?.groups?.['path'];
    const imported = path === undefined ? undefined : sources.get(fileURLToPath(new URL(path, pathToFileURL(file))));
    return imported === undefined ? undefined : workloadConstants(imported).get(name);
  };
};

const SYMMY_ROOT = `${APP_ROOT}verticals/symmy-integration`;
const ENTRYPOINT_KEY = /entrypointKey: '(?<key>[^']+)'/u;
const REGISTERED_CALL = /^ {2}\{\n[^{}]+^ {2}\},/gmu;

// The fixture operations are enrolled for the Symmy worker, not bound through stage accounts.
const symmyFixtureEnrollmentWorkloads = (sources: ReadonlyMap<string, string>) => {
  const registrations = sources.get(`${SYMMY_ROOT}/src/registered-workload-calls.ts`) ?? '';
  const calls = [...registrations.matchAll(REGISTERED_CALL)].map(([call]) => call);
  return ['symmy-assortment-rule-mapping', 'symmy-seller-vat-declaration-mapping'].map((mapping) => {
    const source = sources.get(`${SYMMY_ROOT}/shared/domain/${mapping}.ts`) ?? '';
    const entrypoint = ENTRYPOINT_KEY.exec(source)?.groups?.['key'];
    expect(entrypoint, `Missing fixture operation in ${mapping}`).toBeDefined();
    const workers = calls.filter(
      (call) =>
        ENTRYPOINT_KEY.exec(call)?.groups?.['key'] === entrypoint &&
        /jobKey: (?<job>\w+),[\s\S]*workerKey: \k<job>,/u.test(call),
    );
    expect(workers, `Expected one worker enrollment for ${entrypoint}`).toHaveLength(1);
    const key = /workloadKey: '(?<key>[^']+)'/u.exec(workers[0] ?? '')?.groups?.['key'];
    expect(key, `Missing enrolled workload for ${entrypoint}`).toBeDefined();
    return key;
  });
};

it('resolves mixed carrier lists without inventing workloads from unrelated constants', () => {
  const source = `
const referenced = 'example.mixed-reference';
const unrelated = 'example.unrelated';
const carrier = { accessWorkload: { workloads: ['example.mixed-literal', referenced] } };
`;
  expect(declaredWorkloadKeys(source, () => {})).toStrictEqual(['example.mixed-literal', 'example.mixed-reference']);
});

/** Every production source file under a directory, skipping installed packages and test folders. */
const productionSourceFiles = (directory: string): Effect.Effect<string[], PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* listProductionSourceFiles() {
    const fileSystem = yield* FileSystem.FileSystem;
    const files: string[] = [];
    for (const name of yield* fileSystem.readDirectory(directory)) {
      const entry = `${directory}/${name}`;
      if (name === 'node_modules' || name === 'tests') {
        continue;
      }
      if ((yield* fileSystem.stat(entry)).type === 'Directory') {
        files.push(...(yield* productionSourceFiles(entry)));
      } else if (/\.m?ts$/u.test(name) && !/\.test\./u.test(name)) {
        files.push(entry);
      }
    }
    return files;
  });

it.layer(NodeFileSystem.layer)('the carrier workload keys', (suite) => {
  suite.effect(
    'accepts exactly the workload keys that carriers declare with accessWorkload and no enrollment binds',
    () =>
      Effect.gen(function* declaresTheCarrierWorkloadKeys() {
        const fileSystem = yield* FileSystem.FileSystem;
        const sources = new Map<string, string>();
        for (const root of CARRIER_ROOTS) {
          for (const file of yield* productionSourceFiles(`${APP_ROOT}${root}`)) {
            sources.set(file, yield* fileSystem.readFileString(file));
          }
        }
        const declared = new Set<string>();
        for (const [file, source] of sources) {
          for (const key of declaredWorkloadKeys(source, resolveImportedConstant(sources, file, source))) {
            declared.add(key);
          }
        }
        const delegatedFixtureWorkloads = new Set(symmyFixtureEnrollmentWorkloads(sources));
        for (const key of delegatedFixtureWorkloads) {
          expect(key === undefined ? false : declared.has(key), `No carrier declares enrolled workload ${key}`).toBe(
            true,
          );
        }
        const bindable = [...declared].filter(
          (key) => !coreSystemWorkloadKeys.has(key) && !delegatedFixtureWorkloads.has(key),
        );
        expect(bindable.toSorted()).toStrictEqual([...STAGE_DECLARED_WORKLOAD_KEYS].toSorted());
      }),
    // It reads every production source file of the carrier roots, which outlasts the default on CI.
    30_000,
  );
});

const DEPLOYMENT_GUIDE = `${APP_ROOT}docs/architecture/DEPLOYMENT.md`;

/** The keys of the fenced list that follows a marker comment of the guide. */
const documentedKeys = (guide: string, marker: string): readonly string[] =>
  new RegExp(`<!-- ${marker} -->\\n+\`\`\`text\\n(?<keys>[^\`]*)\`\`\``, 'u')
    .exec(guide)
    ?.groups?.['keys']?.split('\n')
    .filter((line) => line.length > 0) ?? [];

it.layer(NodeFileSystem.layer)('the deployment guide', (suite) => {
  suite.effect('lists exactly the keys the parser accepts and the keys it sends to enrollment', () =>
    Effect.gen(function* comparesTheGuide() {
      const fileSystem = yield* FileSystem.FileSystem;
      const guide = yield* fileSystem.readFileString(DEPLOYMENT_GUIDE);
      expect(documentedKeys(guide, 'stage-declared-workload-keys')).toStrictEqual([...STAGE_DECLARED_WORKLOAD_KEYS]);
      expect(documentedKeys(guide, 'core-system-workload-keys')).toStrictEqual([...coreSystemWorkloadKeys]);
    }),
  );
});

it.effect('accepts metadata and ingest binding declarations independently on the same tenant principal', () =>
  Effect.gen(function* separateMediaWorkloads() {
    const [first, second] = validFile.tenants;
    const principalId = first?.accounts[1]?.principalId;
    for (const keys of [
      ['core.media.own-upload-metadata'],
      ['core.media.ingest'],
      ['core.media.ingest', 'core.media.own-upload-metadata'],
    ]) {
      const workloads = keys.map((workloadKey) => ({ principalId, workloadKey }));
      const parsed = yield* parse({ ...validFile, tenants: [{ ...first, workloads }, second] });
      expect(parsed.tenants[0]?.workloads).toStrictEqual(workloads);
    }
  }),
);
